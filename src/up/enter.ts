import { systemClock } from '../clock.ts';
import { addCommand } from '../driver/add-command.ts';
import { UNTOUCHED } from '../driver/choose.ts';
import { DriverError, messageOf } from '../driver/errors.ts';
import { CLI, TOOL } from '../name.ts';
import { aimOn, oneCall } from '../printed.ts';
import { WEB_PLATFORM } from '../project/schema.ts';
import { formatAge, formatTime } from '../registry/format.ts';
import type { LanePark } from '../registry/parks.ts';
import { NotClaimed, Refusal, UsageError } from '../registry/refusal.ts';
import { readScreens } from '../registry/registry.ts';
import { screenOnRow, type LaneScreen } from '../registry/screens.ts';
import type { Lane } from '../registry/types.ts';
import { GoneApp } from './aim.ts';
import { comeBack } from './coming-back.ts';
import { wordOf } from './phone-use.ts';
import { goneApp, laneAt, upAtWork } from './standing.ts';
import { upForRow, upNamed } from './up-command.ts';
import { enterLane, LANE_WAIT_MS, type LaneEntry, type LaneWaker, type WakeCall } from './wake.ts';

/** How a call goes into its lane. */
export interface Entering {
  entry: LaneEntry;
  /** Brings back what is parked; without it, a call on something parked is refused. */
  wake?: LaneWaker | undefined;
  log: (line: string) => void;
  /** Gets what the caller has to be told of what came back or didn't. */
  say: (line: string) => void;
}

/** What a call found of its lane: its own row, how that is parked, and its phones and browsers. */
export interface FoundLane {
  lane: Lane;
  park: LanePark | null;
  screens: readonly LaneScreen[];
}

/** The refusal of a call on a phone that the lane came back without, with the command that brings it. */
export function cameWithout(stateDir: string, lane: Pick<Lane, 'id' | 'worktree'>, screen: LaneScreen): UsageError {
  const { name } = screen;
  const gone = goneApp(stateDir, screen);
  if (gone) return new UsageError(`lane ${lane.id} came back without ${name}, and ${gone.problem}; ${UNTOUCHED}`, gone.fix);
  return new UsageError(
    `lane ${lane.id} came back without ${name}; ${UNTOUCHED}`,
    `${addCommand(stateDir, lane, name)}; or ${CLI} release --on ${name}   (goes on without it)`,
  );
}

/**
 * Has the lane up for `call`, as `enterLane` does. A call that names only what the lane came back without is refused before a
 * parked lane is brought back.
 */
export async function enterFor(entering: Entering, { lane, park, screens }: FoundLane, call: WakeCall): Promise<Lane> {
  const { entry, wake, log, say } = entering;
  if (park && call.names && call.names.length > 0) {
    const plan = comeBack(laneAt(entry, { parked: true, screens }), call);
    const named = screens.filter((screen, at) => call.names?.includes(screen.name) && plan[at]?.step === 'refuse');
    if (named[0] && named.length === call.names.length) throw cameWithout(entry.stateDir, lane, named[0]);
  }
  return enterLane(entry, lane, park, wake, log, say, call);
}

const UP_POLL_MS = 500;

/** Waits while an `up` is at work on `screen`, and says what that `up` said of it. */
async function untilUpEnds(
  { entry, log, say }: Entering,
  lane: Pick<Lane, 'id' | 'worktree'>,
  screen: LaneScreen,
): Promise<void> {
  const clock = entry.clock ?? systemClock;
  const { name, row } = screen;
  const first = upAtWork(entry, screen);
  if (!first) return;
  const started = clock.now();
  log(`${name} is still being brought up by another call (pid ${String(first.pid)}); waiting for it`);
  for (;;) {
    const now = upAtWork(entry, screen);
    if (!now || now.run !== first.run) break;
    const waited = clock.now() - started;
    if (waited >= (entry.waitMs ?? LANE_WAIT_MS)) {
      throw new Refusal(
        'lane-busy',
        `${name} of lane ${lane.id} is still being brought up by another call, ${formatAge(waited)} after this one began waiting`,
        [{ who: `an up of ${name} (pid ${String(now.pid)})`, folder: lane.worktree, since: formatTime(started) }],
        [
          `retry the same ${TOOL} command once it finishes`,
          `kill ${String(now.pid)}   (only if that process is hung; the next call then brings ${name} up again)`,
        ],
      );
    }
    await clock.sleep(entry.pollMs ?? UP_POLL_MS);
  }
  for (const line of first.run === undefined ? [] : (wordOf(entry.stateDir, row.id, first.run) ?? [])) say(line);
}

function notBack(lane: Pick<Lane, 'id' | 'worktree'>, name: string, error: unknown, up: string, doing: string): DriverError {
  return error instanceof GoneApp
    ? new DriverError(`could not bring ${name} of lane ${lane.id} ${doing}: ${error.problem}`, error.fix)
    : new DriverError(`could not bring ${name} of lane ${lane.id} ${doing}: ${messageOf(error)}`, `fix that, then run ${up}`);
}

/** Does again what failed on `screen`, as its `up` does it. */
async function bringUpAgain({ entry, wake, log, say }: Entering, lane: Lane, screen: LaneScreen): Promise<void> {
  if (!wake) return;
  const { name, row, platform } = screen;
  const { stateDir } = entry;
  log(`the last up of ${name} failed; bringing ${name} up again first`);
  try {
    await oneCall(() => {
      aimOn(null, plain => upForRow(stateDir, row, platform === WEB_PLATFORM ? 'browser' : 'phone', plain));
      return wake(row, null, say, { names: [name] });
    });
  } catch (error) {
    throw notBack(lane, name, error, upNamed(stateDir, lane, name), 'up again');
  }
}

/**
 * Has one phone or browser of a lane that is up ready for `call`, as `comeBack` says: brought back or up again, or waited
 * for while another call is at work on it. Returns it as it is then. `screens` is what the lane was found to have.
 */
export async function enterScreen(
  entering: Entering,
  { lane, screens }: Pick<FoundLane, 'lane' | 'screens'>,
  screen: LaneScreen,
  call: WakeCall,
): Promise<LaneScreen> {
  const { entry, wake, log, say } = entering;
  const { stateDir } = entry;
  const { name } = screen;
  const why = call.failed?.get(name);
  if (why !== undefined) throw notBack(lane, name, why, upNamed(stateDir, lane, name), 'back');
  for (let has = screens; ; has = readScreens(stateDir, lane.id)) {
    const now = screenOnRow(has, screen);
    if (!now) throw new NotClaimed(`lane ${lane.id} no longer has ${name}`, addCommand(stateDir, lane, name));
    const step = comeBack(laneAt(entry, { parked: false, screens: has }), call)[has.indexOf(now)]?.step;
    if (step === 'refuse') throw cameWithout(stateDir, lane, now);
    if (step === undefined || step === 'go on') return now;
    if (step === 'bring up again') {
      await bringUpAgain(entering, lane, now);
      return screenOnRow(readScreens(stateDir, lane.id), screen) ?? now;
    }
    if (now.park) await enterLane(entry, now.row, now.park, wake, log, say, call);
    else if (step === 'wait') await untilUpEnds(entering, lane, now);
    else throw cameWithout(stateDir, lane, now);
  }
}
