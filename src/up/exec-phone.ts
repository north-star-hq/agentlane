import { isPhone } from '../driver/choose.ts';
import { parkRef } from '../registry/parks.ts';
import { readScreens } from '../registry/registry.ts';
import { screenOnRow, type LaneScreen } from '../registry/screens.ts';
import type { Lane } from '../registry/types.ts';
import type { EnvDeps } from './deps.ts';
import { canPutAway, dropEndedUses, onlyPhone, usePhone } from './phone-use.ts';
import { lostSince } from './returned.ts';
import { enterLane, untilSettled } from './wake.ts';
import { upWaker } from './waker.ts';

/** What a command under `exec` finds of its lane, and what follows it once it has ended. */
export interface Taken {
  lane: Lane;
  screens: readonly LaneScreen[];
  done: () => Promise<void>;
}

/**
 * Notes that a command, `what` in words, is at work on the phone it gets until `done`: the one it named, or the lane's only
 * one, which it gets without a name. That phone is brought back when it was put away by itself, but not for a command that
 * named a browser, which then goes without. A command that names none of several gets none: the lane's own `adb` and
 * Maestro note each phone they run on. Returns the lane as it is then.
 */
export async function takePhone(
  deps: EnvDeps,
  state: string,
  lane: Lane,
  screens: readonly LaneScreen[],
  named: LaneScreen | null,
  { what, log }: { what: string; log: (line: string) => void },
): Promise<Taken> {
  const phone = named && isPhone(named) ? named : onlyPhone(screens);
  if (phone === null || !canPutAway(phone)) {
    const reached = phone === null ? screens.filter(canPutAway) : [];
    const tidied = () => {
      for (const { row } of reached) dropEndedUses(state, row.id, deps.processes);
      return Promise.resolve();
    };
    return { lane, screens, done: tidied };
  }
  const began = deps.clock.now();
  const ended = usePhone(state, phone.row.id, what);
  const done = async () => {
    ended();
    const lost = await lostSince(deps, state, phone, lane.id, began).catch(() => null);
    if (lost !== null) log(lost);
  };
  const entry = { stateDir: state, processes: deps.processes, clock: deps.clock };
  try {
    const now = screenOnRow(readScreens(state, lane.id), phone);
    if (now?.park?.phone) {
      if (named && !isPhone(named)) await untilSettled(entry, parkRef(now.row, now.park));
      else await enterLane(entry, now.row, now.park, upWaker(deps), log);
    }
    const after = readScreens(state, lane.id);
    return { lane: after.find(s => s.own)?.row ?? lane, screens: after, done };
  } catch (error) {
    ended();
    throw error;
  }
}
