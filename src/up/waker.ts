import { TOOL } from '../name.ts';
import { NoSuchApp, type ProjectPlatform } from '../project/config.ts';
import { WEB_PLATFORM } from '../project/schema.ts';
import type { LanePark } from '../registry/parks.ts';
import { stateDir } from '../registry/paths.ts';
import { describeWait, Registry } from '../registry/registry.ts';
import type { Lane } from '../registry/types.ts';
import type { EnvDeps } from './deps.ts';
import { laneDir, readUpRecord, upPlatforms, wakeFolder, type AppStamp } from './lane-files.ts';
import { slimDevice } from './simulator.ts';
import { up, UP_WAIT_MS, type UpOptions } from './up.ts';
import type { LaneWaker } from './wake.ts';

/** How long waking a lane waits for a pool device, as `up` does by default. */
export const WAKE_WAIT_MS = UP_WAIT_MS;

/** Gives a waking lane the device it had when it parked, booted if it was. */
async function claimDevice(deps: EnvDeps, state: string, lane: Lane, device: LanePark['restarts']['device']): Promise<void> {
  if (!device) return;
  const registry = Registry.open({
    dir: state,
    processes: deps.processes,
    ports: deps.ports,
    devices: deps.devices,
    clock: deps.clock,
    ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
    onWait: wait => {
      deps.log(`${TOOL}: ${describeWait(wait)}`);
    },
  });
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
        ...(device.platform === 'ios' && deps.sim ? slimDevice(deps.sim, { state, boots: device.booted }) : {}),
      },
      waitMs: WAKE_WAIT_MS,
      boot: device.booted,
      action: 'wake',
    });
    for (const note of notes) deps.log(`${TOOL}: ${note}`);
  } finally {
    registry.close();
  }
}

/**
 * Wakes a lane through the steps `up` takes, minus setup and resource creation, for each platform `up` brought it up
 * for; a lane with the project's data only gets the shared services its resources need back, and nothing else; a lane
 * `up` never ran for gets its device back, booted if it was. A platform the config has no app for any more is left out,
 * and said to be: its device and services come back without an app, and the rest of the lane as it was.
 */
export function upWaker(deps: EnvDeps): LaneWaker {
  return async (lane, park, say) => {
    const state = stateDir(deps.env);
    const record = readUpRecord(laneDir(state, lane.id));
    const { device } = park.restarts;
    if (!record) {
      await claimDevice(deps, state, lane, device);
      return;
    }
    const folder = wakeFolder(state, lane);
    const wake: UpOptions = { setup: false, cacheMode: 'use', waitMs: WAKE_WAIT_MS, worktree: folder, waking: true };
    const platforms = upPlatforms(record);
    const gone = new Map<ProjectPlatform, NoSuchApp>();
    let stampOfWake: AppStamp | undefined;
    for (const platform of platforms) {
      try {
        await up({ ...deps, cwd: folder }, { ...wake, platform, app: record.apps?.[platform], stampOfWake });
      } catch (error) {
        if (!(error instanceof NoSuchApp)) throw error;
        gone.set(platform, error);
        continue;
      }
      stampOfWake = readUpRecord(laneDir(state, lane.id))?.appStamp;
    }
    if (gone.size > 0 || platforms.length === 0) {
      await up({ ...deps, cwd: folder }, { ...wake, app: false, servicesOf: [...gone.keys()], stampOfWake });
    }
    if (device && gone.has(device.platform)) await claimDevice(deps, state, lane, device);
    for (const [platform, { problem, fix }] of gone) {
      const without = platform === WEB_PLATFORM ? 'its browser' : `its app on ${platform}`;
      say(`lane ${lane.id} came back without ${without}: ${problem}\nto fix: ${fix}`);
    }
  };
}
