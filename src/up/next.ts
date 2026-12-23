import fs from 'node:fs';
import path from 'node:path';
import { jsonObjectAt } from '../agents/claude-plugin.ts';
import { nearestPackage, packageManagerOf, type PackageManager } from '../agents/package.ts';
import { CLI, TOOL } from '../name.ts';
import type { ProjectConfig, SetupPart } from '../project/config.ts';
import { SETUP_PARTS } from '../project/schema.ts';
import { shellQuote } from '../registry/format.ts';

/** What an agent does next in a project whose setup isn't finished. */
export interface Next {
  /** The command that runs the project's tests in the lane; null when its package.json has no test script. */
  tests: string | null;
  /** What `up` noted about the project on its way, in its own words. */
  notes: readonly string[];
  open: SetupPart[];
  /** The question for the person the agent works for, and the command to run after a yes. */
  ask: string;
  afterYes: string;
}

const MISSING: Record<SetupPart, string> = {
  database: 'a database for each lane',
  signin: 'signing in to the app in each lane',
  guide: 'a guide to checking this app',
};

function listed(open: readonly SetupPart[]): string {
  const all = open.map(part => MISSING[part]);
  return all.length < 3 ? all.join(' and ') : `${all.slice(0, -1).join(', ')} and ${all.at(-1) ?? ''}`;
}

/** The script that runs the tests; not the one `npm init` writes, which only fails. */
function testScript(scripts: unknown): string | null {
  if (typeof scripts !== 'object' || scripts === null) return null;
  const names = Object.entries(scripts)
    .filter(([, command]) => typeof command === 'string' && command !== '' && !command.includes('no test specified'))
    .map(([name]) => name);
  return names.includes('test') ? 'test' : (names.find(name => /^(?:test|e2e)(?:[:-]|$)/.test(name)) ?? null);
}

const IN_FOLDER: Record<PackageManager, string> = { npm: '--prefix', pnpm: '--dir', yarn: '--cwd', bun: '--cwd' };

function testCommand(config: ProjectConfig, top: string, cwd: string): string | null {
  const app = config.services.find(service => service.name === config.web?.service)?.cwd;
  for (const dir of [...(app === undefined ? [] : [app]), config.dir]) {
    const home = nearestPackage(dir, top);
    const script = home === null ? null : testScript(jsonObjectAt(path.join(home, 'package.json'))?.scripts);
    if (home === null || script === null) continue;
    const { manager } = packageManagerOf(home, top, {});
    const from = path.relative(fs.realpathSync(cwd), fs.realpathSync(home));
    const folder = from === '' ? '' : ` ${IN_FOLDER[manager]} ${shellQuote(from)}`;
    return `${manager}${folder} ${script === 'test' && manager !== 'bun' ? 'test' : `run ${shellQuote(script)}`}`;
  }
  return null;
}

export function openParts(config: ProjectConfig): SetupPart[] {
  return SETUP_PARTS.filter(part => config.setup?.[part] === 'open');
}

/** What is left to set up, or null when nothing is. */
export function whatsNext(config: ProjectConfig, top: string, cwd: string, notes: readonly string[]): Next | null {
  const open = openParts(config);
  if (open.length === 0) return null;
  const tests = testCommand(config, top, cwd);
  return {
    tests: tests === null ? null : `${CLI} exec -- ${tests}`,
    notes,
    open,
    ask: `Shall I finish setting up ${TOOL} in this project? Still missing: ${listed(open)}. It adds ${TOOL} to package.json and some files for you to review.`,
    afterYes: `${CLI} init`,
  };
}

/** `next` as the lines `up` ends on. */
export function describeNext(next: Next): string[] {
  return [
    next.tests === null
      ? `to run a command in this lane, put this before it: ${CLI} exec --`
      : `run the project's tests in this lane: ${next.tests}`,
    ...next.notes,
    `not set up yet: ${listed(next.open)}`,
    `ask the person you work for: "${next.ask}" After a yes, run: ${next.afterYes}`,
  ];
}
