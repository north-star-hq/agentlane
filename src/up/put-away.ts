import { adbTools } from '../devices/adb.ts';
import { engineFlows, stopLaneEngine } from '../driver/client.ts';
import { messageOf } from '../driver/errors.ts';
import { laneEvidence } from '../evidence/evidence.ts';
import { deviceRecordingMarked, readInProgress } from '../evidence/files.ts';
import { CLI } from '../name.ts';
import { formatTime, listed } from '../registry/format.ts';
import { parkRef, type ParkRestarts } from '../registry/parks.ts';
import { Refusal, UsageError, type Holder } from '../registry/refusal.ts';
import type { Registry } from '../registry/registry.ts';
import type { LaneScreen } from '../registry/screens.ts';
import type { Lane } from '../registry/types.ts';
import { laneDir, readRowRecord, stillRuns } from './lane-files.ts';
import { attemptId, bootedNow, deadHolder, type ParkDeps } from './park.ts';
import { canPutAway, noteLeaving, phoneUses } from './phone-use.ts';
import { clearDeviceState } from './release.ts';
import { endWatch } from './returned.ts';
import { upAnew } from './up-command.ts';

export type PutAway =
  /**
   * It was put away by this call, in `ms`. `stopped` says whether its emulator was seen shut down, null when that couldn't be
   * read, and `known` whether what was on it was read, which tells once it is back whether it is as it was.
   */
  | {
      kind: 'put-away';
      device: string;
      ms: number;
      stopped: boolean | null;
      known: boolean;
      notes: string[];
      problems: string[];
    }
  /** It was away already since `since`, by itself or with its lane; `parked` says whether the lane is parked too. */
  | { kind: 'away'; with: 'itself' | 'lane'; since: number; parked: boolean };

const ANSWER_WAIT_MS = 5000;
const ANSWER_POLL_MS = 250;

const NOT_PUT_AWAY = 'it was not put away';

/** Why a phone that isn't an Android phone, or a browser, can't be put away by itself, and what does the same job. */
function refuseOther(stateDir: string, { worktree }: Lane, screen: LaneScreen): void {
  const { name, platform } = screen;
  if (canPutAway({ platform })) return;
  throw platform === 'web'
    ? new UsageError(
        `${name} is a browser, and only an Android phone can be put away: a browser's page can't be saved to go on with later`,
        `leave ${name} open, or if you are done with it: ${CLI} release --on ${name}   (the lane keeps its servers and its data; a sign-in made by hand is gone)`,
      )
    : new UsageError(
        `${name} is an iPhone, and only an Android phone can be put away: a simulator can't save its screen to go on with later`,
        `to free its memory: ${CLI} release --on ${name}   (the lane keeps its servers and its data; ${upAnew(stateDir, worktree, screen)} brings one up again, with the app at its start)`,
      );
}

interface Busy {
  holder: Holder;
  /** What uses the phone, in words. */
  what: string;
  /** What ends that, when it isn't only waiting for it. */
  ends?: string;
}

/** Does `work` on the notes of the calls at work on the phone, or refuses when it can't: a call nobody can tell of may use it. */
function withNotes<T>({ name }: LaneScreen, { id, worktree }: Lane, work: () => T): T {
  try {
    return work();
  } catch (error) {
    throw new Refusal(
      'lane-busy',
      `whether anything uses ${name} of lane ${id} can't be told (${messageOf(error)}); ${NOT_PUT_AWAY}`,
      [{ who: 'any call on it, since their notes are out of reach', folder: worktree, since: 'unknown' }],
      [`${CLI} park --on ${name}   (again, once this user can read and write that file)`],
    );
  }
}

/**
 * What uses the phone now: each call at work on it, an `up` or a command among them, a flow of its driver, a loan to a run
 * and a recording. An agentlane that keeps no note of its calls still records its `up` and its loans.
 */
async function usersOf(deps: ParkDeps, registry: Registry, owner: Lane, screen: LaneScreen): Promise<Busy[]> {
  const { id: lane, worktree: folder } = owner;
  const { name, platform, row } = screen;
  const { dir } = registry;
  const calls = withNotes(screen, owner, () => phoneUses(dir, row.id, deps.processes));
  const noted = new Set(calls.map(({ pid }) => pid));
  const busy: Busy[] = calls.map(({ what, pid, since }) => ({
    what,
    holder: { who: `${what} (pid ${String(pid)})`, folder, since: formatTime(since) },
  }));
  if (busy.length === 0) {
    for (const { flow, since } of await engineFlows(dir, row)) {
      busy.push({ what: `a run of ${flow}`, holder: { who: `the driver, running ${flow}`, folder, since: formatTime(since) } });
    }
  }
  const record = readRowRecord(laneDir(dir, row.id));
  const by = record?.unready?.find(u => u.platform === platform)?.by;
  if (record && by && !noted.has(by.pid) && stillRuns(deps.system, by)) {
    const who = `an up that brings it up (pid ${String(by.pid)})`;
    busy.push({ what: who, holder: { who, folder, since: formatTime(record.updatedAt) } });
  }
  const loan = registry.loanBeside(row.id);
  if (loan && !noted.has(loan.pid)) {
    const who = `exec --devices (pid ${String(loan.pid)}), with the devices it borrowed`;
    busy.push({ what: who, holder: { who, folder, since: formatTime(loan.since) } });
  }
  const evidence = laneEvidence(dir, row.id);
  if (deviceRecordingMarked(evidence)) {
    const startedAt = readInProgress(evidence, 'video', 'device')?.startedAt;
    const since = startedAt === undefined ? 'unknown' : formatTime(startedAt);
    busy.push({
      what: 'a recording',
      holder: { who: `a recording of ${name} in lane ${lane}`, folder, since },
      ends: `${CLI} evidence video stop --on ${name}   (keeps the recording)`,
    });
  }
  return busy;
}

function inUse(lane: string, name: string, busy: readonly Busy[]): Refusal {
  const again = `${CLI} park --on ${name}`;
  const ends = busy.flatMap(b => b.ends ?? []);
  return new Refusal(
    'lane-busy',
    `${name} of lane ${lane} is in use by ${listed(busy.map(b => b.what))}; ${NOT_PUT_AWAY}`,
    busy.map(b => b.holder),
    [...ends, `${again}   (again, once ${busy.length === 1 ? 'that has' : 'those have'} ended)`],
  );
}

/** Refuses while anything uses the phone; otherwise notes that it is being put away, until the function this returns is called. */
async function refuseInUse(deps: ParkDeps, registry: Registry, lane: Lane, screen: LaneScreen): Promise<() => void> {
  const over = withNotes(screen, lane, () => noteLeaving(registry.dir, screen.row.id));
  try {
    const busy = await usersOf(deps, registry, lane, screen);
    if (busy.length > 0) throw inUse(lane.id, screen.name, busy);
    return over;
  } catch (error) {
    over();
    throw error;
  }
}

/**
 * What the emulator shows, to know it by once it is back, with `mark` on it: an emulator that dies before it has saved
 * starts from what it saved an earlier time, which can be the same app in front, further back. adb's link to an emulator
 * can drop for a moment, so this asks for a while. Undefined when it can't be read, so that it counts as lost then.
 */
async function screenOf(deps: ParkDeps, row: Lane, bundleId: string | null, mark: string): Promise<string | undefined> {
  const serial = row.device?.serial;
  if (!serial) return undefined;
  const adb = adbTools(deps, serial);
  const until = deps.clock.now() + ANSWER_WAIT_MS;
  for (;;) {
    try {
      await adb.mark(mark);
      return await adb.screen(bundleId);
    } catch {
      if (deps.clock.now() >= until) return undefined;
      await deps.clock.sleep(ANSWER_POLL_MS);
    }
  }
}

/**
 * Puts one phone of a lane that stays up away: its emulator saves what it is at and goes back to the pool, shut down. The
 * lane keeps the phone's name, its own servers and data, and every other phone and browser. Refused while anything uses the
 * phone, with nothing changed: this marks it first and looks for users then, and a call notes its use before it looks for
 * the mark. What is on a phone that had not come back in full is not kept to know it by, so `up` brings it up when it is
 * back. Runs in the turn of the phone's name.
 */
export async function putAway(deps: ParkDeps, registry: Registry, lane: Lane, screen: LaneScreen): Promise<PutAway> {
  refuseOther(registry.dir, lane, screen);
  const { name, row, park } = screen;
  const { dir } = registry;
  const whole = registry.parkOf(lane.id);
  const parked = whole?.state === 'parked';
  if (screen.state === 'put away' && park?.state === 'parked' && (park.phone || !parked)) {
    return { kind: 'away', with: 'itself', since: park.parkedAt ?? park.since, parked };
  }
  if (parked) return { kind: 'away', with: 'lane', since: whole.parkedAt ?? whole.since, parked };

  const started = deps.clock.now();
  const ref = parkRef(row, { phone: { used: false } });
  const attempt = attemptId();
  const held = registry.beginPark(ref, 'asked', attempt, deadHolder(park, deps.processes));
  if (!held?.device) {
    throw new Refusal(
      'lane-busy',
      `${name} of lane ${lane.id} is being put away or brought back by another call; ${NOT_PUT_AWAY}`,
      [{ who: 'another call on the lane', folder: lane.worktree, since: formatTime(started) }],
      [`${CLI} status   (${name}, and the process at it)`],
    );
  }
  const { device } = held;
  const noteOver = await refuseInUse(deps, registry, lane, screen).catch((error: unknown) => {
    registry.abortPark(ref, attempt);
    throw error;
  });
  const notes: string[] = [];
  const problems: string[] = [];
  try {
    const record = readRowRecord(laneDir(dir, row.id));
    const booted = bootedNow(deps.devices[device.platform], device.id) ?? true;
    const [shown] = await Promise.all([
      booted && park === null ? screenOf(deps, held, record?.bundleId ?? null, attempt) : undefined,
      stopLaneEngine(dir, row.id, { processes: deps.processes }).catch((error: unknown) => {
        problems.push(messageOf(error));
      }),
    ]);
    await clearDeviceState({ env: deps.env, sim: null, ...(deps.adb ? { adb: deps.adb } : {}) }, dir, held, record, {
      lane: lane.id,
      notes: [],
      problems,
    });
    const { platform, id, name: pool, deviceType, deviceTypeName, runtime, runtimeName } = device;
    const restarts: ParkRestarts = {
      device: { platform, name: pool, id, deviceType, deviceTypeName, runtime, runtimeName, booted },
      services: [],
      shared: [],
      browser: null,
      app: record?.bundleId ?? null,
      ...(shown === undefined ? {} : { screen: shown }),
    };
    endWatch(dir, row.id);
    if (!registry.finishPark(ref, attempt, restarts, problems, notes)) {
      throw new Refusal(
        'lane-busy',
        `another call took ${name} of lane ${lane.id} while it was being put away`,
        [{ who: 'another call on the lane', folder: lane.worktree, since: formatTime(started) }],
        [`${CLI} status   (${name}, and the process at it)`],
      );
    }
    const runs = bootedNow(deps.devices[platform], id);
    if (runs === true) {
      const line = `emulator ${pool} could not be shut down, so it still runs and its memory is not free; the next claim on this Mac shuts it down`;
      registry.noteParkProblems(ref, [line]);
      problems.push(line);
    }
    const ms = deps.clock.now() - started;
    const stopped = runs === null ? null : !runs;
    return { kind: 'put-away', device: pool, ms, stopped, known: shown !== undefined, notes, problems };
  } catch (error) {
    registry.giveUp(ref, attempt, [`putting it away stopped partway: ${messageOf(error)}`]);
    throw error;
  } finally {
    noteOver();
  }
}
