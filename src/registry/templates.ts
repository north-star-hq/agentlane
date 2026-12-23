import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { DeviceBackend, DeviceSpec, DeviceTemplate, Platform } from '../devices/backend.ts';
import { DeviceRunningError } from '../devices/backend.ts';
import { TEMPLATE_KIND } from '../devices/template.ts';
import { TEMPLATE_NAME_PREFIX } from '../name.ts';
import type { ProcessIdentity } from '../processes.ts';
import { HOUR_MS, MINUTE_MS } from './config.ts';
import { templatePlaceName, templateSetupName } from './paths.ts';
import type { Row } from './store.ts';
import { int, optInt, optText, text } from './store.ts';

/** How long after a template could not be made the sweep tries again. */
export const TEMPLATE_RETRY_MS = 24 * HOUR_MS;

/** How long after the making of one was cut short, by a lane that needed its place or by its process ending. */
export const TEMPLATE_PAUSE_MS = HOUR_MS;

/** How long a template no claim has found and no simulator was copied from is left to the version that made it. */
export const TEMPLATE_UNUSED_MS = 7 * 24 * HOUR_MS;

/**
 * How long the process that ended the making of a template has to delete its devices before the sweep does, and how long
 * the sweep then waits between tries while one that can't be deleted holds a place in the pool.
 */
const CLEAR_MS = 3 * MINUTE_MS;

export type TemplateState = 'wanted' | 'making' | 'ready';

/** The template of one device type, runtime, build and kind: made, being made, or wanted since a lane took such a device. */
export interface TemplateRow {
  seq: number;
  platform: Platform;
  spec: DeviceSpec;
  /** The TEMPLATE_KIND of the version that wants or made it. Only that version makes it and copies it. */
  kind: string;
  state: TemplateState;
  since: number;
  /** While wanted, when it may next be made; once ready, when it will have gone unused for TEMPLATE_UNUSED_MS. */
  dueAt: number;
  /** When the sweep deletes the devices `name` left; null unless it is wanted and may have left some. */
  clearAt: number | null;
  /** The template's name; while one is wanted, that of the last one, for as long as devices of that name may be left. */
  name: string | null;
  id: string | null;
  record: string | null;
  maker: ProcessIdentity | null;
  /** Why it was not made last time. */
  problem: string | null;
}

function fromRow(row: Row): TemplateRow {
  const pid = optInt(row, 'maker_pid');
  return {
    seq: int(row, 'seq'),
    platform: text(row, 'platform') as Platform,
    spec: {
      deviceType: text(row, 'device_type'),
      deviceTypeName: text(row, 'device_type_name'),
      runtime: text(row, 'runtime'),
      runtimeName: text(row, 'runtime_name'),
      build: text(row, 'build'),
    },
    kind: text(row, 'kind'),
    state: text(row, 'state') as TemplateState,
    since: int(row, 'since'),
    dueAt: int(row, 'due_at'),
    clearAt: optInt(row, 'clear_at'),
    name: optText(row, 'name'),
    id: optText(row, 'device_id'),
    record: optText(row, 'record'),
    maker: pid === null ? null : { pid, start: text(row, 'maker_start') },
    problem: optText(row, 'problem'),
  };
}

export function allTemplates(db: DatabaseSync): TemplateRow[] {
  return db.prepare('SELECT * FROM device_templates ORDER BY platform, runtime, device_type, seq').all().map(fromRow);
}

function templateFor(db: DatabaseSync, spec: DeviceSpec): TemplateRow | null {
  if (spec.build === undefined) return null;
  const row = db
    .prepare('SELECT * FROM device_templates WHERE device_type = ? AND runtime = ? AND build = ? AND kind = ?')
    .get(spec.deviceType, spec.runtime, spec.build, TEMPLATE_KIND);
  return row ? fromRow(row) : null;
}

/** The template a new device of `spec` can be copied from: made by this kind of agentlane, under the builds `spec` names. */
export function readyTemplate(db: DatabaseSync, spec: DeviceSpec): DeviceTemplate | null {
  const template = templateFor(db, spec);
  if (template?.state !== 'ready' || template.name === null || template.id === null || template.record === null) return null;
  return { name: template.name, id: template.id, record: template.record };
}

/** Marks the template new devices of `spec` are copied from as used now, or, when there is none and `room`, as wanted. */
export function wantTemplate(db: DatabaseSync, platform: Platform, spec: DeviceSpec, room: boolean, now: number): void {
  if (spec.build === undefined) return;
  const template = templateFor(db, spec);
  if (template) {
    if (template.state === 'ready') setDue(db, template, now + TEMPLATE_UNUSED_MS);
    return;
  }
  if (!room) return;
  db.prepare(
    `INSERT INTO device_templates (platform, device_type, device_type_name, runtime, runtime_name, build, kind, state, since, due_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'wanted', ?, ?)`,
  ).run(platform, spec.deviceType, spec.deviceTypeName, spec.runtime, spec.runtimeName, spec.build, TEMPLATE_KIND, now, now);
}

/** Has another template made in place of one that can't be copied. */
export function replaceTemplate(db: DatabaseSync, name: string, now: number): void {
  db.prepare(
    `UPDATE device_templates SET state = 'wanted', since = ?, due_at = ?, clear_at = ?, device_id = NULL, record = NULL
       WHERE name = ? AND state = 'ready'`,
  ).run(now, now, now + CLEAR_MS, name);
}

export function forgetWanted(db: DatabaseSync, template: TemplateRow): void {
  db.prepare("DELETE FROM device_templates WHERE seq = ? AND state = 'wanted'").run(template.seq);
}

export function setDue(db: DatabaseSync, template: TemplateRow, dueAt: number, problem: string | null = null): void {
  db.prepare('UPDATE device_templates SET due_at = ?, problem = ? WHERE seq = ? AND state = ?').run(
    dueAt,
    problem,
    template.seq,
    template.state,
  );
}

/** The templates this kind of agentlane may make as soon as nothing else wants the Mac. */
export function wantedTemplates(db: DatabaseSync, now: number): TemplateRow[] {
  return allTemplates(db).filter(t => t.kind === TEMPLATE_KIND && t.state === 'wanted' && t.dueAt <= now);
}

/** The templates, of any kind, that left devices to delete, and those that have gone unused, or unmade, for a week. */
export function staleTemplates(db: DatabaseSync, now: number): TemplateRow[] {
  return allTemplates(db).filter(t => (t.clearAt !== null && t.clearAt <= now) || isUnused(t, now));
}

function isUnused(t: TemplateRow, now: number): boolean {
  if (t.state === 'ready') return t.dueAt <= now;
  return t.state === 'wanted' && t.kind !== TEMPLATE_KIND && t.clearAt === null && t.dueAt <= now - TEMPLATE_UNUSED_MS;
}

/**
 * The names of the pool's rows that hold a device's place for a template, as SQL: one being made, or one whose making
 * ended, until the device it was being made on is gone.
 */
export const TEMPLATE_PLACES = `SELECT name || '${templatePlaceName('')}' FROM device_templates WHERE name IS NOT NULL`;

function holdsPlace(db: DatabaseSync, name: string): boolean {
  return db.prepare('SELECT 1 FROM devices WHERE name = ? AND device_id IS NULL').get(templatePlaceName(name)) !== undefined;
}

function freePlace(db: DatabaseSync, name: string): void {
  db.prepare('DELETE FROM devices WHERE name = ? AND device_id IS NULL').run(templatePlaceName(name));
}

/**
 * Takes a template for `maker` to make as `spec`, what the Mac has for it now, and returns its new name. It holds a place
 * in the pool from here on: a row like that of a device being created, which every version counts, under a name no
 * device has, so that no version takes the template's device into the pool. Null when the row changed since `due` was
 * read, or when the Mac's builds changed since and the template of the new ones has a row of its own.
 */
export function takeTemplate(
  db: DatabaseSync,
  due: TemplateRow,
  spec: DeviceSpec,
  maker: ProcessIdentity,
  now: number,
): string | null {
  const { build } = spec;
  if (build === undefined) return null;
  const known = templateFor(db, spec);
  if (known && known.seq !== due.seq) {
    forgetWanted(db, due);
    return null;
  }
  const name = `${TEMPLATE_NAME_PREFIX}${randomBytes(3).toString('hex')}`;
  const taken = db
    .prepare(
      `UPDATE device_templates SET state = 'making', build = ?, since = ?, name = ?, maker_pid = ?, maker_start = ?, clear_at = NULL,
         problem = NULL
         WHERE seq = ? AND state = 'wanted' AND since = ?`,
    )
    .run(build, now, name, maker.pid, maker.start, due.seq, due.since);
  if (taken.changes === 0) return null;
  db.prepare(
    `INSERT INTO devices (name, platform, device_id, device_type, device_type_name, runtime, runtime_name,
       creator_pid, creator_start, claim_id, created_at)
     VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, NULL, ?)`,
  ).run(
    templatePlaceName(name),
    due.platform,
    spec.deviceType,
    spec.deviceTypeName,
    spec.runtime,
    spec.runtimeName,
    maker.pid,
    maker.start,
    now,
  );
  return name;
}

export function isMaking(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 FROM device_templates WHERE name = ? AND state = 'making'").get(name) !== undefined;
}

/** Gives a template's place back once the device it is made on has shut down, while the rest of the making goes on. */
export function leavePlace(db: DatabaseSync, name: string): void {
  if (isMaking(db, name)) freePlace(db, name);
}

/** Records the template as made; false when it is no longer being made under that name. */
export function finishTemplate(db: DatabaseSync, made: DeviceTemplate, now: number): boolean {
  const done = db
    .prepare(
      `UPDATE device_templates SET state = 'ready', since = ?, due_at = ?, device_id = ?, record = ?, maker_pid = NULL, maker_start = NULL
         WHERE name = ? AND state = 'making'`,
    )
    .run(now, now + TEMPLATE_UNUSED_MS, made.id, made.record, made.name);
  if (done.changes === 0) return false;
  freePlace(db, made.name);
  return true;
}

/** Ends the making of a template. Its name stays, with the place it holds in the pool, until `forgetLeftovers`. */
export function endMaking(db: DatabaseSync, name: string, problem: string, retryMs: number, now: number): boolean {
  const ended = db
    .prepare(
      `UPDATE device_templates SET state = 'wanted', since = ?, due_at = ?, clear_at = ?, problem = ?, maker_pid = NULL, maker_start = NULL
         WHERE name = ? AND state = 'making'`,
    )
    .run(now, now + retryMs, now + CLEAR_MS, problem, name);
  return ended.changes > 0;
}

/** Records that no device named after the template `name`, which is not to be copied any more, is left; its place is free. */
export function forgetLeftovers(db: DatabaseSync, name: string): void {
  const forgotten = db
    .prepare("UPDATE device_templates SET name = NULL, clear_at = NULL WHERE name = ? AND state = 'wanted'")
    .run(name);
  if (forgotten.changes > 0) freePlace(db, name);
}

/** Has the sweep try at once to delete the devices left under the template's name `name`. */
export function clearSoon(db: DatabaseSync, name: string, now: number): void {
  db.prepare('UPDATE device_templates SET clear_at = ? WHERE name = ? AND clear_at IS NOT NULL').run(now, name);
}

/** Puts off deleting the devices left under the template's name `name`, which could not be deleted now. */
export function putOffLeftovers(db: DatabaseSync, name: string, now: number): void {
  clearSoon(db, name, now + (holdsPlace(db, name) ? CLEAR_MS : TEMPLATE_PAUSE_MS));
}

/** Forgets a template that is about to be deleted, so nothing copies it meanwhile; false when it is being made or is gone. */
export function forgetTemplate(db: DatabaseSync, name: string): boolean {
  return db.prepare("DELETE FROM device_templates WHERE name = ? AND state != 'making'").run(name).changes > 0;
}

export function forgetStale(db: DatabaseSync, stale: TemplateRow, now: number): boolean {
  const current = allTemplates(db).find(t => t.seq === stale.seq);
  if (current?.state !== stale.state || !isUnused(current, now)) return false;
  return db.prepare('DELETE FROM device_templates WHERE seq = ?').run(stale.seq).changes > 0;
}

/**
 * Deletes the devices left under a template's name: the one it was made on, and the template itself unless it runs. The
 * process making one and a lane that takes its place both call this, so a device the other deleted first is no failure.
 */
export function discardTemplate(backend: DeviceBackend, name: string): void {
  for (const { id, name: named } of backend.list()) {
    if (named !== name && named !== templateSetupName(name)) continue;
    try {
      backend.delete(id, named === name ? 'refuse' : 'shut-down');
    } catch (error) {
      if (!(error instanceof DeviceRunningError) && backend.list().some(d => d.id === id)) throw error;
    }
  }
}

/** A process bringing a lane up, or booting its device. */
export interface LaneStart {
  seq: number;
  by: ProcessIdentity;
  since: number;
}

export function beginLaneStart(db: DatabaseSync, by: ProcessIdentity, now: number): number {
  return Number(
    db.prepare('INSERT INTO lane_starts (pid, start, since) VALUES (?, ?, ?)').run(by.pid, by.start, now).lastInsertRowid,
  );
}

export function endLaneStart(db: DatabaseSync, seq: number): void {
  db.prepare('DELETE FROM lane_starts WHERE seq = ?').run(seq);
}

export function laneStarts(db: DatabaseSync): LaneStart[] {
  return db
    .prepare('SELECT * FROM lane_starts')
    .all()
    .map(row => ({ seq: int(row, 'seq'), by: { pid: int(row, 'pid'), start: text(row, 'start') }, since: int(row, 'since') }));
}

/**
 * Whether something that boots devices is under way: a lane is starting or waits for a device, a device is being
 * created, shut down or deleted, a run has borrowed one, or another template is being made.
 */
export function deviceWorkUnderWay(db: DatabaseSync): boolean {
  return (
    db
      .prepare(
        `SELECT 1 WHERE EXISTS (SELECT 1 FROM lane_starts) OR EXISTS (SELECT 1 FROM queue)
           OR EXISTS (SELECT 1 FROM devices WHERE device_id IS NULL)
           OR EXISTS (SELECT 1 FROM device_templates WHERE state = 'making')`,
      )
      .get() !== undefined
  );
}
