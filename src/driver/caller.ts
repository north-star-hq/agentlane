import fs from 'node:fs';
import { hasBrowser } from '../browser/lane-browser.ts';
import { systemClock, type Clock } from '../clock.ts';
import { ON_ENV } from '../hooks/env.ts';
import { CLI } from '../name.ts';
import { aimAt, aimOn, commandIn, sameCallOn } from '../printed.ts';
import type { ProcessTable } from '../processes.ts';
import { listed } from '../registry/format.ts';
import { describeOwner, ownerKey, resolveOwner, type Owner } from '../registry/owner.ts';
import type { LanePark } from '../registry/parks.ts';
import { databasePath, stateDir } from '../registry/paths.ts';
import { tcpProbe } from '../registry/ports.ts';
import { NotClaimed, UsageError } from '../registry/refusal.ts';
import { Registry } from '../registry/registry.ts';
import type { LaneScreen } from '../registry/screens.ts';
import { recordCall } from '../registry/touch.ts';
import type { ClaimedBrowser, Lane, LaneStatus } from '../registry/types.ts';
import { resolveFolder } from '../registry-cli.ts';
import { insideBringUp } from '../up/exec-up.ts';
import { laneDir, readUpRecord } from '../up/lane-files.ts';
import { upForRow } from '../up/up-command.ts';
import { enterLane, type LaneWaker } from '../up/wake.ts';
import { addCommand } from './add-command.ts';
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
    const parkOf = (park: LanePark | null) => (inside && park?.state === 'waking' ? null : park);
    return {
      lane,
      stateDir: dir,
      owner,
      park: parkOf(registry.parkOf(lane.id)),
      screens: registry.screens(lane.id).map(screen => ({ ...screen, park: parkOf(screen.park) })),
      hookOf: inside ? (caller.env[ON_ENV] ?? null) : null,
    };
  } finally {
    registry.close();
  }
}

/** The command that gives a lane what a call needs, when it has nothing of that kind. */
function addFitting({ lane, stateDir }: LaneOfCaller, need: ScreenKind): string {
  if (need === 'browser') return `${CLI} up --platform web   (it claims a browser and opens the web app in it)`;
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
  const { need = 'device', words = ANY_CALL } = caller;
  if (choice.kind === 'none') return noneFits(found, need);
  const { lane, stateDir, screens } = found;
  return unchosen(choice, { id: lane.id, screens, need }, words, name =>
    name === null ? addFitting(found, need) : addCommand(stateDir, lane, name),
  );
}

/**
 * Every phone and browser of the lane the call is for: those it named, or the only one that fits, or in a hook the one the
 * hook runs for. Refuses any other call.
 */
export function screensFor(found: LaneOfCaller, caller: Caller): [LaneScreen, ...LaneScreen[]] {
  const choice = chooseScreens(found.screens, { on: caller.on ?? [], need: caller.need ?? 'device' });
  if (choice.kind === 'chosen') return choice.screens;
  const ofHook = choice.kind === 'unnamed' ? choice.fit.find(screen => screen.name === found.hookOf) : undefined;
  if (ofHook) return [ofHook];
  throw refusal(found, caller, choice);
}

/**
 * The caller's lane and the one phone or browser its call is for, which what the call prints from here on is aimed at. A
 * call that names several is refused.
 */
export function resolveCallerLane(caller: Caller): CallerLane {
  const found = laneOfCaller(caller);
  const [screen, ...others] = screensFor(found, caller);
  if (others.length > 0) {
    const names = [screen, ...others].map(({ name }) => name);
    const { what, again } = caller.words ?? ANY_CALL;
    throw new UsageError(`${what} is for one at a time, not ${listed(names)}; ${UNTOUCHED}`, again(names));
  }
  const called = { ...found, screen, named: needsNames(found.screens) || (caller.on ?? []).length > 0 };
  aimAtScreen(called);
  return called;
}

/** Aims what the call prints from here on at its phone or browser. */
function aimAtScreen({ stateDir, screens, screen }: CallerLane): void {
  const part = isPhone(screen) ? 'phone' : 'browser';
  aimOn(needsNames(screens) ? screen.name : null, plain => upForRow(stateDir, screen.row, part, plain));
}

/** The row of the browser a call is for, once it is entered; null when the call is for a phone. */
export function browserRow({ stateDir, lane, screen }: CallerLane): (Lane & { browser: ClaimedBrowser }) | null {
  const { row, name } = screen;
  if (isPhone(screen)) return null;
  if (hasBrowser(row)) return row;
  throw new NotClaimed(`lane ${lane.id} came back without ${name}`, addCommand(stateDir, lane, name));
}

export interface Waking {
  processes: ProcessTable;
  /** Brings back what is parked; without it, a call on something parked is refused. */
  wake?: LaneWaker | undefined;
  log: (line: string) => void;
  /** Gets what the caller has to be told of a lane that came back without something; `log` when absent. */
  say?: (line: string) => void;
}

/**
 * Brings back what a call needs, once `resolveCallerLane` has recorded the call: the lane itself when it is parked,
 * since every phone and browser uses its servers, then the phone or browser when that was put away. The others stay as
 * they are.
 */
export async function enterCallerLane(called: CallerLane, { processes, wake, log, say = log }: Waking): Promise<CallerLane> {
  const { stateDir } = called;
  const { name } = called.screen;
  const enter = (row: Lane, park: LanePark | null) => enterLane({ stateDir, processes }, row, park, wake, log, say, name);
  const lane = await enter(called.lane, called.park);
  const running = (screen: LaneScreen, row: Lane): CallerLane => {
    const back = isPhone(screen) ? (row.device?.platform ?? screen.platform) : screen.platform;
    const other = back !== screen.platform;
    if (other && called.named) throw noLongerHas(called);
    const now = { ...screen, ...(other ? { name: back, platform: back } : {}), row, state: 'running', park: null } as const;
    const entered = { ...called, lane, park: null, screen: now };
    aimAtScreen(entered);
    return entered;
  };
  if (called.screen.own) return running(called.screen, lane);
  const screen = called.park ? asItIsNow(called, processes) : called.screen;
  return running(screen, await enter(screen.row, screen.park));
}

function noLongerHas({ stateDir, lane, screen }: CallerLane): NotClaimed {
  return new NotClaimed(`lane ${lane.id} no longer has ${screen.name}`, addCommand(stateDir, lane, screen.name));
}

function asItIsNow(called: CallerLane, processes: ProcessTable): LaneScreen {
  const registry = Registry.open({ dir: called.stateDir, processes, ports: tcpProbe, devices: {} });
  try {
    const now = registry.screens(called.lane.id).find(s => s.row.id === called.screen.row.id);
    if (!now) throw noLongerHas(called);
    return now;
  } finally {
    registry.close();
  }
}
