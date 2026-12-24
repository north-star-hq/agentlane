import type { Clock } from '../clock.ts';
import { systemClock } from '../clock.ts';
import { DriverError, messageOf } from '../driver/errors.ts';
import { CLI, TOOL } from '../name.ts';
import { aimOn, oneCall } from '../printed.ts';
import type { ProcessIdentity, ProcessTable } from '../processes.ts';
import { formatAge, formatTime } from '../registry/format.ts';
import type { LanePark, ParkRef } from '../registry/parks.ts';
import { describeRestarts, parkRef } from '../registry/parks.ts';
import { tcpProbe } from '../registry/ports.ts';
import { NotClaimed, Refusal } from '../registry/refusal.ts';
import { Registry } from '../registry/registry.ts';
import { describeRow, notedTie } from '../registry/screens.ts';
import type { Lane } from '../registry/types.ts';
import { GoneApp } from './aim.ts';
import { attemptId, deadHolder } from './park.ts';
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
}

export interface WakeHandle {
  ref: ParkRef;
  /** What it brings back, in words: the lane, or a phone or browser beside its own. */
  what: string;
  attempt: string;
  park: LanePark;
}

/**
 * Brings a parked lane back: its device, its services, its app and its browser, as `park` says it had them. It says what
 * the config no longer lets it bring back, and wakes the lane with the rest. `asked` names the phones and browsers the call
 * is for: no other is waited for, and none of the others keeps the lane from waking. With the park of a phone that was put
 * away by itself, it brings that phone back alone, and says what it lost.
 */
export type LaneWaker = (lane: Lane, park: LanePark, say: (line: string) => void, asked?: readonly string[]) => Promise<void>;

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
 * of either alone.
 */
export async function takeLane(entry: LaneEntry, ref: ParkRef): Promise<WakeHandle | null> {
  const clock = entry.clock ?? systemClock;
  const started = clock.now();
  const registry = openRegistry(entry);
  try {
    for (;;) {
      const seen = registry.parkAt(ref);
      if (!seen) return null;
      const attempt = attemptId();
      const start = registry.beginWake(ref, attempt, deadHolder(seen, entry.processes));
      if (start.kind === 'awake') return null;
      const what = inWords(registry, ref, start.park);
      if (start.kind === 'taken') return { ref, what, attempt, park: start.park };
      const waited = clock.now() - started;
      if (waited >= (entry.waitMs ?? LANE_WAIT_MS)) throw stillBusy(what, start.worktree, start.park, waited);
      await clock.sleep(entry.pollMs ?? 250);
    }
  } finally {
    registry.close();
  }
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

/** Ends a wake: the lane is awake when `failure` is null, and parked again with the failure otherwise. */
export function settleWake(entry: LaneEntry, handle: WakeHandle, failure: unknown): void {
  const registry = openRegistry(entry);
  try {
    if (failure === null) registry.finishWake(handle.ref, handle.attempt);
    else registry.giveUp(handle.ref, handle.attempt, [`the last call could not bring it back: ${messageOf(failure)}`]);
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
 * caller has to be told of a lane that came back without something, and `log` the progress. `asked` names the phones
 * and browsers the call is for, where it is for some.
 */
export async function enterLane(
  entry: LaneEntry,
  lane: Lane,
  park: LanePark | null,
  wake: LaneWaker | undefined,
  log: (line: string) => void = () => undefined,
  say: (line: string) => void = log,
  asked?: readonly string[],
): Promise<Lane> {
  if (!park) return lane;
  const alone = park.phone && phoneCalled(entry.stateDir, lane.id, park);
  const up = alone ? () => upNamed(entry.stateDir, laneOf(entry.stateDir, lane), alone) : upForParked(entry.stateDir, lane);
  if (!wake && park.phone) {
    throw new NotClaimed("the phone this call is for was put away, and this call can't bring it back", up());
  }
  if (!wake) {
    throw new NotClaimed(
      `lane ${lane.id} is parked: it went unused, so its device went back to the pool and its services stopped, and this call can't bring them back`,
      `${up()}   (it brings back ${describeRestarts(park.restarts)})`,
    );
  }
  const handle = await takeLane(entry, parkRef(lane, park));
  if (handle) {
    const since =
      handle.park.parkedAt === null ? '' : ` ${formatAge((entry.clock ?? systemClock).now() - handle.park.parkedAt)} ago`;
    log(
      park.phone
        ? `${handle.what} was put away${since}; bringing it back`
        : `${handle.what} was parked${since}; bringing back ${describeRestarts(handle.park.restarts)}`,
    );
    let failure: unknown = null;
    try {
      const bringBack = () =>
        oneCall(() => {
          aimOn(null, plain => upForRow(entry.stateDir, lane, 'phone', plain));
          return wake(lane, handle.park, say, asked);
        });
      await (park.phone || notedTie(entry.stateDir, lane.id) ? bringBack() : oneAtATime(bringBack));
    } catch (error) {
      failure = error;
    }
    settleWake(entry, handle, failure);
    if (failure instanceof GoneApp) {
      throw new DriverError(`could not bring ${handle.what} back: ${failure.problem}`, failure.fix);
    }
    if (failure !== null) {
      throw new DriverError(
        `could not bring ${handle.what} back: ${messageOf(failure)}`,
        `fix that and call again: ${park.phone ? 'it stays put away, and the next call on it' : `${notedTie(entry.stateDir, lane.id)?.name ?? 'the lane'} stays parked, and its next call`} tries again (${up()} shows each step)`,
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
