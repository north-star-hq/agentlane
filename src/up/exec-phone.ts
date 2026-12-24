import { isPhone } from '../driver/choose.ts';
import { readScreens } from '../registry/registry.ts';
import { findScreen, screenOnRow, type LaneScreen } from '../registry/screens.ts';
import type { Lane } from '../registry/types.ts';
import type { EnvDeps } from './deps.ts';
import { canPutAway, usePhone } from './phone-use.ts';
import { lostSince } from './returned.ts';
import { enterLane } from './wake.ts';
import { upWaker } from './waker.ts';

/** The phone a command under `exec` gets: the one `asked` for by name or platform, the lane's only one, or its own. */
export function phoneOfCommand(screens: readonly LaneScreen[], asked: string | undefined): LaneScreen | null {
  const phones = screens.filter(isPhone);
  if (asked !== undefined) {
    const found = findScreen(phones, asked);
    return found.kind === 'found' ? found.screen : null;
  }
  return phones.length === 1 ? (phones[0] ?? null) : (phones.find(s => s.own) ?? null);
}

/**
 * Notes that a command, `what` in words, is at work on `phone` until `done`, and brings that phone back when it was put away
 * by itself. Returns the lane as it is then.
 */
export async function takePhone(
  deps: EnvDeps,
  state: string,
  lane: Lane,
  phone: LaneScreen | null,
  { what, log }: { what: string; log: (line: string) => void },
): Promise<{ lane: Lane; done: () => Promise<void> }> {
  if (phone === null || !canPutAway(phone)) return { lane, done: () => Promise.resolve() };
  const ended = usePhone(state, phone.row.id, what);
  const done = async () => {
    ended();
    const lost = await lostSince(deps, state, phone, lane.id).catch(() => null);
    if (lost !== null) log(lost);
  };
  try {
    const now = screenOnRow(readScreens(state, lane.id), phone);
    if (!now?.park?.phone) return { lane, done };
    const entry = { stateDir: state, processes: deps.processes, clock: deps.clock };
    const back = await enterLane(entry, now.row, now.park, upWaker(deps), log);
    return { lane: now.own ? back : lane, done };
  } catch (error) {
    ended();
    throw error;
  }
}
