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
import { loadProjectConfig, type LaunchMode, type ProjectPlatform } from '../project/config.ts';
import type { ProcessIdentity } from '../processes.ts';
import { LAST_CALL_FILE, lanesRoot, UP_FILE } from '../registry/paths.ts';
import { notedTie, type LaneScreen } from '../registry/screens.ts';
import type { ServiceSystem } from '../services/system.ts';
import { HISTORY_KEEP_MS } from '../registry/registry.ts';
import type { Phone } from './phone-type.ts';

export { isEnding, noteEnding } from '../registry/ending.ts';

export const LANE_FILES_KEEP_MS = HISTORY_KEEP_MS;

/** A phone or browser `up` brought a lane up for. */
export interface UpFor {
  /** The name `--on` takes. */
  name: string;
  platform: ProjectPlatform;
  /** Which of the config's `apps` runs there; null for the project's one app. */
  app: string | null;
  /** The config `up` read for it; absent from a record that kept one for the whole lane. */
  config?: string;
}

/**
 * How the last `up` for a phone or browser of a lane went, as far as its lane has to know: `ready` once it ended so, `under
 * way` while it runs, `failed` when it ended otherwise. One of a lane that has more than its own row can be `put away`, and
 * starts what it alone needs as it comes back. `gone` is one the lane doesn't have now.
 */
export type UpStanding = 'ready' | 'under way' | 'failed' | 'put away' | 'gone';

/** What a lane is up for, now. */
export interface LaneUp extends UpFor {
  config: string;
  standing: UpStanding;
  /** As `UpRecord.openedOn` has it for this one; absent where nothing says. */
  opened?: string | null;
}

/** What `up` wrote for one app on a phone that another app has since, which stays noted until it is cleared there. */
export interface LeftByApp {
  bundleId: string;
  /** The phone's id. */
  device: string;
  /** Whether it was launched with a bundler pin in its defaults. */
  pinned: boolean;
  /** The names in its defaults that its dials were written under. */
  dials: string[];
  /** The emulator ports reverse-forwarded for it. */
  reversed: number[];
}

/** What is still to be said of the app data on a row's phone. */
export interface DataNote {
  /**
   * Set as `up` takes data off the phone that isn't its own, until an `up` for it ends ready: whether the phone had an app
   * of its own before, whose data is `lost`, or is `new`.
   */
  cleared?: 'lost' | 'new';
  /** Set as `up` gets a phone with data that isn't its own, until it has taken that off. */
  owed?: boolean;
  /** What a wake told its caller of the data, until a call on the phone goes through. */
  say?: string;
  /** The device whose data a call has told of. */
  told?: string;
}

export interface UpRecord {
  version: 1;
  lane: string;
  /** The config `up` read last for the lane's own phone or browser, or for the first beside them while it has neither. */
  config: string;
  /** Those of its own phone and browser that `up` read another config for. */
  configs?: Partial<Record<ProjectPlatform, string>>;
  /** Set while `config` is what `up` worked out for a project without one and hasn't written yet. */
  unwritten?: {
    /** Whether an `up` that worked it out also made this lane, and not one that found it here. */
    madeLane: boolean;
  };
  /**
   * The platform `up` ran for last on the lane's own phone or browser; null while it has run for neither, as for a lane
   * with the project's data only, or one whose every phone and browser is in `beside`.
   */
  platform: ProjectPlatform | null;
  /** The platforms of the lane's own phone and browser that `up` brought up: it can hold both at once, or neither. */
  platforms?: ProjectPlatform[];
  /**
   * The platforms whose own phone or browser the lane has no more, as after `release --on`: their services still run for
   * the lane, and what brings a parked lane back starts those again without a phone or browser.
   */
  released?: ProjectPlatform[];
  /**
   * The platform of an own phone that only `claim` gave the lane, once the lane came back without it: it counts as the
   * lane's until the lane has a phone of its own again or it is given back, as one of `platforms` does.
   */
  lostClaim?: Platform;
  /**
   * What `up` brought up beside the lane's own phone and browser, whose `on.json` has the rest. One that was given back
   * stays, since its services still run for the lane as those of `released` do.
   */
  beside?: UpFor[];
  /** The mobile app's; null for a web lane. */
  bundleId: string | null;
  launch: LaunchMode | null;
  pinned: boolean;
  /** The names in the app's defaults that `up` wrote its dials under. Absent from a record an older version wrote. */
  dials?: string[];
  /** The emulator ports `up` reverse-forwarded to the Mac, which release removes. */
  reversed?: number[];
  /** What is still on the phone of other apps `up` launched there before. */
  leftByApps?: LeftByApp[];
  /**
   * The service that the app or website now open on this row's phone or browser was opened on: an app's bundler, null for an
   * app with none, and a website's server. Null also before the first is opened. Absent for one an older version opened.
   */
  openedOn?: Partial<Record<ProjectPlatform, string | null>>;
  /** The iOS build `up` installed last, so doctor can tell when another build replaced it. */
  installed?: InstalledBuild;
  /**
   * The file `up` last installed the app from on the lane's device: the build's output or the build cache's copy of it.
   * Absent when the app there came from elsewhere, as with no build hook, or a build hook that installs it and no output.
   */
  app?: string;
  /** `app` as `up` installed it, and the device it installed it on, so exec can tell a build made there since. */
  appStamp?: AppStamp;
  /** When the build hook ran that made `app` in a project without a build cache; absent for any other app. */
  built?: BuildTime;
  /** The file `up` last installed the app from when it then found no `bundleId` on the lane's device; `app` is then absent. */
  appNotFound?: { file: string; bundleId: string };
  /** The device type `--device-type` named for the lane's own phone, which it has again each time it comes back. */
  deviceType?: string;
  /**
   * The platforms whose phone or browser here was added beside another for the same app, for a second user: `up` leaves the
   * signin hook, which most projects write for one test user, out there until `--signin` asks for it.
   */
  startsSignedOut?: ProjectPlatform[];
  /** Set once `--signin` had the hook run on such a phone, which each `up` then does. A browser keeps the sign-in it got. */
  hookSignsIn?: boolean;
  /** What is still to be said of the app data on this row's phone. */
  appData?: DataNote;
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
  /** Which `up` that was: one that started later for the same phone or browser has another. */
  run?: string;
  /**
   * How that up ended where it didn't get to look at what it had brought up, as `doctor` does: it failed at work on it, or
   * was refused before it had it, as without room, and changed nothing on it.
   */
  ended?: 'failed' | 'refused';
}

/**
 * What `up` records of a phone or browser beside the lane's own, in the folder of its row, as `UpRecord` does for the
 * lane's: `lane` is the lane's id and `platform` this one's platform. It is never in an `up.json`: agentlane 0.8.0 and
 * earlier end such a row as a lane, and run the project's teardown hook for a lane with an `up.json`.
 */
export interface OnRecord extends Omit<UpRecord, 'unwritten' | 'configs' | 'platforms' | 'released' | 'lostClaim' | 'beside'> {
  /** The name `--on` takes. */
  name: string;
  platform: ProjectPlatform;
  /** Which app of the project's `apps` runs there; null for the project's one app. */
  appName: string | null;
  /** The phone it had last; absent for a browser. */
  phone?: Phone;
}

function sameProcess(a: ProcessIdentity, b: ProcessIdentity): boolean {
  return a.pid === b.pid && a.start === b.start;
}

/** The record's unready platforms as an `up` for `platform` starts in `by`'s process. */
export function upStarting(
  previous: Pick<UpRecord, 'unready'> | null,
  platform: ProjectPlatform | null,
  by: ProcessIdentity | undefined,
  run: string,
): Pick<UpRecord, 'unready'> {
  const others = (previous?.unready ?? []).filter(u => u.platform !== platform);
  const unready = platform === null ? others : [...others, { platform, ...(by ? { by } : {}), run }];
  return unready.length > 0 ? { unready } : {};
}

/**
 * Notes that `by`'s process brings `platform` back to the row of this folder, as attempt `run`, though the `up` for it hasn't
 * begun, so that no call takes it for one the lane came back without. Returns what takes that back, once that `up` hasn't
 * noted itself in its place.
 */
export function noteComing(dir: string, platform: ProjectPlatform, by: ProcessIdentity, run: string): () => void {
  let before: Unready | undefined;
  changeRowRecord(dir, record => {
    before = record.unready?.find(u => u.platform === platform);
    return { ...record, ...upStarting(record, platform, by, run) };
  });
  return () => {
    changeRowRecord(dir, record => {
      const { unready = [], ...rest } = record;
      if (unready.find(u => u.platform === platform)?.run !== run) return record;
      const others = unready.filter(u => u.platform !== platform);
      const now = before ? [...others, before] : others;
      return { ...rest, ...(now.length > 0 ? { unready: now } : {}) } as typeof record;
    });
  };
}

/** Whether the `up` called `run` is still the last that started for `platform` on the row of this folder. */
export function isLastUp(dir: string, platform: ProjectPlatform, run: string): boolean {
  return readRowRecord(dir)?.unready?.find(u => u.platform === platform)?.run === run;
}

/**
 * Notes how the `up` for `platform` that ran in `by`'s process ended: ready takes the platform out of the unready ones,
 * anything else leaves it there with no process running it. An up for it that started since decides instead, as it ends, and
 * one that was refused leaves what an earlier one noted.
 */
export function upEnded(
  dir: string,
  platform: ProjectPlatform,
  by: ProcessIdentity | undefined,
  ready: boolean,
  now: number,
  ended?: Unready['ended'],
): void {
  changeRowRecord(dir, record => {
    const unready = record.unready ?? [];
    const entry = unready.find(u => u.platform === platform);
    if (entry?.by && !(by && sameProcess(entry.by, by))) return record;
    if (ready ? entry === undefined : entry !== undefined && entry.by === undefined && ended !== 'failed') return record;
    const others = unready.filter(u => u.platform !== platform);
    const next = { ...record, updatedAt: now };
    const kept = ready ? others : [...others, { platform, ...(ended ? { ended } : {}) }];
    if (kept.length > 0) next.unready = kept;
    else delete next.unready;
    return next;
  });
}

/**
 * Whether the last `up` for `platform` failed, ended not ready, or had its process end before it did; false while it
 * runs, and for a record from an older version, which kept no such note.
 */
export function lastUpFailed(
  record: Pick<UpRecord, 'unready'>,
  platform: ProjectPlatform,
  system: Pick<ServiceSystem, 'running'>,
): boolean {
  const entry = (record.unready ?? []).find(u => u.platform === platform);
  if (!entry) return false;
  return !entry.by || !stillRuns(system, entry.by);
}

/**
 * How the last `up` for `platform` ended when it didn't end ready: one that failed or was cut off left undone some of what it
 * was for, which no look at the phone or browser shows, and one that ended not ready did all of it. Null for one that is
 * ready or still at work.
 */
export function endOfLastUp(
  record: Pick<UpRecord, 'unready'>,
  platform: ProjectPlatform,
  system: Pick<ServiceSystem, 'running'>,
): 'failed' | 'refused' | 'not ready' | null {
  const entry = (record.unready ?? []).find(u => u.platform === platform);
  if (!entry) return null;
  if (entry.by) return stillRuns(system, entry.by) ? null : 'failed';
  return entry.ended ?? 'not ready';
}

/** Whether a process an `up` noted runs; one that was killed doesn't, also while its parent hasn't collected it. */
export function stillRuns(system: Pick<ServiceSystem, 'running'>, { pid, start }: ProcessIdentity): boolean {
  return system.running([pid])?.get(pid) === start;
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

export interface BuildTime {
  began: number;
  ended: number;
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
  return path.join(dir, UP_FILE);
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

/** The platforms `up` brought the lane's own phone and browser up for; none for a lane `up` never ran for. */
export function upPlatforms(record: UpRecord | null): ProjectPlatform[] {
  if (!record) return [];
  return record.platforms ?? (record.platform === null ? [] : [record.platform]);
}

/** The platforms of the own phone and browser `up` left the lane with: those of `upPlatforms` it hasn't given back. */
export function ownPlatforms(record: UpRecord | null): ProjectPlatform[] {
  return upPlatforms(record).filter(platform => !(record?.released ?? []).includes(platform));
}

/** The config `up` read for the row's phone or browser of `platform`, or without one the last it read there. */
export function configOf(record: UpRecord | OnRecord, platform?: ProjectPlatform | null): string {
  const own = platform && 'configs' in record ? record.configs[platform] : undefined;
  return own ?? record.config;
}

/** What the lane's record has beside its own phone and browser, each with its config. */
export function laneBeside(record: UpRecord | null): (UpFor & { config: string })[] {
  if (!record) return [];
  return (record.beside ?? []).map(up => ({ ...up, config: up.config ?? record.config }));
}

/**
 * Everything the lane's record says `up` brought it up for: its own phone and browser, those beside them, and those it gave
 * back since. None for a lane with the project's data only.
 */
export function laneUpFor(record: UpRecord | null): (UpFor & { config: string })[] {
  if (!record) return [];
  const own = [...new Set([...upPlatforms(record), ...(record.released ?? [])])];
  return [
    ...own.map(platform => ({ name: platform, platform, app: null, config: configOf(record, platform) })),
    ...laneBeside(record),
  ];
}

/** Every config that a phone or browser of the lane was brought up with, the lane's own first. */
export function configsOf(record: UpRecord): string[] {
  return [...new Set([record.config, ...laneUpFor(record).map(up => up.config)])];
}

/**
 * The configs that what a lane has in common goes by, the usual one first: those of the phones and browsers it still has, by
 * its `screens`, or of those it gave back once it has none. None for a lane `up` never ran in.
 */
export function laneConfigs(stateDir: string, record: UpRecord | null, screens: readonly LaneScreen[]): string[] {
  if (!record) return [];
  const own = ownPlatforms(record).toSorted((a, b) => Number(b === record.platform) - Number(a === record.platform));
  const beside = screens.filter(s => !s.own).flatMap(({ row }) => readOnRecord(laneDir(stateDir, row.id))?.config ?? []);
  const held = [...own.map(platform => configOf(record, platform)), ...beside];
  return held.length > 0 ? [...new Set(held)] : configsOf(record);
}

/** The first of a lane's `laneConfigs` that can be read, else the first, which says why it can't; null for none. */
export function laneConfigFile(stateDir: string, record: UpRecord | null, screens: readonly LaneScreen[]): string | null {
  const files = laneConfigs(stateDir, record, screens);
  const isReadable = (file: string) => {
    try {
      loadProjectConfig(file);
      return true;
    } catch {
      return false;
    }
  };
  return (files.length > 1 ? files.find(isReadable) : undefined) ?? files[0] ?? null;
}

/**
 * What the lane is up for, which is what its services, shared services and data are for, and how far each got. `screens`
 * are its phones and browsers now: those beside its own count by them, since the `up` of agentlane 0.8.0 and earlier drops
 * them from the lane's record. The phone the lane came back without counts as one whose `up` failed.
 */
export function laneUps(
  stateDir: string,
  record: UpRecord | null,
  screens: readonly LaneScreen[],
  system: Pick<ServiceSystem, 'running'>,
): LaneUp[] {
  const standing = (known: Pick<UpRecord, 'unready'> | null, platform: ProjectPlatform): UpStanding => {
    const entry = known?.unready?.find(u => u.platform === platform);
    if (known && !entry) return 'ready';
    return entry?.by && stillRuns(system, entry.by) ? 'under way' : 'failed';
  };
  const held = screens.flatMap(({ name, platform, app, own, row, state }): LaneUp[] => {
    const known = own ? record : readOnRecord(laneDir(stateDir, row.id));
    if (own && !upPlatforms(record).includes(platform)) return [];
    const config = known ? configOf(known, platform) : record?.config;
    if (config === undefined) return [];
    const appName = app ?? (known && 'appName' in known ? known.appName : null);
    const away = state === 'put away' && (!own || screens.some(screen => !screen.own));
    const opened = known?.openedOn?.[platform];
    const at = away ? 'put away' : state === 'lost' ? 'failed' : standing(known, platform);
    return [{ name, platform, app: appName, config, standing: at, ...(opened === undefined ? {} : { opened }) }];
  });
  const gone = laneUpFor(record).filter(up => !held.some(h => h.name === up.name));
  return [...held, ...gone.map(up => ({ ...up, standing: 'gone' as const }))];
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
 * The folder a wake runs `up` from: the one holding the agentlane.json `up` last read for the row, or for its phone or
 * browser of `platform`, which can sit below the git root the lane is keyed by; the lane's worktree when no record names
 * one, or that folder is gone.
 */
export function wakeFolder(stateDir: string, row: { id: string; worktree: string }, platform?: ProjectPlatform | null): string {
  const record = readRowRecord(laneDir(stateDir, row.id));
  const folder = record ? path.dirname(configOf(record, platform)) : null;
  return folder !== null && fs.existsSync(folder) ? folder : row.worktree;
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

const RECORD_LOCK_POLL_MS = 5;
/** How long a change of a record may take before the process making it counts as gone: each is one read and one write. */
const RECORD_LOCK_MS = 2000;

/** Runs `work` while no other process changes the records of the folder `dir`, as two `up`s in one lane do at once. */
function changingAlone<T>(dir: string, work: () => T): T {
  const lock = path.join(dir, 'record.lock');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx', 0o600));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const since = fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs;
    if (since !== undefined && Date.now() - since > RECORD_LOCK_MS) fs.rmSync(lock, { force: true });
    else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RECORD_LOCK_POLL_MS);
  }
  try {
    return work();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/** Replaces the lane's record with what `change` makes of it, null while it has none. */
export function changeUpRecord(dir: string, change: (record: UpRecord | null) => UpRecord): void {
  changingAlone(dir, () => {
    writeUpRecord(dir, change(readUpRecord(dir)));
  });
}

/** Replaces what `up` recorded for the row of this folder, a lane's own or one beside it, if it recorded anything. */
export function changeRowRecord(dir: string, change: <R extends UpRecord | OnRecord>(record: R) => R): void {
  if (readRowRecord(dir) === null) return;
  changingAlone(dir, () => {
    const record = readRowRecord(dir);
    if (record === null) return;
    const next = change(record);
    if (next === record) return;
    if ('name' in next) writeOnRecord(dir, next);
    else writeUpRecord(dir, next);
  });
}

/**
 * Notes that the lane's own phone or browser of `platform` was given back while the lane stays up: what `up` recorded of
 * the app on that phone goes, and `platform` counts as not up, so what needs it brings it up again. A phone the lane had
 * come back without `stays` counted, where the `up` that gave it one again takes that back.
 */
export function noteGivenBack(
  dir: string,
  platform: ProjectPlatform,
  now: number,
  { stays = false }: { stays?: boolean } = {},
): void {
  const known = readUpRecord(dir);
  if (!known) return;
  if (known.lostClaim !== undefined && platform !== 'web') changeUpRecord(dir, record => withoutLostClaim(record ?? known));
  if (!upPlatforms(known).includes(platform)) return;
  changeUpRecord(dir, previous => {
    const record = previous ?? known;
    const next: UpRecord = {
      ...record,
      ...(stays ? {} : { released: [...new Set([...(record.released ?? []), platform])] }),
      unready: [...(record.unready ?? []).filter(u => u.platform !== platform), { platform }],
      updatedAt: now,
    };
    return platform === 'web' ? next : withoutPhone(next);
  });
}

function withoutLostClaim(record: UpRecord): UpRecord {
  const next = { ...record };
  delete next.lostClaim;
  return next;
}

/** The record without what `up` noted of the app on the lane's own phone, which the lane has no more. */
export function withoutPhone(record: UpRecord): UpRecord {
  const next: UpRecord = { ...record, bundleId: null, launch: null, pinned: false };
  delete next.dials;
  delete next.reversed;
  delete next.leftByApps;
  delete next.installed;
  delete next.app;
  delete next.appStamp;
  delete next.built;
  delete next.appNotFound;
  delete next.deviceType;
  delete next.hookSignsIn;
  delete next.appData;
  return next;
}

/** Whether what `up` brought up here for `platform` was added for a second user, and so starts signed out. */
export function startsSignedOut(record: Pick<UpRecord, 'startsSignedOut'> | null, platform: ProjectPlatform): boolean {
  return record?.startsSignedOut?.includes(platform) ?? false;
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
