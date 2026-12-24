import { browserOfLane, hasBrowser, namedLines, stopLaneBrowser } from '../browser/lane-browser.ts';
import type { BrowserControl } from '../browser/control.ts';
import { realBrowserTools } from '../browser/tools.ts';
import { adbTools } from '../devices/adb.ts';
import { clearBundlerPin } from '../devices/bundler.ts';
import { stopLaneEngine } from '../driver/client.ts';
import { clearDialDefaults, dialDefaults } from '../devices/dial.ts';
import { realEvidenceSystem } from '../evidence/device.ts';
import { stopRecordings } from '../evidence/evidence.ts';
import { endingVariables, laneEnvironment, laneVariables, resourceVariables } from '../hooks/env.ts';
import { runHook } from '../hooks/run.ts';
import { loadLaneConfig, loadProjectConfig, type ProjectConfig } from '../project/config.ts';
import { identityOf } from '../processes.ts';
import { ownerPin } from '../registry/owner.ts';
import { readBeside, readLane, readScreens, untilTurnsEnd, type TurnWait } from '../registry/registry.ts';
import type { LaneScreen } from '../registry/screens.ts';
import type { ClaimedBrowser, LaneInfo } from '../registry/types.ts';
import { describeStop, stopService } from '../services/services.ts';
import {
  configOf,
  configsOf,
  hookLog,
  laneDir,
  laneUps,
  noteEnding,
  readRowRecord,
  readUpRecord,
  type LaneUp,
  type OnRecord,
  type UpRecord,
} from './lane-files.ts';
import { forServer, laneConfig, leftServers } from './lane-services.ts';
import { forNoOther } from './no-phone.ts';
import type { EnvDeps } from './deps.ts';
import { stopExpoBuild } from './expo-build.ts';
import { dialArguments } from './doctor.ts';

export interface Teardown {
  lane: string;
  notes: string[];
  problems: string[];
  /** Its browser could not be proven stopped, so it may still run. */
  browserLeft?: boolean;
}

export type TeardownDeps = Pick<EnvDeps, 'env' | 'sim' | 'system' | 'clock' | 'processes' | 'adb' | 'browser' | 'evidence'> & {
  /** Told once when the end of a lane waits for a call that is adding or giving back one of its phones or browsers. */
  onWait?: (wait: TurnWait) => void;
};

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function stopDriver(deps: Pick<EnvDeps, 'processes'>, stateDir: string, laneId: string, into: Teardown): Promise<void> {
  try {
    if (await stopLaneEngine(stateDir, laneId, { processes: deps.processes, ending: true }))
      into.notes.push('stopped the driver');
  } catch (error) {
    into.problems.push(message(error));
  }
}

export async function browserControl(
  deps: Pick<TeardownDeps, 'env' | 'browser'>,
  stateDir: string,
  lane: LaneInfo & { browser: ClaimedBrowser },
  into: Teardown,
): Promise<BrowserControl | null> {
  const tools = deps.browser ?? realBrowserTools;
  const state = tools.state(lane.browser.driver, deps.env);
  if (state.kind !== 'installed') return null;
  try {
    return (await browserOfLane(tools, stateDir, lane, deps.env, state.driver)).control;
  } catch (error) {
    into.notes.push(`could not reach the browser's driver (${message(error).split('\n')[0] ?? ''}); stopping its processes`);
    return null;
  }
}

async function stopBrowser(
  deps: TeardownDeps,
  stateDir: string,
  lane: LaneInfo & { browser: ClaimedBrowser },
  control: BrowserControl | null,
  into: Teardown,
): Promise<boolean> {
  const stopped = await stopLaneBrowser(
    deps.browser ?? realBrowserTools,
    stateDir,
    lane.id,
    lane.browser.session,
    deps.clock,
    control,
  );
  into.notes.push(...stopped.notes);
  into.problems.push(...stopped.problems);
  return stopped.problems.length === 0;
}

export async function stopRecordedProcesses(
  deps: Pick<EnvDeps, 'system' | 'clock'>,
  processes: LaneInfo['processes'],
  into: Teardown,
): Promise<void> {
  for (const proc of processes) {
    const outcome = await stopService(deps.system, proc, deps.clock);
    const line = describeStop(proc, outcome);
    if (outcome.kind === 'stopped' || outcome.kind === 'already-gone') into.notes.push(line);
    else into.problems.push(line);
  }
}

/** The names in an app's defaults that `up` writes its dials under, which don't depend on the lane's ports. */
function dialKeys(config: ProjectConfig, lane: LaneInfo): string[] {
  const ports = config.allServices.map(s => ({ service: s.name, type: s.type, port: 0 }));
  return dialDefaults(dialArguments({ ...config, services: config.allServices }, { ...lane, ports })).map(d => d.key);
}

/**
 * Clears what `up` left on the lane's device for its app, while the lane still holds the device: the bundler pin and
 * the dial defaults on a booted simulator, and the adb reverse rules on an emulator.
 */
export async function clearDeviceState(
  deps: Pick<TeardownDeps, 'env' | 'sim' | 'adb'>,
  stateDir: string,
  lane: LaneInfo & { token?: string },
  record: UpRecord | OnRecord | null,
  result: Teardown,
): Promise<void> {
  const udid = lane.device?.id;
  const held = () => readLane(stateDir, lane)?.device?.id === udid;
  if (record?.pinned && record.bundleId !== null && udid && deps.sim) {
    try {
      const device = await deps.sim.device(udid);
      if (!held()) return;
      if (device?.state === 'Booted') {
        const cleared = await clearBundlerPin(deps.sim, udid, record.bundleId);
        result.notes.push(
          cleared.changed ? `cleared the bundler pin of ${record.bundleId}` : `${record.bundleId} had no bundler pin`,
        );
        const config =
          'unwritten' in record
            ? null
            : loadLaneConfig(
                configOf(record, lane.device?.platform),
                lane.device?.platform,
                'appName' in record ? record.appName : null,
              );
        const keys = config ? dialKeys(config, lane) : [];
        const dials = await clearDialDefaults(deps.sim, udid, record.bundleId, keys);
        if (dials.length > 0) result.notes.push(`cleared ${dials.join(', ')} from the defaults of ${record.bundleId}`);
      } else {
        result.notes.push(`left the bundler pin of ${record.bundleId}: ${udid} is not booted`);
      }
    } catch (error) {
      result.problems.push(`could not clear the bundler pin of ${record.bundleId}: ${message(error)}`);
    }
  }

  const serial = lane.device?.platform === 'android' ? lane.device.serial : null;
  if (record?.reversed && record.reversed.length > 0 && serial) {
    const removed: number[] = [];
    try {
      const adb = adbTools(deps, serial);
      const rules = await adb.reverses();
      if (!held()) return;
      for (const port of record.reversed) {
        if (!rules.has(port)) continue;
        await adb.removeReverse(port);
        removed.push(port);
      }
      result.notes.push(
        removed.length > 0
          ? `removed adb reverse for emulator port${removed.length === 1 ? '' : 's'} ${removed.join(', ')}`
          : 'no adb reverse rule was left to remove',
      );
    } catch (error) {
      result.notes.push(`left the adb reverse rules on ${serial}: ${message(error)}`);
    }
  }
}

/**
 * Undoes what a call left on one phone or browser of lane `laneId` before it is given back, each line naming it: stops its
 * driver, its recording and its browser, and clears what `up` recorded for its row. No project command runs.
 */
export async function tearDownScreen(
  deps: TeardownDeps,
  stateDir: string,
  laneId: string,
  screen: Pick<LaneScreen, 'name' | 'platform' | 'row' | 'park'>,
): Promise<Teardown> {
  const { name, platform, row } = screen;
  const into: Teardown = { lane: laneId, notes: [], problems: [] };
  const onWeb = platform === 'web' && hasBrowser(row) ? row : null;
  let browserLeft = onWeb !== null;
  try {
    if (platform !== 'web') await stopDriver(deps, stateDir, row.id, into);
    const control = onWeb ? await browserControl(deps, stateDir, onWeb, into) : null;
    const recordings = await stopRecordings(
      { stateDir, lane: row, env: deps.env, clock: deps.clock, system: deps.evidence ?? realEvidenceSystem },
      control,
      [platform === 'web' ? 'browser' : 'device'],
    );
    into.notes.push(...recordings.notes);
    into.problems.push(...recordings.problems);
    if (onWeb) browserLeft = !(await stopBrowser(deps, stateDir, onWeb, control, into));
    if (platform !== 'web') await clearDeviceState(deps, stateDir, row, readRowRecord(laneDir(stateDir, row.id)), into);
  } catch (error) {
    into.problems.push(message(error));
  }
  return { lane: laneId, ...namedLines(name, laneId, row.id, into), browserLeft };
}

interface Ended {
  lane: LaneInfo & { token?: string };
  dir: string;
  record: UpRecord;
  screens: readonly LaneScreen[];
  ups: readonly LaneUp[];
}

/** Runs the teardown hook of one config that the lane was brought up with, if it has one, as one of the lane's servers sees it. */
async function runTeardownHook(deps: TeardownDeps, at: Ended, file: string, several: boolean, into: Teardown): Promise<void> {
  let teardown: { command: string; cwd: string; env: NodeJS.ProcessEnv };
  try {
    const { lane, config } = forServer({ ...at, config: laneConfig(loadProjectConfig(file), at.record) }, null);
    if (!config.hooks.teardown) return;
    const ending = endingVariables({
      lane: lane.id,
      vars: { ...laneVariables(lane, config, at.dir), ...ownerPin(lane.owner) },
      cleared: resourceVariables(config),
    });
    teardown = {
      command: config.hooks.teardown,
      cwd: config.dir,
      env: laneEnvironment(deps.env, lane, config, at.dir, { ...ending, ...forNoOther(at.screens, lane) }),
    };
  } catch (error) {
    into.problems.push(`skipped the teardown hook: ${message(error)}`);
    return;
  }
  try {
    const { command, cwd, env } = teardown;
    const run = await runHook('teardown', command, { cwd, env, log: hookLog(at.dir, 'teardown') });
    into.notes.push(`ran the teardown hook${several ? ` of ${file}` : ''} (${(run.ms / 1000).toFixed(1)} s)`);
  } catch (error) {
    into.problems.push(message(error));
  }
}

/**
 * Undoes all a lane has started, on each of its phones and browsers, and runs the teardown hook of each config it was
 * brought up with once. From here on no phone or browser can be added to the lane, and one that a call is still preparing
 * is waited for first.
 */
export async function tearDownLane(
  deps: TeardownDeps,
  stateDir: string,
  asked: LaneInfo & { token?: string },
): Promise<Teardown> {
  const result: Teardown = { lane: asked.id, notes: [], problems: [] };
  const dir = laneDir(stateDir, asked.id);
  noteEnding(dir, identityOf(deps.processes, process.pid));
  result.problems.push(...(await untilTurnsEnd(stateDir, asked.id, deps.processes, deps.onWait)));
  const { device, browser, ports } = readLane(stateDir, asked) ?? asked;
  const lane = { ...asked, device, browser, ports };
  const screens = readScreens(stateDir, lane.id);
  for (const screen of readBeside(stateDir, lane.id)) {
    const undone = await tearDownScreen(deps, stateDir, lane.id, screen);
    result.notes.push(...undone.notes);
    result.problems.push(...undone.problems);
  }
  await stopDriver(deps, stateDir, lane.id, result);
  const record = readUpRecord(dir);
  const control = hasBrowser(lane) ? await browserControl(deps, stateDir, lane, result) : null;
  const recordings = await stopRecordings(
    { stateDir, lane, env: deps.env, clock: deps.clock, system: deps.evidence ?? realEvidenceSystem },
    control,
  );
  result.notes.push(...recordings.notes);
  result.problems.push(...recordings.problems);
  if (hasBrowser(lane)) await stopBrowser(deps, stateDir, lane, control, result);
  await stopRecordedProcesses(deps, lane.processes, result);
  await stopExpoBuild(dir, result);

  await clearDeviceState(deps, stateDir, lane, record, result);

  if (record && !record.unwritten) {
    const configs = configsOf(record);
    const ups = laneUps(stateDir, record, screens, deps.system);
    for (const file of configs) {
      await runTeardownHook(deps, { lane, dir, record, screens, ups }, file, configs.length > 1, result);
    }
  }
  await leftServers(deps, stateDir, lane, result);
  return result;
}
