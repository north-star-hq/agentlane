import { CLI, TOOL } from '../name.ts';
import { NoSuchApp, type ProjectPlatform } from '../project/config.ts';
import { identityOf } from '../processes.ts';
import { WEB_PLATFORM } from '../project/schema.ts';
import { listed } from '../registry/format.ts';
import type { LanePark } from '../registry/parks.ts';
import { stateDir } from '../registry/paths.ts';
import { Refusal, UsageError } from '../registry/refusal.ts';
import { describeWait, readTie, Registry } from '../registry/registry.ts';
import type { LaneScreen } from '../registry/screens.ts';
import type { Lane } from '../registry/types.ts';
import { namedOption } from './aim.ts';
import { goneFix } from './checked.ts';
import type { EnvDeps } from './deps.ts';
import {
  changeUpRecord,
  laneDir,
  ownPlatforms,
  readOnRecord,
  readUpRecord,
  wakeFolder,
  withoutPhone,
  type AppStamp,
} from './lane-files.ts';
import { firstLine } from './exec-devices.ts';
import { deadHolder } from './park.ts';
import { slimDevice } from './simulator.ts';
import { up, UP_WAIT_MS, type UpOptions } from './up.ts';
import { settleWake, takeLane, type LaneEntry, type LaneWaker } from './wake.ts';

type Say = (line: string) => void;

function openRegistry(deps: EnvDeps): Registry {
  return Registry.open({
    dir: stateDir(deps.env),
    processes: deps.processes,
    ports: deps.ports,
    devices: deps.devices,
    clock: deps.clock,
    ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
    onWait: wait => {
      deps.log(`${TOOL}: ${describeWait(wait)}`);
    },
  });
}

/** Gives a waking lane the device it had when it parked, booted if it was. */
async function claimDevice(deps: EnvDeps, lane: Lane, device: LanePark['restarts']['device']): Promise<void> {
  if (!device) return;
  const registry = openRegistry(deps);
  try {
    const { notes } = await registry.claim({
      owner: lane.owner,
      worktree: lane.worktree,
      projectRoot: lane.projectRoot,
      services: [],
      device: {
        platform: device.platform,
        deviceType: device.deviceType,
        runtime: device.runtime,
        prefer: device.name,
        ...(device.platform === 'ios' && deps.sim ? slimDevice(deps.sim, { state: registry.dir, boots: device.booted }) : {}),
      },
      waitMs: UP_WAIT_MS,
      boot: device.booted,
      action: 'wake',
    });
    for (const note of notes) deps.log(`${TOOL}: ${note}`);
  } finally {
    registry.close();
  }
}

/**
 * The own platforms a parked lane comes back with. agentlane 0.8.0 and earlier gave a parked iPhone lane that was asked
 * for Android an emulator in the simulator's place, kept both in its record, and could wake it no more: such a lane comes
 * back with the phone it parked with, and what it lost is said and noted as given back.
 */
async function ownToBringBack(deps: EnvDeps, lane: Lane, { restarts }: LanePark, say: Say): Promise<ProjectPlatform[]> {
  const dir = laneDir(stateDir(deps.env), lane.id);
  const record = readUpRecord(dir);
  const own = ownPlatforms(record);
  const phones = own.filter(p => p !== WEB_PLATFORM);
  const parkedWith = restarts.device?.platform ?? lane.device?.platform;
  const kept = phones.find(p => p === parkedWith) ?? phones.at(-1);
  if (record && kept !== undefined && phones.length > 1) {
    const lost = phones.filter(p => p !== kept);
    changeUpRecord(dir, now => {
      const known = withoutPhone(now ?? record);
      return { ...known, released: [...new Set([...(known.released ?? []), ...lost])], updatedAt: deps.clock.now() };
    });
    say(
      `lane ${lane.id} came back with ${kept} and without ${listed(lost)}, since an older agentlane gave the lane's ${listed(lost)} phone back when it was brought up for ${kept}\nto fix: ${CLI} up --platform ${lost[0] ?? ''}   (adds ${lost[0] ?? ''} beside ${kept}, on the same servers and data)`,
    );
  }
  const held = lane.device;
  if (held && kept !== undefined && held.platform !== kept) {
    const registry = openRegistry(deps);
    try {
      const screen = registry.screens(lane.id).find(s => s.own && s.platform === held.platform);
      const wakesIt = identityOf(deps.processes, process.pid) ?? null;
      if (screen) {
        const giveBack = () => Promise.resolve(registry.releaseScreen(lane, screen, lane.owner, wakesIt));
        await registry.inTurn(lane.id, screen.name, giveBack);
      }
    } finally {
      registry.close();
    }
  }
  return own.filter(p => p === WEB_PLATFORM || p === kept);
}

/** An `up` that a wake runs: `waits` for room that others have, or is refused at once. */
const ofWake = (folder: string, waits: boolean) =>
  ({ setup: false, cacheMode: 'use', waitMs: waits ? UP_WAIT_MS : 0, worktree: folder, waking: true }) satisfies UpOptions;

/** What a wake is for, as `LaneWaker` has it. */
export interface WakeFor {
  /** The name of the phone or browser the call is for; absent when it names none. */
  asked?: string | undefined;
}

/** Which of a lane's phones and browsers came back, and why each other didn't. */
interface Back {
  came: string[];
  failed: Map<string, unknown>;
}

/**
 * Brings back what a parked lane's own row had: its phone and browser with their apps, its services and shared services,
 * through the steps `up` takes minus setup and resource creation. A lane with the project's data only gets the shared
 * services its resources need, and a phone `up` never ran for comes back as it was, booted if it was. A platform the
 * config has no app for any more is left out, and said to be: its device and services come back without an app.
 *
 * One of the two that can't come back fails the wake when the call is for it, or for none in particular. Otherwise it is
 * left out and said to be, and not waited for. It is also left out, once it has its place, by a call for none in a lane
 * that has others beside its own.
 */
export async function bringBackOwn(
  deps: EnvDeps,
  lane: Lane,
  park: LanePark,
  say: Say,
  { asked, others = false }: WakeFor & { others?: boolean } = {},
): Promise<Back> {
  const state = stateDir(deps.env);
  const dir = laneDir(state, lane.id);
  const { device } = park.restarts;
  if (!readUpRecord(dir)) {
    await claimDevice(deps, lane, device);
    return { came: device ? [device.platform] : [], failed: new Map() };
  }
  const platforms = await ownToBringBack(deps, lane, park, say);
  const gone = new Map<ProjectPlatform, NoSuchApp>();
  const back: Back = { came: [], failed: new Map() };
  let stampOfWake: AppStamp | undefined;
  for (const platform of platforms) {
    const folder = wakeFolder(state, lane, platform);
    try {
      const waits = asked === undefined || asked === platform;
      await up({ ...deps, cwd: folder }, { ...ofWake(folder, waits), on: platform, stampOfWake });
      back.came.push(platform);
    } catch (error) {
      if (error instanceof NoSuchApp) {
        gone.set(platform, error);
        continue;
      }
      if (asked === undefined ? !others || error instanceof Refusal : asked === platform) throw error;
      back.failed.set(platform, error);
      say(leftOwn(lane, platform, error));
    }
    stampOfWake = readUpRecord(dir)?.appStamp;
  }
  if (gone.size > 0 || platforms.length === 0) {
    const folder = wakeFolder(state, lane);
    await up({ ...deps, cwd: folder }, { ...ofWake(folder, true), app: false, stampOfWake });
  }
  if (device && (gone.has(device.platform) || !platforms.includes(device.platform))) await claimDevice(deps, lane, device);
  for (const [platform, error] of gone) say(withoutApp(lane, platform, error));
  return back;
}

/**
 * After an `up` for one of the two on a parked lane's own row, its phone and its browser, brings back the other too, if
 * there is room for it now. When that can't come back, the caller hears why and what to run, and keeps what its `up`
 * brought up.
 */
export async function bringBackRest(deps: EnvDeps, lane: Lane, park: LanePark, say: Say, done: ProjectPlatform): Promise<void> {
  const state = stateDir(deps.env);
  const stampOfWake = readUpRecord(laneDir(state, lane.id))?.appStamp;
  for (const platform of await ownToBringBack(deps, lane, park, say)) {
    if (platform === done) continue;
    const folder = wakeFolder(state, lane, platform);
    try {
      await up({ ...deps, cwd: folder }, { ...ofWake(folder, false), on: platform, stampOfWake });
    } catch (error) {
      say(error instanceof NoSuchApp ? withoutApp(lane, platform, error) : leftOwn(lane, platform, error));
    }
  }
}

function leftOwn(lane: Lane, platform: ProjectPlatform, error: unknown): string {
  return `lane ${lane.id} came back without ${platform}: ${whyNot(error)}\nto fix: ${CLI} up --platform ${platform}   (tries again; the rest of the lane is up)`;
}

function withoutApp(lane: Lane, platform: ProjectPlatform, { problem, fix }: NoSuchApp): string {
  const without = platform === WEB_PLATFORM ? 'its browser' : `its app on ${platform}`;
  return `lane ${lane.id} came back without ${without}: ${problem}\nto fix: ${fix}`;
}

/** Brings back one phone or browser beside a lane's own, which has the row `id`, on the lane's servers. */
async function bringBackNamed(
  deps: EnvDeps,
  lane: Pick<Lane, 'id' | 'worktree'>,
  { id, name }: { id: string; name: string },
  waits: boolean,
): Promise<void> {
  const state = stateDir(deps.env);
  const folder = wakeFolder(state, readOnRecord(laneDir(state, id)) ? { ...lane, id } : lane);
  await up({ ...deps, cwd: folder }, { ...ofWake(folder, waits), on: name });
}

function whyNot(error: unknown): string {
  return error instanceof Refusal ? error.summary : firstLine(error);
}

/** What a call hears of a phone or browser of its lane that didn't come back, which leaves the rest of the lane up. */
function leftAway(lane: Lane, screen: LaneScreen, error: unknown): string {
  const { name } = screen;
  if (error instanceof NoSuchApp) {
    return `lane ${lane.id} came back without ${name}: ${error.problem}\nto fix: ${goneFix(error, screen)}`;
  }
  const fix = error instanceof UsageError ? `${error.fix}; then ` : '';
  return `lane ${lane.id} came back without ${name}, which stays put away: ${whyNot(error)}\nto fix: ${fix}${CLI} up${namedOption(screen)}   (tries again; the rest of the lane is up)`;
}

/** The lane's first phone and first browser, the ones a call goes to that names none: its own, or without one the oldest beside. */
function firstOfEach(screens: readonly LaneScreen[]): LaneScreen[] {
  const first = (web: boolean) => screens.find(s => (s.platform === WEB_PLATFORM) === web);
  return [first(false), first(true)].filter(s => s !== undefined);
}

function screensNow(deps: EnvDeps, lane: Lane): LaneScreen[] {
  const registry = openRegistry(deps);
  try {
    return registry.screens(lane.id);
  } finally {
    registry.close();
  }
}

/**
 * Brings back the phones and browsers beside the lane's own that were put away, all but `except`, or `only` one. One that
 * can't come back stays put away and is said to: the lane goes on without it. None is waited for but the one the call is
 * for and, with `whole`, for a wake of the lane by a call for none in particular, its first phone and its first browser.
 * When there is no room for one of those two, that wake fails.
 */
export async function bringBackBeside(
  deps: EnvDeps,
  lane: Lane,
  say: Say,
  { except, only, whole = false, asked }: WakeFor & { except?: string; only?: string; whole?: boolean } = {},
): Promise<Back> {
  const entry: LaneEntry = { stateDir: stateDir(deps.env), processes: deps.processes, clock: deps.clock };
  const screens = screensNow(deps, lane);
  const needed = whole && asked === undefined ? firstOfEach(screens) : [];
  const back: Back = { came: [], failed: new Map() };
  for (const screen of screens) {
    const { own, name, park, row } = screen;
    if (own || name === except || (only !== undefined && name !== only) || park === null) continue;
    if (park.state !== 'parked' && deadHolder(park, deps.processes) === null) continue;
    const handle = await takeLane(entry, row);
    if (!handle) continue;
    try {
      await bringBackNamed(deps, lane, { id: row.id, name }, needed.includes(screen) || name === asked);
    } catch (error) {
      settleWake(entry, handle, error);
      if (needed.includes(screen) && error instanceof Refusal) throw error;
      if (!(error instanceof NoSuchApp)) back.failed.set(name, error);
      say(leftAway(lane, screen, error));
      continue;
    }
    back.came.push(name);
    settleWake(entry, handle, null);
  }
  return back;
}

/**
 * Wakes a lane with everything it had, or, given the row of a phone or browser beside its own, that one alone. The wake
 * fails when none of them could come back.
 */
export function upWaker(deps: EnvDeps): LaneWaker {
  return async (lane, park, say, asked) => {
    const beside = readTie(stateDir(deps.env), lane.id);
    if (beside) {
      await bringBackNamed(deps, { id: beside.lane, worktree: lane.worktree }, { id: lane.id, name: beside.name }, true);
      return;
    }
    const others = screensNow(deps, lane).some(s => !s.own);
    const own = await bringBackOwn(deps, lane, park, say, { asked, others });
    const rest = await bringBackBeside(deps, lane, say, { whole: true, asked });
    const failed = new Map([...own.failed, ...rest.failed]);
    if (own.came.length + rest.came.length > 0 || failed.size === 0) return;
    throw failed.get(asked ?? '') ?? [...failed.values()][0];
  };
}
