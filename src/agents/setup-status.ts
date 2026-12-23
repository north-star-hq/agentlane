import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_FILE, ENV_PREFIX, TOOL } from '../name.ts';
import type { ProjectConfig, ResourceConfig, SetupMarks, SetupPart } from '../project/config.ts';
import { type AppFiles, appFiles, signsOf, some } from '../project/detect.ts';
import { workedOutHere } from '../project/other-configs.ts';
import { SETUP_PARTS } from '../project/schema.ts';
import { dataVariables, saysWhichDatabase } from '../project/signs.ts';
import { foldersInRepository, readText } from '../project/worktree.ts';
import { fetchCommand, parseSkill, SETUP_SKILL, VERIFICATION_SKILL } from './skills.ts';

const CHANGES_SEEN = 'so what one lane writes can change what another sees';
const MAY_SHARE = `this project's lanes may use one development database together, ${CHANGES_SEEN}`;
const SHARED = `this project's lanes use one database together, as ${CONFIG_FILE} says, ${CHANGES_SEEN}`;

/** What to say of a database the config marks, for as long as lanes share one or may; null when nothing says they do. */
export function sharingNotice({ database }: SetupMarks): string | null {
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

/** What the project's files show for a part: the work itself, or what is missing from it. */
type Evidence = { done: string } | { missing: string };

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

/** A project's config, and the files of its app, listed when a part first asks for them. */
interface Project {
  config: ProjectConfig;
  app: () => AppFiles;
}

const RUN_SKILLS = ['.agents/skills/run', '.claude/skills/run'];
const SIGNS_SHOWN = 3;

/** A variable that names one piece of a database's address, and what the pieces of one address have in common. */
const PIECE = /^(PG|(?:\w*_)?)(?:HOST|HOSTNAME|PORT|NAME|DB|DATABASE|SCHEMA)$/;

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

function dataVariablesOf({ config, app }: Project): Map<string, string> {
  const files = app();
  const found = new Map<string, string>();
  for (const { start } of config.allServices)
    for (const [, name = ''] of start.matchAll(/\$\{?([A-Z][A-Z0-9_]*)/g))
      if (saysWhichDatabase(name)) found.set(name, CONFIG_FILE);
  for (const [name, file] of dataVariables({ ...files, scripts: laneScripts(config, files.top) }))
    if (!found.has(name)) found.set(name, file);
  return new Map([...found].filter(([name]) => !name.startsWith(`${ENV_PREFIX}_`)));
}

function listed(resources: readonly ResourceConfig[]): string {
  return resources.map(({ name, exports }) => `${name} (${exports.join(', ')})`).join(' and ');
}

function ownDatabase(project: Project): Evidence {
  const read = dataVariablesOf(project);
  const exporting = project.config.resources.filter(resource => resource.exports.length > 0);
  if (read.size === 0) {
    const unsure = exporting.length === 0 ? '' : `, so not whether ${listed(exporting)} is it`;
    return {
      missing: `${TOOL} can't tell which variable the app reads for its data${unsure}: no env file or code of the app names one`,
    };
  }
  const own = exporting.filter(resource => resource.exports.some(name => read.has(name)));
  const given = new Set(own.flatMap(resource => resource.exports).filter(name => read.has(name)));
  const pieces = new Set([...given].flatMap(name => PIECE.exec(name)?.[1] ?? []));
  const left = [...read].filter(([name]) => !given.has(name) && !pieces.has(PIECE.exec(name)?.[1] ?? '-'));
  if (left.length === 0) return { done: `each lane gets its own resource ${listed(own)}` };
  const names = left.map(([name, file]) => `${name} (in ${file})`);
  return { missing: `no resource gives a lane its own ${some(names, SIGNS_SHOWN)}` };
}

function databaseSigns(project: Project): string[] {
  const signs = signsOf(project.app()).database;
  const read = [...dataVariablesOf(project)].map(([name, file]) => `${name} in ${file}`);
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
      `or set ${key} to "shared" if the lanes use one together on purpose; leave "none" only if the app uses none of that`,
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

/** The marks of a config: its own, or those an `up` on this machine wrote there, less the open ones, since taken out. */
function marksOf(config: ProjectConfig, stateDir: string): SetupMarks | null {
  if (config.setup !== null) return config.setup;
  const written = workedOutHere(stateDir, config.file) as { setup?: SetupMarks } | undefined;
  if (written?.setup === undefined) return null;
  return Object.fromEntries(Object.entries(written.setup).filter(([, mark]) => mark !== 'open'));
}

function judge(part: SetupPart, marks: SetupMarks, project: Project): Pick<PartStatus, 'status' | 'detail' | 'fix'> {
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
  const found = evidence(project);
  if ('done' in found) {
    if (mark === undefined) return { status: 'done', detail: found.done, fix: '' };
    const detail = `${key} is still "${mark}" in ${CONFIG_FILE}, though ${found.done}`;
    return { status: 'open', detail, fix: `if that finishes it, ${takeOut}` };
  }
  const notice = part === 'database' ? sharingNotice(marks) : null;
  const detail = notice === null ? `${open}${found.missing}` : `${notice}: ${found.missing}`;
  if (mark === 'shared') return { status: 'shared', detail, fix: '' };
  if (mark === 'later') return { status: 'put off', detail, fix: '' };
  return {
    status: 'open',
    detail: mark === 'open' ? detail : `${CONFIG_FILE} no longer has ${key}, which says it's done, but ${found.missing}`,
    fix: `${finish}, then ${takeOut}; or ${otherwise(key)}. The ${skill} skill says how: ${fetchCommand(skill)}`,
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
  const project: Project = { config, app: () => (files ??= appFiles(config.dir, config.allServices)) };
  return SETUP_PARTS.map(part => ({ part, name: PARTS[part].name, ...judge(part, marks, project) }));
}
