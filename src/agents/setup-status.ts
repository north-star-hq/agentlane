import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_FILE, ENV_PREFIX, TOOL } from '../name.ts';
import type { ProjectConfig, SetupMarks, SetupPart } from '../project/config.ts';
import { appData, type AppData, type DataLead, pieceOf } from '../project/data-variables.ts';
import { type AppFiles, appFiles, signsOf, some } from '../project/detect.ts';
import { workedOutHere } from '../project/other-configs.ts';
import { SETUP_PARTS } from '../project/schema.ts';
import { foldersInRepository, readText } from '../project/worktree.ts';
import { jsonObjectAt } from './claude-plugin.ts';
import { fetchCommand, parseSkill, SETUP_SKILL, VERIFICATION_SKILL } from './skills.ts';

const CHANGES_SEEN = 'so what one lane writes can change what another sees';
const MAY_SHARE = `this project's lanes may use one development database together, ${CHANGES_SEEN}`;
const SHARED = `this project's lanes use one database together, as ${CONFIG_FILE} says, ${CHANGES_SEEN}`;

function listed(items: readonly string[]): string {
  return new Intl.ListFormat('en', { type: 'conjunction' }).format(items);
}

/** What to say of a database the config marks, for as long as lanes share one or may; null when nothing says they do. */
export function sharingNotice({ database }: SetupMarks): string | null {
  if (Array.isArray(database))
    return `this project's lanes use ${listed(database)} together, as ${CONFIG_FILE} says, ${CHANGES_SEEN}`;
  if (database === 'shared') return SHARED;
  return database === 'open' || database === 'later' ? MAY_SHARE : null;
}

export interface PartStatus {
  part: SetupPart;
  name: string;
  /** `in doubt` for a part the config says the project doesn't need, though its files show one. */
  status: 'finished' | 'open' | 'put off' | 'shared' | 'in doubt' | 'not needed';
  detail: string;
  /** What finishes an open part, or settles one in doubt. */
  fix: string;
  /** Set on an open part whose work is finished, so that only its mark in the config is left to change. */
  stale?: true;
}

/** What the project's files show for a part: the work itself, or what is missing from it and, where it is known, the fix. */
type Evidence = { finished: string } | { missing: string; finish?: string; otherwise?: string };

interface Part {
  name: string;
  /** What marks a part open that the evidence doesn't say. */
  open?: string;
  evidence: (project: Project) => Evidence;
  /** What the project's files say against a mark of "none", with what settles it; null when nothing does. */
  against: (project: Project, key: string) => Judged | null;
  finish: string;
  /** The other answers the config can give, as what follows "take the mark out". */
  otherwise: (key: string) => string;
  skill: string;
}

/** A project's config, and the files of its app and the data they name, read when a part first asks for them. */
interface Project {
  config: ProjectConfig;
  app: () => AppFiles;
  data: () => AppData;
}

const RUN_SKILLS = ['.agents/skills/run', '.claude/skills/run'];
const SIGNS_SHOWN = 3;
const ADD_SIGNIN = 'add a signin hook that signs each lane in';

/** The files the config's own commands run to make and reset a lane's data, which are no part of the app. */
function laneScripts({ dir, hooks, resources, shared }: ProjectConfig, top: string): Set<string> {
  const commands = [
    ...resources.flatMap(({ cwd, create, teardown }) => [create, teardown].map(run => ({ cwd, run }))),
    ...shared.flatMap(({ cwd, start, stop, ready }) => [start, stop, ready].map(run => ({ cwd, run }))),
    ...Object.values(hooks).map(run => ({ cwd: dir, run })),
  ];
  return new Set(
    commands.flatMap(({ cwd, run }) => run.split(/[\s;&|()"']+/).map(word => path.relative(top, path.resolve(cwd, word)))),
  );
}

/** The folders of apps no lane runs, less those whose package goes into an app the lanes do run. */
function notRun({ top, packages, without }: AppFiles): string[] {
  const names = new Map(without.map(folder => [folder, jsonObjectAt(path.join(top, folder, 'package.json'))]));
  const uses = (manifest: Record<string, unknown> | null, name: unknown) =>
    typeof name === 'string' && Object.keys((manifest?.dependencies as object | undefined) ?? {}).includes(name);
  const run = packages.map(({ manifest }) => manifest as Record<string, unknown>);
  for (const manifest of run) {
    for (const [folder, other] of names) {
      if (other === null || !uses(manifest, other.name)) continue;
      run.push(other);
      names.delete(folder);
    }
  }
  return [...names.keys()];
}

function dataOf(config: ProjectConfig, files: AppFiles): AppData {
  const leads = appData({
    ...files,
    without: notRun(files),
    scripts: laneScripts(config, files.top),
    starts: config.allServices.map(({ start }) => start),
  });
  return new Map([...leads].filter(([name]) => !name.startsWith(`${ENV_PREFIX}_`)));
}

/** What leads each lane to data of its own, by where it gets it, and what doesn't, or can't be seen to. */
interface Split {
  /** Clauses such as `each lane gets its own DATABASE_URL (resource db)`. */
  own: string[];
  ownNames: ReadonlySet<string>;
  left: [string, DataLead][];
}

function place([name, { kind, file }]: readonly [string, DataLead]): string {
  return `${name} (${kind === 'binding' ? 'a Cloudflare binding ' : ''}in ${file})`;
}

function split({ config, data }: Project): Split {
  const leads = [...data()];
  const isVariable = (name: string) => data().get(name)?.kind === 'variable';
  const given = config.resources.flatMap(({ name, exports }) => exports.filter(isVariable).map(e => [e, name] as const));
  const names = new Set<string>(given.map(([name]) => name));
  const pieces = new Set([...names].map(pieceOf));
  const here = leads.filter(([name, { reach }]) => reach === 'own' && !names.has(name));
  const byResource = given.map(([name, resource]) => `${name} (resource ${resource})`);
  const inWorktree = here.map(lead => `${lead[1].kind === 'variable' ? 'SQLite file for ' : ''}${place(lead)}`);
  return {
    own: [
      ...(byResource.length === 0 ? [] : [`each lane gets its own ${listed(byResource)}`]),
      ...(inWorktree.length === 0 ? [] : [`each worktree has its own ${listed(inWorktree)}`]),
    ],
    ownNames: new Set([...names, ...here.map(([name]) => name)]),
    left: leads.filter(([name, { kind, reach }]) => {
      const piece = kind === 'variable' ? pieceOf(name) : null;
      return reach !== 'own' && !names.has(name) && (piece === null || !pieces.has(piece));
    }),
  };
}

/** Whether a sign of a database can be one of SQLite, by its first word. */
const MAY_BE_SQLITE =
  /^(?!\S*(?:pg|postgres|mysql|maria|mongo|redis|neon|planetscale|mssql))\S*(?:sqlite|libsql|prisma|drizzle|knex|typeorm|sequelize|kysely|mikro-orm|objection|migrat|\.sql|\.db)/i;

/** What gives each lane its own of what `open` leads to. */
function separate(open: readonly (readonly [string, DataLead])[]): string {
  const of = (kind: DataLead['kind']) => listed(open.flatMap(([name, lead]) => (lead.kind === kind ? [name] : [])));
  const [variables, files, bindings] = [of('variable'), of('file'), of('binding')];
  return [
    ...(variables === '' ? [] : [`give each lane its own with a resource that exports ${variables}`]),
    ...(files === '' ? [] : [`have the app open ${files} by a variable such as DATABASE_PATH, which a resource exports`]),
    ...(bindings === '' ? [] : [`run ${bindings} in the worktree, as wrangler dev does without "remote" and --persist-to`]),
  ].join(', and ');
}

function ownDatabase(project: Project): Evidence {
  const mark = project.config.setup?.database;
  const agreed = Array.isArray(mark) ? mark : [];
  const { own, left } = split(project);
  const though = own.length === 0 ? '' : `, though ${own.join(', and ')}`;
  const open = left.filter(([name]) => !agreed.includes(name));
  if (open.length > 0) {
    const [shared, unclear] = [true, false].map(known =>
      open.filter(([, { reach }]) => (reach === 'shared') === known).map(place),
    );
    const list = JSON.stringify([...agreed, ...open.map(([name]) => name)]);
    return {
      missing: `${[
        ...(shared?.length ? [`the lanes still share ${listed(shared)}`] : []),
        ...(unclear?.length ? [`${TOOL} can't tell whether the lanes share ${listed(unclear)}`] : []),
      ].join(', and ')}${though}`,
      finish: separate(open),
      otherwise: `list what the lanes share on purpose, and what isn't the app's data, as setup.database: ${list}, which up and doctor then say every time${shared?.length ? '' : `; or set it to "none" if the lanes share no data`}`,
    };
  }
  const seen = [...project.data().values()].some(({ kind }) => kind === 'variable');
  if (seen || (own.length > 0 && signsOf(project.app()).database.every(sign => MAY_BE_SQLITE.test(sign))))
    return { finished: `${own.join(', and ')}; ${TOOL} found no other data the lanes share` };
  const exporting = project.config.resources.filter(resource => resource.exports.length > 0);
  const resources = listed(exporting.map(({ name, exports }) => `${name} (${exports.join(', ')})`));
  const unsure = exporting.length === 0 ? '' : `, so not whether ${resources} is it`;
  return {
    missing: `${TOOL} can't tell which variable the app reads for its data${unsure}: no env file or code of the app names one it knows${though}`,
    otherwise: `set setup.database to "none" if the lanes share no data, as when each has its own already, or to the variables whose data they share on purpose, as in ["DATABASE_URL"]`,
  };
}

/** What the config's list of data the lanes share on purpose comes to: a status of its own, or null when more is left. */
function sharedByName(project: Project, names: readonly string[]): Judged | null {
  const { own, ownNames, left } = split(project);
  const stale = names.filter(name => ownNames.has(name));
  if (stale.length > 0) {
    return {
      status: 'open',
      detail: `setup.database still lists ${listed(stale)} in ${CONFIG_FILE}, though ${own.join(', and ')}`,
      fix: `take ${listed(stale)} out of setup.database`,
      stale: true,
    };
  }
  if (left.some(([name]) => !names.includes(name))) return null;
  return { status: 'shared', detail: [...own, sharingNotice({ database: [...names] })].join('; '), fix: '' };
}

/** A database marked "none" is the project's word that its lanes share no data, unless they are seen to share some. */
function dataAgainstNone(project: Project, key: string): Judged | null {
  const evidence = ownDatabase(project);
  if ('missing' in evidence && split(project).left.some(([, { reach }]) => reach === 'shared')) {
    return {
      status: 'in doubt',
      detail: `${key} is "none", though ${evidence.missing}`,
      fix: `${evidence.finish ?? ''}; or ${evidence.otherwise ?? ''}`,
    };
  }
  const signs = signsOf(project.app()).database;
  const leads = [...project.data()].filter(([name]) => !signs.some(sign => sign.split(' ')[0] === name)).map(place);
  const found = [...signs, ...leads];
  if (found.length === 0) return null;
  const detail = `the lanes share no data, as ${CONFIG_FILE} says with ${key}: "none"; ${TOOL} goes by that, though it found ${some(found, SIGNS_SHOWN)}`;
  return { status: 'not needed', detail, fix: '' };
}

function signedIn({ config }: Project): Evidence {
  return config.hooks.signin === undefined
    ? { missing: 'no signin hook signs a lane in' }
    : { finished: 'the signin hook signs each lane in' };
}

/** Why a run skill can't tell an agent how to check the app in a lane; null when it can. */
function shortfall(folder: string, shown: string): string | null {
  const text = readText(path.join(folder, 'SKILL.md'));
  try {
    parseSkill(text, `${shown}/SKILL.md`);
  } catch (error) {
    return (error as Error).message.split('\n')[0] ?? '';
  }
  if (!text.includes(TOOL)) return `${shown}/SKILL.md never mentions ${TOOL}, so it doesn't start the app in a lane`;
  const features = path.join(folder, 'features');
  const pages = fs.existsSync(features) ? fs.readdirSync(features, { recursive: true, encoding: 'utf8' }) : [];
  const written = pages.some(
    page => page.endsWith('.md') && path.basename(page) !== 'README.md' && readText(path.join(features, page)).trim() !== '',
  );
  return written ? null : `${shown}/features/ has no page on a feature of the app`;
}

function runSkill({ config }: Project): Evidence {
  const found = foldersInRepository(config.dir)
    .flatMap(dir => RUN_SKILLS.map(skill => path.join(dir, skill)))
    .filter(folder => fs.existsSync(path.join(folder, 'SKILL.md')))
    .map(folder => {
      const shown = path.relative(config.dir, folder);
      return { shown, shortfall: shortfall(folder, shown) };
    });
  const whole = found.find(skill => skill.shortfall === null);
  if (whole) return { finished: `${whole.shown}/SKILL.md says how to check the app` };
  return { missing: found[0]?.shortfall ?? 'no run skill says how to check the app' };
}

const PARTS: Record<SetupPart, Part> = {
  database: {
    name: 'database',
    evidence: ownDatabase,
    against: dataAgainstNone,
    finish: 'give each lane its own with a resource that exports the variable the app reads, such as DATABASE_URL',
    otherwise: key => `set ${key} to "shared" if the lanes use one together on purpose, or to "none" if the app has no database`,
    skill: SETUP_SKILL,
  },
  signin: {
    name: 'sign-in',
    open: 'the app seems to have a sign-in, and ',
    evidence: signedIn,
    against: ({ app }, key) => {
      const found = signsOf(app()).signin;
      if (found.length === 0) return null;
      return {
        status: 'in doubt',
        detail: `${key} is "none", though the project has ${some(found, SIGNS_SHOWN)}`,
        fix: `${ADD_SIGNIN}, then take ${key} out of ${CONFIG_FILE}; leave "none" only if nobody signs in to the app`,
      };
    },
    finish: ADD_SIGNIN,
    otherwise: key => `set ${key} to "none" if nobody signs in to the app`,
    skill: SETUP_SKILL,
  },
  guide: {
    name: 'verification skill',
    evidence: runSkill,
    against: () => null,
    finish: 'write the run skill and its feature pages in .agents/skills/run/',
    otherwise: key => `set ${key} to "none" to go without one`,
    skill: VERIFICATION_SKILL,
  },
};

type Judged = Pick<PartStatus, 'status' | 'detail' | 'fix' | 'stale'>;

/** The marks of a config: its own, or those an `up` on this machine wrote there, less the open ones, since taken out. */
function marksOf(config: ProjectConfig, stateDir: string): SetupMarks | null {
  if (config.setup !== null) return config.setup;
  const written = workedOutHere(stateDir, config.file) as { setup?: SetupMarks } | undefined;
  if (written?.setup === undefined) return null;
  return Object.fromEntries(Object.entries(written.setup).filter(([, mark]) => mark !== 'open'));
}

function judge(part: SetupPart, marks: SetupMarks, project: Project): Judged {
  const { open = '', evidence, against, finish, otherwise, skill } = PARTS[part];
  const key = `setup.${part}`;
  const mark = marks[part];
  const takeOut = `take ${key} out of ${CONFIG_FILE}`;
  if (mark === 'none') return against(project, key) ?? { status: 'not needed', detail: `${key} is "none"`, fix: '' };
  const named = Array.isArray(mark) ? sharedByName(project, mark) : null;
  if (named !== null) return named;
  const found = evidence(project);
  if ('finished' in found) {
    if (typeof mark !== 'string') return { status: 'finished', detail: found.finished, fix: '' };
    if (mark === 'shared') return { status: 'shared', detail: `${SHARED}, though ${found.finished}`, fix: '' };
    const detail = `${key} is still "${mark}" in ${CONFIG_FILE}, though ${found.finished}`;
    return { status: 'open', detail, fix: `if that finishes it, ${takeOut}`, stale: true };
  }
  const notice = part === 'database' ? sharingNotice(marks) : null;
  const detail = notice === null ? `${open}${found.missing}` : `${notice}: ${found.missing}`;
  if (mark === 'shared') return { status: 'shared', detail, fix: '' };
  if (mark === 'later') return { status: 'put off', detail, fix: '' };
  return {
    status: 'open',
    detail: mark === undefined ? `${CONFIG_FILE} no longer has ${key}, but ${found.missing}` : detail,
    fix: `${found.finish ?? finish}${typeof mark === 'string' ? `, then ${takeOut}` : ''}; or ${found.otherwise ?? otherwise(key)}. The ${skill} skill says how: ${fetchCommand(skill)}`,
  };
}

/**
 * Each part of a project's setup, judged by its files and hooks and not by its marks alone. None for a config that keeps
 * no `setup` and that no `up` on this machine wrote: a project set up before there was one.
 */
export function setupStatus(config: ProjectConfig, stateDir: string): PartStatus[] {
  const marks = marksOf(config, stateDir);
  if (marks === null) return [];
  let files: AppFiles | undefined;
  let data: AppData | undefined;
  const app = () => (files ??= appFiles(config.dir, config.allServices));
  const project: Project = { config, app, data: () => (data ??= dataOf(config, app())) };
  return SETUP_PARTS.map(part => ({ part, name: PARTS[part].name, ...judge(part, marks, project) }));
}
