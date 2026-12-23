import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { DeviceSpec, DeviceTemplate, Platform } from '../devices/backend.ts';
import { TEMPLATE_NAME_PREFIX } from '../name.ts';
import type { ProcessIdentity } from '../processes.ts';
import { HOUR_MS, MINUTE_MS } from './config.ts';
import type { Row } from './store.ts';
import { int, optText, text } from './store.ts';

/** How long after a template could not be made the sweep tries again. */
export const TEMPLATE_RETRY_MS = 24 * HOUR_MS;

/** How long a template may take to make before the sweep asks whether the process making it still runs. */
export const TEMPLATE_STUCK_MS = 15 * MINUTE_MS;

export type TemplateState = 'wanted' | 'making' | 'ready';

/** The template of one device type and runtime: made, being made, or wanted since a lane first took such a device. */
export interface TemplateRow {
  platform: Platform;
  spec: DeviceSpec;
  state: TemplateState;
  since: number;
  /** The template's name; while one is wanted, that of the last one, whose devices go before it is made. */
  name: string | null;
  id: string | null;
  record: string | null;
  maker: ProcessIdentity | null;
  /** Why it could not be made last time. */
  problem: string | null;
}

function fromRow(row: Row): TemplateRow {
  const pid = row.maker_pid;
  return {
    platform: text(row, 'platform') as Platform,
    spec: {
      deviceType: text(row, 'device_type'),
      deviceTypeName: text(row, 'device_type_name'),
      runtime: text(row, 'runtime'),
      runtimeName: text(row, 'runtime_name'),
      build: text(row, 'build'),
    },
    state: text(row, 'state') as TemplateState,
    since: int(row, 'since'),
    name: optText(row, 'name'),
    id: optText(row, 'device_id'),
    record: optText(row, 'record'),
    maker: typeof pid === 'number' ? { pid, start: text(row, 'maker_start') } : null,
    problem: optText(row, 'problem'),
  };
}

export function allTemplates(db: DatabaseSync): TemplateRow[] {
  return db.prepare('SELECT * FROM device_templates ORDER BY platform, runtime, device_type').all().map(fromRow);
}

/** The template a new device of `spec` can be copied from, made under the builds `spec` names. */
export function readyTemplate(db: DatabaseSync, spec: DeviceSpec): DeviceTemplate | null {
  if (spec.build === undefined) return null;
  const row = db
    .prepare("SELECT * FROM device_templates WHERE device_type = ? AND runtime = ? AND build = ? AND state = 'ready'")
    .get(spec.deviceType, spec.runtime, spec.build);
  return row ? { name: text(row, 'name'), id: text(row, 'device_id'), record: text(row, 'record') } : null;
}

/** Records that new devices of `spec` want a template, unless one made under its builds is there, or is wanted or being made. */
export function wantTemplate(db: DatabaseSync, platform: Platform, spec: DeviceSpec, now: number): void {
  const { build } = spec;
  if (build === undefined) return;
  const row = db
    .prepare('SELECT * FROM device_templates WHERE device_type = ? AND runtime = ?')
    .get(spec.deviceType, spec.runtime);
  if (row && (text(row, 'build') === build || text(row, 'state') === 'making')) return;
  db.prepare(
    `INSERT INTO device_templates (platform, device_type, device_type_name, runtime, runtime_name, build, state, since)
     VALUES (?, ?, ?, ?, ?, ?, 'wanted', ?)
     ON CONFLICT (device_type, runtime) DO UPDATE SET build = excluded.build, state = 'wanted', since = excluded.since,
       device_id = NULL, record = NULL, problem = NULL`,
  ).run(platform, spec.deviceType, spec.deviceTypeName, spec.runtime, spec.runtimeName, build, now);
}

/** Has another template made in place of one that can't be copied. */
export function replaceTemplate(db: DatabaseSync, name: string, now: number): void {
  db.prepare(
    "UPDATE device_templates SET state = 'wanted', since = ?, device_id = NULL, record = NULL WHERE name = ? AND state = 'ready'",
  ).run(now, name);
}

/** The templates to make now, those whose maker may have died among them. */
export function templatesDue(db: DatabaseSync, now: number): TemplateRow[] {
  return allTemplates(db).filter(t => {
    if (t.state === 'wanted') return t.problem === null || t.since <= now - TEMPLATE_RETRY_MS;
    return t.state === 'making' && t.since <= now - TEMPLATE_STUCK_MS;
  });
}

/** Takes a template for `maker` to make, under a new name; null when the row changed since `due` was read. */
export function takeTemplate(db: DatabaseSync, due: TemplateRow, maker: ProcessIdentity, now: number): string | null {
  const name = `${TEMPLATE_NAME_PREFIX}${randomBytes(3).toString('hex')}`;
  const taken = db
    .prepare(
      `UPDATE device_templates SET state = 'making', since = ?, name = ?, maker_pid = ?, maker_start = ?, problem = NULL
         WHERE device_type = ? AND runtime = ? AND build = ? AND state = ? AND since = ?`,
    )
    .run(now, name, maker.pid, maker.start, due.spec.deviceType, due.spec.runtime, due.spec.build ?? '', due.state, due.since);
  return taken.changes === 0 ? null : name;
}

/** Records the template this process took as made; false when it is no longer this process's to make. */
export function finishTemplate(db: DatabaseSync, made: DeviceTemplate, now: number): boolean {
  const done = db
    .prepare(
      `UPDATE device_templates SET state = 'ready', since = ?, device_id = ?, record = ?, maker_pid = NULL, maker_start = NULL
         WHERE name = ? AND state = 'making'`,
    )
    .run(now, made.id, made.record, made.name);
  return done.changes > 0;
}

export function failTemplate(db: DatabaseSync, name: string, problem: string, now: number): void {
  db.prepare(
    `UPDATE device_templates SET state = 'wanted', since = ?, problem = ?, maker_pid = NULL, maker_start = NULL
       WHERE name = ? AND state = 'making'`,
  ).run(now, problem, name);
}

/** Forgets a template that is about to be deleted, so nothing copies it meanwhile; false when it is being made or is gone. */
export function forgetTemplate(db: DatabaseSync, name: string): boolean {
  return db.prepare("DELETE FROM device_templates WHERE name = ? AND state != 'making'").run(name).changes > 0;
}
