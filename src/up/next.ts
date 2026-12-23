import fs from 'node:fs';
import path from 'node:path';
import { jsonObjectAt } from '../agents/claude-plugin.ts';
import { nearestPackage, packageManagerOf, type PackageManager } from '../agents/package.ts';
import { detectAgents, initCommand } from '../agents/detect.ts';
import { sharingNotice, type PartStatus } from '../agents/setup-status.ts';
import { fetchCommand, SETUP_SKILL } from '../agents/skills.ts';
import { agentsSetUp } from '../agents/wiring-check.ts';
import { CLI, TOOL } from '../name.ts';
import type { ProjectConfig, SetupPart } from '../project/config.ts';
import { shellQuote } from '../registry/format.ts';

/** What an agent does next in a project whose setup isn't finished, or whose lanes may share a database. */
export interface Next {
  /** The command that runs the project's tests in the lane; null when its package.json has no script known to run them once. */
  tests: string | null;
  /** What the lanes share, or may, which those tests may write to; null when nothing says they do. */
  sharedDatabase: string | null;
  /** What `up` noted about the project on its way, in its own words. */
  notes: readonly string[];
  open: SetupPart[];
  /** The question for the person the agent works for, and what to do with the answer; null when nothing is open. */
  ask: string | null;
  afterYes: string | null;
  afterNo: string | null;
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

/** Script names that mean "run the tests once", the likeliest first. A name like test:db:reset can mean anything. */
const TEST_SCRIPTS = ['test', 'test:run', 'test:ci', 'test:unit', 'test:e2e', 'e2e'];
/** A command that runs no test, as the one `npm init` writes, or that waits for a person: a watcher or a test runner's window. */
const NOT_ONE_RUN = /no test specified|--watch(?:All)?\b(?!=false)|--ui\b|\bcypress open\b/;

function testScript(scripts: unknown): string | null {
  if (typeof scripts !== 'object' || scripts === null) return null;
  const commands = new Map<string, unknown>(Object.entries(scripts));
  const runsOnce = (command: unknown) => typeof command === 'string' && command !== '' && !NOT_ONE_RUN.test(command);
  return TEST_SCRIPTS.find(name => runsOnce(commands.get(name))) ?? null;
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

function sharing({ setup }: ProjectConfig, database: PartStatus | undefined): string | null {
  if (!database || database.stale) return null;
  return sharingNotice(setup ?? {}) ?? (database.status === 'open' ? database.detail : null);
}

export interface Ready {
  top: string;
  /** The folder the agent is in. */
  cwd: string;
  env: NodeJS.ProcessEnv;
  setup: readonly PartStatus[];
  /** What a first `up` says to do if the lanes share data it didn't find; null on any other. */
  advice: string | null;
  notes: readonly string[];
}

/** What is left to do, or null when nothing is open, nothing says the lanes share data and there is no advice on it. */
export function whatsNext(config: ProjectConfig, { top, cwd, env, setup, advice, notes }: Ready): Next | null {
  const open = setup.filter(({ status, stale }) => status === 'open' && !stale).map(({ part }) => part);
  const sharedDatabase = sharing(
    config,
    setup.find(({ part }) => part === 'database'),
  );
  if (open.length === 0 && sharedDatabase === null && advice === null) return null;
  const tests = testCommand(config, top, cwd);
  const asks = open.length > 0;
  const connected = asks && agentsSetUp(config.dir).length > 0;
  const later = open.map(part => `"${part}"`).join(' and ');
  return {
    tests: tests === null ? null : `${CLI} exec -- ${tests}`,
    sharedDatabase,
    notes: [...(advice === null ? [] : [advice]), ...notes],
    open,
    ask: asks
      ? `Shall I finish setting up ${TOOL} in this project? Still missing: ${listed(open)}. It adds ${connected ? '' : `${TOOL} to package.json and `}some files for you to review.`
      : null,
    afterYes: asks ? (connected ? fetchCommand(SETUP_SKILL) : initCommand(detectAgents(config.dir, env))) : null,
    afterNo: asks ? `set ${later} to "later" under "setup" in ${config.file}, and up won't ask again` : null,
  };
}

/** `next` as the lines `up` ends on. */
export function describeNext(next: Next): string[] {
  const { tests, sharedDatabase, notes, open, ask, afterYes, afterNo } = next;
  return [
    ...(tests === null ? [] : [`run the project's tests in this lane: ${tests}`]),
    ...(sharedDatabase === null ? [] : [`database: ${sharedDatabase}`]),
    ...notes,
    ...(ask === null || afterYes === null || afterNo === null
      ? []
      : [
          `not set up yet: ${listed(open)}`,
          `ask the person you work for: "${ask}"`,
          `after a yes, run: ${afterYes}`,
          `after a no, ${afterNo}. Either way, carry on with your task`,
        ]),
  ];
}
