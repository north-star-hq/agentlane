import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { ALL_ON_NAME, ON_NAME_PATTERN, RESERVED_ON_NAMES } from '../on-names.ts';
import type { ProjectPlatform } from '../project/config.ts';
import { dropHold, readHold, writeHold } from './holds.ts';
import { dropCheck, readCheck } from './owner-checks.ts';
import type { LanePark } from './parks.ts';
import { readPark } from './parks.ts';
import { lanesRoot } from './paths.ts';
import { UsageError } from './refusal.ts';
import { besideKey, loadLane } from './rows.ts';
import type { Row } from './store.ts';
import { int, optInt, optText, text } from './store.ts';
import type { Lane } from './types.ts';

/** `put away`: it gave its phone back or stopped its browser, stays the lane's, and comes back when it is next used. */
export type ScreenState = 'running' | 'put away';

/** A phone or browser of a lane, under the name `--on` takes. */
export interface LaneScreen {
  name: string;
  platform: ProjectPlatform;
  /** The app of the project's `apps` it was added for; null when none was named. */
  app: string | null;
  /** Whether the lane's own row holds it, with the lane's ports, services and data. */
  own: boolean;
  /**
   * The registry row that holds it, which its driver, logs, browser session and evidence go by: the lane's own, or a row
   * beside it with a phone or a browser and their ports, and none of the lane's services or resources.
   */
  row: Lane;
  state: ScreenState;
  /** How the row was parked, and what comes back; null while it is awake. */
  park: LanePark | null;
}

/** What ties a row beside a lane's own to its lane. */
export interface ScreenTie {
  lane: string;
  name: string;
  platform: ProjectPlatform;
  app: string | null;
}

const BESIDE = `SELECT c.*, s.lane_id, s.name AS on_name, s.platform AS on_platform, s.app AS on_app
  FROM lane_screens s JOIN claims c ON c.id = s.claim_id`;

/** The rows beside the lane's own, oldest first, each with the columns of `claims` and those `tieFrom` reads. */
export function besideRows(db: DatabaseSync, laneId: string): Row[] {
  return db.prepare(`${BESIDE} WHERE s.lane_id = ? ORDER BY c.created_at, s.name`).all(laneId);
}

/** The rows whose lane has ended without them, as when agentlane 0.8.0 or earlier ended it. */
export function leftRows(db: DatabaseSync): Row[] {
  return db.prepare(`${BESIDE} WHERE s.lane_id NOT IN (SELECT id FROM claims) ORDER BY c.created_at, s.name`).all();
}

export function tieFrom(row: Row): ScreenTie {
  return {
    lane: text(row, 'lane_id'),
    name: text(row, 'on_name'),
    platform: text(row, 'on_platform') as ProjectPlatform,
    app: optText(row, 'on_app'),
  };
}

/** What ties row `id` to its lane; null for a lane's own row. */
export function tieOf(db: DatabaseSync, id: string): ScreenTie | null {
  const row = db
    .prepare('SELECT lane_id, name AS on_name, platform AS on_platform, app AS on_app FROM lane_screens WHERE claim_id = ?')
    .get(id);
  return row ? tieFrom(row) : null;
}

/** A row in words: its lane, or its name and lane when it stands beside the lane's own. */
export function describeRow(id: string, tie: Pick<ScreenTie, 'lane' | 'name'> | null): string {
  return tie ? `${tie.name} of lane ${tie.lane}` : `lane ${id}`;
}

export function insertTie(db: DatabaseSync, id: string, tie: ScreenTie): void {
  db.prepare('INSERT INTO lane_screens (claim_id, lane_id, name, platform, app) VALUES (?, ?, ?, ?, ?)').run(
    id,
    tie.lane,
    tie.name,
    tie.platform,
    tie.app,
  );
}

/** Every phone and browser of the lane, its own row's first, those that were put away included. */
export function screensOf(db: DatabaseSync, laneId: string): LaneScreen[] {
  const own = loadLane(db, laneId);
  if (!own) return [];
  const park = readPark(db, laneId);
  const screens: LaneScreen[] = [];
  const phone = own.device ?? park?.restarts.device;
  if (phone) {
    const state = own.device ? 'running' : 'put away';
    screens.push({ name: phone.platform, platform: phone.platform, app: null, own: true, row: own, state, park });
  }
  if (own.browser) {
    const state = park?.state === 'parked' && park.restarts.browser !== null ? 'put away' : 'running';
    screens.push({ name: 'web', platform: 'web', app: null, own: true, row: own, state, park });
  }
  for (const found of besideRows(db, laneId)) {
    const row = loadLane(db, text(found, 'id'));
    if (!row) continue;
    const { name, platform, app } = tieFrom(found);
    const rowPark = readPark(db, row.id);
    const away = platform === 'web' ? rowPark?.state === 'parked' : row.device === null;
    screens.push({ name, platform, app, own: false, row, state: away ? 'put away' : 'running', park: rowPark });
  }
  return screens;
}

export type FoundScreen = { kind: 'found'; screen: LaneScreen } | { kind: 'none' } | { kind: 'several'; screens: LaneScreen[] };

/** The phone or browser `name` means: the one called that, or for a platform's name the only one of that platform. */
export function findScreen(screens: readonly LaneScreen[], name: string): FoundScreen {
  const named = screens.find(s => s.name === name);
  if (named) return { kind: 'found', screen: named };
  const ofPlatform = screens.filter(s => s.platform === name);
  const [only] = ofPlatform;
  if (!only) return { kind: 'none' };
  return ofPlatform.length === 1 ? { kind: 'found', screen: only } : { kind: 'several', screens: ofPlatform };
}

/** Refuses a name a phone or browser of `platform` can't be given. */
export function checkName(name: string, platform: ProjectPlatform): void {
  if (name === platform) return;
  if (name === ALL_ON_NAME) {
    throw new UsageError(`nothing can be called '${name}', which means every phone and browser of the lane`, 'pick another name');
  }
  if (RESERVED_ON_NAMES.includes(name)) {
    throw new UsageError(
      `'${name}' is the name of the ${name} platform, so ${platform === 'web' ? 'a browser' : `an ${platform} phone`} can't be called that`,
      `pick another name, or ${platform}`,
    );
  }
  if (!new RegExp(ON_NAME_PATTERN).test(name)) {
    throw new UsageError(
      `'${name}' can't name a phone or browser`,
      'use lowercase letters, digits and dashes, starting with a letter',
    );
  }
}

/** How far the registry's last use of a row may trail its lane's before the two are brought level. */
const TRAIL_MS = 60_000;

const ASTRAY = `SELECT DISTINCT o.id FROM lane_screens s
  JOIN claims f ON f.id = s.claim_id
  JOIN claims o ON o.id = s.lane_id
  LEFT JOIN owner_checks fc ON fc.claim_id = f.id
  LEFT JOIN owner_checks oc ON oc.claim_id = o.id AND oc.owner_key = o.owner_key
  LEFT JOIN holds fh ON fh.claim_id = f.id AND fh.owner_key = f.owner_key
  LEFT JOIN holds oh ON oh.claim_id = o.id AND oh.owner_key = o.owner_key
  WHERE f.owner_key != o.owner_key || '#' || s.name OR f.owner_kind != o.owner_kind
    OR f.owner_pid IS NOT o.owner_pid OR f.owner_start IS NOT o.owner_start
    OR ABS(f.last_used_at - o.last_used_at) > ${String(TRAIL_MS)}
    OR (fc.gone IS NOT NULL AND oc.gone IS NULL)
    OR fh.until IS NOT oh.until OR fh.reason IS NOT oh.reason`;

/**
 * The lanes with a row beside their own that doesn't have their owner, last use or hold, as after agentlane 0.8.0 or
 * earlier, which knows nothing of such rows, took a call on the lane, held it, or gave it back to its session.
 */
export function astray(db: DatabaseSync): string[] {
  return db
    .prepare(ASTRAY)
    .all()
    .map(row => text(row, 'id'));
}

export function hasBeside(db: DatabaseSync, laneId: string): boolean {
  return db.prepare('SELECT 1 FROM lane_screens WHERE lane_id = ? LIMIT 1').get(laneId) !== undefined;
}

/** Frees `key` in `worktree` for a row of a newer lane, by renaming a row left there by a lane that ended without it. */
function moveAside(db: DatabaseSync, key: string, worktree: string, id: string): void {
  db.prepare(`UPDATE claims SET owner_key = owner_key || '~' || id WHERE owner_key = ? AND worktree = ? AND id != ?`).run(
    key,
    worktree,
    id,
  );
}

/** The owner key of the row called `name` beside `lane`'s own, free for row `id` to take. */
export function freeKey(db: DatabaseSync, lane: Row, name: string, id: string): string {
  const key = besideKey(text(lane, 'owner_key'), name);
  moveAside(db, key, text(lane, 'worktree'), id);
  return key;
}

/**
 * Gives the rows beside the lane's own its owner, hold and last use, and the lane the latest use of any of them, so
 * whatever judges a row by itself, as an older agentlane's sweep does, judges it as the lane.
 */
export function alignBeside(db: DatabaseSync, laneId: string): void {
  const beside = besideRows(db, laneId);
  const lane = beside.length > 0 ? db.prepare('SELECT * FROM claims WHERE id = ?').get(laneId) : undefined;
  if (!lane) return;
  const latest = [lane, ...beside].reduce((a, b) => (int(b, 'last_used_at') > int(a, 'last_used_at') ? b : a));
  const laneKey = text(lane, 'owner_key');
  const gone = readCheck(db, laneId, laneKey)?.gone ?? null;
  const hold = readHold(db, laneId, laneKey, 0);
  const use = db.prepare('UPDATE claims SET last_used_at = ?, last_action = ? WHERE id = ?');
  const own = db.prepare('UPDATE claims SET owner_key = ?, owner_kind = ?, owner_pid = ?, owner_start = ? WHERE id = ?');
  for (const row of beside) {
    const id = text(row, 'id');
    const key = freeKey(db, lane, text(row, 'on_name'), id);
    own.run(key, text(lane, 'owner_kind'), optInt(lane, 'owner_pid'), optText(lane, 'owner_start'), id);
    if (!gone) dropCheck(db, id);
    if (hold) writeHold(db, id, key, hold);
    else db.prepare('DELETE FROM holds WHERE claim_id = ?').run(id);
  }
  for (const row of [lane, ...beside]) use.run(int(latest, 'last_used_at'), text(latest, 'last_action'), text(row, 'id'));
}

/** Ends the hold on the lane and on the rows beside its own; true when the lane had one. */
export function dropHolds(db: DatabaseSync, laneId: string, laneKey: string): boolean {
  db.prepare('DELETE FROM holds WHERE claim_id IN (SELECT claim_id FROM lane_screens WHERE lane_id = ?)').run(laneId);
  return dropHold(db, laneId, laneKey);
}

interface RowMark {
  id: string;
  /** `tagOf` the row's token. */
  tag: string;
}

/** In a row's folder: the lane it stands beside, when it is not the lane's own, and the lane's other rows. */
interface RowsFile {
  version: 1;
  of: Pick<ScreenTie, 'lane' | 'name'> | null;
  rows: RowMark[];
}

/** What stands for a lane's token in a file: enough to tell the lane from a later one of the same id, and no way in. */
export function tagOf(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 16);
}

function rowsFile(stateDir: string, id: string): string {
  return path.join(lanesRoot(stateDir), id, 'rows.json');
}

function writeRowsFile(stateDir: string, id: string, content: RowsFile): void {
  const file = rowsFile(stateDir, id);
  const tmp = `${file}.${String(process.pid)}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, JSON.stringify(content), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    fs.rmSync(tmp, { force: true });
  }
}

function readRowsFile(stateDir: string, id: string): RowsFile | null {
  try {
    const raw = JSON.parse(fs.readFileSync(rowsFile(stateDir, id), 'utf8')) as Partial<RowsFile>;
    return raw.version === 1 && Array.isArray(raw.rows) ? { version: 1, of: raw.of ?? null, rows: raw.rows } : null;
  } catch {
    return null;
  }
}

/**
 * Notes in the folder of each of the lane's rows which other rows it has, so a call on one is recorded for all of them
 * without the registry; a lane with one row has no such file.
 */
export function noteRows(db: DatabaseSync, stateDir: string, laneId: string): void {
  const beside = besideRows(db, laneId);
  if (beside.length === 0) {
    fs.rmSync(rowsFile(stateDir, laneId), { force: true });
    return;
  }
  const lane = db.prepare('SELECT * FROM claims WHERE id = ?').get(laneId);
  const all = [...(lane ? [lane] : []), ...beside];
  const marks = all.map((row): RowMark => ({ id: text(row, 'id'), tag: tagOf(text(row, 'token')) }));
  for (const row of all) {
    const id = text(row, 'id');
    const of = row === lane ? null : { lane: laneId, name: text(row, 'on_name') };
    writeRowsFile(stateDir, id, { version: 1, of, rows: marks.filter(m => m.id !== id) });
  }
}

/** Notes that a row beside a lane's own has ended: its folder still says whose it was. */
export function noteRowEnded(stateDir: string, id: string, { lane, name }: ScreenTie): void {
  writeRowsFile(stateDir, id, { version: 1, of: { lane, name }, rows: [] });
}

/** The lane's rows besides `id`, as noted in `id`'s folder. */
export function otherRows(stateDir: string, id: string): RowMark[] {
  return readRowsFile(stateDir, id)?.rows ?? [];
}

/** The lane and name of the row `id`, which may have ended, as noted in its folder; null for a lane's own row. */
export function notedTie(stateDir: string, id: string): Pick<ScreenTie, 'lane' | 'name'> | null {
  return readRowsFile(stateDir, id)?.of ?? null;
}
