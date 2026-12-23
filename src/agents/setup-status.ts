import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_FILE, ENV_PREFIX, TOOL } from '../name.ts';
import type { ProjectConfig, SetupMarks, SetupPart } from '../project/config.ts';
import { appData, type AppData, type DataVariable, pieceOf } from '../project/data-variables.ts';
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
  status: 'done' | 'open' | 'put off' | 'shared' | 'in doubt' | 'not needed';
  detail: string;
  /** What finishes an open part, or settles one in doubt. */
  fix: string;
}

/** What the project's files show for a part: the work itself, or what is missing from it and, where it is known, the fix. */
type Evidence = { done: string } | { missing: string; finish?: string; otherwise?: string };

interface Part {
  name: string;
  /** What marks a part open that the evidence doesn't say. */
  open?: string;
  evidence: (project: Project) => Evidence;
  /** Where the project's files show that it has one after all, each as a clause naming the file. */
  signs: (project: Project) => string[];
  finish: string;
  /** The other answers the config can give, as what follows "take the mark out". */
  otherwise: (key: string) => string;
  /** What to do about signs of a part the config says the project doesn't need. */
  doubt: (key: string) => string;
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
  const { variables, sqlite } = appData({
    ...files,
    without: notRun(files),
    scripts: laneScripts(config, files.top),
    starts: config.allServices.map(({ start }) => start),
  });
  return { variables: new Map([...variables].filter(([name]) => !name.startsWith(`${ENV_PREFIX}_`))), sqlite };
}

/** Each variable each lane has its own of, by where it gets it, and those all lanes read the same data by. */
interface Split {
  /** Clauses such as `each lane gets its own DATABASE_URL (resource db)`. */
  own: string[];
  ownNames: ReadonlySet<string>;
  left: [string, DataVariable][];
}

function split({ config, data }: Project): Split {
  const { variables } = data();
  const given = config.resources.flatMap(({ name, exports }) =>
    exports.flatMap(e => (variables.has(e) ? [[e, name] as const] : [])),
  );
  const names = new Set<string>(given.map(([name]) => name));
  const pieces = new Set([...names].map(pieceOf));
  const files = [...variables].filter(([name, { own }]) => own && !names.has(name));
  const byResource = given.map(([name, resource]) => `${name} (resource ${resource})`);
  return {
    own: [
      ...(byResource.length === 0 ? [] : [`each lane gets its own ${listed(byResource)}`]),
      ...(files.length === 0
        ? []
        : [`each worktree has its own SQLite file for ${listed(files.map(([name, { file }]) => `${name} (in ${file})`))}`]),
    ],
    ownNames: new Set([...names, ...files.map(([name]) => name)]),
    left: [...variables].filter(([name, { own }]) => {
      const piece = pieceOf(name);
      return !own && !names.has(name) && (piece === null || !pieces.has(piece));
    }),
  };
}

/** Whether a sign of a database can be one of SQLite, by its first word. */
const MAY_BE_SQLITE =
  /^(?!\S*(?:pg|postgres|mysql|maria|mongo|redis|neon|planetscale|mssql))\S*(?:sqlite|libsql|prisma|drizzle|knex|typeorm|sequelize|kysely|mikro-orm|objection|migrat|\.sql|\.db)/i;

function ownDatabase(project: Project): Evidence {
  const { variables, sqlite } = project.data();
  const mark = project.config.setup?.database;
  const agreed = Array.isArray(mark) ? mark : [];
  if (variables.size === 0) {
    const exporting = project.config.resources.filter(resource => resource.exports.length > 0);
    if (sqlite !== null && signsOf(project.app()).database.every(sign => MAY_BE_SQLITE.test(sign)))
      return { done: `each worktree has its own SQLite file, which ${sqlite} opens by its path` };
    const resources = listed(exporting.map(({ name, exports }) => `${name} (${exports.join(', ')})`));
    const unsure = exporting.length === 0 ? '' : `, so not whether ${resources} is it`;
    return {
      missing: `${TOOL} can't tell which variable the app reads for its data${unsure}: no env file or code of the app names one`,
      finish: `name that variable in an env file, such as .env.example, and give each lane its own with a resource that exports it`,
    };
  }
  const { own, left } = split(project);
  if (left.length === 0) return { done: own.join(', and ') };
  const open = left.filter(([name]) => !agreed.includes(name));
  const shown = open.map(([name, { file }]) => `${name} (in ${file})`);
  const names = open.map(([name]) => name);
  return {
    missing: `the lanes still share ${listed(shown)}${own.length === 0 ? '' : `, though ${own.join(', and ')}`}`,
    finish: `give each lane its own with a resource that exports ${listed(names)}`,
    otherwise: `list what the lanes share on purpose, and what isn't the app's data, as setup.database: ${JSON.stringify([...agreed, ...names])}, which up and doctor then say every time; or set it to "none" if the app has no database`,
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
    };
  }
  const unnamed = project.data().variables.size === 0 && project.config.resources.some(({ exports }) => exports.length > 0);
  if (unnamed || left.some(([name]) => !names.includes(name))) return null;
  return { status: 'shared', detail: [...own, sharingNotice({ database: [...names] })].join('; '), fix: '' };
}

function databaseSigns(project: Project): string[] {
  const signs = signsOf(project.app()).database;
  const read = [...project.data().variables].map(([name, { file }]) => `${name} in ${file}`);
  return [...signs, ...read.filter(sign => !signs.some(other => other.split(' ')[0] === sign.split(' ')[0]))];
}

function signedIn({ config }: Project): Evidence {
  return config.hooks.signin === undefined
    ? { missing: 'no signin hook signs a lane in' }
    : { done: 'the signin hook signs each lane in' };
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
  if (whole) return { done: `${whole.shown}/SKILL.md says how to check the app` };
  return { missing: found[0]?.shortfall ?? 'no run skill says how to check the app' };
}

const PARTS: Record<SetupPart, Part> = {
  database: {
    name: 'database',
    evidence: ownDatabase,
    signs: databaseSigns,
    finish: 'give each lane its own with a resource that exports the variable the app reads, such as DATABASE_URL',
    otherwise: key => `set ${key} to "shared" if the lanes use one together on purpose, or to "none" if the app has no database`,
    doubt: key =>
      `or set ${key} to the variables whose data the lanes share on purpose, as in ["DATABASE_URL"], or to "shared" for all of it; leave "none" only if the app uses none of that`,
    skill: SETUP_SKILL,
  },
  signin: {
    name: 'sign-in',
    open: 'the app seems to have a sign-in, and ',
    evidence: signedIn,
    signs: ({ app }) => signsOf(app()).signin,
    finish: 'add a signin hook that signs each lane in',
    otherwise: key => `set ${key} to "none" if nobody signs in to the app`,
    doubt: () => 'leave "none" only if nobody signs in to the app',
    skill: SETUP_SKILL,
  },
  guide: {
    name: 'verification skill',
    evidence: runSkill,
    signs: () => [],
    finish: 'write the run skill and its feature pages in .agents/skills/run/',
    otherwise: key => `set ${key} to "none" to go without one`,
    doubt: () => '',
    skill: VERIFICATION_SKILL,
  },
};

type Judged = Pick<PartStatus, 'status' | 'detail' | 'fix'>;

/** The marks of a config: its own, or those an `up` on this machine wrote there, less the open ones, since taken out. */
function marksOf(config: ProjectConfig, stateDir: string): SetupMarks | null {
  if (config.setup !== null) return config.setup;
  const written = workedOutHere(stateDir, config.file) as { setup?: SetupMarks } | undefined;
  if (written?.setup === undefined) return null;
  return Object.fromEntries(Object.entries(written.setup).filter(([, mark]) => mark !== 'open'));
}

function judge(part: SetupPart, marks: SetupMarks, project: Project): Judged {
  const { open = '', evidence, signs, finish, otherwise, doubt, skill } = PARTS[part];
  const key = `setup.${part}`;
  const mark = marks[part];
  const takeOut = `take ${key} out of ${CONFIG_FILE}`;
  if (mark === 'none') {
    const found = signs(project);
    if (found.length === 0) return { status: 'not needed', detail: `${key} is "none"`, fix: '' };
    return {
      status: 'in doubt',
      detail: `${key} is "none", though the project has ${some(found, SIGNS_SHOWN)}`,
      fix: `${finish}, then ${takeOut}; ${doubt(key)}`,
    };
  }
  const named = Array.isArray(mark) ? sharedByName(project, mark) : null;
  if (named !== null) return named;
  const found = evidence(project);
  if ('done' in found) {
    if (typeof mark !== 'string') return { status: 'done', detail: found.done, fix: '' };
    const detail = `${key} is still "${mark}" in ${CONFIG_FILE}, though ${found.done}`;
    return { status: 'open', detail, fix: `if that finishes it, ${takeOut}` };
  }
  const notice = part === 'database' ? sharingNotice(marks) : null;
  const detail = notice === null ? `${open}${found.missing}` : `${notice}: ${found.missing}`;
  if (mark === 'shared') return { status: 'shared', detail, fix: '' };
  if (mark === 'later') return { status: 'put off', detail, fix: '' };
  return {
    status: 'open',
    detail: mark === undefined ? `${CONFIG_FILE} no longer has ${key}, which says it's done, but ${found.missing}` : detail,
    fix: `${found.finish ?? finish}${Array.isArray(mark) ? '' : `, then ${takeOut}`}; or ${found.otherwise ?? otherwise(key)}. The ${skill} skill says how: ${fetchCommand(skill)}`,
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
