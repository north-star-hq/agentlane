import fs from 'node:fs';
import path from 'node:path';
import type { AdbTools } from '../devices/adb.ts';
import type { SimTools } from '../devices/tools.ts';
import type { ProjectConfig } from '../project/config.ts';
import type { Registry } from '../registry/registry.ts';
import type { LaneScreen } from '../registry/screens.ts';
import type { Lane } from '../registry/types.ts';
import { appOn } from './aim.ts';
import {
  configOf,
  laneDir,
  ownPlatforms,
  readOnRecord,
  readUpRecord,
  type Apart,
  type OnRecord,
  type UpRecord,
} from './lane-files.ts';

/** A phone of the lane that `up` brought up, by the name `--on` takes, and what it recorded of it. */
export interface UpPhone {
  name: string;
  record: UpRecord | OnRecord;
}

/**
 * The lane's phones other than the one on `row` that `up` brought up for the same app on the same platform. An app of
 * another config is the same one only by its bundle ID.
 */
export function samePhones(
  located: ProjectConfig,
  screens: readonly LaneScreen[],
  state: string,
  { row, config }: { row: Pick<Lane, 'id'>; config: Pick<ProjectConfig, 'platform' | 'appName' | 'file' | 'app'> },
): UpPhone[] {
  return screens.flatMap(screen => {
    const { name, own, platform } = screen;
    if (platform === 'web' || platform !== config.platform || screen.row.id === row.id) return [];
    if (appOn(located, screen) !== config.appName) return [];
    const dir = laneDir(state, screen.row.id);
    const record = own ? readUpRecord(dir) : readOnRecord(dir);
    if (record === null || (own && !ownPlatforms(record).includes(platform))) return [];
    if (configOf(record, platform) !== config.file && record.bundleId !== config.app?.bundleId) return [];
    return [{ name, record }];
  });
}

/**
 * How a phone stands to the lane's others for its app and platform, once it has been given: null for the only one, and
 * for one that was the first. The signin hook runs for the first alone, since most know one person, who would then be
 * signed in on every phone; `signin` asks for it on this one too. `known` is what `up` recorded of this phone before.
 */
export function apartFrom(others: readonly UpPhone[], known: Pick<UpRecord, 'apart'> | null, signin: boolean): Apart | null {
  if (known) return known.apart ? { ...known.apart, signedOut: known.apart.signedOut && !signin } : null;
  if (others.length === 0) return null;
  return { signedOut: !signin && others.some(({ record }) => record.apart?.signedOut !== true) };
}

/** Whether the app data on `device` is still this phone's own: no other lane or run has had the device since. */
export function hasOwnData({ data }: Apart, device: string, registry: Pick<Registry, 'handsOf'>): boolean {
  return data?.device === device && registry.handsOf(device) - data.hands <= 1;
}

type On = { platform: 'ios'; sim: SimTools; udid: string } | { platform: 'android'; adb: AdbTools; serial: string };

/**
 * Takes an app's data off a pool device, whoever left it there, and says whether the app was on it. On a simulator that
 * means removing the app, and the defaults written for it from outside and every keychain item, which both outlast it. With
 * `keepApp`, for a project whose build `up` can't install, the app goes back in.
 */
export async function clearAppData(
  on: On,
  bundleId: string,
  { scratch, keepApp }: { scratch: string; keepApp: boolean },
): Promise<boolean> {
  if (on.platform === 'android') {
    if (!(await on.adb.appInstalled(bundleId))) return false;
    await on.adb.clearData(bundleId);
    return true;
  }
  const { sim, udid } = on;
  const installed = await sim.appContainer(udid, bundleId);
  if (installed !== undefined) {
    const kept = keepApp ? path.join(fs.mkdtempSync(path.join(scratch, 'app-')), path.basename(installed)) : null;
    if (kept !== null) {
      await fs.promises.cp(installed, kept, { recursive: true, mode: fs.constants.COPYFILE_FICLONE, verbatimSymlinks: true });
    }
    await sim.terminate(udid, bundleId);
    await sim.uninstallApp(udid, bundleId);
    if (kept !== null) {
      await sim.installApp(udid, kept);
      fs.rmSync(path.dirname(kept), { recursive: true, force: true });
    }
  }
  await sim.deleteAppDefaults(udid, bundleId);
  await sim.resetKeychain(udid);
  return installed !== undefined;
}
