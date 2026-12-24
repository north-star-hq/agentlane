import type { DatabaseSync } from 'node:sqlite';
import type { BrowserDriverName } from '../browser/kinds.ts';
import type { Platform } from '../devices/backend.ts';
import { DEVICE_NOUN } from '../devices/backend.ts';
import type { ProcessIdentity } from '../processes.ts';
import type { LaneRef } from './types.ts';
import { names } from './rows.ts';
import type { Row } from './store.ts';
import { int, optInt, optText, text } from './store.ts';

export type ParkState = 'parking' | 'parked' | 'waking';

export interface ParkedDevice {
  platform: Platform;
  name: string;
  id: string;
  deviceType: string;
  deviceTypeName: string;
  runtime: string;
  runtimeName: string;
  booted: boolean;
}

export interface ParkRestarts {
  device: ParkedDevice | null;
  services: string[];
  /** The shared services the lane needed when it parked. */
  shared: string[];
  browser: BrowserDriverName | null;
  app: string | null;
  /** What an emulator that was put away by itself had on its screen, to tell it by when it is back; absent when unread. */
  screen?: string;
}

/** A row of the registry, or with `phone` its phone alone, which is put away and comes back while the lane stays up. */
export interface ParkRef extends LaneRef {
  phone?: boolean;
}

export interface LanePark {
  state: ParkState;
  since: number;
  parkedAt: number | null;
  holder: ProcessIdentity | null;
  attempt: string | null;
  restarts: ParkRestarts;
  problems: string[];
  /**
   * Set for a phone that `park --on` put away by itself: it comes back when it is next used, not with the lane. `used` says
   * whether anyone else was given that phone since.
   */
  phone?: { used: boolean };
}

const COULD_NOT_COME = 'the last call could not bring it back: ';

/** What a park notes of a call that could not bring back what it is about. */
export function notBrought(why: string): string {
  return `${COULD_NOT_COME}${why}`;
}

/** Whether a call has tried in vain to bring back what has this park, since it went away. */
export function couldNotCome(park: Pick<LanePark, 'problems'> | null): boolean {
  return park?.problems.some(problem => problem.startsWith(COULD_NOT_COME)) ?? false;
}

export const NOTHING_TO_RESTART: ParkRestarts = { device: null, services: [], shared: [], browser: null, app: null };

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((s): s is string => typeof s === 'string') : [];
}

function restartsOf(raw: string): ParkRestarts {
  const parsed = JSON.parse(raw) as Partial<ParkRestarts>;
  return {
    device: parsed.device ?? null,
    services: strings(parsed.services),
    shared: strings(parsed.shared),
    browser: parsed.browser ?? null,
    app: typeof parsed.app === 'string' ? parsed.app : null,
    ...(typeof parsed.screen === 'string' ? { screen: parsed.screen } : {}),
  };
}

function parkOf(row: Row): LanePark {
  const pid = optInt(row, 'holder_pid');
  const start = optText(row, 'holder_start');
  return {
    state: text(row, 'state') as ParkState,
    since: int(row, 'since'),
    parkedAt: optInt(row, 'parked_at'),
    holder: pid !== null && start !== null ? { pid, start } : null,
    attempt: optText(row, 'attempt'),
    restarts: restartsOf(text(row, 'restarts')),
    problems: names(row, 'problems'),
  };
}

export function readPark(db: DatabaseSync, laneId: string): LanePark | null {
  const row = db.prepare('SELECT * FROM parks WHERE claim_id = ?').get(laneId);
  return row ? parkOf(row) : null;
}

/** How the phone of the row was put away by itself; null while it wasn't, as in a registry without the table for it. */
export function readPhonePark(db: DatabaseSync, rowId: string): LanePark | null {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'put_away'").get()) return null;
  const row = db.prepare('SELECT * FROM put_away WHERE claim_id = ?').get(rowId);
  return row ? { ...parkOf(row), phone: { used: int(row, 'used') === 1 } } : null;
}

/** The park a call on this row, or on its phone, ends: `enterLane` takes it with the row. */
export function parkRef({ id, token }: LaneRef, park: Pick<LanePark, 'phone'> | null): ParkRef {
  return park?.phone ? { id, token, phone: true } : { id, token };
}

export interface ParkWrite {
  state: ParkState;
  since: number;
  parkedAt: number | null;
  holder: ProcessIdentity | null;
  attempt: string | null;
  restarts: ParkRestarts;
  problems: readonly string[];
}

export function writePark(db: DatabaseSync, laneId: string, park: ParkWrite): void {
  db.prepare(
    `INSERT INTO parks (claim_id, state, since, parked_at, holder_pid, holder_start, attempt, restarts, problems)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (claim_id) DO UPDATE SET state = excluded.state, since = excluded.since, parked_at = excluded.parked_at,
       holder_pid = excluded.holder_pid, holder_start = excluded.holder_start, attempt = excluded.attempt,
       restarts = excluded.restarts, problems = excluded.problems`,
  ).run(
    laneId,
    park.state,
    park.since,
    park.parkedAt,
    park.holder?.pid ?? null,
    park.holder?.start ?? null,
    park.attempt,
    JSON.stringify(park.restarts),
    JSON.stringify(park.problems),
  );
}

export function dropPark(db: DatabaseSync, laneId: string): void {
  db.prepare('DELETE FROM parks WHERE claim_id = ?').run(laneId);
}

/**
 * As `writePark`, for the phone of the row alone; `device` is the pool's name of the phone it is about. One that comes back
 * on another counts as used by someone else, who had the first.
 */
export function writePhonePark(db: DatabaseSync, rowId: string, device: string, park: ParkWrite): void {
  db.prepare(
    `INSERT INTO put_away (claim_id, device, state, since, parked_at, holder_pid, holder_start, attempt, restarts, problems)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (claim_id) DO UPDATE SET used = used OR device != excluded.device, device = excluded.device,
       state = excluded.state, since = excluded.since, parked_at = excluded.parked_at, holder_pid = excluded.holder_pid,
       holder_start = excluded.holder_start, attempt = excluded.attempt, restarts = excluded.restarts,
       problems = excluded.problems`,
  ).run(
    rowId,
    device,
    park.state,
    park.since,
    park.parkedAt,
    park.holder?.pid ?? null,
    park.holder?.start ?? null,
    park.attempt,
    JSON.stringify(park.restarts),
    JSON.stringify(park.problems),
  );
}

export function dropPhonePark(db: DatabaseSync, rowId: string): void {
  db.prepare('DELETE FROM put_away WHERE claim_id = ?').run(rowId);
}

/** The pool's names of the phones that were put away by themselves and are still as they were left. */
export function savedPhones(db: DatabaseSync): Set<string> {
  return new Set(
    db
      .prepare('SELECT device FROM put_away WHERE used = 0')
      .all()
      .map(row => text(row, 'device')),
  );
}

/** The restarts of two parks of one lane, for a lane parked again before a wake brought everything back. */
export function mergeRestarts(earlier: ParkRestarts, later: ParkRestarts): ParkRestarts {
  return {
    device: later.device ?? earlier.device,
    services: [...new Set([...earlier.services, ...later.services])],
    shared: [...new Set([...earlier.shared, ...later.shared])],
    browser: later.browser ?? earlier.browser,
    app: later.app ?? earlier.app,
  };
}

const NOTHING = 'nothing';

/** What a parked lane's next call brings back, in words. */
export function describeRestarts(restarts: ParkRestarts): string {
  const { device } = restarts;
  const parts = [
    ...(device ? [`${DEVICE_NOUN[device.platform]} ${device.name} (${device.deviceTypeName}, ${device.runtimeName})`] : []),
    ...(restarts.shared.length > 0 ? [`shared services ${restarts.shared.join(', ')}`] : []),
    ...(restarts.services.length > 0 ? [`services ${restarts.services.join(', ')}`] : []),
    ...(restarts.app ? [`the app ${restarts.app}`] : []),
    ...(restarts.browser ? [`the ${restarts.browser} browser`] : []),
  ];
  return parts.length > 0 ? parts.join(', ') : NOTHING;
}

/**
 * What becomes of a parked lane, in words: what its next call brings back, and that `away`, the names of phones and
 * browsers beside its own, come back with it.
 */
export function describeParked(restarts: ParkRestarts, away: readonly string[] = []): string {
  const back = `its next call brings back ${describeRestarts(restarts)}`;
  if (away.length === 0) return back;
  const others = `${away.join(' and ')}, each if there is room`;
  return describeRestarts(restarts) === NOTHING ? `its next call brings back ${others}` : `${back}; and ${others}`;
}
