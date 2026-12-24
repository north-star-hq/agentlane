import fs from 'node:fs';
import { hasBrowser } from '../browser/lane-browser.ts';
import { systemClock, type Clock } from '../clock.ts';
import { ON_ENV } from '../hooks/env.ts';
import { CLI } from '../name.ts';
import { ALL_ON_NAME } from '../on-names.ts';
import { aimAt, aimOn, commandIn, oneCall, sameCallOn } from '../printed.ts';
import type { ProcessTable } from '../processes.ts';
import { listed } from '../registry/format.ts';
import { describeOwner, ownerKey, resolveOwner, type Owner } from '../registry/owner.ts';
import type { LanePark } from '../registry/parks.ts';
import { databasePath, stateDir } from '../registry/paths.ts';
import { tcpProbe } from '../registry/ports.ts';
import { NotClaimed, UsageError } from '../registry/refusal.ts';
import { readScreens, Registry } from '../registry/registry.ts';
import { sameScreen, screenOnRow, type LaneScreen } from '../registry/screens.ts';
import { keepTouching, recordCall } from '../registry/touch.ts';
import type { ClaimedBrowser, Lane, LaneStatus } from '../registry/types.ts';
import { resolveFolder } from '../registry-cli.ts';
import { insideBringUp } from '../up/exec-up.ts';
import { laneDir, readUpRecord } from '../up/lane-files.ts';
import { canPutAway, idlePhoneLines, usePhone } from '../up/phone-use.ts';
import { lostSince, type ReturnedDeps } from '../up/returned.ts';
import { upForRow } from '../up/up-command.ts';
import { cameWithout, enterFor, enterScreen, type Entering } from '../up/enter.ts';
import { goneApp } from '../up/standing.ts';
import type { LaneWaker, WakeCall } from '../up/wake.ts';
import { addBrowserCommand, addCommand, isAppFor } from './add-command.ts';
import {
  chooseScreens,
  isPhone,
  needsNames,
  unchosen,
  UNTOUCHED,
  type CallInWords,
  type Choice,
  type ScreenKind,
} from './choose.ts';

export interface Caller {
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** The folder whose lane to use; the caller's git worktree when absent. */
  worktree?: string | undefined;
  processes: ProcessTable;
  clock?: Clock;
  selfPid?: number;
  /** A resolved owner, for a long-lived caller such as the MCP server. */
  owner?: Owner;
  /** What the call can act on: a phone (the default), a browser, or either. One that was put away counts. */
  need?: ScreenKind;
  /** What `--on` gave: names, `all`, or nothing for the only one that fits. */
  on?: readonly string[];
  /** The call only reads, so it can be for `all`. One that acts needs its names spelled out. */
  takesAll?: boolean;
  /** How a refusal names the call and says to make it again. */
  words?: CallInWords;
  /** The call is a use of the lane: it is recorded as the lane's last call before the lane's park is read. */
  counts?: boolean;
}

/** The caller's lane, with everything it has. */
export interface LaneOfCaller {
  /** The lane's own row, which has its folder, services and data. */
  lane: Lane;
  stateDir: string;
  owner: Owner;
  /** How the lane itself is parked; null while it is awake. */
  park: LanePark | null;
  /** Every phone and browser of the lane, those that were put away included. */
  screens: LaneScreen[];
  /** Whether what an `up` of the lane runs makes the call, such as a hook. */
  inside: boolean;
  /** The name of the phone or browser whose hook makes the call; null for a call from anywhere else. */
  hookOf: string | null;
}

export interface CallerLane extends LaneOfCaller {
  /** The phone or browser the call is for. Its driver, recordings and browser session go by its `row`. */
  screen: LaneScreen;
  /** Whether the call is for the one called that, and not for whichever phone or browser the lane has. */
  named: boolean;
}

function claimCommand(worktree: string): string {
  return `${commandIn(worktree)} claim --boot   (it claims a simulator for this session), then call again`;
}

/** What a lane in `status` has, those a parked lane gets back included. */
function holds(lane: LaneStatus, need: ScreenKind): boolean {
  const others = lane.phonesAndBrowsers ?? [];
  const back = lane.park?.restarts;
  const device = lane.device !== null || (back?.device ?? null) !== null || others.some(s => s.platform !== 'web');
  const browser = lane.browser !== null || (back?.browser ?? null) !== null || others.some(s => s.platform === 'web');
  return need === 'device' ? device : need === 'browser' ? browser : device || browser;
}

/**
 * The caller's own lane: the one its session holds for its folder, or, when the session holds exactly one lane with what
 * the call needs, that one. The phone or browser always comes from the lane, never from an id the caller gives.
 */
export function laneOfCaller(caller: Caller): LaneOfCaller {
  const owner = caller.owner ?? resolveOwner(caller.env, caller.processes, caller.selfPid);
  const folder = resolveFolder(caller.worktree ?? caller.cwd);
  const dir = stateDir(caller.env);
  if (!fs.existsSync(databasePath(dir))) {
    throw new NotClaimed(`${describeOwner(owner)} holds no lane (there is no registry yet)`, claimCommand(folder.worktree));
  }
  const registry = Registry.open({
    dir,
    processes: caller.processes,
    ports: tcpProbe,
    devices: {},
    ...(caller.clock ? { clock: caller.clock } : {}),
  });
  try {
    let lane = registry.takeBack(owner, folder.worktree);
    if (!lane && caller.worktree === undefined) {
      const key = ownerKey(owner);
      const own = registry.status().lanes.filter(c => c.ownerKey === key && holds(c, caller.need ?? 'device'));
      const only = own.length === 1 ? own[0] : undefined;
      if (only) lane = registry.find(owner, only.worktree);
      else if (own.length > 1) {
        throw new NotClaimed(
          `${describeOwner(owner)} holds no lane in ${folder.worktree}, and ${String(own.length)} lanes elsewhere (${own.map(c => c.worktree).join(', ')})`,
          `pass the folder whose simulator you mean (--worktree <dir>), or ${claimCommand(folder.worktree)}`,
        );
      }
    }
    if (!lane) throw new NotClaimed(`${describeOwner(owner)} holds no lane in ${folder.worktree}`, claimCommand(folder.worktree));
    aimAt(lane.worktree);
    if (caller.counts) recordCall(dir, { id: lane.id, token: lane.token }, (caller.clock ?? systemClock).now());
    const inside = insideBringUp(caller, { state: dir, owner: lane.owner, worktree: lane.worktree });
    return {
      lane,
      stateDir: dir,
      owner,
      park: registry.parkOf(lane.id),
      screens: registry.screens(lane.id),
      inside,
      hookOf: inside ? (caller.env[ON_ENV] ?? null) : null,
    };
  } finally {
    registry.close();
  }
}

/** The command that gives a lane what a call needs, when it has nothing of that kind. */
function addFitting({ lane, stateDir }: LaneOfCaller, need: ScreenKind): string {
  if (need === 'browser') return addBrowserCommand(stateDir, lane);
  if (need === 'device') return addCommand(stateDir, lane, null);
  const last = readUpRecord(laneDir(stateDir, lane.id))?.released?.at(-1);
  return last === undefined ? `${CLI} up` : addCommand(stateDir, lane, last);
}

const LACKS: Record<ScreenKind, string> = {
  browser: 'no browser',
  device: 'ports but no simulator',
  either: 'ports but no simulator and no browser',
};

function noneFits(found: LaneOfCaller, need: ScreenKind): NotClaimed {
  const { id, worktree } = found.lane;
  return new NotClaimed(`lane ${id} in ${worktree} holds ${LACKS[need]}`, addFitting(found, need));
}

const ANY_CALL: CallInWords = { what: 'the call', again: names => `name one with --on: ${names.join(', ')}` };

/** How a command says to make it again. */
export function commandInWords(command: string, args: readonly string[]): CallInWords {
  return { what: command, again: names => sameCallOn(command, args, names) };
}

function refusal(found: LaneOfCaller, caller: Caller, choice: Exclude<Choice, { kind: 'chosen' }>): Error {
  const { need = 'device', words = ANY_CALL, takesAll = false } = caller;
  if (choice.kind === 'none') return noneFits(found, need);
  const { lane, stateDir, screens } = found;
  return unchosen(
    choice,
    { id: lane.id, screens, need, takesAll },
    words,
    name => (name === null ? addFitting(found, need) : addCommand(stateDir, lane, name)),
    name => isAppFor(stateDir, lane, need, name),
  );
}

/**
 * Every phone and browser of the lane the call is for: those it named, or the only one that fits, or in a hook the one the
 * hook runs for. Refuses any other call.
 */
export function screensFor(found: LaneOfCaller, caller: Caller): [LaneScreen, ...LaneScreen[]] {
  const screens = chosenFor(found, caller);
  const lost = caller.on?.includes(ALL_ON_NAME) ? undefined : screens.find(({ state }) => state === 'lost');
  if (lost) throw cameWithout(found.stateDir, found.lane, lost);
  return screens;
}

/** The same, with those that the lane came back without, which `enterCallerLane` refuses one by one. */
function chosenFor(found: LaneOfCaller, caller: Caller): [LaneScreen, ...LaneScreen[]] {
  if (!caller.takesAll && caller.on?.includes(ALL_ON_NAME)) throw allRefused(found, caller);
  const choice = chooseScreens(found.screens, { on: caller.on ?? [], need: caller.need ?? 'device' });
  if (choice.kind === 'chosen') return choice.screens;
  const ofHook = choice.kind === 'unnamed' ? choice.fit.find(screen => screen.name === found.hookOf) : undefined;
  if (ofHook) return [ofHook];
  throw refusal(found, caller, choice);
}

function allRefused({ screens }: LaneOfCaller, { need = 'device', words: { what, again } = ANY_CALL }: Caller): UsageError {
  const all = chooseScreens(screens, { on: [ALL_ON_NAME], need });
  const names = all.kind === 'chosen' ? all.screens.map(({ name }) => name) : [];
  return new UsageError(
    `${what} takes no '${ALL_ON_NAME}', only names; ${UNTOUCHED}`,
    names.length === 0 ? 'name the phones' : again([names.join(',')]),
  );
}

/** The caller's lane, once for each phone or browser the call is for, in the order named. */
export function resolveCallerLanes(caller: Caller): [CallerLane, ...CallerLane[]] {
  const found = laneOfCaller(caller);
  const [first, ...others] = caller.counts ? chosenFor(found, caller) : screensFor(found, caller);
  const all = { ...found, named: needsNames(found.screens) || (caller.on ?? []).length > 0 };
  return [{ ...all, screen: first }, ...others.map(screen => ({ ...all, screen }))];
}

/** The refusal of a call that can't be for several at once. */
export function severalRefused(called: readonly CallerLane[], { what, again }: CallInWords = ANY_CALL): UsageError {
  const names = called.map(({ screen }) => screen.name);
  return new UsageError(`${what} is for one at a time, not ${listed(names)}; ${UNTOUCHED}`, again(names));
}

/** Which of `names` a call failed on, and which it went through on. */
export function severalFailed(what: string, failed: readonly string[], names: readonly string[]): string {
  const passed = names.filter(name => !failed.includes(name));
  return `${what} failed on ${listed(failed)}${passed.length > 0 ? `, and went through on ${listed(passed)}` : ''}`;
}

/** Aims what the call prints from here on at its phone or browser, by `name`, which only a lane whose calls need one has. */
export function aimAtScreen(
  { stateDir, screens, screen }: Pick<CallerLane, 'stateDir' | 'screens' | 'screen'>,
  name = needsNames(screens) ? screen.name : null,
): void {
  const part = isPhone(screen) ? 'phone' : 'browser';
  aimOn(name, plain => upForRow(stateDir, screen.row, part, plain));
}

/**
 * The caller's lane and the one phone or browser its call is for, which what the call prints from here on is aimed at. A
 * call that names several is refused.
 */
export function resolveCallerLane(caller: Caller): CallerLane {
  const called = resolveCallerLanes(caller);
  if (called.length > 1) throw severalRefused(called, caller.words);
  aimAtScreen(called[0]);
  return called[0];
}

/** The row of the browser a call is for, once it is entered; null when the call is for a phone. */
export function browserRow({ stateDir, lane, screen }: CallerLane): (Lane & { browser: ClaimedBrowser }) | null {
  const { row, name } = screen;
  if (isPhone(screen)) return null;
  if (hasBrowser(row)) return row;
  throw new NotClaimed(`lane ${lane.id} came back without ${name}`, addCommand(stateDir, lane, name));
}

/** A call on phones and browsers, as they are once it is noted, and when that was. */
export interface AtWork<T> {
  called: T;
  began: number;
  done: () => void;
}

/**
 * Notes that a call, `what` in words, is at work on the phones it is for, until `done`, so that none is put away under it;
 * the calls it returns are aimed at those phones, and at their lane, as they are once that is noted.
 */
export function atWork<T extends readonly CallerLane[]>(called: T, what: string): AtWork<T> {
  const began = systemClock.now();
  const phones = called.filter(({ screen }) => canPutAway(screen));
  const [first] = phones;
  if (!first) return { called, began, done: () => undefined };
  const ends = phones.map(({ stateDir, screen }) => usePhone(stateDir, screen.row.id, what));
  const done = () => {
    for (const end of ends) end();
  };
  try {
    const now = readScreens(first.stateDir, first.lane.id);
    const own = now.find(screen => screen.own)?.row;
    const asNow = (one: CallerLane) => ({
      ...one,
      lane: own ?? one.lane,
      screen: screenOnRow(now, one.screen) ?? one.screen,
    });
    return { called: called.map(asNow) as unknown as T, began, done };
  } catch (error) {
    done();
    throw error;
  }
}

/**
 * What the answer of a call on `called` that `began` then adds: of a phone it was for, that Android restarted after it came
 * back, and of the lane's other phones, that nobody calls on one.
 */
export async function notesAfter(
  called: readonly [CallerLane, ...CallerLane[]],
  began: number,
  deps: Omit<ReturnedDeps, 'clock'> & { processes: ProcessTable },
): Promise<string[]> {
  const [{ stateDir, lane, screens }] = called;
  const phones = called.filter(({ screen }) => canPutAway(screen));
  const lost = await Promise.all(
    phones.map(({ screen }) => lostSince({ ...deps, clock: systemClock }, stateDir, screen, lane.id, began).catch(() => null)),
  );
  return [...lost.filter(line => line !== null), ...idlePhoneLines({ stateDir, processes: deps.processes }, lane.id, screens)];
}

export interface Waking {
  processes: ProcessTable;
  /** Brings back what is parked; without it, a call on something parked is refused. */
  wake?: LaneWaker | undefined;
  log: (line: string) => void;
  /** Gets what the caller has to be told of a lane that came back without something; `log` when absent. */
  say?: (line: string) => void;
  /** Whether the call looks or drives by hand, and so takes a phone or browser whose last `up` failed as it is. */
  asItIs?: boolean;
}

/** The lane once it is up for a call, which names all that it is for. */
interface Woken {
  lane: Lane;
  call: WakeCall;
}

const enteringOf = ({ stateDir, inside }: LaneOfCaller, { processes, wake, log, say = log }: Waking): Entering => ({
  entry: { stateDir, processes, inside },
  wake,
  log,
  say,
});

/** Brings the lane back when it is parked, since every phone and browser uses its servers, once for all the call is for. */
async function wakeFor(called: readonly [CallerLane, ...CallerLane[]], waking: Waking): Promise<Woken> {
  const [found] = called;
  const { asItIs = false } = waking;
  const call = { names: called.map(({ screen }) => screen.name), inside: found.inside, asItIs, failed: new Map() };
  return { lane: await enterFor(enteringOf(found, waking), found, call), call };
}

/** Has the phone or browser of one call ready in a lane that is up, and what the call prints aimed at it as `aim` says. */
async function enterOne(
  called: CallerLane,
  { lane, call }: Woken,
  waking: Waking,
  aim: (entered: CallerLane) => void,
): Promise<CallerLane> {
  const running = (screen: LaneScreen, row: Lane): CallerLane => {
    const back = isPhone(screen) ? (row.device?.platform ?? screen.platform) : screen.platform;
    const other = back !== screen.platform;
    if (other && called.named) throw noLongerHas(called);
    const now = { ...screen, ...(other ? { name: back, platform: back } : {}), row, state: 'running', park: null } as const;
    const entered = { ...called, lane: screen.own ? row : lane, park: null, screen: now };
    aim(entered);
    return entered;
  };
  const { screen, park, stateDir } = called;
  const isFound = screen.own && !screen.park?.phone && !needsNames(called.screens);
  if (isFound && !call.failed?.has(screen.name)) return running(screen, lane);
  const entering = enteringOf(called, waking);
  const screens = park ? readScreens(stateDir, lane.id) : called.screens.map(s => (sameScreen(s, screen) ? screen : s));
  const now = await enterScreen(entering, { lane, screens }, screen, { ...call, names: [screen.name] });
  const gone = called.inside ? null : goneApp(stateDir, now);
  if (gone && (needsNames(called.screens) || screen.park?.phone)) {
    entering.say(`${now.name} is up, but ${gone.problem}, so this call takes it as it is\nto fix: ${gone.fix}`);
  }
  return running(now, now.row);
}

/**
 * Brings back what a call needs, once `resolveCallerLane` has recorded the call: the lane itself when it is parked, then the
 * phone or browser, as `enterScreen` does. The others stay as they are. What the call prints is aimed at it as `aim` says.
 */
export async function enterCallerLane(
  called: CallerLane,
  waking: Waking,
  aim: (entered: CallerLane) => void = aimAtScreen,
): Promise<CallerLane> {
  return enterOne(called, await wakeFor([called], waking), waking, aim);
}

/**
 * Makes a call on several phones and browsers at the same time, and gives what each came to, in the order named. A parked
 * lane is brought back first, once for all; with `waking` null, nothing is. What goes wrong with one is `failed`'s to
 * answer, and the others go on.
 */
export async function onEach<T>(
  called: readonly [CallerLane, ...CallerLane[]],
  waking: Waking | null,
  work: (one: CallerLane) => Promise<T>,
  failed: (error: unknown) => T,
): Promise<T[]> {
  const woken = waking && (await wakeFor(called, waking));
  const byName = (one: CallerLane) => {
    aimAtScreen(one, one.screen.name);
  };
  return Promise.all(
    called.map(one =>
      oneCall(async () => {
        byName(one);
        try {
          return await work(woken ? await enterOne(one, woken, waking, byName) : one);
        } catch (error) {
          return failed(error);
        }
      }),
    ),
  );
}

/** Why a call that goes on for a while can't: the lane no longer has the phone or browser it began on. Null while it has. */
function goneMeanwhile({ stateDir, lane, screen }: CallerLane, processes: ProcessTable, doing: string): NotClaimed | null {
  const registry = Registry.open({ dir: stateDir, processes, ports: tcpProbe, devices: {} });
  try {
    if (registry.rowOf(lane) === null) {
      return new NotClaimed(`lane ${lane.id} has ended while ${doing}`, `${commandIn(lane.worktree)} up`);
    }
    const now = registry.screens(lane.id).find(s => sameScreen(s, screen));
    if (now?.state === 'running') return null;
    return new NotClaimed(
      `${screen.name} of lane ${lane.id} was ${now ? 'put away' : 'given back'} while ${doing}`,
      addCommand(stateDir, lane, screen.name),
    );
  } finally {
    registry.close();
  }
}

/**
 * Runs `work`, which waits on the phone or browser of `called` for as long as `doing` says, counting as a use of the lane
 * all the while. `work` gets a check that throws once the lane no longer has that phone or browser.
 */
export async function whileWaiting<T>(
  called: CallerLane,
  processes: ProcessTable,
  doing: string,
  work: (still: () => void) => Promise<T>,
): Promise<T> {
  const { stateDir, lane } = called;
  const stopTouching = keepTouching({ dir: stateDir, processes }, { id: lane.id, token: lane.token }, 'look');
  try {
    return await work(() => {
      const gone = goneMeanwhile(called, processes, doing);
      if (gone) throw gone;
    });
  } finally {
    stopTouching();
  }
}

function noLongerHas({ stateDir, lane, screen }: CallerLane): NotClaimed {
  return new NotClaimed(`lane ${lane.id} no longer has ${screen.name}`, addCommand(stateDir, lane, screen.name));
}
