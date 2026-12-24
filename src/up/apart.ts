import fs from 'node:fs';
import path from 'node:path';
import type { AdbTools } from '../devices/adb.ts';
import type { SimTools } from '../devices/tools.ts';
import { asMobile, type ProjectConfig, type ProjectPlatform } from '../project/config.ts';
import type { LaneScreen } from '../registry/screens.ts';
import { appOn } from './aim.ts';
import {
  configOf,
  laneBeside,
  laneDir,
  laneUpFor,
  ownPlatforms,
  readOnRecord,
  readUpRecord,
  startsSignedOut,
  type OnRecord,
  type UpRecord,
} from './lane-files.ts';

/** A phone or browser that shows an app: the row it is on, and what it is. */
export interface AppScreen {
  row: string;
  platform: ProjectPlatform;
  appName: string | null;
  /** The config it is brought up with. */
  file: string;
  /** Null for a browser. */
  bundleId: string | null;
}

/** What `up` recorded of a phone or browser of the lane; null for one it never brought up. */
export function recordOf(state: string, { own, platform, row }: LaneScreen): UpRecord | OnRecord | null {
  const dir = laneDir(state, row.id);
  if (!own) return readOnRecord(dir);
  const record = readUpRecord(dir);
  return ownPlatforms(record).includes(platform) ? record : null;
}

/**
 * The lane's phones or browsers for the same app on the same platform, this one among them, in the order the lane lists
 * them. Two configs have an app in common only by its bundle ID.
 */
function sameApp(located: ProjectConfig, screens: readonly LaneScreen[], state: string, mine: AppScreen): LaneScreen[] {
  return screens.filter(screen => {
    if (screen.platform !== mine.platform || appOn(located, screen) !== mine.appName) return false;
    const record = screen.row.id === mine.row ? null : recordOf(state, screen);
    if (record === null || configOf(record, mine.platform) === mine.file) return true;
    return mine.bundleId !== null && record.bundleId === mine.bundleId;
  });
}

/** Whether two phones or browsers brought up with these views of one config show the same app. */
export function showSameApp(a: ProjectConfig, b: ProjectConfig): boolean {
  if (a.platform !== b.platform) return false;
  const bundleId = asMobile(a)?.app.bundleId;
  return a.appName === b.appName || (bundleId !== undefined && bundleId === asMobile(b)?.app.bundleId);
}

/** A phone of the lane that `up` brought up, by the name `--on` takes, and what it recorded of it. */
export interface UpPhone {
  name: string;
  record: UpRecord | OnRecord;
}

/** The lane's other phones that `up` brought up for the same app on the same platform. */
export function samePhones(located: ProjectConfig, screens: readonly LaneScreen[], state: string, mine: AppScreen): UpPhone[] {
  return sameApp(located, screens, state, mine).flatMap(screen => {
    const record = screen.row.id === mine.row ? null : recordOf(state, screen);
    return record ? [{ name: screen.name, record }] : [];
  });
}

/**
 * Whether a phone or browser the lane was just given is beside another for the same app, so for a second user. Of several
 * added at once that is all but one: the first the lane lists, or one that was already told it is the first. Asked while
 * no other `up` of the lane asks, and once for each.
 */
export function isSecond(located: ProjectConfig, screens: readonly LaneScreen[], state: string, mine: AppScreen): boolean {
  const same = sameApp(located, screens, state, mine);
  const at = same.findIndex(s => s.row.id === mine.row);
  return same.some((screen, i) => {
    if (i === at) return false;
    const record = i < at ? null : recordOf(state, screen);
    return i < at || (record !== null && !startsSignedOut(record, mine.platform));
  });
}

/**
 * Whether the lane has, or has had, another phone of `platform` than the one called `name`. Its people's phones then never
 * take over each other's data, whichever of them the pool gives a device that another of them had.
 */
export function hasCompany(
  record: UpRecord | null,
  screens: readonly LaneScreen[],
  platform: ProjectPlatform,
  name: string,
): boolean {
  return [...screens, ...laneUpFor(record)].some(s => s.platform === platform && s.name !== name);
}

/** Whether the lane had a phone or browser beside its own called `name`, and has given it back. */
export function gaveBack(record: UpRecord | null, screens: readonly LaneScreen[], name: string): boolean {
  return laneBeside(record).some(s => s.name === name) && !screens.some(s => s.name === name);
}

type On = { platform: 'ios'; sim: SimTools; udid: string } | { platform: 'android'; adb: AdbTools; serial: string };

export interface Clearing {
  /** Holds a copy of the app while it is removed. */
  scratch: string;
  /** Puts the app back in, for a project whose build `up` can't install. */
  keepApp: boolean;
  /** Whether the keychain, which is every app's at once, holds what others left too. */
  keychain: boolean;
  /** Throws once the lane no longer has the phone, which another lane may be using then. */
  held: () => void;
}

/**
 * Takes an app's data off a pool device, whoever left it there, and says whether the app was seen on it. On a simulator
 * that means removing the app, and the defaults written for it from outside and every keychain item, which both outlast it.
 * Whatever can't be done or told is thrown, so that nobody takes the device for a clean one.
 */
export async function clearAppData(on: On, bundleId: string, clearing: Clearing): Promise<boolean> {
  const { held } = clearing;
  if (on.platform === 'android') {
    const there = await on.adb.hasPackage(bundleId);
    held();
    if (there) await on.adb.clearData(bundleId);
    return there;
  }
  const { sim, udid } = on;
  const installed = await sim.appContainer(udid, bundleId);
  const kept =
    clearing.keepApp && installed !== undefined
      ? path.join(fs.mkdtempSync(path.join(clearing.scratch, 'app-')), path.basename(installed))
      : null;
  if (kept !== null && installed !== undefined) {
    await fs.promises.cp(installed, kept, { recursive: true, mode: fs.constants.COPYFILE_FICLONE, verbatimSymlinks: true });
  }
  held();
  await sim.terminate(udid, bundleId);
  held();
  await removeApp(sim, udid, bundleId, installed !== undefined);
  if (kept !== null) {
    held();
    await sim.installApp(udid, kept);
    fs.rmSync(path.dirname(kept), { recursive: true, force: true });
  }
  held();
  await sim.deleteAppDefaults(udid, bundleId);
  held();
  if (clearing.keychain) await sim.resetKeychain(udid);
  return installed !== undefined;
}

/** Removes an app, also one that `simctl` did not find when asked: it answers a failed look and a missing app alike. */
async function removeApp(sim: SimTools, udid: string, bundleId: string, found: boolean): Promise<void> {
  try {
    await sim.uninstallApp(udid, bundleId);
  } catch (error) {
    if (found || (await sim.appContainer(udid, bundleId)) !== undefined) throw error;
  }
}
