import type { ProjectPlatform } from '../project/config.ts';
import { WEB_PLATFORM } from '../project/schema.ts';

/** What a phone or browser of a lane is at as a call finds it. */
export type At =
  /** Up: its last `up` or wake went through. */
  | 'run'
  /** It holds its device, but its last boot, install, launch or sign-in failed. */
  | 'failed'
  /** It went away with the whole lane, and nothing has tried to bring it back since. */
  | 'parked'
  /** It was put away by itself. */
  | 'away'
  /** Another call puts it away by itself now. */
  | 'leaving'
  /** Another call brings it up or back now. */
  | 'coming'
  /** The lane came back without it. */
  | 'roomless'
  /** Its app is no longer in its config. */
  | 'no app'
  /** It was taken with `claim`, and no `up` has run for it. */
  | 'claimed';

/** A phone or browser of a lane, as far as it matters to what comes back. */
export interface Standing {
  name: string;
  platform: ProjectPlatform;
  at: At;
  /** Whether the lane's own row holds it, which comes back whenever the lane does. */
  own: boolean;
  /** Whether it has its phone, or its browser is open, now. */
  there: boolean;
}

/** A lane as a call finds it. */
export interface LaneAt {
  /** Whether the lane as a whole is parked, so that it comes back before anything in it is used. */
  parked: boolean;
  /** Whether it has more than one phone or more than one browser, so that its calls need names. */
  several: boolean;
  /** Every phone and browser the lane has not given back, in the lane's order. */
  screens: readonly Standing[];
}

/** Who a call is for. */
export interface CallFor {
  /** The names of the phones and browsers it is for; null when it names none. */
  names: readonly string[] | null;
  /** Whether a call that names none uses a lane's only phone or browser, as a command under `exec` does. */
  takes?: boolean;
  /** Whether an `up` or a wake of the lane runs the call, as in a hook, and so waits for it. */
  inside?: boolean;
  /** Whether it looks or drives by hand, and so takes one whose last `up` failed as it is, to see what stopped that `up`. */
  asItIs?: boolean;
}

export type Step =
  /** The call goes on, and leaves it as it is. */
  | 'go on'
  | 'bring back'
  /** What failed is done again, as `up` does it. */
  | 'bring up again'
  /** Another call is at work on it: once that has ended, this is asked again. */
  | 'wait'
  /** The call is refused, with the `up` that brings it. */
  | 'refuse';

/** What a call does about one phone or browser of the lane. */
export interface Verdict {
  name: string;
  step: Step;
  /**
   * Whether it asks for room before those that aren't waited for, and is waited for while another call is at work on it. The
   * lane's first phone waits in line for room; any other is refused at once when there is none.
   */
  waits: boolean;
  /** What becomes of the call when it doesn't come: it `fails`, only without `room` for it, or it `goes on`. */
  without: 'fails' | 'fails without room' | 'goes on';
  /**
   * What the answer says of it, each with the command that helps: that it didn't come, that its app has left the config, or
   * that the call takes it as its last `up` left it, which failed.
   */
  says: 'if it is missing' | 'its app is gone' | 'its last up failed' | null;
  /** Whether the call may learn its id, its serial or its session. */
  gets: boolean;
}

const isWeb = ({ platform }: Standing) => platform === WEB_PLATFORM;

/** Those a call that names nothing leaves out, when the lane has something else. */
const LEFT_OUT: readonly At[] = ['away', 'leaving', 'coming', 'roomless'];

/**
 * What becomes of the call without this one. It needs all of one it names, or of the only one there is, and room for the
 * lane's first phone and first browser, which a parked lane isn't brought back without.
 */
function withoutIt(screen: Standing, { parked, several, screens }: LaneAt, { names, takes }: CallFor): Verdict['without'] {
  if (names) return names.includes(screen.name) ? 'fails' : 'goes on';
  if (takes && screens.length === 1) return 'fails';
  const isFirst = screens.find(other => isWeb(other) === isWeb(screen)) === screen;
  const isLeftOut = LEFT_OUT.includes(screen.at) || (screen.at === 'no app' && (several || !screen.own));
  if (!parked || !isFirst || isLeftOut) return 'goes on';
  return several ? 'fails without room' : 'fails';
}

function stepFor({ at, there, own }: Standing, needed: boolean, { parked, several }: LaneAt, { asItIs }: CallFor): Step {
  switch (at) {
    case 'run':
      return 'go on';
    case 'failed':
      return needed && !(asItIs && there) ? 'bring up again' : 'go on';
    case 'parked':
      return needed || parked ? 'bring back' : 'go on';
    case 'away':
      return needed ? 'bring back' : 'go on';
    case 'leaving':
      return needed || !several ? 'wait' : 'go on';
    case 'coming':
      return needed ? 'wait' : 'go on';
    case 'roomless':
      return needed ? 'refuse' : 'go on';
    case 'no app':
      return !there && (needed || (parked && own)) ? 'bring back' : 'go on';
    case 'claimed':
      return !there && (needed || parked) ? 'bring back' : 'go on';
  }
}

/**
 * What a call does about each phone and browser of its lane. Every command, tool and wake asks this, and none decides it by
 * itself. A call from `inside` an `up` or a wake waits for nothing and brings nothing back: it takes each as it is.
 */
export function comeBack(lane: LaneAt, call: CallFor): Verdict[] {
  return lane.screens.map((screen): Verdict => {
    const { name, at, there } = screen;
    if (call.inside) return { name, step: 'go on', waits: false, without: 'goes on', says: null, gets: there };
    const without = withoutIt(screen, lane, call);
    const waits = without !== 'goes on';
    const step = stepFor(screen, waits, lane, call);
    const says = () => {
      if (at === 'no app' && (waits || lane.parked)) return 'its app is gone';
      if (at === 'failed' && waits && step === 'go on') return 'its last up failed';
      return step === 'bring back' && !waits ? 'if it is missing' : null;
    };
    const gets = waits ? step !== 'refuse' : there && at !== 'coming' && at !== 'leaving';
    return { name, step, waits, without, says: says(), gets };
  });
}

/** How one that a wake brings back ended: it came, had `no room`, or `failed` once it had its device. */
export type End = 'came' | 'no room' | 'failed';

/**
 * Whether the call can't go on, by how those that its wake brings back ended: none of those it names came, or one it can't do
 * without didn't. A lane with one phone and one browser that is up without that phone has lost it, so a call that names both
 * doesn't go on without the phone.
 */
export function hasFailed(lane: LaneAt, call: CallFor, ended: ReadonlyMap<string, End>): boolean {
  const { names } = call;
  const plan = comeBack(lane, call);
  const lacks = (name: string) => {
    const without = plan.find(verdict => verdict.name === name)?.without;
    const end = ended.get(name);
    return without === 'fails' ? end === 'failed' || end === 'no room' : without !== 'goes on' && end === 'no room';
  };
  if (!names || names.length === 0) return plan.some(({ name }) => lacks(name));
  const phone = lane.several ? undefined : lane.screens.find(screen => !isWeb(screen));
  return names.every(lacks) || (phone !== undefined && names.includes(phone.name) && ended.get(phone.name) === 'no room');
}

/**
 * Whether the lane stays parked with everything, for its next call to bring back, once all that a wake brought back has
 * ended. With several phones or browsers that is when nothing of it came back, its `servers` included, whatever the call was
 * for. With one of each it comes back whole or not at all, as before a lane could have more.
 */
export function staysParked(
  lane: LaneAt,
  call: CallFor,
  { ended, servers }: { ended: ReadonlyMap<string, End>; servers: boolean },
): boolean {
  if (!lane.several && hasFailed(lane, call, ended)) return true;
  const isUp = comeBack(lane, call).some(({ step, gets }) => step === 'go on' && gets);
  return ended.size > 0 && !servers && !isUp && ![...ended.values()].includes('came');
}
