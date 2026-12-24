import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_FILE, TOOL } from '../name.ts';
import type { ProjectConfig, SetupMarks, SetupPart } from '../project/config.ts';
import type { AppData } from '../project/data-variables.ts';
import { appFiles } from '../project/detect.ts';
import { type AppFiles, dataOf, type DataProject, type Evidence, ownData, place, signsOf, split } from '../project/lane-data.ts';
import { workedOutHere } from '../project/other-configs.ts';
import { SETUP_PARTS } from '../project/schema.ts';
import { foldersInRepository, readText } from '../project/worktree.ts';
import { listed, some } from '../registry/format.ts';
import { askFirst, fetchCommand, parseSkill, SETUP_SKILL, VERIFICATION_SKILL } from './skills.ts';

const CHANGES_SEEN = 'so what one lane writes can change what another sees';
const MAY_SHARE = `this project's lanes may use one development database together, ${CHANGES_SEEN}`;
const SHARED = `this project's lanes use one database together, as ${CONFIG_FILE} says, ${CHANGES_SEEN}`;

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

interface Part {
  name: string;
  /** What marks a part open that the evidence doesn't say. */
  open?: string;
  evidence: (project: Project) => Evidence;
  /** What the project's files say against a mark of "none", with what settles it; null when nothing does. */
  against: (project: Project, key: string) => Judged | null;
  finish: string;
  /** The other answers the config can give, for a project that doesn't need the part. */
  otherwise: (key: string) => string;
  skill: string;
}

/** A project's config, and the files of its app and the data they name, read when a part first asks for them. */
interface Project extends DataProject {
  config: ProjectConfig;
}

const RUN_SKILLS = ['.agents/skills/run', '.claude/skills/run'];
const SIGNS_SHOWN = 3;
const ADD_SIGNIN = 'add a signin hook that signs each lane in';

/** The fix of a part that is open or in doubt. `instead` is what else settles it. */
function fixOf(part: SetupPart, finish: string, instead: string): string {
  const { skill } = PARTS[part];
  return `${askFirst(finish)}. The ${skill} skill says how: ${fetchCommand(skill)}. After a no, set setup.${part} to "later" in ${CONFIG_FILE}. Or ${instead}`;
}

/** The files the config's own commands run to make and reset a lane's data, which are no part of the app. */
function laneScripts({ dir, hooks, apps, resources, shared }: ProjectConfig, top: string): Set<string> {
  const commands = [
    ...resources.flatMap(({ cwd, create, teardown }) => [create, teardown].map(run => ({ cwd, run }))),
    ...shared.flatMap(({ cwd, start, stop, ready }) => [start, stop, ready].map(run => ({ cwd, run }))),
    ...[hooks, ...apps.map(app => app.hooks)].flatMap(own => Object.values(own)).map(run => ({ cwd: dir, run })),
  ];
  return new Set(
    commands.flatMap(({ cwd, run }) => run.split(/[\s;&|()"']+/).map(word => path.relative(top, path.resolve(cwd, word)))),
  );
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
  const evidence = ownData(project);
  if ('missing' in evidence && split(project).left.some(([, { reach }]) => reach === 'shared')) {
    return {
      status: 'in doubt',
      detail: `${key} is "none", though ${evidence.missing}`,
      fix: fixOf('database', evidence.finish ?? PARTS.database.finish, evidence.otherwise ?? PARTS.database.otherwise(key)),
    };
  }
  const signs = project.signs(false).database;
  const leads = [...project.data().leads].filter(([name]) => !signs.some(sign => sign.split(' ')[0] === name)).map(place);
  const found = [...signs, ...leads];
  if (found.length === 0) return null;
  const detail = `the lanes share no data, as ${CONFIG_FILE} says with ${key}: "none"; ${TOOL} goes by that, though it found ${some(found, SIGNS_SHOWN)}`;
  return { status: 'not needed', detail, fix: '' };
}

function signedIn({ config }: Project): Evidence {
  const named = (signsIn: boolean) =>
    config.apps.filter(app => (app.hooks.signin !== undefined) === signsIn).map(app => app.name);
  const [signedIn, others] = [named(true), named(false)];
  if (signedIn.length > 0 && others.length > 0)
    return {
      finished: `a signin hook signs each lane in to ${listed(signedIn)}, and ${listed(others)} ${others.length === 1 ? 'has' : 'have'} none`,
    };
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
    evidence: ownData,
    against: dataAgainstNone,
    finish: 'give each lane its own with a resource that exports the variable the app reads, such as DATABASE_URL',
    otherwise: key => `set ${key} to "shared" if the lanes use one together on purpose, or to "none" if the app has no database`,
    skill: SETUP_SKILL,
  },
  signin: {
    name: 'sign-in',
    open: 'the app seems to have a sign-in, and ',
    evidence: signedIn,
    against: ({ signs }, key) => {
      const found = signs(false).signin;
      if (found.length === 0) return null;
      return {
        status: 'in doubt',
        detail: `${key} is "none", though the project has ${some(found, SIGNS_SHOWN)}`,
        fix: fixOf(
          'signin',
          `${ADD_SIGNIN}, then take ${key} out of ${CONFIG_FILE}`,
          'leave "none" if nobody signs in to the app',
        ),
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
    otherwise: key => `set ${key} to "none" if the project needs no guide`,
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
  const { open = '', evidence, against, finish, otherwise } = PARTS[part];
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
    detail: mark === undefined ? `${CONFIG_FILE} has no ${key}, but ${found.missing}` : detail,
    fix: fixOf(
      part,
      `${found.finish ?? finish}${typeof mark === 'string' ? `, then ${takeOut}` : ''}`,
      found.otherwise ?? otherwise(key),
    ),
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
  const project: Project = {
    config,
    app,
    data: () => (data ??= dataOf(app(), laneScripts(config, app().top))),
    signs: code => signsOf(app(), code),
  };
  return SETUP_PARTS.map(part => ({ part, name: PARTS[part].name, ...judge(part, marks, project) }));
}
