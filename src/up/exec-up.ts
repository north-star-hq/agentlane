import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { liveHolder, readHolder, tryLock, unlock } from '../driver/lock.ts';
import { BRINGING_UP_ENV } from '../hooks/env.ts';
import { CLI, CONFIG_FILE, TOOL } from '../name.ts';
import { findProjectConfig } from '../project/config.ts';
import type { ProjectPlatform } from '../project/config.ts';
import { WEB_PLATFORM } from '../project/schema.ts';
import { chainFrom, ownIdentity, type ProcessIdentity } from '../processes.ts';
import { upAgain } from '../printed.ts';
import { formatAge, formatTime } from '../registry/format.ts';
import { describeOwner, ownerKey, ownerPin, type Owner } from '../registry/owner.ts';
import { NotClaimed, Refusal } from '../registry/refusal.ts';
import { readLanePark, readScreens, Registry } from '../registry/registry.ts';
import { findScreen, type LaneScreen } from '../registry/screens.ts';
import type { Lane } from '../registry/types.ts';
import type { EnvDeps } from './deps.ts';
import { recordOf } from './apart.ts';
import { lastUpFailed } from './lane-files.ts';
import { laneAt } from './standing.ts';
import { upForRow } from './up-command.ts';
import { LANE_WAIT_MS } from './wake.ts';

/** Whose lane, in which folder, under which state folder. */
export interface LaneSeat {
  state: string;
  owner: Owner;
  worktree: string;
}

/** How a bring-up ended. */
export interface BringUpEnd {
  /** Null when the lane came up ready; otherwise the code exec exits with, its command unrun. */
  code: number | null;
  /** What up said about how it ended, for the calls that waited on it to repeat. */
  said: string[];
}

/** What `exec` asks of the lane, and how it brings the lane up when the lane falls short. */
export interface Door {
  /** The platform the lane must be up for; undefined when any lane will do. */
  platform: ProjectPlatform | undefined;
  /** The command names a phone or browser of a lane, so with no lane here nothing is brought up. */
  needsLane?: boolean;
  bringUp: (deps: EnvDeps) => Promise<BringUpEnd>;
  /** For a folder with no config: null when `bringUp` can do without one, else what stops it and what to do. */
  cantWorkOut: (deps: EnvDeps) => { found: string; fix: string } | null;
}

/** Exit with `code`, the command unrun; or enter the lane, taking it again from the registry when it `changed`. */
export type DoorResult = { kind: 'exit'; code: number } | { kind: 'enter'; changed: boolean };

/** The last bring-up a seat's turn holder ran, or is running while `end` is null. */
interface Outcome {
  by: ProcessIdentity;
  /** The seat had no lane when it started. */
  fresh: boolean;
  platform: ProjectPlatform | null;
  end: BringUpEnd | null;
}

const TURN_POLL_MS = 250;
const EXIT_FAILED = 1;
const OUTCOME_KEEP_MS = 24 * 60 * 60_000;

const bringing = new Map<string, Promise<unknown>>();

function seatKey(seat: LaneSeat): string {
  return `${ownerKey(seat.owner)}\0${seat.worktree}`;
}

function seatHash(seat: LaneSeat): string {
  return createHash('sha256').update(seatKey(seat)).digest('hex').slice(0, 32);
}

function seatFile(seat: LaneSeat, extension: 'lock' | 'json'): string {
  return path.join(seat.state, 'exec-up', `${seatHash(seat)}.${extension}`);
}

function oneAtATime<T>(key: string, work: () => Promise<T>): Promise<T> {
  const before = bringing.get(key) ?? Promise.resolve();
  const next = before.then(work, work);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  bringing.set(key, settled);
  void settled.then(() => {
    if (bringing.get(key) === settled) bringing.delete(key);
  });
  return next;
}

function readOutcome(seat: LaneSeat): Outcome | null {
  try {
    return JSON.parse(fs.readFileSync(seatFile(seat, 'json'), 'utf8')) as Outcome;
  } catch {
    return null;
  }
}

function writeOutcome(seat: LaneSeat, outcome: Outcome): void {
  const file = seatFile(seat, 'json');
  const temp = `${file}.${String(process.pid)}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(outcome), { mode: 0o600 });
  fs.renameSync(temp, file);
}

function pruneOutcomes(seat: LaneSeat): void {
  const dir = path.dirname(seatFile(seat, 'json'));
  const before = Date.now() - OUTCOME_KEEP_MS;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    try {
      if (fs.statSync(file).mtimeMs < before) fs.rmSync(file, { force: true });
    } catch {
      continue;
    }
  }
}

function laneNow(deps: EnvDeps, seat: LaneSeat): Lane | null {
  const registry = Registry.open({
    dir: seat.state,
    processes: deps.processes,
    ports: deps.ports,
    devices: deps.devices,
    clock: deps.clock,
  });
  try {
    return registry.takeBack(seat.owner, seat.worktree);
  } finally {
    registry.close();
  }
}

/**
 * Whether the lane will do for a command that asks for `platform`: any lane when it asks for none, else one up for it
 * whose last up for it has not failed or ended not ready. One whose up for it still runs, as in a wake, will do.
 */
function covers(deps: EnvDeps, seat: LaneSeat, lane: Lane | null, platform: ProjectPlatform | undefined): boolean {
  if (lane === null) return false;
  if (platform === undefined) return true;
  const parked = readLanePark(seat.state, lane.id) !== null;
  const screens = readScreens(seat.state, lane.id);
  const named = findScreen(screens, platform);
  if (named.kind === 'none') return false;
  if (named.kind === 'several') return true;
  const site = { stateDir: seat.state, processes: deps.processes };
  const { at } = laneAt(site, { parked, screens }).screens[screens.indexOf(named.screen)] ?? {};
  const record = recordOf(seat.state, named.screen);
  return record !== null && at !== 'roomless' && !lastUpFailed(record, platform, deps.system);
}

interface BringUpMark extends ProcessIdentity {
  seat: string;
}

/** What `up` puts in the environment of what it runs: the process running it, and the seat whose lane it brings up. */
export function bringUpMark(seat: LaneSeat, me: ProcessIdentity | undefined): Record<string, string> {
  if (!me) return {};
  return { [BRINGING_UP_ENV]: JSON.stringify({ pid: me.pid, start: me.start, seat: seatHash(seat) } satisfies BringUpMark) };
}

/**
 * What the checks `up`, `restart` and `doctor` run for a seat's lane get: the mark, and OWNER_PROCESS for an owner that is
 * a process, so an `agentlane exec` in one goes straight into the lane. A shared service's start gets neither, since the
 * server it starts outlives the call.
 */
export function checkVariables(seat: LaneSeat, me: ProcessIdentity | undefined): Readonly<Record<string, string>> {
  return { ...ownerPin(seat.owner), ...bringUpMark(seat, me) };
}

function readMark(raw: string | undefined): BringUpMark | null {
  if (raw === undefined) return null;
  try {
    const { pid, start, seat } = JSON.parse(raw) as Partial<BringUpMark>;
    return typeof pid === 'number' && typeof start === 'string' && typeof seat === 'string' ? { pid, start, seat } : null;
  } catch {
    return null;
  }
}

/**
 * True for a call made by what an `up` of this seat's lane runs (its hooks, resources and services), or by a ready check
 * `restart` or `doctor` runs for that lane, while that process runs: the one the mark names holds the seat's turn, or
 * runs above this one.
 */
export function insideBringUp(deps: Pick<EnvDeps, 'env' | 'processes' | 'selfPid'>, seat: LaneSeat): boolean {
  const mark = readMark(deps.env[BRINGING_UP_ENV]);
  if (mark?.seat !== seatHash(seat)) return false;
  const named = (p: ProcessIdentity | undefined) => p?.pid === mark.pid && p.start === mark.start;
  if (named(readHolder(seatFile(seat, 'lock')))) return true;
  for (const above of chainFrom(deps.processes, deps.selfPid ?? process.pid)) if (named(above)) return true;
  return false;
}

function stillBringingUp(seat: LaneSeat, holder: ProcessIdentity | undefined, since: number, waitedMs: number): Refusal {
  const pid = holder?.pid;
  return new Refusal(
    'lane-busy',
    `another ${TOOL} exec has been bringing up this folder's lane for ${formatAge(waitedMs)}`,
    [
      {
        who: `a process bringing the lane up (pid ${String(pid ?? 'unknown')})`,
        folder: seat.worktree,
        since: formatTime(since),
      },
    ],
    [
      `retry the same ${TOOL} command once it finishes`,
      `${CLI} status   (the lane, and its last action)`,
      ...(pid === undefined
        ? []
        : [`kill ${String(pid)}   (only if that process is hung; the next exec then brings the lane up)`]),
    ],
  );
}

interface Turn {
  me: ProcessIdentity;
  /** Another process held the turn when this call first asked for it. */
  waited: boolean;
  release: () => void;
}

/** Takes this seat's turn to bring up its lane, waiting while another live process has it. */
async function takeTurn(deps: EnvDeps, seat: LaneSeat): Promise<Turn> {
  const file = seatFile(seat, 'lock');
  const me = ownIdentity(deps.processes);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const started = deps.clock.now();
  let waited = false;
  for (;;) {
    const attempt = tryLock(file, me, deps.processes);
    if (attempt.acquired) {
      return {
        me,
        waited,
        release: () => {
          unlock(file, me);
        },
      };
    }
    const time = deps.clock.now() - started;
    if (time >= LANE_WAIT_MS) throw stillBringingUp(seat, attempt.holder, started, time);
    if (!waited) {
      const by = attempt.holder ? ` (pid ${String(attempt.holder.pid)})` : '';
      deps.log(`${TOOL} exec: another ${TOOL} exec${by} is bringing up this folder's lane; waiting for it`);
      waited = true;
    }
    await deps.clock.sleep(deps.pollMs ?? TURN_POLL_MS);
  }
}

/** A call that waited on `last` ends as it ended when it brought up a lane from nothing, or this call's platform. */
function concerns(last: Outcome, platform: ProjectPlatform | undefined): boolean {
  return last.fresh || (platform !== undefined && last.platform === platform);
}

/** A bring-up meant for this call that has recorded no end: it is still running, or its process was killed first. */
function unfinished(last: Outcome | null, platform: ProjectPlatform | undefined): last is Outcome {
  return last !== null && last.end === null && concerns(last, platform);
}

function cutShort(state: string, last: Outcome, lane: Lane | null): BringUpEnd {
  const isLeft = (screen: LaneScreen) => {
    const { by } = recordOf(state, screen)?.unready?.find(u => u.platform === screen.platform) ?? {};
    return by?.pid === last.by.pid && by.start === last.by.start;
  };
  const left = lane && readScreens(state, lane.id).find(isLeft);
  const up = left ? upForRow(state, left.row, left.platform === WEB_PLATFORM ? 'browser' : 'phone') : upAgain();
  return {
    code: EXIT_FAILED,
    said: [
      `${TOOL}: pid ${String(last.by.pid)} ended before its up did, and the lane may be partly up`,
      `to fix: ${up}   (brings the lane up the rest of the way)`,
    ],
  };
}

function tell(deps: EnvDeps, last: Outcome, code: number, said: readonly string[]): void {
  deps.log(
    `${TOOL} exec: this call waited on the up that pid ${String(last.by.pid)} ran for this folder's lane, which ended with exit ${String(code)}, so the command did not run:`,
  );
  for (const line of said) deps.log(line);
}

async function inTurn(deps: EnvDeps, seat: LaneSeat, door: Door, underway: boolean): Promise<DoorResult> {
  const turn = await takeTurn(deps, seat);
  try {
    const waited = underway || turn.waited;
    const last = readOutcome(seat);
    if (waited && last && concerns(last, door.platform)) {
      const end = last.end ?? cutShort(seat.state, last, laneNow(deps, seat));
      if (end.code !== null) {
        tell(deps, last, end.code, end.said);
        return { kind: 'exit', code: end.code };
      }
    }
    const lane = laneNow(deps, seat);
    if (lane === null && door.needsLane) return { kind: 'enter', changed: true };
    const platform = door.platform ?? null;
    const redo = !waited && unfinished(last, door.platform);
    if (!redo && covers(deps, seat, lane, door.platform)) {
      if (!waited) writeOutcome(seat, { by: turn.me, fresh: false, platform, end: { code: null, said: [] } });
      return { kind: 'enter', changed: true };
    }
    pruneOutcomes(seat);
    const running: Outcome = { by: turn.me, fresh: lane === null || (redo && last.fresh), platform, end: null };
    writeOutcome(seat, running);
    let end: BringUpEnd = { code: EXIT_FAILED, said: [] };
    try {
      end = await door.bringUp(deps);
    } catch (error) {
      end = { code: EXIT_FAILED, said: [`${TOOL}: ${error instanceof Error ? error.message : String(error)}`] };
      throw error;
    } finally {
      writeOutcome(seat, { ...running, end });
    }
    return end.code === null ? { kind: 'enter', changed: true } : { kind: 'exit', code: end.code };
  } finally {
    turn.release();
  }
}

/**
 * For `exec`: brings up the caller's lane when it has none, or has one not up for the platform asked for, as `up`
 * would, and holds the command back while another exec brings that lane up from nothing. Calls by one owner in one
 * folder take turns, so two at once bring a lane up once, and a call that waited on a bring-up meant for it ends as that
 * bring-up ended. What a bring-up runs (its hooks and resources), and a ready check run for the lane, goes straight in.
 */
export async function throughDoor(deps: EnvDeps, seat: LaneSeat, held: Lane | null, door: Door): Promise<DoorResult> {
  if (insideBringUp(deps, seat)) return { kind: 'enter', changed: false };
  const key = seatKey(seat);
  const underway = bringing.has(key) || liveHolder(seatFile(seat, 'lock'), deps.processes) !== undefined;
  if (held === null && door.needsLane && !underway) return { kind: 'enter', changed: false };
  if (covers(deps, seat, held, door.platform)) {
    if (!unfinished(readOutcome(seat), door.platform)) return { kind: 'enter', changed: false };
  } else if (held === null && findProjectConfig(deps.cwd) === null) {
    const stopped = door.cantWorkOut(deps);
    if (stopped) {
      throw new NotClaimed(
        `${describeOwner(seat.owner)} holds no lane in ${seat.worktree}, and there is no ${CONFIG_FILE} in ${deps.cwd} or the folders above it to bring one up from: ${stopped.found}`,
        stopped.fix.includes(`${CLI} up`) ? stopped.fix : `${stopped.fix}; then run ${upAgain()}`,
      );
    }
  }
  return oneAtATime(key, () => inTurn(deps, seat, door, underway));
}
