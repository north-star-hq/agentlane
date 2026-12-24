import type { DatabaseSync } from 'node:sqlite';
import type { BrowserDriverName } from '../browser/kinds.ts';
import { BROWSER_DEBUG_SERVICE, BROWSER_STREAM_SERVICE } from '../browser/kinds.ts';
import type { Platform } from '../devices/backend.ts';
import { EMULATOR_SERVICE, emulatorSerial } from './config.ts';
import type { Owner, OwnerKind } from './owner.ts';
import type { Row } from './store.ts';
import { int, optInt, optText, text } from './store.ts';
import type {
  Lane,
  ClaimedBrowser,
  ClaimedDevice,
  ClaimedPort,
  LaneInfo,
  EndedLane,
  EndReason,
  ResourceValues,
  ServiceProcess,
} from './types.ts';

export function ownerFromRow(row: Row): Owner {
  const pid = optInt(row, 'owner_pid');
  const start = optText(row, 'owner_start');
  return {
    kind: text(row, 'owner_kind') as OwnerKind,
    process: pid !== null && start !== null ? { pid, start } : null,
    sessionId: optText(row, 'owner_session'),
    threadId: optText(row, 'owner_thread'),
  };
}

export function deviceFromRow(row: Row, consolePort: number | null): ClaimedDevice | null {
  const id = optText(row, 'device_id');
  if (id === null) return null;
  const platform = text(row, 'platform') as Platform;
  return {
    platform,
    id,
    name: text(row, 'name'),
    deviceType: text(row, 'device_type'),
    deviceTypeName: text(row, 'device_type_name'),
    runtime: text(row, 'runtime'),
    runtimeName: text(row, 'runtime_name'),
    serial: platform === 'android' && consolePort !== null ? emulatorSerial(consolePort) : null,
  };
}

export function browserFromRow(row: Row, ports: readonly ClaimedPort[]): ClaimedBrowser | null {
  const debug = ports.find(p => p.service === BROWSER_DEBUG_SERVICE)?.port;
  if (debug === undefined) return null;
  return {
    driver: text(row, 'driver') as BrowserDriverName,
    session: text(row, 'session'),
    debugPort: debug,
    streamPort: ports.find(p => p.service === BROWSER_STREAM_SERVICE)?.port ?? null,
    createdAt: int(row, 'created_at'),
  };
}

export function endedFromHistory(row: Row): EndedLane {
  return {
    id: text(row, 'claim_id'),
    owner: text(row, 'owner_label'),
    worktree: text(row, 'worktree'),
    device: optText(row, 'device'),
    reason: text(row, 'reason') as EndReason,
    createdAt: int(row, 'created_at'),
    lastUsedAt: int(row, 'last_used_at'),
    lastAction: text(row, 'last_action'),
    endedAt: int(row, 'ended_at'),
    by: text(row, 'by_label'),
  };
}

/**
 * The owner key of a row beside a lane's own: the lane's key, `#` and the name `--on` takes. A `~` and the row's id follow
 * until `lane_screens` ties the row to its lane, and once a newer lane of the same owner and folder has taken that name.
 */
const BESIDE_KEY = /^.*#[a-z][a-z0-9-]*(?:~[0-9a-f]{8})?$/s;
/** `BESIDE_KEY` for SQL, near enough: no owner key of a lane has a `#` before a letter. */
export const BESIDE_KEY_GLOB = '*#[a-z]*';

export function untiedKey(laneKey: string, name: string, id: string): string {
  return `${laneKey}#${name}~${id}`;
}

/** Whether `row` stands beside a lane's own, as its owner key says. */
export function isBeside(row: Row): boolean {
  return BESIDE_KEY.test(text(row, 'owner_key'));
}

/** The row of the lane that `row` stands beside; undefined for a lane's own row, and for one whose lane has ended. */
export function laneBeside(db: DatabaseSync, row: Row): Row | undefined {
  if (!isBeside(row)) return undefined;
  return db.prepare('SELECT c.* FROM lane_screens s JOIN claims c ON c.id = s.lane_id WHERE s.claim_id = ?').get(text(row, 'id'));
}

export function loadLane(db: DatabaseSync, id: string): Lane | null {
  const info = loadLaneInfo(db, id);
  const row = db.prepare('SELECT token FROM claims WHERE id = ?').get(id);
  return info && row ? { ...info, token: text(row, 'token') } : null;
}

export function processesOf(db: DatabaseSync, id: string): ServiceProcess[] {
  return db
    .prepare(
      `SELECT p.service, p.pid, p.start, p.cwd, a.alive_at FROM processes p
       LEFT JOIN process_alive a ON a.claim_id = p.claim_id AND a.service = p.service AND a.pid = p.pid AND a.start = p.start
       WHERE p.claim_id = ? ORDER BY p.service`,
    )
    .all(id)
    .map(p => {
      const aliveAt = optInt(p, 'alive_at');
      return {
        service: text(p, 'service'),
        pid: int(p, 'pid'),
        start: text(p, 'start'),
        cwd: optText(p, 'cwd'),
        ...(aliveAt === null ? {} : { aliveAt }),
      };
    });
}

/** A lane, or a row beside it, which has the lane's owner. */
export function loadLaneInfo(db: DatabaseSync, id: string): LaneInfo | null {
  const row = db.prepare('SELECT * FROM claims WHERE id = ?').get(id);
  if (!row) return null;
  const owned = laneBeside(db, row) ?? row;
  const device = db.prepare('SELECT * FROM devices WHERE claim_id = ?').get(id);
  const ports = db
    .prepare('SELECT * FROM ports WHERE claim_id = ? ORDER BY port')
    .all(id)
    .map(p => ({ service: text(p, 'service'), type: text(p, 'type'), port: int(p, 'port') }));
  const browser = db.prepare('SELECT * FROM browsers WHERE claim_id = ?').get(id);
  return {
    id,
    owner: ownerFromRow(owned),
    ownerKey: text(owned, 'owner_key'),
    projectRoot: text(row, 'project_root'),
    worktree: text(row, 'worktree'),
    createdAt: int(row, 'created_at'),
    lastUsedAt: int(row, 'last_used_at'),
    lastAction: text(row, 'last_action'),
    device: device ? deviceFromRow(device, ports.find(p => p.service === EMULATOR_SERVICE)?.port ?? null) : null,
    browser: browser ? browserFromRow(browser, ports) : null,
    ports,
    processes: processesOf(db, id),
    resources: db
      .prepare('SELECT name, exports FROM resources WHERE claim_id = ? ORDER BY seq')
      .all(id)
      .map(r => ({ name: text(r, 'name'), exports: optValues(r, 'exports') })),
  };
}

export function values(row: Row, column: string): ResourceValues {
  const parsed = JSON.parse(text(row, column)) as unknown;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`registry column ${column} is not an object of values`);
  }
  const out: ResourceValues = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== 'string') throw new Error(`registry column ${column} holds a value for ${key} that is not text`);
    out[key] = value;
  }
  return out;
}

export function names(row: Row, column: string): string[] {
  const parsed = JSON.parse(text(row, column)) as unknown;
  if (!Array.isArray(parsed) || !parsed.every((n): n is string => typeof n === 'string')) {
    throw new Error(`registry column ${column} is not a list of names`);
  }
  return parsed;
}

export function optValues(row: Row, column: string): ResourceValues | null {
  return optText(row, column) === null ? null : values(row, column);
}
