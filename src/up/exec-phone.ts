import { isPhone } from '../driver/choose.ts';
import { parkRef } from '../registry/parks.ts';
import { readScreens } from '../registry/registry.ts';
import { screenOnRow, type LaneScreen } from '../registry/screens.ts';
import type { Lane } from '../registry/types.ts';
import type { EnvDeps } from './deps.ts';
import { onceEach } from './app-data.ts';
import { comeBack } from './coming-back.ts';
import { enterScreen } from './enter.ts';
import { canPutAway, dropEndedUses, onlyPhone, usePhone } from './phone-use.ts';
import { lostSince } from './returned.ts';
import { laneAt } from './standing.ts';
import { untilSettled, type WakeCall } from './wake.ts';
import { upWaker } from './waker.ts';

/** What a command under `exec` finds of its lane, and what follows it once it has ended. */
export interface Taken {
  lane: Lane;
  screens: readonly LaneScreen[];
  /** The phone or browser it named, as it is then; null for a command that named none. */
  screen: LaneScreen | null;
  done: () => Promise<void>;
}

/**
 * Has the lane ready for a command: the phone or browser it `named`, as `enterScreen` has it, or without a name the only one
 * the lane has. `call` is the call of the whole `exec`. The command counts as at work on the phone it gets until `done`: that
 * one, or the lane's only phone. A command that names none of several gets none: the lane's own `adb` and Maestro note each
 * phone they run on.
 */
export async function takePhone(
  deps: EnvDeps,
  state: string,
  { lane, screens }: Pick<Taken, 'lane' | 'screens'>,
  named: LaneScreen | null,
  { what, log, call, heard }: { what: string; log: (line: string) => void; call: WakeCall; heard: Set<string> },
): Promise<Taken> {
  const phone = named && isPhone(named) ? named : onlyPhone(screens);
  const noted = phone !== null && canPutAway(phone) ? phone : null;
  const reached = phone === null ? screens.filter(canPutAway) : [];
  const began = deps.clock.now();
  const ended = noted && usePhone(state, noted.row.id, what);
  const done = async () => {
    ended?.();
    for (const { row } of reached) dropEndedUses(state, row.id, deps.processes);
    const lost = noted && (await lostSince(deps, state, noted, lane.id, began).catch(() => null));
    if (lost !== null) log(lost);
  };
  const entry = { stateDir: state, processes: deps.processes, clock: deps.clock };
  const entering = { entry, wake: upWaker(deps), log, say: onceEach(heard, log) };
  try {
    const now = noted ? readScreens(state, lane.id) : screens;
    const wanted = named ?? (now.length === 1 ? (now[0] ?? null) : null);
    const own = named ? { ...call, names: [named.name] } : call;
    const other = noted && noted !== named ? screenOnRow(now, noted) : undefined;
    const step = other && comeBack(laneAt(entry, { parked: false, screens: now }), own)[now.indexOf(other)]?.step;
    if (other?.park && step === 'wait' && wanted === null) await untilSettled(entry, parkRef(other.row, other.park));
    const screen = wanted && (await enterScreen(entering, { lane, screens: now }, wanted, own));
    const after = named || noted ? readScreens(state, lane.id) : screens;
    return { lane: after.find(s => s.own)?.row ?? lane, screens: after, screen: named && screen, done };
  } catch (error) {
    ended?.();
    throw error;
  }
}
