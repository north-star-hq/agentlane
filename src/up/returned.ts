import fs from 'node:fs';
import path from 'node:path';
import type { Clock } from '../clock.ts';
import { adbTools, type AdbFactory, type AdbTools } from '../devices/adb.ts';
import { readScreens } from '../registry/registry.ts';
import { screenOnRow, type LaneScreen } from '../registry/screens.ts';
import { laneDir } from './lane-files.ts';
import { upNamed } from './up-command.ts';

/** How long after a phone came back each call on it looks whether Android has restarted since. */
const WATCH_MS = 10 * 60_000;
const ANSWER_WAIT_MS = 10_000;
const ANSWER_POLL_MS = 500;
/** How long an Android that has restarted by itself gets to start. */
const START_WAIT_MS = 120_000;

/** A phone that came back on its screen: the mark in its memory, which is gone once Android has started again. */
interface Returned {
  device: string;
  mark: string;
  at: number;
  /** When a call first found the mark gone; each call that began before then still hears it. */
  lostAt?: number;
}

export interface ReturnedDeps {
  env: NodeJS.ProcessEnv;
  adb?: AdbFactory | undefined;
  clock: Clock;
}

function fileOf(stateDir: string, rowId: string): string {
  return path.join(laneDir(stateDir, rowId), 'returned.json');
}

function read(file: string): Returned | null {
  try {
    const { device, mark, at, lostAt } = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<Returned>;
    if (typeof device !== 'string' || typeof mark !== 'string' || typeof at !== 'number') return null;
    return { device, mark, at, ...(typeof lostAt === 'number' ? { lostAt } : {}) };
  } catch {
    return null;
  }
}

function write(file: string, returned: Returned): void {
  fs.writeFileSync(file, JSON.stringify(returned), { mode: 0o600 });
}

/** Has the calls on this phone look, for a while, whether it is still as it came back, with `mark` in its memory. */
export function watchReturned(stateDir: string, row: LaneScreen['row'], mark: string, clock: Clock): void {
  if (row.device) write(fileOf(stateDir, row.id), { device: row.device.id, mark, at: clock.now() });
}

/** Ends that: the phone was put away again, or `up` has opened its app anew. */
export function endWatch(stateDir: string, rowId: string): void {
  fs.rmSync(fileOf(stateDir, rowId), { force: true });
}

/** Waits until an Android that restarted by itself has started again, or START_WAIT_MS have passed. */
export async function untilStarted(adb: AdbTools, clock: Clock): Promise<void> {
  const until = clock.now() + START_WAIT_MS;
  while (clock.now() < until) {
    if (await adb.bootCompleted().catch(() => false)) return;
    await clock.sleep(ANSWER_POLL_MS);
  }
}

/** The mark in the phone's memory; null when it hasn't answered by `until`. */
export async function markOn(adb: AdbTools, clock: Clock, until = clock.now() + ANSWER_WAIT_MS): Promise<string | null> {
  for (;;) {
    try {
      return await adb.marked();
    } catch {
      if (clock.now() >= until) return null;
      await clock.sleep(ANSWER_POLL_MS);
    }
  }
}

/**
 * What the answer of a call on `before` that `began` then adds when Android restarted by itself after the phone came back on
 * its screen, which an emulator does now and then once it has loaded a snapshot, seconds or minutes later. Null while it is
 * as it came back, and for a call that began once another had found it out.
 */
export async function lostSince(
  deps: ReturnedDeps,
  stateDir: string,
  before: LaneScreen,
  laneId: string,
  began: number,
): Promise<string | null> {
  const file = fileOf(stateDir, before.row.id);
  const returned = read(file);
  if (!returned) return null;
  const ends = returned.at + WATCH_MS;
  if (deps.clock.now() >= ends) {
    endWatch(stateDir, before.row.id);
    return null;
  }
  if (returned.lostAt !== undefined && returned.lostAt < began) return null;
  const screen = screenOnRow(readScreens(stateDir, laneId), before);
  const { device } = screen?.row ?? {};
  if (!screen || !device?.serial || device.id !== returned.device) return null;
  const { name, row } = screen;
  const patience = Math.min(deps.clock.now() + ANSWER_WAIT_MS, ends);
  const mark = returned.lostAt === undefined ? await markOn(adbTools(deps, device.serial), deps.clock, patience) : '';
  if (mark === returned.mark) return null;
  const up = upNamed(stateDir, { id: laneId, worktree: row.worktree }, name);
  if (mark === null) {
    return `${name} came back on its screen, but doesn't answer adb now, so Android may be restarting and its screen lost. ${up} brings it up again`;
  }
  const now = read(file);
  if (now?.mark === returned.mark && now.lostAt === undefined) write(file, { ...now, lostAt: deps.clock.now() });
  return `${name} came back on its screen, but Android restarted by itself after that, so this call may not have reached the app. The screen it had is lost, and what was done on it by hand, such as a sign-in. ${up} opens the app again, at its start`;
}
