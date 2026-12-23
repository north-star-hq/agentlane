import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_FILE, TOOL } from '../name.ts';
import type { ProjectConfig, SetupPart } from '../project/config.ts';
import { signsAt, some } from '../project/detect.ts';
import { workedOutHere } from '../project/other-configs.ts';
import { SETUP_PARTS } from '../project/schema.ts';
import type { Signs } from '../project/signs.ts';
import { foldersInRepository, readText } from '../project/worktree.ts';
import { fetchCommand, parseSkill, SETUP_SKILL } from './skills.ts';

export const SHARED_DATABASE =
  "this project's lanes may use one development database together, so what one lane writes can change what another sees";

export interface PartStatus {
  part: SetupPart;
  name: string;
  status: 'done' | 'open' | 'not needed';
  detail: string;
  /** What finishes an open part. */
  fix: string;
}

/** What the project's files show for a part: the work itself, or what is missing from it. */
type Evidence = { done: string } | { missing: string };

interface Part {
  name: string;
  /** What an open part means for a lane, where that says more than what is missing. */
  open?: string;
  evidence: (config: ProjectConfig) => Evidence;
  finish: string;
  none: string;
}

const RUN_SKILLS = ['.agents/skills/run', '.claude/skills/run'];
const SIGNS_SHOWN = 3;

function ownDatabase(config: ProjectConfig): Evidence {
  const own = config.resources.filter(resource => resource.exports.length > 0);
  if (own.length === 0) return { missing: 'no resource gives a lane a database of its own' };
  const listed = own.map(resource => `${resource.name} (${resource.exports.join(', ')})`).join(' and ');
  return { done: `each lane gets its own resource ${listed}` };
}

function signedIn(config: ProjectConfig): Evidence {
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

function runSkill(config: ProjectConfig): Evidence {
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
    open: SHARED_DATABASE,
    evidence: ownDatabase,
    finish: 'give each lane its own under resources',
    none: 'if the lanes need none of their own',
  },
  signin: {
    name: 'sign-in',
    open: 'the app seems to have a sign-in, and no signin hook signs a lane in',
    evidence: signedIn,
    finish: 'add a signin hook that signs each lane in',
    none: 'if nobody signs in to the app',
  },
  guide: {
    name: 'verification skill',
    evidence: runSkill,
    finish: 'write the run skill and its feature pages in .agents/skills/run/',
    none: 'to go without one',
  },
};

type Marks = NonNullable<ProjectConfig['setup']>;

/** The marks of a config: its own, or those an `up` on this machine wrote there, less the open ones, since taken out. */
function marksOf(config: ProjectConfig, stateDir: string): Marks | null {
  if (config.setup !== null) return config.setup;
  const written = workedOutHere(stateDir, config.file) as { setup?: Marks } | undefined;
  if (written?.setup === undefined) return null;
  return Object.fromEntries(Object.entries(written.setup).filter(([, mark]) => mark !== 'open'));
}

/**
 * Each part of a project's setup, judged by its files and hooks and not by its marks alone. None for a config that keeps
 * no `setup` and that no `up` on this machine wrote: a project set up before there was one.
 */
export function setupStatus(config: ProjectConfig, stateDir: string): PartStatus[] {
  const marks = marksOf(config, stateDir);
  if (marks === null) return [];
  let signs: Signs | undefined;
  const signsOf = (part: SetupPart): string => {
    if (part === 'guide') return '';
    signs ??= signsAt(
      config.dir,
      config.allServices.map(service => service.cwd),
    );
    return signs[part].length === 0 ? '' : `, though the project has ${some(signs[part], SIGNS_SHOWN)}`;
  };
  return SETUP_PARTS.map((part): PartStatus => {
    const { name, open, evidence, finish, none } = PARTS[part];
    const key = `setup.${part}`;
    if (marks[part] === 'none') return { part, name, status: 'not needed', detail: `${key} is "none"${signsOf(part)}`, fix: '' };
    const found = evidence(config);
    const marked = marks[part] === 'open';
    if ('done' in found) {
      if (!marked) return { part, name, status: 'done', detail: found.done, fix: '' };
      const detail = `${key} is still "open" in ${CONFIG_FILE}, though ${found.done}`;
      return { part, name, status: 'open', detail, fix: `if that finishes it, take ${key} out of ${CONFIG_FILE}` };
    }
    return {
      part,
      name,
      status: 'open',
      detail: marked
        ? (open ?? found.missing)
        : `${CONFIG_FILE} no longer has ${key}, which says it's done, but ${found.missing}`,
      fix: `${finish}, then take ${key} out of ${CONFIG_FILE}, or set it to "none" ${none}; the ${SETUP_SKILL} skill says how: ${fetchCommand(SETUP_SKILL)}`,
    };
  });
}
