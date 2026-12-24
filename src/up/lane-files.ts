import fs from 'node:fs';
import path from 'node:path';
import type { InstalledBuild } from '../devices/variant.ts';
import { sweepMaestroRunLinks } from '../driver/maestro-runs.ts';
import { pruneDriverFiles } from '../driver/paths.ts';
import { deviceRecordingMarked } from '../evidence/files.ts';
import { evidenceDir } from '../hooks/env.ts';
import type { Platform } from '../devices/backend.ts';
import { CONFIG_FILE } from '../name.ts';
import { commandIn } from '../printed.ts';
import type { LaneApps, LaunchMode, ProjectConfig, ProjectPlatform } from '../project/config.ts';
import type { ProcessIdentity } from '../processes.ts';
import { LAST_CALL_FILE, lanesRoot } from '../registry/paths.ts';
import { notedTie } from '../registry/screens.ts';
import type { ServiceSystem } from '../services/system.ts';
import { HISTORY_KEEP_MS } from '../registry/registry.ts';

export const LANE_FILES_KEEP_MS = HISTORY_KEEP_MS;

export interface UpRecord {
  version: 1;
  lane: string;
  config: string;
  /** Set while `config` is what `up` worked out for a project without one and hasn't written yet. */
  unwritten?: {
    /** Whether an `up` that worked it out also made this lane, and not one that found it here. */
    madeLane: boolean;
  };
  /** The platform `up` ran for last; null while `up --no-app` alone has run for the lane, which has the project's data only. */
  platform: ProjectPlatform | null;
  /** Every platform `up` brought this lane up for: a lane can hold a device and a browser at once, or neither. */
  platforms?: ProjectPlatform[];
  /**
   * Those of `platforms` whose phone or browser was given back with `release --on` since: their services still run for the
   * lane, and what brings a parked lane back starts those again without a phone or browser.
   */
  released?: ProjectPlatform[];
  /** With a config that has `apps`: the app `up` last brought up on each platform, by its name there. */
  apps?: LaneApps;
  /** The mobile app's; null for a web lane. */
  bundleId: string | null;
  launch: LaunchMode | null;
  pinned: boolean;
  /** The emulator ports `up` reverse-forwarded to the Mac, which release removes. */
  reversed?: number[];
  /** The iOS build `up` installed last, so doctor can tell when another build replaced it. */
  installed?: InstalledBuild;
  /**
   * The file `up` last installed the app from on the lane's device: the build's output or the build cache's copy of it.
   * Absent when the app there came from elsewhere, as with no build hook, or a build hook that installs it and no output.
   */
  app?: string;
  /** `app` as `up` installed it, and the device it installed it on, so exec can tell a build made there since. */
  appStamp?: AppStamp;
  /** The file `up` last installed the app from when it then found no `bundleId` on the lane's device; `app` is then absent. */
  appNotFound?: { file: string; bundleId: string };
  /** The platforms whose last `up` has not ended ready. Absent from a record an older version wrote. */
  unready?: Unready[];
  updatedAt: number;
}

/**
 * A platform whose last `up` has not ended ready: while `by` is set, that up is running in `by`'s process, or that
 * process ended before it did; without `by`, that up failed or ended not ready.
 */
export interface Unready {
  platform: ProjectPlatform;
  by?: ProcessIdentity;
}

/**
 * What `up` records of a phone or browser beside the lane's own, in the folder of its row, as `UpRecord` does for the
 * lane's: `lane` is the lane's id and `platform` this one's platform. It is never in an `up.json`: agentlane 0.8.0 and
 * earlier end such a row as a lane, and run the project's teardown hook for a lane with an `up.json`.
 */
export interface OnRecord extends Omit<UpRecord, 'unwritten' | 'platforms' | 'released' | 'apps'> {
  /** The name `--on` takes. */
  name: string;
  platform: ProjectPlatform;
  /** Which app of the project's `apps` runs there; null for the project's one app. */
  appName: string | null;
}

function sameProcess(a: ProcessIdentity, b: ProcessIdentity): boolean {
  return a.pid === b.pid && a.start === b.start;
}

/** The record's apps once an `up` for `config` runs in the lane: its app, or none without a name, in its platform's place. */
export function upApps(
  previous: UpRecord | null,
  { appName, platform }: Pick<ProjectConfig, 'appName' | 'platform'>,
): Pick<UpRecord, 'apps'> {
  const others = Object.entries(previous?.apps ?? {}).filter(([p]) => p !== platform);
  const apps: LaneApps = Object.fromEntries(platform === null || appName === null ? others : [...others, [platform, appName]]);
  return Object.keys(apps).length > 0 ? { apps } : {};
}

/** The record's unready platforms as an `up` for `platform` starts in `by`'s process. */
export function upStarting(
  previous: UpRecord | null,
  platform: ProjectPlatform | null,
  by: ProcessIdentity | undefined,
): Pick<UpRecord, 'unready'> {
  const others = (previous?.unready ?? []).filter(u => u.platform !== platform);
  const unready = platform === null ? others : [...others, by ? { platform, by } : { platform }];
  return unready.length > 0 ? { unready } : {};
}

/**
 * Notes how the `up` for `platform` that ran in `by`'s process ended: ready takes the platform out of the unready ones,
 * anything else leaves it there with no process running it. An up for it that started since decides instead, as it ends.
 */
export function upEnded(
  dir: string,
  platform: ProjectPlatform,
  by: ProcessIdentity | undefined,
  ready: boolean,
  now: number,
): void {
  const record = readRowRecord(dir);
  if (!record) return;
  const unready = record.unready ?? [];
  const entry = unready.find(u => u.platform === platform);
  if (entry?.by && !(by && sameProcess(entry.by, by))) return;
  if (ready ? entry === undefined : entry !== undefined && entry.by === undefined) return;
  const others = unready.filter(u => u.platform !== platform);
  const next = { ...record, updatedAt: now };
  const kept = ready ? others : [...others, { platform }];
  if (kept.length > 0) next.unready = kept;
  else delete next.unready;
  writeRowRecord(dir, next);
}

/**
 * Whether the last `up` for `platform` failed, ended not ready, or had its process end before it did; false while it
 * runs, and for a record from an older version, which kept no such note.
 */
export function lastUpFailed(record: UpRecord, platform: ProjectPlatform, system: Pick<ServiceSystem, 'running'>): boolean {
  const entry = (record.unready ?? []).find(u => u.platform === platform);
  if (!entry) return false;
  return !entry.by || !stillRuns(system, entry.by);
}

/** Whether a process an `up` noted runs; one that was killed doesn't, also while its parent hasn't collected it. */
export function stillRuns(system: Pick<ServiceSystem, 'running'>, { pid, start }: ProcessIdentity): boolean {
  return system.running([pid])?.get(pid) === start;
}

const endingFile = (dir: string) => path.join(dir, 'ending.json');

/** Notes that `by` has begun to end the lane of this folder, whose processes it stops before the lane itself goes. */
export function noteEnding(dir: string, by: ProcessIdentity | undefined): void {
  try {
    if (by) fs.writeFileSync(endingFile(dir), JSON.stringify(by), { mode: 0o600 });
  } catch {
    return;
  }
}

/** Whether a process that began to end the lane of this folder is still at it. */
export function isEnding(dir: string, system: Pick<ServiceSystem, 'running'>): boolean {
  try {
    return stillRuns(system, JSON.parse(fs.readFileSync(endingFile(dir), 'utf8')) as ProcessIdentity);
  } catch {
    return false;
  }
}

/** What tells a build apart from another written to the same path: its size and latest change. */
export interface FileStamp {
  size: number;
  mtimeMs: number;
}

export interface AppStamp extends FileStamp {
  /** The id of the simulator or emulator `up` installed the file on. */
  device: string;
  /** The app the file is a build of. Absent from a stamp an older version wrote. */
  bundleId?: string;
}

export function sameStamp(a: AppStamp, b: AppStamp): boolean {
  return a.device === b.device && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

/**
 * The stamp of a file, or of a folder such as an iOS `.app` by every entry in it: the bytes of its files, and the
 * latest change to any entry, which a file added or removed changes too. A link inside it counts as the link, not
 * what it points to. Null when it can't be read.
 */
export function fileStamp(file: string): FileStamp | null {
  try {
    const top = fs.statSync(file);
    if (!top.isDirectory()) return { size: top.size, mtimeMs: top.mtimeMs };
    let size = 0;
    let mtimeMs = top.mtimeMs;
    const folders = [file];
    for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
      for (const name of fs.readdirSync(folder)) {
        const entry = path.join(folder, name);
        const stat = fs.lstatSync(entry);
        if (stat.isFile()) size += stat.size;
        if (stat.isDirectory()) folders.push(entry);
        mtimeMs = Math.max(mtimeMs, stat.mtimeMs);
      }
    }
    return { size, mtimeMs };
  } catch {
    return null;
  }
}

/**
 * What a command that goes by the lane's config says of a lane whose config an `up` worked out and has not written: it
 * still starts the app, or ended before the app ran. Null for every other lane.
 */
export function unwrittenConfig(
  record: UpRecord | null,
  system: Pick<ServiceSystem, 'running'>,
): { found: string; fix: string; madeLane: boolean } | null {
  if (!record?.unwritten || record.platform === null || fs.existsSync(record.config)) return null;
  const { lane, platform, config } = record;
  const { madeLane } = record.unwritten;
  if (!lastUpFailed(record, platform, system)) {
    return {
      found: `up is still starting the app in lane ${lane}, and writes ${CONFIG_FILE} once the app runs`,
      fix: 'wait for that up to end, then run this again',
      madeLane,
    };
  }
  return {
    found: `the last up in lane ${lane} ended before the app ran, so there is no ${CONFIG_FILE} yet`,
    fix: `${commandIn(path.dirname(config))} up --platform ${platform}   (starts the app and writes that file; then run this again)`,
    madeLane,
  };
}

const LANE_ID = /^[0-9a-f]{8}$/;

export function laneDir(stateDir: string, laneId: string): string {
  if (!LANE_ID.test(laneId)) throw new Error(`'${laneId}' is not a lane id`);
  return path.join(lanesRoot(stateDir), laneId);
}

export function lastCallFile(dir: string): string {
  return path.join(dir, LAST_CALL_FILE);
}

export function serviceLog(dir: string, service: string): string {
  return path.join(dir, `${service}.log`);
}

export function hookLog(dir: string, hook: string): string {
  return path.join(dir, 'hooks', `${hook}.log`);
}

function recordFile(dir: string): string {
  return path.join(dir, 'up.json');
}

function onRecordFile(dir: string): string {
  return path.join(dir, 'on.json');
}

function readRecord(file: string): UpRecord | OnRecord | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<UpRecord>;
    return raw.version === 1 ? (raw as UpRecord) : null;
  } catch {
    return null;
  }
}

export function readUpRecord(dir: string): UpRecord | null {
  return readRecord(recordFile(dir));
}

/** What `up` recorded of the phone or browser whose row has this folder; null for a lane's own row. */
export function readOnRecord(dir: string): OnRecord | null {
  return readRecord(onRecordFile(dir)) as OnRecord | null;
}

/** What `up` recorded for the row of this folder, a lane's own or one beside it. */
export function readRowRecord(dir: string): UpRecord | OnRecord | null {
  return readUpRecord(dir) ?? readOnRecord(dir);
}

/** The app of the config's `apps` a row's record is for, by its platform. */
export function recordedApps(record: UpRecord | OnRecord): LaneApps | undefined {
  if (!('appName' in record)) return record.apps;
  return record.appName === null ? undefined : { [record.platform]: record.appName };
}

/** Every platform `up` brought the lane up for; none for a lane with the project's data only, or one `up` never ran for. */
export function upPlatforms(record: UpRecord | null): ProjectPlatform[] {
  if (!record) return [];
  return record.platforms ?? (record.platform === null ? [] : [record.platform]);
}

/**
 * The platform to read a lane's config for: the one `up` ran for last, null for a lane with the project's data only,
 * and the lane's device's platform when `up` never ran for it.
 */
export function configPlatform(
  record: UpRecord | null,
  lane: { device: { platform: Platform } | null } | null,
): ProjectPlatform | null | undefined {
  return record ? record.platform : lane?.device?.platform;
}

/**
 * The folder a wake runs `up` from: the one holding the agentlane.json `up` last read for the lane, which can sit below
 * the git root the lane is keyed by; the lane's worktree when no record names one, or that folder is gone.
 */
export function wakeFolder(stateDir: string, lane: { id: string; worktree: string }): string {
  const config = readUpRecord(laneDir(stateDir, lane.id))?.config;
  const folder = config ? path.dirname(config) : null;
  return folder !== null && fs.existsSync(folder) ? folder : lane.worktree;
}

function writeRecord(file: string, record: UpRecord | OnRecord): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${String(process.pid)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

export function writeUpRecord(dir: string, record: UpRecord): void {
  writeRecord(recordFile(dir), record);
}

export function writeOnRecord(dir: string, record: OnRecord): void {
  writeRecord(onRecordFile(dir), record);
}

function writeRowRecord(dir: string, record: UpRecord | OnRecord): void {
  if ('name' in record) writeOnRecord(dir, record);
  else writeUpRecord(dir, record);
}

/**
 * Notes that the lane's own phone or browser of `platform` was given back while the lane stays up: what `up` recorded of
 * the app on that phone goes, and `platform` counts as not up, so what needs it brings it up again.
 */
export function noteGivenBack(dir: string, platform: ProjectPlatform, now: number): void {
  const record = readUpRecord(dir);
  if (!record || !upPlatforms(record).includes(platform)) return;
  const next: UpRecord = {
    ...record,
    released: [...new Set([...(record.released ?? []), platform])],
    unready: [...(record.unready ?? []).filter(u => u.platform !== platform), { platform }],
    updatedAt: now,
  };
  if (platform !== 'web') {
    Object.assign(next, { bundleId: null, launch: null, pinned: false });
    delete next.reversed;
    delete next.installed;
    delete next.app;
    delete next.appStamp;
    delete next.appNotFound;
  }
  writeUpRecord(dir, next);
}

/** The ids of the lane folders in the state folder, of lanes running and ended. */
export function laneFolderIds(stateDir: string): string[] {
  try {
    return fs.readdirSync(lanesRoot(stateDir)).filter(name => LANE_ID.test(name));
  } catch {
    return [];
  }
}

/** Removes the folders of lanes not in `liveIds` untouched for LANE_FILES_KEEP_MS, but not one a recorder may still write in. */
export function pruneLaneDirs(stateDir: string, liveIds: ReadonlySet<string>, now: number): string[] {
  const root = lanesRoot(stateDir);
  const removed: string[] = [];
  for (const name of laneFolderIds(stateDir)) {
    if (liveIds.has(name)) continue;
    const dir = path.join(root, name);
    try {
      if (now - fs.statSync(dir).mtimeMs < LANE_FILES_KEEP_MS || deviceRecordingMarked(evidenceDir(dir))) continue;
      fs.rmSync(dir, { recursive: true, force: true });
      removed.push(name);
    } catch {
      continue;
    }
  }
  return removed;
}

/**
 * Prunes everything kept per ended lane (its lane folder and its driver files, and those of the phones and browsers beside
 * its own) after the registry's 7 days, and the links to its Maestro runs that the lane's maestro made where Maestro
 * writes them. Returns the lanes.
 */
export function pruneEndedLaneFiles(
  stateDir: string,
  liveIds: ReadonlySet<string>,
  now: number,
  env: NodeJS.ProcessEnv,
): string[] {
  const lanes = new Map(laneFolderIds(stateDir).map(id => [id, notedTie(stateDir, id)?.lane ?? id]));
  const removed = [...pruneLaneDirs(stateDir, liveIds, now), ...pruneDriverFiles(stateDir, liveIds, now, LANE_FILES_KEEP_MS)];
  sweepMaestroRunLinks(env, lanesRoot(stateDir));
  return [...new Set(removed.map(id => lanes.get(id) ?? id))];
}
