import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Verdict } from './playwright.ts';

export { withoutSecrets } from './secrets.ts';

/** A worktree's code at one moment; each null where git can't say, or didn't in time. */
export interface TreeState {
  commit: string | null;
  /** Whether the tree had uncommitted changes, untracked files included. */
  dirty: boolean | null;
  /** The branch checked out, null when none is; absent from records made before it was kept. */
  branch?: string | null;
}

/** What Playwright reported of its tests as it ended, added up when the command ran it more than once. */
export interface PlaywrightResult {
  status: 'passed' | 'failed' | 'timedout' | 'interrupted';
  passed: number;
  failed: number;
  flaky: number;
  /** Tests marked to be skipped. */
  skipped: number;
  /** Tests that were due and never ran to an end, as when an earlier failure ended the run. */
  notRun: number;
}

/** One command `exec` ran in a lane, or refused to. */
export interface RunRecord {
  version: 1;
  id: string;
  lane: string;
  worktree: string;
  /** The folder the command ran in. */
  cwd: string;
  /** The phone or browser of the lane the command was for, by name; absent when it named none. */
  on?: string;
  /** The command and its arguments, with `[secret]` for each word that isn't known to be plain. */
  command: string[];
  /** The command's own exit code; null when it never started or `exec` was cut short. */
  commandExit: number | null;
  /** The code `exec` exited with. */
  exit: number;
  /** Milliseconds since the epoch. */
  startedAt: number;
  endedAt: number;
  /** What ran the tests: runners by name, such as Playwright, and `a script` for any other; null for a command that runs none. */
  tests: string | null;
  /** Absent when no Playwright ran to its end, or one of several didn't. */
  playwright?: PlaywrightResult;
  verdict: Verdict;
  reason: string;
  before: TreeState;
  after: TreeState;
}

/** How many runs of tests a lane keeps, and how many other commands. */
export const RUNS_KEPT = 50;
const FILE = /^(\d+)-[0-9a-f]+(\.tests)?\.json$/;

export function runsDir(laneDir: string): string {
  return path.join(laneDir, 'runs');
}

export function newRunId(startedAt: number): string {
  return `${String(startedAt)}-${randomBytes(4).toString('hex')}`;
}

function recordFiles(dir: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const at = (name: string) => Number(FILE.exec(name)?.[1]);
  return names.filter(name => FILE.test(name)).sort((a, b) => at(b) - at(a));
}

/** Writes a run's record into the lane's folder, and drops all but the newest RUNS_KEPT of its kind: test runs, or the rest. */
export function writeRun(laneDir: string, record: RunRecord): void {
  const dir = runsDir(laneDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const suffix = record.tests === null ? '.json' : '.tests.json';
  const file = path.join(dir, `${record.id}${suffix}`);
  const temp = `${file}.${String(process.pid)}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
  const alike = recordFiles(dir).filter(name => name.endsWith('.tests.json') === (record.tests !== null));
  for (const old of alike.slice(RUNS_KEPT)) fs.rmSync(path.join(dir, old), { force: true });
}

/** The lane's runs still on record, newest first. */
export function readRuns(laneDir: string): RunRecord[] {
  const dir = runsDir(laneDir);
  return recordFiles(dir).flatMap(name => {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as Partial<RunRecord>;
      return record.version === 1 ? [record as RunRecord] : [];
    } catch {
      return [];
    }
  });
}
