import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { SQLOutputValue } from 'node:sqlite';
import { TOOL } from '../name.ts';
import { formatTime } from './format.ts';
import { databasePath, lockHolderPath } from './paths.ts';
import { Refusal, UsageError } from './refusal.ts';

export const SCHEMA_VERSION = 1;

/**
 * The row each pool device was given to last, and the apps whose data there is that row's own, as a JSON list, or null for
 * every app. A device the pool has only made, or lent to a run since, has no entry.
 */
const DEVICE_HANDS = `CREATE TABLE IF NOT EXISTS device_hands (
  device_id TEXT PRIMARY KEY,
  claim_id TEXT NOT NULL,
  apps TEXT
) STRICT;`;

const FORMAT_1_ADDITIONS = `
CREATE TABLE IF NOT EXISTS resources (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  claim_id TEXT NOT NULL,
  name TEXT NOT NULL,
  worktree TEXT NOT NULL,
  cwd TEXT NOT NULL,
  teardown TEXT NOT NULL,
  timeout_ms INTEGER NOT NULL,
  env TEXT NOT NULL,
  cleared TEXT NOT NULL,
  exports TEXT,
  created_at INTEGER NOT NULL,
  holder_pid INTEGER,
  holder_start TEXT,
  holder_since INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_attempt_at INTEGER,
  problem TEXT,
  UNIQUE (claim_id, name),
  CHECK ((holder_pid IS NULL) = (holder_start IS NULL) AND (holder_pid IS NULL) = (holder_since IS NULL))
) STRICT;
CREATE TABLE IF NOT EXISTS browsers (
  claim_id TEXT PRIMARY KEY,
  driver TEXT NOT NULL,
  session TEXT NOT NULL UNIQUE,
  worktree TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS process_alive (
  claim_id TEXT NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  service TEXT NOT NULL,
  pid INTEGER NOT NULL,
  start TEXT NOT NULL,
  alive_at INTEGER NOT NULL,
  PRIMARY KEY (claim_id, service)
) STRICT;
CREATE TABLE IF NOT EXISTS device_leases (
  reservation TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  device_id TEXT NOT NULL,
  device_type TEXT NOT NULL,
  device_type_name TEXT NOT NULL,
  runtime TEXT NOT NULL,
  runtime_name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  work TEXT NOT NULL,
  holder_pid INTEGER NOT NULL,
  holder_start TEXT NOT NULL,
  since INTEGER NOT NULL,
  console_port INTEGER
) STRICT;
CREATE TABLE IF NOT EXISTS parks (
  claim_id TEXT PRIMARY KEY REFERENCES claims(id) ON DELETE CASCADE,
  state TEXT NOT NULL,
  since INTEGER NOT NULL,
  parked_at INTEGER,
  holder_pid INTEGER,
  holder_start TEXT,
  attempt TEXT,
  restarts TEXT NOT NULL,
  problems TEXT NOT NULL,
  CHECK (state IN ('parking', 'parked', 'waking')),
  CHECK ((holder_pid IS NULL) = (state = 'parked') AND (holder_pid IS NULL) = (holder_start IS NULL)
    AND (holder_pid IS NULL) = (attempt IS NULL))
) STRICT;
CREATE TABLE IF NOT EXISTS holds (
  claim_id TEXT PRIMARY KEY REFERENCES claims(id) ON DELETE CASCADE,
  owner_key TEXT NOT NULL,
  reason TEXT NOT NULL,
  since INTEGER NOT NULL,
  until INTEGER NOT NULL,
  CHECK (until > since)
) STRICT;
CREATE TABLE IF NOT EXISTS owner_checks (
  claim_id TEXT PRIMARY KEY REFERENCES claims(id) ON DELETE CASCADE,
  owner_key TEXT NOT NULL,
  checked_at INTEGER,
  gone TEXT,
  gone_at INTEGER,
  reaper_pid INTEGER,
  reaper_start TEXT,
  reaping_since INTEGER,
  attempt TEXT,
  CHECK (gone IS NULL OR gone IN ('dead', 'pid-reused', 'worktree-gone')),
  CHECK ((gone IS NULL) = (gone_at IS NULL)),
  CHECK ((reaper_pid IS NULL) = (reaper_start IS NULL) AND (reaper_pid IS NULL) = (reaping_since IS NULL)
    AND (reaper_pid IS NULL) = (attempt IS NULL)),
  CHECK (reaper_pid IS NULL OR gone IS NOT NULL)
) STRICT;
CREATE TABLE IF NOT EXISTS shared_services (
  repository TEXT NOT NULL,
  name TEXT NOT NULL,
  state TEXT NOT NULL,
  since INTEGER NOT NULL,
  start TEXT NOT NULL,
  stop TEXT NOT NULL,
  ready TEXT NOT NULL,
  cwd TEXT NOT NULL,
  timeout_ms INTEGER NOT NULL,
  env TEXT NOT NULL,
  unneeded_since INTEGER,
  holder_pid INTEGER,
  holder_start TEXT,
  command_pid INTEGER,
  command_start TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_attempt_at INTEGER,
  problem TEXT,
  PRIMARY KEY (repository, name),
  CHECK (state IN ('stopped', 'starting', 'running', 'stopping')),
  CHECK ((holder_pid IS NULL) = (state IN ('stopped', 'running')) AND (holder_pid IS NULL) = (holder_start IS NULL)),
  CHECK ((command_pid IS NULL) = (command_start IS NULL) AND (command_pid IS NULL OR holder_pid IS NOT NULL))
) STRICT;
CREATE TABLE IF NOT EXISTS shared_needs (
  claim_id TEXT NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  PRIMARY KEY (claim_id, name)
) STRICT;
CREATE TABLE IF NOT EXISTS running_memory (
  device_id TEXT PRIMARY KEY,
  memory_mb INTEGER NOT NULL,
  pid INTEGER NOT NULL,
  start TEXT NOT NULL,
  CHECK (memory_mb > 0)
) STRICT;
CREATE TABLE IF NOT EXISTS device_templates (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  platform TEXT NOT NULL,
  device_type TEXT NOT NULL,
  device_type_name TEXT NOT NULL,
  runtime TEXT NOT NULL,
  runtime_name TEXT NOT NULL,
  build TEXT NOT NULL,
  kind TEXT NOT NULL,
  state TEXT NOT NULL,
  since INTEGER NOT NULL,
  due_at INTEGER NOT NULL,
  clear_at INTEGER,
  name TEXT UNIQUE,
  device_id TEXT UNIQUE,
  record TEXT,
  maker_pid INTEGER,
  maker_start TEXT,
  problem TEXT,
  UNIQUE (device_type, runtime, build, kind),
  CHECK (state IN ('wanted', 'making', 'ready')),
  CHECK ((device_id IS NOT NULL) = (state = 'ready') AND (record IS NOT NULL) = (state = 'ready')),
  CHECK ((maker_pid IS NOT NULL) = (state = 'making') AND (maker_start IS NULL) = (maker_pid IS NULL)),
  CHECK (name IS NOT NULL OR state = 'wanted')
) STRICT;
CREATE TABLE IF NOT EXISTS lane_starts (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  pid INTEGER NOT NULL,
  start TEXT NOT NULL,
  since INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS lane_screens (
  claim_id TEXT PRIMARY KEY REFERENCES claims(id) ON DELETE CASCADE,
  lane_id TEXT NOT NULL,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  app TEXT,
  UNIQUE (lane_id, name),
  CHECK (claim_id != lane_id)
) STRICT;
CREATE TABLE IF NOT EXISTS put_away (
  claim_id TEXT PRIMARY KEY REFERENCES claims(id) ON DELETE CASCADE,
  device TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL,
  since INTEGER NOT NULL,
  parked_at INTEGER,
  holder_pid INTEGER,
  holder_start TEXT,
  attempt TEXT,
  restarts TEXT NOT NULL,
  problems TEXT NOT NULL,
  CHECK (used IN (0, 1)),
  CHECK (state IN ('parking', 'parked', 'waking')),
  CHECK ((holder_pid IS NULL) = (state = 'parked') AND (holder_pid IS NULL) = (holder_start IS NULL)
    AND (holder_pid IS NULL) = (attempt IS NULL))
) STRICT;
${DEVICE_HANDS}
`;

const ROWS_OF = (lane: string) => `(SELECT claim_id FROM lane_screens WHERE lane_id = ${lane})`;
const HAS_ROWS = (lane: string) => `EXISTS (SELECT 1 FROM lane_screens WHERE lane_id = ${lane})`;
const HOLD_ROWS = `BEGIN
  DELETE FROM holds WHERE claim_id IN ${ROWS_OF('NEW.claim_id')};
  INSERT INTO holds (claim_id, owner_key, reason, since, until)
    SELECT id, owner_key, NEW.reason, NEW.since, NEW.until FROM claims WHERE id IN ${ROWS_OF('NEW.claim_id')};
END`;

/**
 * What keeps the rows of a lane's further phones and browsers in step with the lane's own: its last use, its owner, its
 * hold, and an owner found again; what has a device's app data count as nobody's own once the pool hands the device to
 * another row or lends it to a run; and what notes that a phone put away by itself was handed to someone else since, or that
 * its lane has a phone in its place. The registry does it itself, so it holds for a write by agentlane 0.8.0 or earlier too,
 * which knows only the lane's own row and judges every row by itself.
 */
const ADDED_TRIGGERS: Readonly<Record<string, string>> = {
  lane_screens_use: `AFTER UPDATE OF last_used_at ON claims WHEN ${HAS_ROWS('NEW.id')}
    BEGIN
      UPDATE claims SET last_used_at = NEW.last_used_at, last_action = NEW.last_action WHERE id IN ${ROWS_OF('NEW.id')};
    END`,
  lane_screens_owner: `AFTER UPDATE OF owner_key, owner_kind, owner_pid, owner_start ON claims WHEN ${HAS_ROWS('NEW.id')}
    BEGIN
      UPDATE claims SET owner_key = owner_key || '~' || id
        WHERE worktree = NEW.worktree AND id NOT IN ${ROWS_OF('NEW.id')}
          AND owner_key IN (SELECT NEW.owner_key || '#' || name FROM lane_screens WHERE lane_id = NEW.id);
      UPDATE claims SET owner_kind = NEW.owner_kind, owner_pid = NEW.owner_pid, owner_start = NEW.owner_start,
          owner_key = NEW.owner_key || '#' || (SELECT name FROM lane_screens WHERE claim_id = claims.id)
        WHERE id IN ${ROWS_OF('NEW.id')};
    END`,
  lane_screens_join: `AFTER INSERT ON lane_screens
    BEGIN
      UPDATE claims SET last_used_at = last_used_at, owner_key = owner_key WHERE id = NEW.lane_id;
      INSERT INTO holds (claim_id, owner_key, reason, since, until)
        SELECT c.id, c.owner_key, h.reason, h.since, h.until FROM claims c
          JOIN holds h ON h.claim_id = NEW.lane_id
          JOIN claims l ON l.id = NEW.lane_id AND l.owner_key = h.owner_key
          WHERE c.id = NEW.claim_id;
    END`,
  lane_screens_hold: `AFTER INSERT ON holds WHEN ${HAS_ROWS('NEW.claim_id')} ${HOLD_ROWS}`,
  lane_screens_hold_again: `AFTER UPDATE ON holds WHEN ${HAS_ROWS('NEW.claim_id')} ${HOLD_ROWS}`,
  lane_screens_unhold: `AFTER DELETE ON holds
    BEGIN DELETE FROM holds WHERE claim_id IN ${ROWS_OF('OLD.claim_id')}; END`,
  lane_screens_owner_back: `AFTER DELETE ON owner_checks WHEN EXISTS (SELECT 1 FROM claims WHERE id = OLD.claim_id)
    BEGIN DELETE FROM owner_checks WHERE claim_id IN ${ROWS_OF('OLD.claim_id')}; END`,
  put_away_claimed: `AFTER UPDATE OF claim_id ON devices WHEN NEW.claim_id IS NOT NULL
    BEGIN
      DELETE FROM put_away WHERE claim_id = NEW.claim_id AND state = 'parked';
      UPDATE put_away SET used = 1 WHERE device = NEW.name AND claim_id != NEW.claim_id;
    END`,
  put_away_lent: `AFTER INSERT ON device_leases WHEN NEW.work = 'borrow'
    BEGIN UPDATE put_away SET used = 1 WHERE device = NEW.name; END`,
  device_hands_taken: `AFTER UPDATE OF claim_id ON devices WHEN NEW.claim_id IS NOT NULL
    BEGIN UPDATE device_hands SET claim_id = NEW.claim_id, apps = '[]' WHERE device_id = NEW.device_id AND claim_id != NEW.claim_id; END`,
  device_hands_lent: `AFTER INSERT ON device_leases WHEN NEW.work = 'borrow'
    BEGIN DELETE FROM device_hands WHERE device_id = NEW.device_id; END`,
};
const ADDED_TABLES = [
  'resources',
  'browsers',
  'process_alive',
  'device_leases',
  'parks',
  'holds',
  'owner_checks',
  'shared_services',
  'shared_needs',
  'running_memory',
  'device_templates',
  'lane_starts',
  'lane_screens',
  'put_away',
  'device_hands',
];
const ADDED_COLUMNS: readonly { table: string; column: string; sql: string }[] = [
  { table: 'resources', column: 'repository', sql: 'ALTER TABLE resources ADD COLUMN repository TEXT' },
  { table: 'resources', column: 'needs', sql: "ALTER TABLE resources ADD COLUMN needs TEXT NOT NULL DEFAULT '[]'" },
  { table: 'device_leases', column: 'lane', sql: 'ALTER TABLE device_leases ADD COLUMN lane TEXT' },
  {
    table: 'device_hands',
    column: 'claim_id',
    sql: `DROP TRIGGER IF EXISTS device_hands_claim; DROP TRIGGER IF EXISTS device_hands_borrow;
      DROP TABLE device_hands; ${DEVICE_HANDS}`,
  },
];

const SCHEMA = `
CREATE TABLE claims (
  id TEXT PRIMARY KEY,
  token TEXT NOT NULL,
  owner_key TEXT NOT NULL,
  owner_kind TEXT NOT NULL,
  owner_pid INTEGER,
  owner_start TEXT,
  owner_session TEXT,
  owner_thread TEXT,
  project_root TEXT NOT NULL,
  worktree TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  last_action TEXT NOT NULL,
  UNIQUE (owner_key, worktree)
) STRICT;
CREATE TABLE ports (
  port INTEGER PRIMARY KEY,
  type TEXT NOT NULL,
  service TEXT NOT NULL,
  claim_id TEXT NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  UNIQUE (claim_id, service)
) STRICT;
CREATE TABLE devices (
  name TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  device_id TEXT UNIQUE,
  device_type TEXT NOT NULL,
  device_type_name TEXT NOT NULL,
  runtime TEXT NOT NULL,
  runtime_name TEXT NOT NULL,
  creator_pid INTEGER,
  creator_start TEXT,
  claim_id TEXT UNIQUE REFERENCES claims(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  CHECK ((device_id IS NULL) = (creator_pid IS NOT NULL)),
  CHECK (device_id IS NOT NULL OR claim_id IS NULL)
) STRICT;
CREATE TABLE processes (
  claim_id TEXT NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  service TEXT NOT NULL,
  pid INTEGER NOT NULL,
  start TEXT NOT NULL,
  cwd TEXT,
  PRIMARY KEY (claim_id, service)
) STRICT;
CREATE TABLE queue (
  ticket INTEGER PRIMARY KEY AUTOINCREMENT,
  waiter_pid INTEGER NOT NULL,
  waiter_start TEXT NOT NULL,
  owner_key TEXT NOT NULL,
  owner_label TEXT NOT NULL,
  worktree TEXT NOT NULL,
  enqueued_at INTEGER NOT NULL
) STRICT;
CREATE TABLE history (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  claim_id TEXT NOT NULL,
  owner_key TEXT NOT NULL,
  owner_label TEXT NOT NULL,
  worktree TEXT NOT NULL,
  device TEXT,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  last_action TEXT NOT NULL,
  by_owner_key TEXT NOT NULL,
  by_label TEXT NOT NULL,
  by_worktree TEXT NOT NULL,
  ended_at INTEGER NOT NULL
) STRICT;
`;

export type Row = Record<string, SQLOutputValue>;

export function text(row: Row, column: string): string {
  const value = row[column];
  if (typeof value !== 'string') throw new Error(`registry column ${column} is not text`);
  return value;
}

export function int(row: Row, column: string): number {
  const value = row[column];
  if (typeof value !== 'number') throw new Error(`registry column ${column} is not a number`);
  return value;
}

export function optText(row: Row, column: string): string | null {
  const value = row[column];
  return typeof value === 'string' ? value : null;
}

export function optInt(row: Row, column: string): number | null {
  const value = row[column];
  return typeof value === 'number' ? value : null;
}

interface LockHolder {
  pid: number;
  command: string;
  who: string;
  folder: string;
  since: number;
}

export interface Actor {
  who: string;
  folder: string;
}

function isBusy(error: unknown): boolean {
  const errcode = (error as { errcode?: unknown }).errcode;
  return typeof errcode === 'number' && (errcode & 0xff) === 5;
}

const pauseCell = new Int32Array(new SharedArrayBuffer(4));

function pause(ms: number): void {
  Atomics.wait(pauseCell, 0, 0, ms);
}

function untilFree<T>(deadline: number, action: () => T, onTimeout: () => Error): T {
  for (;;) {
    try {
      return action();
    } catch (error) {
      if (!isBusy(error)) throw error;
      if (Date.now() >= deadline) throw onTimeout();
      pause(5 + Math.floor(Math.random() * 20));
    }
  }
}

function newerFormat(dir: string, version: number): UsageError {
  return new UsageError(
    `${databasePath(dir)} is registry format ${String(version)}, newer than this ${TOOL} understands (${String(SCHEMA_VERSION)})`,
    `upgrade ${TOOL} to the version every project on this Mac uses`,
  );
}

export const UNIDENTIFIED = 'an unidentified caller';

export class Store {
  readonly db: DatabaseSync;
  readonly dir: string;
  private readonly lockWaitMs: number;
  actor: Actor = { who: UNIDENTIFIED, folder: process.cwd() };

  private constructor(dir: string, db: DatabaseSync, lockWaitMs: number) {
    this.dir = dir;
    this.db = db;
    this.lockWaitMs = lockWaitMs;
  }

  static open(dir: string, lockWaitMs: number): Store {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(databasePath(dir), { timeout: Math.min(1000, lockWaitMs) });
    const store = new Store(dir, db, lockWaitMs);
    const deadline = Date.now() + lockWaitMs;
    untilFree(
      deadline,
      () => {
        db.exec('PRAGMA journal_mode = WAL');
      },
      () => store.busyRefusal(),
    );
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA foreign_keys = ON');
    if (
      untilFree(
        deadline,
        () => store.version(),
        () => store.busyRefusal(),
      ) !== SCHEMA_VERSION
    )
      store.migrate();
    const added = untilFree(
      deadline,
      () => store.hasAdditions(),
      () => store.busyRefusal(),
    );
    if (!added) {
      store.write(() => {
        store.addToFormat1();
      });
    }
    return store;
  }

  static openExisting(dir: string, lockWaitMs: number): Store | null {
    if (!fs.existsSync(databasePath(dir))) return null;
    return Store.open(dir, lockWaitMs);
  }

  /**
   * Opens the registry for reading, without upgrading or writing it, or returns null when there is none yet. A
   * registry an earlier 0.x wrote is read as it is; `lacking` names what it doesn't have.
   */
  static openToRead(dir: string, lockWaitMs: number): Store | null {
    if (!fs.existsSync(databasePath(dir))) return null;
    const db = new DatabaseSync(databasePath(dir), { readOnly: true, timeout: Math.min(1000, lockWaitMs) });
    const store = new Store(dir, db, lockWaitMs);
    let version: number;
    try {
      version = untilFree(
        Date.now() + lockWaitMs,
        () => store.version(),
        () => store.busyRefusal(),
      );
    } catch (error) {
      store.close();
      throw error;
    }
    if (version === SCHEMA_VERSION) return store;
    store.close();
    if (version > SCHEMA_VERSION) throw newerFormat(dir, version);
    return null;
  }

  /** The tables and columns later versions added to format 1 that this registry lacks, as `table` or `table.column`. */
  lacking(): string[] {
    const tables = new Set(
      this.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map(row => text(row, 'name')),
    );
    return [
      ...ADDED_TABLES.filter(t => !tables.has(t)),
      ...ADDED_COLUMNS.filter(c => tables.has(c.table) && !this.hasColumn(c.table, c.column)).map(c => `${c.table}.${c.column}`),
    ];
  }

  close(): void {
    this.db.close();
  }

  private hasAdditions(): boolean {
    const added = [...ADDED_TABLES, ...Object.keys(ADDED_TRIGGERS)];
    const found = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM sqlite_master WHERE type IN ('table', 'trigger') AND name IN (${added.map(() => '?').join(', ')})`,
      )
      .get(...added);
    if (found === undefined || int(found, 'n') !== added.length) return false;
    return ADDED_COLUMNS.every(c => this.hasColumn(c.table, c.column));
  }

  private hasColumn(table: string, column: string): boolean {
    return this.db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?').get(table, column) !== undefined;
  }

  private addToFormat1(): void {
    this.db.exec(FORMAT_1_ADDITIONS);
    for (const c of ADDED_COLUMNS) if (!this.hasColumn(c.table, c.column)) this.db.exec(c.sql);
    for (const [name, body] of Object.entries(ADDED_TRIGGERS)) this.db.exec(`CREATE TRIGGER IF NOT EXISTS ${name} ${body}`);
  }

  private version(): number {
    const row = this.db.prepare('PRAGMA user_version').get();
    return row ? int(row, 'user_version') : 0;
  }

  private migrate(): void {
    this.write(() => {
      const version = this.version();
      if (version === SCHEMA_VERSION) return;
      if (version > SCHEMA_VERSION) throw newerFormat(this.dir, version);
      this.db.exec(SCHEMA);
      this.addToFormat1();
      this.db.exec(`PRAGMA user_version = ${String(SCHEMA_VERSION)}`);
    });
  }

  write<T>(body: () => T): T {
    untilFree(
      Date.now() + this.lockWaitMs,
      () => {
        this.db.exec('BEGIN IMMEDIATE');
      },
      () => this.busyRefusal(),
    );
    try {
      this.recordHolder();
      const result = body();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private recordHolder(): void {
    const holder: LockHolder = {
      pid: process.pid,
      command: [TOOL, ...process.argv.slice(2)].join(' '),
      who: this.actor.who,
      folder: this.actor.folder,
      since: Date.now(),
    };
    const file = lockHolderPath(this.dir);
    const tmp = `${file}.${String(process.pid)}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(holder));
      fs.renameSync(tmp, file);
    } catch {
      fs.rmSync(tmp, { force: true });
    }
  }

  private readHolder(): LockHolder | null {
    try {
      return JSON.parse(fs.readFileSync(lockHolderPath(this.dir), 'utf8')) as LockHolder;
    } catch {
      return null;
    }
  }

  private busyRefusal(): Refusal {
    const holder = this.readHolder();
    const waited = `${String(Math.round(this.lockWaitMs / 1000))}s`;
    if (!holder) {
      return new Refusal(
        'registry-busy',
        `the registry in ${this.dir} stayed locked for ${waited}`,
        [{ who: 'a process that left no holder record', folder: this.dir, since: 'unknown' }],
        [`retry the same ${TOOL} command`, `lsof ${databasePath(this.dir)}  (shows which process has the registry open)`],
      );
    }
    return new Refusal(
      'registry-busy',
      `the registry in ${this.dir} stayed locked for ${waited}`,
      [
        {
          who: `${holder.who}, pid ${String(holder.pid)} running '${holder.command}'`,
          folder: holder.folder,
          since: formatTime(holder.since),
        },
      ],
      [
        `retry the same ${TOOL} command once pid ${String(holder.pid)} finishes`,
        `kill ${String(holder.pid)}  (only if that process is hung)`,
      ],
    );
  }
}
