import fs from 'node:fs';
import path from 'node:path';
import type { Clock } from '../clock.ts';
import { readHolder, tryLock, unlock } from '../driver/lock.ts';
import type { ProcessIdentity, ProcessTable } from '../processes.ts';
import type { ServiceSystem } from '../services/system.ts';

const POLL_MS = 250;

const running = new Map<string, Promise<void>>();

export interface TurnDeps {
  processes: ProcessTable;
  /** Tells a process that was killed from one that runs, also while its parent hasn't collected it. */
  system: Pick<ServiceSystem, 'running'>;
  clock: Clock;
  /** This process, or undefined when it can't be read, which leaves only this process's own calls to take turns. */
  me: ProcessIdentity | undefined;
}

/** Hears, each time it is looked at again, who has the turn and for how long this call has waited; it ends the wait by throwing. */
export type OnWait = (pid: number | undefined, waitedMs: number) => void;

/**
 * Runs `work` while no other call, of this process or another, runs one under the same `file`, which marks whose turn it
 * is. A mark left by a process that died counts for nothing.
 */
export async function inTurn<T>(deps: TurnDeps, file: string, work: () => Promise<T>, onWait?: OnWait): Promise<T> {
  const before = running.get(file) ?? Promise.resolve();
  const mine = before.then(() => alone(deps, file, work, onWait));
  const settled = mine.then(
    () => undefined,
    () => undefined,
  );
  running.set(file, settled);
  try {
    return await mine;
  } finally {
    if (running.get(file) === settled) running.delete(file);
  }
}

async function alone<T>(deps: TurnDeps, file: string, work: () => Promise<T>, onWait?: OnWait): Promise<T> {
  const { processes, system, clock, me } = deps;
  const table: ProcessTable = { ...processes, startTimes: pids => system.running(pids) };
  if (!me) return work();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const started = clock.now();
  for (;;) {
    const attempt = tryLock(file, me, table);
    if (attempt.acquired) break;
    onWait?.(attempt.holder?.pid, clock.now() - started);
    await clock.sleep(POLL_MS);
  }
  try {
    return await work();
  } finally {
    unlock(file, me);
  }
}

function buildsDir(laneDir: string): string {
  return path.join(laneDir, 'building');
}

/** Notes that this process builds an app of the lane, under the name `run`, until the call it returns. */
export function noteBuilding(laneDir: string, me: ProcessIdentity | undefined, run: string): () => void {
  if (!me) return () => undefined;
  const file = path.join(buildsDir(laneDir), run);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(me), { mode: 0o600 });
  return () => {
    fs.rmSync(file, { force: true });
  };
}

/** The process of a build of the lane that is under way; undefined when none is. */
export function buildUnderWay(laneDir: string, { running: alive }: TurnDeps['system']): number | undefined {
  const files = fs.existsSync(buildsDir(laneDir)) ? fs.readdirSync(buildsDir(laneDir)) : [];
  const builders = files.map(name => readHolder(path.join(buildsDir(laneDir), name))).filter(holder => holder !== undefined);
  const starts = builders.length === 0 ? null : alive(builders.map(({ pid }) => pid));
  return builders.find(({ pid, start }) => starts?.get(pid) === start)?.pid;
}

/** Waits until `busy` names no process any more, and tells `onWait` of the one it names each time it looks. */
export async function untilFree(clock: Clock, busy: () => number | undefined, onWait: OnWait): Promise<void> {
  const started = clock.now();
  for (let pid = busy(); pid !== undefined; pid = busy()) {
    onWait(pid, clock.now() - started);
    await clock.sleep(POLL_MS);
  }
}
