import { TOOL } from '../name.ts';
import { stateDir } from '../registry/paths.ts';
import { describeWait, Registry } from '../registry/registry.ts';
import type { EnvDeps } from './deps.ts';
import { laneDir, readUpRecord, upPlatforms, wakeFolder, type AppStamp } from './lane-files.ts';
import { slimDevice } from './simulator.ts';
import { up, UP_WAIT_MS, type UpOptions } from './up.ts';
import type { LaneWaker } from './wake.ts';

/** How long waking a lane waits for a pool device, as `up` does by default. */
export const WAKE_WAIT_MS = UP_WAIT_MS;

/**
 * Wakes a lane through the steps `up` takes, minus setup and resource creation, for each platform `up` brought it up
 * for; a lane with the project's data only gets the shared services its resources need back, and nothing else; a lane
 * `up` never ran for gets its device back, booted if it was.
 */
export function upWaker(deps: EnvDeps): LaneWaker {
  return async (lane, park) => {
    const state = stateDir(deps.env);
    const record = readUpRecord(laneDir(state, lane.id));
    if (record) {
      const folder = wakeFolder(state, lane);
      const wake: UpOptions = { setup: false, cacheMode: 'use', waitMs: WAKE_WAIT_MS, worktree: folder, waking: true };
      const platforms = upPlatforms(record);
      if (platforms.length === 0) await up({ ...deps, cwd: folder }, { ...wake, app: false });
      let stampOfWake: AppStamp | undefined;
      for (const platform of platforms) {
        await up({ ...deps, cwd: folder }, { ...wake, platform, stampOfWake });
        stampOfWake = readUpRecord(laneDir(state, lane.id))?.appStamp;
      }
      return;
    }
    const device = park.restarts.device;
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
          ...(device.platform === 'ios' && deps.sim
            ? slimDevice(deps.sim, { state, folder: lane.worktree, boots: device.booted })
            : {}),
        },
        waitMs: WAKE_WAIT_MS,
        boot: device.booted,
        action: 'wake',
      });
      for (const note of notes) deps.log(`${TOOL}: ${note}`);
    } finally {
      registry.close();
    }
  };
}
