import { CLI, TOOL } from '../name.ts';
import { NoSuchApp, type ProjectPlatform } from '../project/config.ts';
import { WEB_PLATFORM } from '../project/schema.ts';
import { listed } from '../registry/format.ts';
import type { LanePark } from '../registry/parks.ts';
import { stateDir } from '../registry/paths.ts';
import { Refusal, UsageError } from '../registry/refusal.ts';
import { describeWait, Registry } from '../registry/registry.ts';
import { notedTie, type LaneScreen } from '../registry/screens.ts';
import type { Lane } from '../registry/types.ts';
import { namedOption } from './aim.ts';
import { goneFix } from './checked.ts';
import type { EnvDeps } from './deps.ts';
import { changeUpRecord, laneDir, ownPlatforms, readUpRecord, wakeFolder, withoutPhone, type AppStamp } from './lane-files.ts';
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
function ownToBringBack(deps: EnvDeps, lane: Lane, { restarts }: LanePark, say: Say): ProjectPlatform[] {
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
      if (screen) registry.releaseScreen(lane, screen, lane.owner, null);
    } finally {
      registry.close();
    }
  }
  return own.filter(p => p === WEB_PLATFORM || p === kept);
}

/**
 * Brings back what a parked lane's own row had: its phone and browser with their apps, its services and shared services,
 * through the steps `up` takes minus setup and resource creation. A lane with the project's data only gets the shared
 * services its resources need, and one `up` never ran for its device, booted if it was. A platform the config has no app
 * for any more is left out, and said to be: its device and services come back without an app. `except` is a platform an
 * `up` has brought back already, which leaves only the rest.
 */
export async function bringBackOwn(deps: EnvDeps, lane: Lane, park: LanePark, say: Say, except?: ProjectPlatform): Promise<void> {
  const state = stateDir(deps.env);
  const dir = laneDir(state, lane.id);
  const { device } = park.restarts;
  if (!readUpRecord(dir)) {
    await claimDevice(deps, lane, device);
    return;
  }
  const folder = wakeFolder(state, lane);
  const wake: UpOptions = { setup: false, cacheMode: 'use', waitMs: UP_WAIT_MS, worktree: folder, waking: true };
  const own = ownToBringBack(deps, lane, park, say);
  const platforms = own.filter(platform => platform !== except);
  const gone = new Map<ProjectPlatform, NoSuchApp>();
  let stampOfWake: AppStamp | undefined = except === undefined ? undefined : readUpRecord(dir)?.appStamp;
  for (const platform of platforms) {
    try {
      await up({ ...deps, cwd: folder }, { ...wake, on: platform, stampOfWake });
    } catch (error) {
      if (!(error instanceof NoSuchApp)) throw error;
      gone.set(platform, error);
      continue;
    }
    stampOfWake = readUpRecord(dir)?.appStamp;
  }
  if (except === undefined && (gone.size > 0 || platforms.length === 0)) {
    await up({ ...deps, cwd: folder }, { ...wake, app: false, stampOfWake });
  }
  if (device && gone.has(device.platform)) await claimDevice(deps, lane, device);
  for (const [platform, { problem, fix }] of gone) {
    const without = platform === WEB_PLATFORM ? 'its browser' : `its app on ${platform}`;
    say(`lane ${lane.id} came back without ${without}: ${problem}\nto fix: ${fix}`);
  }
}

/** Brings back one phone or browser beside a lane's own, on the lane's servers, which run already. */
async function bringBackNamed(deps: EnvDeps, lane: Pick<Lane, 'id' | 'worktree'>, name: string): Promise<void> {
  const folder = wakeFolder(stateDir(deps.env), lane);
  await up(
    { ...deps, cwd: folder },
    { setup: false, cacheMode: 'use', waitMs: UP_WAIT_MS, worktree: folder, waking: true, on: name },
  );
}

const firstLine = (text: string) => text.split('\n')[0] ?? text;

function whyNot(error: unknown): string {
  if (error instanceof Refusal) return error.summary;
  return firstLine(error instanceof Error ? error.message : String(error));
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

/**
 * Brings back the phones and browsers beside the lane's own that were put away, all but `except`. None waits for room but
 * the lane's first phone, and one that can't come back stays put away and is said to: the lane goes on without it.
 */
export async function bringBackBeside(deps: EnvDeps, lane: Lane, say: Say, except?: string): Promise<void> {
  const state = stateDir(deps.env);
  const entry: LaneEntry = { stateDir: state, processes: deps.processes, clock: deps.clock };
  const registry = openRegistry(deps);
  let away: LaneScreen[];
  try {
    away = registry
      .screens(lane.id)
      .filter(s => !s.own && s.name !== except && s.park !== null)
      .filter(({ park }) => park?.state === 'parked' || deadHolder(park, deps.processes) !== null);
  } finally {
    registry.close();
  }
  for (const screen of away) {
    const handle = await takeLane(entry, screen.row);
    if (!handle) continue;
    let failure: unknown = null;
    try {
      await bringBackNamed(deps, lane, screen.name);
    } catch (error) {
      failure = error;
      say(leftAway(lane, screen, error));
    }
    settleWake(entry, handle, failure);
  }
}

/** Wakes a lane with everything it had, or, given the row of a phone or browser beside its own, that one alone. */
export function upWaker(deps: EnvDeps): LaneWaker {
  return async (lane, park, say) => {
    const beside = notedTie(stateDir(deps.env), lane.id);
    if (beside) {
      await bringBackNamed(deps, { id: beside.lane, worktree: lane.worktree }, beside.name);
      return;
    }
    await bringBackOwn(deps, lane, park, say);
    await bringBackBeside(deps, lane, say);
  };
}
