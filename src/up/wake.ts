import type { Clock } from '../clock.ts';
import { systemClock } from '../clock.ts';
import { DriverError, messageOf } from '../driver/errors.ts';
import { CLI, TOOL } from '../name.ts';
import { aimOn, oneCall } from '../printed.ts';
import type { ProcessIdentity, ProcessTable } from '../processes.ts';
import { formatAge, formatTime } from '../registry/format.ts';
import type { LanePark, ParkRef } from '../registry/parks.ts';
import { describeRestarts, notBrought, parkRef } from '../registry/parks.ts';
import { tcpProbe } from '../registry/ports.ts';
import { NotClaimed, Refusal } from '../registry/refusal.ts';
import { Registry } from '../registry/registry.ts';
import { describeRow, notedTie } from '../registry/screens.ts';
import type { Lane } from '../registry/types.ts';
import { needsNames } from '../driver/choose.ts';
import { GoneApp } from './aim.ts';
import type { CallFor } from './coming-back.ts';
import { attemptId, deadHolder } from './park.ts';
import { dropLeaving, leaveWord, wordOf } from './phone-use.ts';
import { upForParked, upForRow, upNamed } from './up-command.ts';

/** How long a call waits on another call parking or waking its lane. */
export const LANE_WAIT_MS = 30 * 60_000;

export interface LaneEntry {
  stateDir: string;
  processes: ProcessTable;
  clock?: Clock;
  pollMs?: number;
  waitMs?: number;
  /** This process's identity, for a process table that can't read it. */
  self?: ProcessIdentity;
  /** The call is made by what an `up` of the lane runs, such as a hook: that `up` waits for it, so it waits for no return. */
  inside?: boolean;
}

export interface WakeHandle {
  ref: ParkRef;
  /** What it brings back, in words: the lane, or a phone or browser beside its own. */
  what: string;
  attempt: string;
  park: LanePark;
  /** What the caller was told of it, which each call that waited for it hears too. */
  said: string[];
}

/** A call as a wake serves it. */
export interface WakeCall extends CallFor {
  /** Gets why each of those the call names that didn't come back with its lane didn't, by its name. */
  failed?: Map<string, unknown>;
  /**
   * Those it names beside another for the same app, each for a person of their own: one that has to take a device with
   * somebody else's data starts with none.
   */
  paired?: readonly string[];
}

/**
 * What a wake ends with when nothing of the lane came back and `failed` of its call says of each that the call names why: the
 * lane stays parked, and the call answers for each.
 */
export class EachFailed extends Error {
  override readonly cause: unknown;

  constructor(cause: unknown) {
    super(messageOf(cause));
    this.name = 'EachFailed';
    this.cause = cause;
  }
}

/** What stopped a wake, in one line. */
export function whyNot(error: unknown): string {
  return error instanceof Refusal ? error.summary : (messageOf(error).split('\n')[0] ?? '');
}

/** The answer of a call for a phone or browser that couldn't be brought `doing`: back, or up again. */
export function notBack(
  stateDir: string,
  lane: Pick<Lane, 'id' | 'worktree'>,
  name: string,
  error: unknown,
  doing: 'back' | 'up again',
): DriverError {
  const what = `could not bring ${name} of lane ${lane.id} ${doing}`;
  return error instanceof GoneApp
    ? new DriverError(`${what}: ${error.problem}`, error.fix)
    : new DriverError(`${what}: ${messageOf(error)}`, `fix that, then run ${upNamed(stateDir, lane, name)}`);
}

/**
 * Brings back what has this park: a lane with its devices, services, apps and browser, one phone or browser beside its own,
 * or a phone that was put away by itself. `comeBack` says what `call` waits for, and what becomes of it without. `say` gets
 * what was lost and what didn't come. `awake` is called once other calls can go on in the lane, though more of it still comes
 * back, or though this call can't go on, which it then ends with. With a park of null the row is up, and what its last `up`
 * failed at is done again for the phone or browser the call names.
 */
export type LaneWaker = (
  row: Lane,
  park: LanePark | null,
  say: (line: string) => void,
  call?: WakeCall,
  awake?: () => void,
) => Promise<void>;

/** Whether another process brings back what has this park, and may wait for this call as it does. */
function waitsForThis(entry: LaneEntry, park: LanePark | null): boolean {
  return entry.inside === true && park?.state === 'waking' && deadHolder(park, entry.processes) === null;
}

function openRegistry(entry: LaneEntry): Registry {
  return Registry.open({
    dir: entry.stateDir,
    processes: entry.processes,
    ports: tcpProbe,
    devices: {},
    ...(entry.clock ? { clock: entry.clock } : {}),
    ...(entry.self ? { self: entry.self } : {}),
  });
}

function stillBusy(what: string, worktree: string, park: LanePark, waitedMs: number): Refusal {
  const woken = park.state === 'waking';
  const pid = park.holder?.pid;
  return new Refusal(
    'lane-busy',
    `${what} is still being ${woken ? 'brought back' : park.phone ? 'put away' : 'parked'} by another call, ${formatAge(waitedMs)} after this one began waiting`,
    [
      {
        who: `a process ${woken ? 'bringing' : park.phone ? 'putting' : 'parking'} ${park.phone ? 'it' : 'the lane'}${woken ? ' back' : park.phone ? ' away' : ''} (pid ${String(pid ?? 'unknown')})`,
        folder: worktree,
        since: formatTime(park.since),
      },
    ],
    [
      `retry the same ${TOOL} command once it finishes`,
      `${CLI} status   (the lane, and the process parking or waking it)`,
      ...(pid === undefined
        ? []
        : [`kill ${String(pid)}   (only if that process is hung; the next call then takes the lane over)`]),
    ],
  );
}

/**
 * For a call on a lane its owner holds, once the call is recorded: waits out a park or wake of the lane another call
 * runs, then takes the lane for waking if it is parked, so no other call wakes it meanwhile. Null when it is awake.
 * `ref` names the lane, or a phone or browser beside its own, which is put away and brought back by itself, or the phone
 * of either alone. `say` then gets what the call that brought it back was told of it, when this one waited.
 * For a call from `inside` an `up` of the lane, what is on its way back counts as awake.
 */
export async function takeLane(
  entry: LaneEntry,
  ref: ParkRef,
  say: (line: string) => void = () => undefined,
): Promise<WakeHandle | null> {
  const registry = openRegistry(entry);
  const wait = patience(entry, registry, ref);
  let broughtBack: LanePark | null = null;
  try {
    for (;;) {
      const seen = registry.parkAt(ref);
      if (waitsForThis(entry, seen)) return null;
      const attempt = attemptId();
      const start = seen && registry.beginWake(ref, attempt, deadHolder(seen, entry.processes));
      if (!start || start.kind === 'awake') {
        if (broughtBack) for (const line of saidOf(entry.stateDir, ref.id, broughtBack)) say(line);
        return null;
      }
      const { park } = start;
      if (start.kind === 'taken') return { ref, what: inWords(registry, ref, park), attempt, park, said: [] };
      if (park.state === 'waking') broughtBack = park;
      await wait(park, start.worktree);
    }
  } finally {
    registry.close();
  }
}

/** Waits while another call puts what `ref` names away, and leaves it away. One on its way back is not waited for. */
export async function untilSettled(entry: LaneEntry, ref: ParkRef): Promise<void> {
  const registry = openRegistry(entry);
  const wait = patience(entry, registry, ref);
  try {
    for (;;) {
      const park = registry.parkAt(ref);
      if (park?.state !== 'parking' || deadHolder(park, entry.processes)) return;
      await wait(park, registry.rowOf(ref)?.worktree ?? entry.stateDir);
    }
  } finally {
    registry.close();
  }
}

/** Waits a moment on the call at work on `ref`, and refuses once that has taken too long. */
function patience(entry: LaneEntry, registry: Registry, ref: ParkRef): (park: LanePark, worktree: string) => Promise<void> {
  const clock = entry.clock ?? systemClock;
  const started = clock.now();
  return async (park, worktree) => {
    const waited = clock.now() - started;
    if (waited >= (entry.waitMs ?? LANE_WAIT_MS)) throw stillBusy(inWords(registry, ref, park), worktree, park, waited);
    await clock.sleep(entry.pollMs ?? 250);
  };
}

/** What a call hears of what another one, which it waited for, brought back. */
function saidOf(stateDir: string, id: string, park: LanePark): string[] {
  const said = park.attempt === null ? null : wordOf(stateDir, id, park.attempt);
  if (!park.phone) return said ?? [];
  return (
    said ?? [
      `another call brought ${phoneCalled(stateDir, id, park)} back, and what it said of it can't be read, so the phone may not be as it was put away: look at the screen before you go on`,
    ]
  );
}

/** What is brought back, in words: the lane, a phone or browser beside its own, or its own phone alone. */
function inWords(registry: Registry, { id }: ParkRef, park: LanePark): string {
  if (!park.phone) return registry.describeRow(id);
  return describeRow(id, { name: phoneCalled(registry.dir, id, park), lane: notedTie(registry.dir, id)?.lane ?? id });
}

/** The lane that row `id` belongs to, which can be the lane's own. */
export function laneOf(stateDir: string, { id, worktree }: Pick<Lane, 'id' | 'worktree'>): Pick<Lane, 'id' | 'worktree'> {
  return { id: notedTie(stateDir, id)?.lane ?? id, worktree };
}

/** The name `--on` takes for the phone of row `id` that was put away by itself: a lane's own goes by its platform. */
export function phoneCalled(stateDir: string, id: string, { restarts }: LanePark): string {
  return notedTie(stateDir, id)?.name ?? restarts.device?.platform ?? 'android';
}

/**
 * Ends a wake: the lane is awake when `failure` is null, and parked again with the failure otherwise. What was said of it is
 * kept for the calls that waited, but in a lane whose calls need no names only for a phone that was put away by itself.
 */
export function settleWake(entry: LaneEntry, { ref, attempt, said }: WakeHandle, failure: unknown): void {
  const registry = openRegistry(entry);
  try {
    if (failure !== null) {
      registry.giveUp(ref, attempt, [notBrought(messageOf(failure))]);
      return;
    }
    const laneId = notedTie(entry.stateDir, ref.id)?.lane ?? ref.id;
    if (ref.phone === true || (said.length > 0 && needsNames(registry.screens(laneId))))
      leaveWord(entry.stateDir, ref.id, attempt, said);
    if (ref.phone) dropLeaving(entry.stateDir, ref.id);
    registry.finishWake(ref, attempt);
  } finally {
    registry.close();
  }
}

let waking: Promise<unknown> = Promise.resolve();

/** Wakes one lane at a time in this process; the phones and browsers of a lane come back side by side. */
function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const next = waking.then(work, work);
  waking = next.catch(() => undefined);
  return next;
}

/**
 * Makes sure a lane is awake before a call on it runs, the call having been recorded before `park` was read: waits out
 * a park or wake another call runs, and wakes the lane with `wake` if it is parked. Returns the lane as it is then. As
 * `takeLane`, it takes the row of a phone or browser beside the lane's own too, with that row's park. `say` gets what the
 * caller has to be told of a lane that came back without something, and `log` the progress. `call` says who the call is for.
 */
export async function enterLane(
  entry: LaneEntry,
  lane: Lane,
  park: LanePark | null,
  wake: LaneWaker | undefined,
  log: (line: string) => void = () => undefined,
  say: (line: string) => void = log,
  call?: WakeCall,
): Promise<Lane> {
  if (!park || waitsForThis(entry, park)) return lane;
  const alone = park.phone && phoneCalled(entry.stateDir, lane.id, park);
  const up = alone
    ? () => upNamed(entry.stateDir, laneOf(entry.stateDir, lane), alone)
    : upForParked(entry.stateDir, lane, call?.names ?? []);
  if (!wake && park.phone) {
    throw new NotClaimed("the phone this call is for was put away, and this call can't bring it back", up());
  }
  if (!wake) {
    throw new NotClaimed(
      `lane ${lane.id} is parked: it went unused, so its device went back to the pool and its services stopped, and this call can't bring them back`,
      `${up()}   (it brings back ${describeRestarts(park.restarts)})`,
    );
  }
  const handle = await takeLane(entry, parkRef(lane, park), say);
  if (handle) {
    const tell = (line: string) => {
      handle.said.push(line);
      say(line);
    };
    const since =
      handle.park.parkedAt === null ? '' : ` ${formatAge((entry.clock ?? systemClock).now() - handle.park.parkedAt)} ago`;
    log(
      park.phone
        ? `${handle.what} was put away${since}; bringing it back`
        : `${handle.what} was parked${since}; bringing back ${describeRestarts(handle.park.restarts)}`,
    );
    let failure: unknown = null;
    const settled = { awake: false };
    const awake = () => {
      if (!settled.awake) settleWake(entry, handle, null);
      settled.awake = true;
    };
    const beside = notedTie(entry.stateDir, lane.id);
    try {
      const bringBack = () =>
        oneCall(() => {
          aimOn(null, plain => upForRow(entry.stateDir, lane, 'phone', plain));
          return wake(lane, handle.park, tell, call, awake);
        });
      await (park.phone || beside ? bringBack() : oneAtATime(bringBack));
    } catch (error) {
      failure = error;
    }
    if (failure === null) awake();
    else if (!settled.awake) settleWake(entry, handle, failure);
    else if (failure instanceof DriverError) throw failure;
    if (failure instanceof EachFailed) failure = null;
    if (failure instanceof GoneApp) {
      throw new DriverError(`could not bring ${handle.what} back: ${failure.problem}`, failure.fix);
    }
    if (failure !== null) {
      const again = park.phone
        ? 'it stays put away, and the next call on it tries again'
        : 'the lane stays parked, and its next call tries again';
      throw new DriverError(
        `could not bring ${handle.what} back: ${messageOf(failure)}`,
        beside && !park.phone
          ? `fix that, then run ${up()}   (it brings ${beside.name} up again; the rest of the lane is up)`
          : `fix that and call again: ${again} (${up()} shows each step)`,
      );
    }
  }
  const registry = openRegistry(entry);
  try {
    const own = registry.find(lane.owner, lane.worktree);
    const now = own?.id === lane.id || registry.isBeside(lane.id, own?.id) ? registry.rowOf(lane) : null;
    if (!now) throw new NotClaimed(`${registry.describeRow(lane.id)} has ended`, up());
    return now;
  } finally {
    registry.close();
  }
}
