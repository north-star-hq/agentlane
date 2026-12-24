import { isPhone } from '../driver/choose.ts';
import { readScreens } from '../registry/registry.ts';
import { findScreen, sameScreen, type LaneScreen } from '../registry/screens.ts';
import type { Lane } from '../registry/types.ts';
import type { EnvDeps } from './deps.ts';
import { canPutAway, idlePhoneLines, usePhone } from './phone-use.ts';
import { enterLane } from './wake.ts';
import { upWaker } from './waker.ts';

/** The phone a command under `exec` gets: the one `asked` for by name or platform, the lane's only one, or its own. */
function phoneFor(screens: readonly LaneScreen[], asked: string | undefined): LaneScreen | null {
  const phones = screens.filter(isPhone);
  if (asked !== undefined) {
    const found = findScreen(phones, asked);
    return found.kind === 'found' ? found.screen : null;
  }
  return phones.length === 1 ? (phones[0] ?? null) : (phones.find(s => s.own && s.state === 'running') ?? null);
}

/**
 * Notes that a command is at work on the phone it gets, until `done`, and brings that phone back when it was put away by
 * itself. Returns the lane as it is then, and with `idle` what to say of another phone nobody calls on.
 */
export async function takePhone(
  deps: EnvDeps,
  state: string,
  lane: Lane,
  { asked, what, log }: { asked: string | undefined; what: string; log: (line: string) => void },
): Promise<{ lane: Lane; done: () => void; idle: () => string[] }> {
  const screens = readScreens(state, lane.id);
  const phone = phoneFor(screens, asked);
  const taken = phone && canPutAway(phone) ? phone : null;
  const done = taken ? usePhone(state, taken.row.id, what) : () => undefined;
  try {
    const now = taken && readScreens(state, lane.id).find(s => sameScreen(s, taken));
    let row = lane;
    if (now?.park?.phone) {
      const entry = { stateDir: state, processes: deps.processes, clock: deps.clock };
      const back = await enterLane(entry, now.row, now.park, upWaker(deps), log);
      if (now.own) row = back;
    }
    return { lane: row, done, idle: () => idlePhoneLines({ stateDir: state, processes: deps.processes }, lane.id, screens) };
  } catch (error) {
    done();
    throw error;
  }
}
