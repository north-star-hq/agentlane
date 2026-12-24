import fs from 'node:fs';
import path from 'node:path';
import type { Clock } from '../clock.ts';
import { oneCallAtATime, readHolder, tryLock, unlock } from '../driver/lock.ts';
import { identityOf, type ProcessIdentity, type ProcessTable } from '../processes.ts';
import { stateDir } from '../registry/paths.ts';
import type { ServiceSystem } from '../services/system.ts';

const POLL_MS = 250;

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
export function inTurn<T>(deps: TurnDeps, file: string, work: () => Promise<T>, onWait?: OnWait): Promise<T> {
  return oneCallAtATime(file, () => alone(deps, file, work, onWait));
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

/** Work that takes a place, such as a phone from the pool, and calls `placed` once it has it, or needn't be waited for. */
export type Placing<T> = (placed: () => void) => Promise<T>;

/** What one of several works says of its place: that it has it, or that it `waits` in line for it. */
export interface Turn {
  placed: () => void;
  waits: () => void;
}

export interface InTurn<T> {
  work: (turn: Turn) => Promise<T>;
  /** Whether it begins also while one before it waits in line, as what takes no place from that one can. */
  passes: boolean;
}

/**
 * Runs all of `works` side by side, each begun once all before it have their places or have ended, and one that `passes` also
 * while they wait for theirs: so the first gets the room when there is room for one, and none waits for another's work or
 * failure.
 */
export function inOrder<T>(works: readonly InTurn<T>[]): Promise<PromiseSettledResult<T>[]> {
  const places = works.map(() => ({
    placed: Promise.withResolvers<undefined>(),
    looked: Promise.withResolvers<undefined>(),
  }));
  const begin = async ({ work, passes }: InTurn<T>, at: number): Promise<T> => {
    await Promise.all(places.slice(0, at).map(({ placed, looked }) => (passes ? looked : placed).promise));
    const waits = () => {
      places[at]?.looked.resolve(undefined);
    };
    const placed = () => {
      waits();
      places[at]?.placed.resolve(undefined);
    };
    try {
      return await work({ placed, waits });
    } finally {
      placed();
    }
  };
  return Promise.allSettled(works.map(begin));
}

/** The same for works of which none passes another. */
export function sideBySide<T>(works: readonly Placing<T>[]): Promise<PromiseSettledResult<T>[]> {
  return inOrder(works.map(work => ({ work: ({ placed }) => work(placed), passes: false })));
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

/** The same error once more, for another `up` to note on it what that one failed on. */
export function anew<E extends Error>(error: E): E {
  return Object.create(Object.getPrototypeOf(error) as object, Object.getOwnPropertyDescriptors(error)) as E;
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
        if (end.ran && end.failure) throw anew(end.failure);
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
