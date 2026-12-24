import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { BackendDevice, DeviceBackend, DeviceDisk, Platform } from '../devices/backend.ts';
import { DeviceRunningError } from '../devices/backend.ts';
import { dataDir } from '../driver/install.ts';
import { CLI, FORMER, TOOL } from '../name.ts';
import { allLeases } from './leases.ts';
import {
  databasePath,
  isFormerRegistryDir,
  isPoolName,
  isRegistryName,
  registryDirs,
  templatePlaceName,
  templateSetupName,
} from './paths.ts';
import { UsageError } from './refusal.ts';
import { tieOf } from './screens.ts';
import { optInt, optText, Store, text } from './store.ts';
import { allTemplates, discardTemplate } from './templates.ts';

export interface FreePoolDevice {
  name: string;
  platform: Platform;
  id: string;
  deviceTypeName: string;
  runtimeName: string;
  state: 'booted' | 'changing' | 'shutdown' | 'missing';
}

/** A template new devices are copied from, or what the making of one left. */
export interface PrunableTemplate extends FreePoolDevice {
  /** The process that ended before it had made it; null for one that is made. */
  leftBy: number | null;
}

export interface KeptPoolDevice {
  name: string;
  platform: Platform;
  id: string | null;
  laneId: string | null;
  registry: string | null;
  reason: string;
}

export interface UnrecordedDevice {
  name: string;
  platform: Platform;
  id: string;
  stopped: boolean;
  disk: DeviceDisk | null;
}

export interface PruneListing {
  stateDir: string;
  free: FreePoolDevice[];
  /** The devices new ones are copied from, which no lane holds. */
  templates: PrunableTemplate[];
  kept: KeptPoolDevice[];
  unrecorded: UnrecordedDevice[];
}

export type PruneOutcome = 'deleted' | 'forgotten' | 'kept' | 'failed';

export interface PruneResult {
  device: FreePoolDevice;
  outcome: PruneOutcome;
  detail: string | null;
}

export interface OrphanDevice {
  name: string;
  platform: Platform;
  id: string;
  paths: string[];
  bytes: number | null;
}

export interface Leftover {
  kind: 'downloads' | 'build-cache';
  path: string;
  repository: string | null;
  bytes: number;
}

export interface PruneReport {
  stateDir: string;
  registries: string[];
  free: FreePoolDevice[];
  templates: PrunableTemplate[];
  kept: KeptPoolDevice[];
  orphans: OrphanDevice[];
  leftovers: Leftover[];
  leftoversKept: string | null;
}

export type SweepOutcome = 'deleted' | 'gone' | 'kept' | 'failed';

export interface OrphanResult {
  device: OrphanDevice;
  outcome: SweepOutcome;
  detail: string | null;
}

export interface LeftoverResult {
  leftover: Leftover;
  outcome: SweepOutcome;
  detail: string | null;
}

export interface PruneContext {
  env: NodeJS.ProcessEnv;
  cwd: string;
  lockWaitMs: number;
}

type Backends = Partial<Record<Platform, DeviceBackend>>;

const NOUN: Readonly<Record<Platform, string>> = { ios: 'simulator', android: 'emulator' };

const DELETING = '.deleting-';

const REMOVING = '.removing-';

const NOT_SHUT_DOWN = 'it is no longer shut down';

export function requireHome(env: NodeJS.ProcessEnv): void {
  if (env.HOME && path.isAbsolute(env.HOME)) return;
  throw new UsageError(
    'prune needs HOME to find every registry and download folder on this machine',
    'set HOME to your home folder',
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function noTool(platform: Platform): string {
  return `this machine has no ${NOUN[platform]} tool to check it with`;
}

const DOING = new Map([
  ['shutdown', 'shutting it down'],
  ['delete', 'deleting it'],
]);

interface LaneName {
  id: string;
  /** The lane, with the name it has the device under when that is beside its own phone. */
  shown: string;
}

function laneName(db: DatabaseSync, row: string): LaneName {
  const tie = tieOf(db, row);
  return tie ? { id: tie.lane, shown: `lane ${tie.lane} (${tie.name})` } : { id: row, shown: `lane ${row}` };
}

function leaseHolder(db: DatabaseSync, work: string, pid: number, row: string | null): string {
  if (work === 'borrow') {
    return `a run that borrowed it for ${row === null ? 'lane unknown' : laneName(db, row).shown} (pid ${String(pid)})`;
  }
  return `a process ${DOING.get(work) ?? 'working on it'} (pid ${String(pid)})`;
}

function readTogether<T>(db: DatabaseSync, read: () => T): T {
  if (db.isTransaction) return read();
  db.exec('BEGIN');
  try {
    return read();
  } finally {
    db.exec('COMMIT');
  }
}

function stateOf(device: BackendDevice | undefined): FreePoolDevice['state'] {
  if (device === undefined) return 'missing';
  if (device.booted) return 'booted';
  return device.stopped === true ? 'shutdown' : 'changing';
}

/** Lists what prune can delete; `interrupted` names the templates whose maker ended before it had made them. */
export function listPrunable(
  store: Store | null,
  dir: string,
  backends: Backends,
  interrupted: ReadonlySet<string | null> = new Set(),
): PruneListing {
  const listing: PruneListing = { stateDir: dir, free: [], templates: [], kept: [], unrecorded: [] };
  const listed = new Map<Platform, Map<string, BackendDevice> | Error>();
  for (const backend of Object.values(backends)) {
    try {
      listed.set(backend.platform, new Map(backend.list().map(d => [d.id, d])));
    } catch (error) {
      listed.set(backend.platform, error instanceof Error ? error : new Error(String(error)));
    }
  }
  const recorded = new Set<string>();
  const { rows, leases, templates } = store
    ? readTogether(store.db, () => ({
        rows: store.db
          .prepare('SELECT * FROM devices ORDER BY created_at, name')
          .all()
          .map(row => {
            const holder = optText(row, 'claim_id');
            return { row, lane: holder === null ? null : laneName(store.db, holder) };
          }),
        leases: allLeases(store.db).map(l => ({ ...l, heldBy: leaseHolder(store.db, l.work, l.holder.pid, l.lane) })),
        templates: allTemplates(store.db),
      }))
    : { rows: [], leases: [], templates: [] };
  const standIns = new Set([
    ...leases.map(lease => lease.reservation),
    ...templates.flatMap(t => (t.name === null ? [] : [templatePlaceName(t.name)])),
  ]);
  for (const { row, lane } of rows) {
    const name = text(row, 'name');
    const platform = text(row, 'platform') as Platform;
    const id = optText(row, 'device_id');
    const laneId = lane?.id ?? null;
    recorded.add(`${platform} ${name}`);
    if (id !== null) recorded.add(`${platform} ${id}`);
    if (standIns.has(name)) continue;
    const keep = (reason: string) => listing.kept.push({ name, platform, id, laneId, registry: dir, reason });
    const devices = listed.get(platform);
    if (lane) keep(`held by ${lane.shown}`);
    else if (id === null) keep('a claim is creating it');
    else if (!isPoolName(platform, name)) keep('its name is not a pool name');
    else if (devices === undefined) keep(noTool(platform));
    else if (devices instanceof Error) keep(`could not list the ${NOUN[platform]}s: ${devices.message}`);
    else {
      const device = devices.get(id);
      if (device && device.name !== name) keep(`${id} is named ${device.name} now`);
      else {
        listing.free.push({
          name,
          platform,
          id,
          deviceTypeName: text(row, 'device_type_name'),
          runtimeName: text(row, 'runtime_name'),
          state: stateOf(device),
        });
      }
    }
  }
  for (const { name, platform, id, heldBy } of leases) {
    recorded.add(`${platform} ${name}`);
    recorded.add(`${platform} ${id}`);
    listing.kept.push({
      name,
      platform,
      id,
      laneId: null,
      registry: dir,
      reason: `held by ${heldBy}`,
    });
  }
  for (const { name, platform, id, spec, state, maker } of templates) {
    if (name === null) continue;
    recorded.add(`${platform} ${name}`);
    recorded.add(`${platform} ${templateSetupName(name)}`);
    const keep = (reason: string) => listing.kept.push({ name, platform, id, laneId: null, registry: dir, reason });
    const devices = listed.get(platform);
    const leftBy = state === 'making' && interrupted.has(name) ? (maker?.pid ?? null) : null;
    if (state === 'making' && leftBy === null) {
      keep(`a process is making it, to copy new ${NOUN[platform]}s from (pid ${String(maker?.pid ?? 'unknown')})`);
    } else if (state === 'wanted' && rows.some(({ row }) => text(row, 'name') === templatePlaceName(name))) {
      keep('it was not made, and the sweep deletes what is left of it');
    } else if (devices === undefined) keep(noTool(platform));
    else if (devices instanceof Error) keep(`could not list the ${NOUN[platform]}s: ${devices.message}`);
    else {
      const named = (wanted: string) => [...devices.values()].find(d => d.name === wanted);
      const device = (leftBy === null ? undefined : named(templateSetupName(name))) ?? named(name);
      if (id === null && device === undefined && leftBy === null) continue;
      const { deviceTypeName, runtimeName } = spec;
      const state = stateOf(device);
      listing.templates.push({ name, platform, id: id ?? device?.id ?? '', deviceTypeName, runtimeName, state, leftBy });
    }
  }
  for (const [platform, devices] of listed) {
    if (devices instanceof Error) continue;
    for (const d of devices.values()) {
      if (recorded.has(`${platform} ${d.id}`) || recorded.has(`${platform} ${d.name}`)) continue;
      if (isRegistryName(platform, d.name)) {
        listing.unrecorded.push({ name: d.name, platform, id: d.id, stopped: d.stopped === true, disk: d.disk ?? null });
      }
    }
  }
  listing.unrecorded.sort((a, b) => a.platform.localeCompare(b.platform) || a.name.localeCompare(b.name));
  return listing;
}

export function deletePoolDevice(db: DatabaseSync, backend: DeviceBackend | undefined, device: FreePoolDevice): PruneResult {
  const result = (outcome: PruneOutcome, detail: string | null = null): PruneResult => ({ device, outcome, detail });
  const row = db.prepare('SELECT * FROM devices WHERE name = ?').get(device.name);
  if (!row || optText(row, 'device_id') !== device.id || text(row, 'platform') !== device.platform) {
    return result('kept', 'its registry record changed after the listing');
  }
  const laneId = optText(row, 'claim_id');
  if (laneId !== null) return result('kept', `${laneName(db, laneId).shown} claimed it after the listing`);
  if (!isPoolName(device.platform, device.name)) return result('kept', 'its name is not a pool name');
  if (!backend) return result('kept', noTool(device.platform));
  let present: BackendDevice | undefined;
  try {
    present = backend.list().find(d => d.id === device.id);
  } catch (error) {
    return result('failed', `could not list the ${NOUN[device.platform]}s: ${messageOf(error)}`);
  }
  if (present && present.name !== device.name) return result('kept', `${device.id} is named ${present.name} now`);
  if (present) {
    try {
      if (present.stopped !== true) backend.shutdown(device.id);
      backend.delete(device.id);
    } catch (error) {
      return result('failed', messageOf(error));
    }
  }
  db.prepare('DELETE FROM devices WHERE name = ?').run(device.name);
  return present ? result('deleted') : result('forgotten', 'it no longer exists');
}

function isRunning(device: FreePoolDevice): boolean {
  return device.state === 'booted' || device.state === 'changing';
}

/** Deletes a template, which `forget` first takes out of the registry, so that no process copies it as it goes. */
export function deleteTemplate(backend: DeviceBackend | undefined, device: FreePoolDevice, forget: () => boolean): PruneResult {
  const result = (outcome: PruneOutcome, detail: string | null = null): PruneResult => ({ device, outcome, detail });
  if (!backend) return result('kept', noTool(device.platform));
  if (isRunning(device)) return result('kept', 'it is running');
  if (!forget()) return result('kept', 'its registry record changed after the listing');
  if (device.state === 'missing') return result('forgotten', 'it no longer exists');
  try {
    backend.delete(device.id, 'refuse');
  } catch (error) {
    return error instanceof DeviceRunningError ? result('kept', NOT_SHUT_DOWN) : result('failed', messageOf(error));
  }
  return result('deleted');
}

/** Deletes the devices that the making of a template left when its process ended, then has `end` record it; null when it goes on. */
export function deleteHalfMade(
  backend: DeviceBackend | undefined,
  device: PrunableTemplate,
  end: (() => void) | null,
): PruneResult {
  const result = (outcome: PruneOutcome, detail: string | null = null): PruneResult => ({ device, outcome, detail });
  if (!backend) return result('kept', noTool(device.platform));
  if (end === null) return result('kept', 'its registry record changed after the listing');
  try {
    discardTemplate(backend, device.name);
    end();
  } catch (error) {
    return result('failed', messageOf(error));
  }
  return result('deleted');
}

export function diskBytes(paths: readonly string[]): number {
  let total = 0;
  const pending = [...paths];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(next);
    } catch {
      continue;
    }
    total += stat.blocks * 512;
    if (!stat.isDirectory()) continue;
    try {
      for (const entry of fs.readdirSync(next)) pending.push(path.join(next, entry));
    } catch {
      continue;
    }
  }
  return total;
}

interface RegistryFolder {
  dir: string;
  former: boolean;
  identity: string;
}

function fileIdentity(file: string): string | null {
  try {
    const stat = fs.statSync(file);
    return `${String(stat.dev)}:${String(stat.ino)}`;
  } catch {
    return null;
  }
}

function distinctRegistries(env: NodeJS.ProcessEnv, dirs: readonly string[]): RegistryFolder[] {
  const byIdentity = new Map<string, RegistryFolder>();
  for (const dir of dirs) {
    const former = isFormerRegistryDir(env, dir);
    const identity = fileIdentity(databasePath(dir)) ?? `absent ${dir}`;
    const seen = byIdentity.get(identity);
    if (seen) seen.former ||= former;
    else byIdentity.set(identity, { dir, former, identity });
  }
  return [...byIdentity.values()];
}

interface OpenRegistry {
  store: Store;
  former: boolean;
}

function openRegistries(env: NodeJS.ProcessEnv, dirs: readonly string[], lockWaitMs: number): OpenRegistry[] {
  const opened: OpenRegistry[] = [];
  try {
    const folders = distinctRegistries(env, dirs).sort((a, b) => a.identity.localeCompare(b.identity));
    for (const { dir, former } of folders) {
      const store = Store.openExisting(dir, lockWaitMs);
      if (store) opened.push({ store, former });
    }
  } catch (error) {
    closeAll(opened);
    throw error;
  }
  return opened;
}

function closeAll(opened: readonly OpenRegistry[]): void {
  for (const { store } of opened) store.close();
}

function underLocks<T>(opened: readonly OpenRegistry[], body: () => T): T {
  const [first, ...rest] = opened;
  return first ? first.store.write(() => underLocks(rest, body)) : body();
}

interface Recorded {
  lane: LaneName | null;
  holder: string | null;
}

const RECORDS_OF = `
  SELECT claim_id AS lane, NULL AS work, NULL AS pid, NULL AS borrowed_for, CASE WHEN claim_id IS NULL THEN 2 ELSE 0 END AS rank
    FROM devices WHERE name IN (?, ?) OR device_id IN (?, ?)
  UNION ALL
  SELECT NULL, work, holder_pid, lane, 1 FROM device_leases WHERE name IN (?, ?) OR device_id IN (?, ?)
  UNION ALL
  SELECT NULL, NULL, NULL, NULL, 2 FROM device_templates WHERE ? IN (name, name || '${templateSetupName('')}') OR device_id = ?
  ORDER BY rank LIMIT 1`;

function recordOf(store: Store, name: string, id: string): Recorded | null {
  const row = store.db.prepare(RECORDS_OF).get(name, id, name, id, name, id, name, id, name, id);
  if (!row) return null;
  const work = optText(row, 'work');
  const pid = optInt(row, 'pid');
  const lane = optText(row, 'lane');
  return {
    lane: lane === null ? null : laneName(store.db, lane),
    holder: work === null || pid === null ? null : leaseHolder(store.db, work, pid, optText(row, 'borrowed_for')),
  };
}

const FOLDER_COLUMNS = [
  'SELECT project_root AS folder FROM claims',
  'SELECT worktree AS folder FROM claims',
  'SELECT worktree AS folder FROM history',
  'SELECT worktree AS folder FROM queue',
  'SELECT worktree AS folder FROM resources',
  'SELECT worktree AS folder FROM browsers',
].join(' UNION ');

function foldersOf(store: Store): string[] {
  return store.db
    .prepare(FOLDER_COLUMNS)
    .all()
    .map(row => text(row, 'folder'));
}

function lanesIn(store: Store): string[] {
  const lanes = store.db
    .prepare('SELECT id FROM claims WHERE id NOT IN (SELECT claim_id FROM lane_screens) ORDER BY created_at')
    .all();
  const queued = store.db.prepare('SELECT ticket FROM queue ORDER BY ticket').all();
  return [...lanes.map(row => `lane ${text(row, 'id')}`), ...queued.map(() => 'a claim waiting in the queue')];
}

function gitCommonDir(env: NodeJS.ProcessEnv, folder: string): string | null {
  if (!fs.existsSync(folder)) return null;
  const result = spawnSync('git', ['-C', folder, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
    encoding: 'utf8',
    env,
  });
  if (result.status !== 0) return null;
  try {
    return fs.realpathSync(result.stdout.trim());
  } catch {
    return null;
  }
}

function withAsideCopies(target: string): string[] {
  const parent = path.dirname(target);
  const base = path.basename(target);
  let names: string[];
  try {
    names = fs.readdirSync(parent);
  } catch {
    return [];
  }
  return names
    .filter(name => name === base || name.startsWith(`${base}${DELETING}`) || name.startsWith(`${base}${REMOVING}`))
    .sort()
    .map(name => path.join(parent, name));
}

function repositoryOf(commonDir: string): string {
  return path.basename(commonDir) === '.git' ? path.dirname(commonDir) : commonDir;
}

export function formerLeftovers(env: NodeJS.ProcessEnv, commonDirs: readonly string[]): Leftover[] {
  const found: Omit<Leftover, 'bytes'>[] = [];
  for (const target of withAsideCopies(downloadsDir(env))) found.push({ kind: 'downloads', path: target, repository: null });
  for (const common of [...new Set(commonDirs)].sort()) {
    for (const target of withAsideCopies(path.join(common, FORMER.tool, 'build-cache'))) {
      found.push({ kind: 'build-cache', path: target, repository: repositoryOf(common) });
    }
  }
  return found
    .filter(leftover => isLeftoverPath(env, leftover))
    .map(leftover => ({ ...leftover, bytes: diskBytes([leftover.path]) }));
}

function formerLanesReason(dir: string, lanes: readonly string[]): string {
  return `the registry in ${dir}, which 0.2.x may use, has ${lanes.join(', ')}, which may be 0.2.x's; prune deletes what 0.2.x left once no such registry has lanes`;
}

function formerLanesIn(opened: readonly OpenRegistry[]): string | null {
  for (const { store, former } of opened) {
    const lanes = former ? lanesIn(store) : [];
    if (lanes.length > 0) return formerLanesReason(store.dir, lanes);
  }
  return null;
}

export function reportPrunable(listing: PruneListing, ctx: PruneContext): PruneReport {
  requireHome(ctx.env);
  const dirs = registryDirs(ctx.env);
  const report: PruneReport = {
    stateDir: listing.stateDir,
    registries: distinctRegistries(ctx.env, dirs).map(folder => folder.dir),
    free: listing.free,
    templates: listing.templates,
    kept: [...listing.kept],
    orphans: [],
    leftovers: [],
    leftoversKept: null,
  };
  const folders = new Set<string>([ctx.cwd]);
  let opened: OpenRegistry[] = [];
  let unreadable: string | null = null;
  try {
    opened = openRegistries(ctx.env, dirs, ctx.lockWaitMs);
  } catch (error) {
    unreadable = messageOf(error);
  }
  try {
    const inUse = fileIdentity(databasePath(listing.stateDir));
    const others = opened.filter(({ store }) => inUse === null || fileIdentity(databasePath(store.dir)) !== inUse);
    for (const d of listing.unrecorded) {
      const keep = (reason: string, laneId: string | null = null, registry: string | null = null) =>
        report.kept.push({ name: d.name, platform: d.platform, id: d.id, laneId, registry, reason });
      if (unreadable !== null) {
        keep(`could not read every registry on this Mac: ${unreadable}`);
        continue;
      }
      const elsewhere = others
        .map(({ store }) => ({ dir: store.dir, record: recordOf(store, d.name, d.id) }))
        .find(found => found.record !== null);
      if (elsewhere?.record) {
        const { lane, holder } = elsewhere.record;
        const by = lane?.shown ?? holder;
        keep(
          by === null ? `the registry in ${elsewhere.dir} records it` : `held by ${by} in the registry in ${elsewhere.dir}`,
          lane?.id ?? null,
          elsewhere.dir,
        );
      } else if (!d.stopped) keep('no registry records it, but it is not shut down, so something may be using it');
      else {
        const paths = d.disk?.paths ?? [];
        report.orphans.push({
          name: d.name,
          platform: d.platform,
          id: d.id,
          paths,
          bytes: d.disk?.bytes ?? (paths.length > 0 ? diskBytes(paths) : null),
        });
      }
    }
    for (const { store } of opened) for (const folder of foldersOf(store)) folders.add(folder);
    report.leftoversKept =
      unreadable === null ? formerLanesIn(opened) : `could not read every registry on this Mac: ${unreadable}`;
  } finally {
    closeAll(opened);
  }
  const commonDirs = [...folders].map(folder => gitCommonDir(ctx.env, folder)).filter((dir): dir is string => dir !== null);
  report.leftovers = formerLeftovers(ctx.env, commonDirs);
  return report;
}

export function deleteOrphan(ctx: PruneContext, backend: DeviceBackend | undefined, device: OrphanDevice): OrphanResult {
  requireHome(ctx.env);
  const result = (outcome: SweepOutcome, detail: string | null = null): OrphanResult => ({ device, outcome, detail });
  if (!backend) return result('kept', noTool(device.platform));
  let checked: OrphanResult | null;
  let opened: OpenRegistry[] = [];
  try {
    opened = openRegistries(ctx.env, registryDirs(ctx.env), ctx.lockWaitMs);
    checked = underLocks(opened, (): OrphanResult | null => {
      for (const { store } of opened) {
        const record = recordOf(store, device.name, device.id);
        if (!record) continue;
        const now = record.holder === null ? 'records it now' : `now records it as held by ${record.holder}`;
        return result('kept', `the registry in ${store.dir} ${now}`);
      }
      let present: BackendDevice | undefined;
      try {
        present = backend.list().find(d => d.id === device.id);
      } catch (error) {
        return result('failed', `could not list the ${NOUN[device.platform]}s: ${messageOf(error)}`);
      }
      if (!present) return result('gone', 'it no longer exists');
      if (present.name !== device.name) return result('kept', `${device.id} is named ${present.name} now`);
      if (present.stopped !== true) return result('kept', NOT_SHUT_DOWN);
      return null;
    });
  } catch (error) {
    return result('failed', messageOf(error));
  } finally {
    closeAll(opened);
  }
  if (checked) return checked;
  try {
    backend.delete(device.id, 'refuse');
  } catch (error) {
    if (error instanceof DeviceRunningError) return result('kept', NOT_SHUT_DOWN);
    return result('failed', messageOf(error));
  }
  return result('deleted');
}

function downloadsDir(env: NodeJS.ProcessEnv): string {
  return path.join(path.dirname(dataDir(env)), FORMER.tool);
}

interface AsideMark {
  at: number;
  mark: typeof DELETING | typeof REMOVING;
}

function markIn(name: string): AsideMark | null {
  let first: AsideMark | null = null;
  for (const mark of [DELETING, REMOVING] as const) {
    const at = name.indexOf(mark);
    if (at >= 0 && (first === null || at < first.at)) first = { at, mark };
  }
  return first;
}

function withoutAside(name: string): string {
  const found = markIn(name);
  return found === null ? name : name.slice(0, found.at);
}

function isAsideName(target: string): boolean {
  return markIn(path.basename(target)) !== null;
}

function isBeingRemoved(target: string): boolean {
  return markIn(path.basename(target))?.mark === REMOVING;
}

function originalOf(aside: string): string {
  return path.join(path.dirname(aside), withoutAside(path.basename(aside)));
}

function asideName(target: string, mark: AsideMark['mark'], now: number): string {
  return `${target}${mark}${String(now)}-${randomBytes(3).toString('hex')}`;
}

const STAMPED = /^(\d+)-[0-9a-f]{6}$/;

function movedAsideAt(aside: string): number {
  const name = path.basename(aside);
  const found = markIn(name);
  const stamp = found === null ? null : STAMPED.exec(name.slice(found.at + found.mark.length));
  const ms = stamp === null ? NaN : Number(stamp[1]);
  return Number.isSafeInteger(ms) ? ms : -1;
}

function isMissing(target: string): boolean {
  try {
    fs.lstatSync(target);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
  return false;
}

function resolvesLiterally(target: string, anchor: string): boolean {
  try {
    fs.lstatSync(target);
  } catch {
    return true;
  }
  try {
    return fs.realpathSync(target) === path.join(fs.realpathSync(anchor), path.relative(anchor, target));
  } catch {
    return false;
  }
}

function isLeftoverPath(env: NodeJS.ProcessEnv, leftover: Pick<Leftover, 'kind' | 'path'>): boolean {
  const { kind, path: target } = leftover;
  if (!path.isAbsolute(target) || path.normalize(target) !== target) return false;
  const parent = path.dirname(target);
  if (kind === 'downloads') {
    return (
      parent === path.dirname(downloadsDir(env)) &&
      withoutAside(path.basename(target)) === FORMER.tool &&
      resolvesLiterally(target, parent)
    );
  }
  const common = path.dirname(parent);
  return (
    withoutAside(path.basename(target)) === 'build-cache' &&
    path.basename(parent) === FORMER.tool &&
    gitCommonDir(env, common) === common &&
    resolvesLiterally(target, common)
  );
}

function removeIfEmpty(dir: string): void {
  try {
    fs.rmdirSync(dir);
  } catch {
    return;
  }
}

export interface AsideLeftover {
  leftover: Leftover;
  aside: string;
}

export type LeftoverStep = LeftoverResult | AsideLeftover;

function openFormerRegistries(ctx: PruneContext): OpenRegistry[] {
  const dirs = registryDirs(ctx.env).filter(dir => isFormerRegistryDir(ctx.env, dir));
  return openRegistries(ctx.env, dirs, ctx.lockWaitMs);
}

function underFormerLocks<T extends object>(
  ctx: PruneContext,
  body: (opened: readonly OpenRegistry[]) => T,
  failed: (error: unknown) => T,
): T {
  let opened: OpenRegistry[] = [];
  const ran: { result?: T } = {};
  try {
    opened = openFormerRegistries(ctx);
    return underLocks(opened, () => (ran.result = body(opened)));
  } catch (error) {
    return ran.result ?? failed(error);
  } finally {
    closeAll(opened);
  }
}

const REFUSED = 'refused: it is not a folder 0.2.x leaves';

function moveAside(env: NodeJS.ProcessEnv, leftover: Leftover): LeftoverStep {
  const done = (outcome: SweepOutcome, detail: string): LeftoverResult => ({ leftover, outcome, detail });
  if (!isLeftoverPath(env, leftover)) return done('failed', REFUSED);
  if (!fs.existsSync(leftover.path)) return done('gone', 'it no longer exists');
  if (isAsideName(leftover.path)) return { leftover, aside: leftover.path };
  const aside = asideName(leftover.path, DELETING, Date.now());
  try {
    fs.renameSync(leftover.path, aside);
  } catch (error) {
    return done('failed', messageOf(error));
  }
  return { leftover, aside };
}

function asFound(leftover: Leftover, why: string): LeftoverStep {
  return isAsideName(leftover.path) ? { leftover, aside: leftover.path } : { leftover, outcome: 'kept', detail: why };
}

export function moveLeftoversAside(ctx: PruneContext, leftovers: readonly Leftover[]): LeftoverStep[] {
  requireHome(ctx.env);
  if (leftovers.length === 0) return [];
  return underFormerLocks(
    ctx,
    (opened): LeftoverStep[] => {
      const blocked = formerLanesIn(opened);
      return blocked === null
        ? leftovers.map(leftover => moveAside(ctx.env, leftover))
        : putBack(
            ctx.env,
            leftovers.map(leftover => asFound(leftover, blocked)),
            blocked,
          );
    },
    error => leftovers.map(leftover => ({ leftover, outcome: 'failed', detail: messageOf(error) })),
  );
}

function renameBack(env: NodeJS.ProcessEnv, { leftover, aside }: AsideLeftover): string | null {
  const original = originalOf(aside);
  if (
    !isLeftoverPath(env, { kind: leftover.kind, path: aside }) ||
    !isLeftoverPath(env, { kind: leftover.kind, path: original })
  ) {
    return REFUSED;
  }
  try {
    fs.renameSync(aside, original);
  } catch (error) {
    return messageOf(error);
  }
  return null;
}

function movedByThisRun({ leftover, aside }: AsideLeftover): boolean {
  return leftover.path !== aside;
}

function restoreFirst(a: AsideLeftover, b: AsideLeftover): number {
  return Number(movedByThisRun(b)) - Number(movedByThisRun(a)) || movedAsideAt(b.aside) - movedAsideAt(a.aside);
}

function vanished(copy: AsideLeftover): LeftoverResult {
  const { leftover, aside } = copy;
  return { leftover, outcome: 'gone', detail: movedByThisRun(copy) ? `${aside} no longer exists` : 'it no longer exists' };
}

function putBack(env: NodeJS.ProcessEnv, steps: readonly LeftoverStep[], why: string): LeftoverResult[] {
  const tried = new Map<AsideLeftover, string | null>();
  const restorable = steps.filter(isAside).filter(copy => !isBeingRemoved(copy.aside));
  for (const copy of restorable.sort(restoreFirst)) {
    if (isMissing(copy.aside) || !isMissing(originalOf(copy.aside))) continue;
    tried.set(copy, renameBack(env, copy));
  }
  return steps.map(step => {
    if (!isAside(step)) return step;
    const { leftover, aside } = step;
    const original = originalOf(aside);
    const kept = (detail: string): LeftoverResult => ({ leftover, outcome: 'kept', detail });
    const error = tried.get(step);
    if (error === null) return kept(movedByThisRun(step) ? why : `${why}; put back at ${original}`);
    if (isMissing(aside)) return vanished(step);
    if (error !== undefined) return kept(`${why}; it stays at ${aside}: ${error}`);
    if (isBeingRemoved(aside)) return kept(why);
    return kept(`${why}; ${original} exists again, so the old copy stays at ${aside}`);
  });
}

interface Removal {
  leftover: Leftover;
  removing: string;
}

function takeForRemoval(env: NodeJS.ProcessEnv, copy: AsideLeftover): LeftoverResult | Removal {
  const { leftover, aside } = copy;
  if (isBeingRemoved(aside)) return { leftover, removing: aside };
  if (!isLeftoverPath(env, { kind: leftover.kind, path: aside })) return { leftover, outcome: 'failed', detail: REFUSED };
  const removing = asideName(originalOf(aside), REMOVING, Date.now());
  try {
    fs.renameSync(aside, removing);
  } catch (error) {
    return isMissing(aside) ? vanished(copy) : { leftover, outcome: 'failed', detail: `${aside}: ${messageOf(error)}` };
  }
  return { leftover, removing };
}

function remove(env: NodeJS.ProcessEnv, { leftover, removing }: Removal): LeftoverResult {
  if (!isLeftoverPath(env, { kind: leftover.kind, path: removing })) {
    return { leftover, outcome: 'failed', detail: `${removing}: ${REFUSED}` };
  }
  try {
    fs.rmSync(removing, { recursive: true, force: true });
  } catch (error) {
    return { leftover, outcome: 'failed', detail: `${removing}: ${messageOf(error)}` };
  }
  if (leftover.kind === 'build-cache') removeIfEmpty(path.dirname(leftover.path));
  return { leftover, outcome: 'deleted', detail: null };
}

function isAside(step: LeftoverStep): step is AsideLeftover {
  return 'aside' in step;
}

function isRemoval(step: LeftoverResult | Removal): step is Removal {
  return 'removing' in step;
}

export function finishLeftovers(ctx: PruneContext, steps: readonly LeftoverStep[]): LeftoverResult[] {
  requireHome(ctx.env);
  if (!steps.some(isAside)) return steps.filter((step): step is LeftoverResult => !isAside(step));
  const restore = (why: string) => putBack(ctx.env, steps, why);
  const checked = underFormerLocks<(LeftoverResult | Removal)[]>(
    ctx,
    opened => {
      const blocked = formerLanesIn(opened);
      return blocked === null
        ? steps.map(step => (isAside(step) ? takeForRemoval(ctx.env, step) : step))
        : restore(`${blocked}, found after it was moved aside`);
    },
    error => restore(`could not check every registry 0.2.x may use: ${messageOf(error)}`),
  );
  return checked.map(step => (isRemoval(step) ? remove(ctx.env, step) : step));
}

export function deleteLeftovers(ctx: PruneContext, leftovers: readonly Leftover[]): LeftoverResult[] {
  return finishLeftovers(ctx, moveLeftoversAside(ctx, leftovers));
}

export function putBackAsideCopies(ctx: PruneContext, leftovers: readonly Leftover[]): LeftoverResult[] {
  requireHome(ctx.env);
  const copies: AsideLeftover[] = leftovers
    .filter(leftover => isAsideName(leftover.path) && !isBeingRemoved(leftover.path))
    .map(leftover => ({ leftover, aside: leftover.path }));
  if (copies.length === 0) return [];
  return underFormerLocks(
    ctx,
    opened => {
      const blocked = formerLanesIn(opened);
      return blocked === null ? [] : putBack(ctx.env, copies, blocked);
    },
    error => putBack(ctx.env, copies, `could not check every registry 0.2.x may use: ${messageOf(error)}`),
  );
}

export function formatBytes(bytes: number | null): string {
  if (bytes === null) return 'size unknown';
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  return `${String(Math.ceil(bytes / 1e3))} kB`;
}

function totalBytes(items: readonly { bytes: number | null }[]): string {
  return formatBytes(items.reduce((sum, item) => sum + (item.bytes ?? 0), 0));
}

function shownId(d: { name: string; id: string | null }): string {
  return d.id === null || d.id === d.name ? '' : `  ${d.id}`;
}

const STATE: Readonly<Record<FreePoolDevice['state'], string>> = {
  shutdown: 'shutdown',
  booted: 'booted, so it is shut down first',
  changing: 'starting or stopping, so it is shut down first',
  missing: 'already deleted, so only its record goes',
};

function describeLeftover(l: Leftover): string {
  return l.kind === 'downloads' ? "0.2.x's Maestro and browser downloads" : `0.2.x's build cache for ${l.repository ?? ''}`;
}

function plural(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? '' : 's'}`;
}

function templateState(d: PrunableTemplate): string {
  if (d.leftBy !== null) return `half made by a process that has ended (pid ${String(d.leftBy)})`;
  return isRunning(d) ? `running, though ${TOOL} never boots it, so it is kept` : STATE[d.state];
}

export function renderPruneReport(report: PruneReport, deleting: boolean): string {
  const lines = [`${TOOL} registry: ${report.stateDir}`];
  const others = report.registries.filter(dir => dir !== report.stateDir);
  if (others.length > 0) lines.push(`also checked: ${others.join(', ')}`);
  lines.push('');
  const { free, templates, kept, orphans, leftovers } = report;
  const listed = (d: FreePoolDevice, state = STATE[d.state]) =>
    `  ${d.name}  ${NOUN[d.platform]}  ${d.deviceTypeName}, ${d.runtimeName}${shownId(d)}  ${state}`;
  if (free.length === 0) lines.push('no pool device is free to delete');
  else {
    lines.push(`pool devices no lane holds (${String(free.length)}):`);
    for (const d of free) lines.push(listed(d));
  }
  if (templates.length > 0) {
    lines.push('', `templates, which new pool devices are copied from (${String(templates.length)}):`);
    for (const d of templates) lines.push(listed(d, templateState(d)));
  }
  if (kept.length > 0) {
    lines.push('', `kept (${String(kept.length)}):`);
    for (const d of kept) lines.push(`  ${d.name}  ${NOUN[d.platform]}${shownId(d)}  ${d.reason}`);
  }
  if (orphans.length > 0) {
    lines.push('', `named like pool devices but in no registry on this Mac (${String(orphans.length)}, ${totalBytes(orphans)}):`);
    for (const d of orphans) lines.push(`  ${d.name}  ${NOUN[d.platform]}${shownId(d)}  ${formatBytes(d.bytes)}`);
  }
  if (leftovers.length > 0) {
    lines.push('', `what 0.2.x left (${String(leftovers.length)}, ${totalBytes(leftovers)}):`);
    for (const l of leftovers) lines.push(`  ${l.path}  ${describeLeftover(l)}  ${formatBytes(l.bytes)}`);
    if (report.leftoversKept !== null) lines.push(`  kept: ${report.leftoversKept}`);
  }
  const offered = [
    free.length > 0 ? `the ${plural(free.length, 'pool device')} no lane holds` : null,
    templates.length > 0 ? `the ${plural(templates.length, 'template')}` : null,
    orphans.length > 0 ? `the ${plural(orphans.length, 'device')} no registry records` : null,
    leftovers.length > 0 && report.leftoversKept === null ? 'what 0.2.x left' : null,
  ].filter((part): part is string => part !== null);
  if (!deleting && offered.length > 0) {
    const last = offered.pop() ?? '';
    lines.push('', `${CLI} prune --yes deletes ${offered.length > 0 ? `${offered.join(', ')} and ${last}` : last}`);
  }
  return `${lines.join('\n')}\n`;
}

export function describePruneResult(r: PruneResult): string {
  const { name, platform } = r.device;
  switch (r.outcome) {
    case 'deleted':
      return `deleted ${name} (${NOUN[platform]}${r.device.id === name ? '' : ` ${r.device.id}`})`;
    case 'forgotten':
      return `forgot ${name}: ${r.detail ?? ''}`;
    case 'kept':
      return `kept ${name}: ${r.detail ?? ''}`;
    case 'failed':
      return `could not delete ${name}: ${r.detail ?? ''}`;
  }
}

function describeSweep(what: string, size: number | null, outcome: SweepOutcome, detail: string | null): string {
  switch (outcome) {
    case 'deleted':
      return `deleted ${what} (${formatBytes(size)})`;
    case 'gone':
      return `skipped ${what}: ${detail ?? ''}`;
    case 'kept':
      return `kept ${what}: ${detail ?? ''}`;
    case 'failed':
      return `could not delete ${what}: ${detail ?? ''}`;
  }
}

export function describeOrphanResult(r: OrphanResult): string {
  const { name, platform, id } = r.device;
  return describeSweep(`${name} (${NOUN[platform]}${id === name ? '' : ` ${id}`})`, r.device.bytes, r.outcome, r.detail);
}

export function describeLeftoverResult(r: LeftoverResult): string {
  return describeSweep(r.leftover.path, r.leftover.bytes, r.outcome, r.detail);
}
