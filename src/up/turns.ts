import fs from 'node:fs';
import path from 'node:path';
import type { Clock } from '../clock.ts';
import { tryLock, unlock } from '../driver/lock.ts';
import { identityOf, type ProcessIdentity, type ProcessTable } from '../processes.ts';
import { stateDir } from '../registry/paths.ts';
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

/** One write at a time to the settings every simulator of the Mac shares, whichever lane's phone or borrowed one it is for. */
export function simulatorSettingsTurn({
  env,
  processes,
  system,
  clock,
}: Omit<TurnDeps, 'me'> & { env: NodeJS.ProcessEnv }): (write: () => Promise<void>) => Promise<void> {
  const file = path.join(stateDir(env), 'simulator-settings.lock');
  return write => inTurn({ processes, system, clock, me: identityOf(processes, process.pid) }, file, write);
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

/** Work that takes a place, such as a phone from the pool, and calls `placed` once it has it, or needn't be waited for. */
export type Placing<T> = (placed: () => void) => Promise<T>;

/**
 * Runs all of `works` side by side, each begun once the one before it has its place or has ended: so the first gets the
 * room when there is room for one, and none waits for another's work or failure.
 */
export async function sideBySide<T>(works: readonly Placing<T>[]): Promise<PromiseSettledResult<T>[]> {
  const running: Promise<T>[] = [];
  for (const work of works) {
    await new Promise<void>(resolve => {
      const next = () => {
        resolve();
      };
      const mine = work(next);
      running.push(mine);
      mine.then(next, next);
    });
  }
  return Promise.allSettled(running);
}

/** One `up`'s part in who runs the setup hook, among the several of one call. */
export interface SetupTurn {
  /** Whether this one runs the hook, once those before it have run it or ended without; throws what the hook failed with. */
  mine: () => Promise<boolean>;
  /** The hook ran, and failed when `failure` is given. */
  ran: (failure?: Error) => void;
  /** This `up` has ended, which passes the hook on when it didn't run it. */
  over: () => void;
}

/** Has the first of `count` `up`s that gets that far, in their order, run the setup hook once for all. */
export function setupTurns(count: number): SetupTurn[] {
  type End = { ran: false } | { ran: true; failure: Error | undefined };
  let before: Promise<End> = Promise.resolve({ ran: false });
  return Array.from({ length: count }, () => {
    const prior = before;
    const { promise, resolve } = Promise.withResolvers<End>();
    before = prior.then(end => (end.ran ? end : promise));
    return {
      mine: async () => {
        const end = await prior;
        if (end.ran && end.failure) throw end.failure;
        return !end.ran;
      },
      ran: failure => {
        resolve({ ran: true, failure });
      },
      over: () => {
        resolve({ ran: false });
      },
    };
  });
}
