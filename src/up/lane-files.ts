import fs from 'node:fs';
import path from 'node:path';
import type { InstalledBuild } from '../devices/variant.ts';
import { sweepMaestroRunLinks } from '../driver/maestro-runs.ts';
import { pruneDriverFiles } from '../driver/paths.ts';
import { deviceRecordingMarked } from '../evidence/files.ts';
import { evidenceDir } from '../hooks/env.ts';
import type { Platform } from '../devices/backend.ts';
import type { LaunchMode, ProjectPlatform } from '../project/config.ts';
import { lanesRoot } from '../registry/paths.ts';
import { HISTORY_KEEP_MS } from '../registry/registry.ts';

export const LANE_FILES_KEEP_MS = HISTORY_KEEP_MS;

export interface UpRecord {
  version: 1;
  lane: string;
  config: string;
  /** The platform `up` ran for last; null while `up --no-app` alone has run for the lane, which has the project's data only. */
  platform: ProjectPlatform | null;
  /** Every platform `up` brought this lane up for: a lane can hold a device and a browser at once, or neither. */
  platforms?: ProjectPlatform[];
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
  /**
   * The platforms the last `up` for each has not brought up ready: up adds its platform as it starts and takes it out
   * once doctor passes, so one that failed, ended not ready or is still running stays. Absent from a record an older
   * version wrote.
   */
  unready?: ProjectPlatform[];
  updatedAt: number;
}

/** Takes `platform` out of the record's unready ones, once an `up` for it has ended ready. */
export function markReady(dir: string, platform: ProjectPlatform, now: number): void {
  const record = readUpRecord(dir);
  if (!record?.unready?.includes(platform)) return;
  const unready = record.unready.filter(p => p !== platform);
  const next: UpRecord = { ...record, updatedAt: now };
  if (unready.length > 0) next.unready = unready;
  else delete next.unready;
  writeUpRecord(dir, next);
}

/** Whether the last `up` for `platform` ended ready; true for a record from an older version, which kept no such note. */
export function endedReady(record: UpRecord, platform: ProjectPlatform): boolean {
  return !(record.unready ?? []).includes(platform);
}

/** What tells a build apart from another written to the same path: its size and latest change. */
export interface FileStamp {
  size: number;
  mtimeMs: number;
}

export interface AppStamp extends FileStamp {
  /** The id of the simulator or emulator `up` installed the file on. */
  device: string;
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

const LANE_ID = /^[0-9a-f]{8}$/;

export function laneDir(stateDir: string, laneId: string): string {
  if (!LANE_ID.test(laneId)) throw new Error(`'${laneId}' is not a lane id`);
  return path.join(lanesRoot(stateDir), laneId);
}

export function lastCallFile(dir: string): string {
  return path.join(dir, 'last-call.json');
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

export function readUpRecord(dir: string): UpRecord | null {
  try {
    const raw = JSON.parse(fs.readFileSync(recordFile(dir), 'utf8')) as Partial<UpRecord>;
    return raw.version === 1 ? (raw as UpRecord) : null;
  } catch {
    return null;
  }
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

export function writeUpRecord(dir: string, record: UpRecord): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = recordFile(dir);
  const tmp = `${file}.${String(process.pid)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
  fs.renameSync(tmp, file);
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
 * Prunes everything kept per ended lane (its lane folder and its driver files) after the registry's 7 days, and the
 * links to its Maestro runs that the lane's maestro made where Maestro writes them.
 */
export function pruneEndedLaneFiles(
  stateDir: string,
  liveIds: ReadonlySet<string>,
  now: number,
  env: NodeJS.ProcessEnv,
): string[] {
  const removed = new Set([
    ...pruneLaneDirs(stateDir, liveIds, now),
    ...pruneDriverFiles(stateDir, liveIds, now, LANE_FILES_KEEP_MS),
  ]);
  sweepMaestroRunLinks(env, lanesRoot(stateDir));
  return [...removed];
}
