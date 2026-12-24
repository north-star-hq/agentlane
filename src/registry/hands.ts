import type { DatabaseSync } from 'node:sqlite';
import { optText, text } from './store.ts';

/**
 * Whose the app data is on a pool device, to a row that has or had it: the row's own, of `every` app or of `these`, or
 * `another's`, once the pool has given the device to another row, or lent it to a run, since the row took it for its own.
 */
export type DataOn = { of: 'every' } | { of: 'these'; apps: readonly string[] } | { of: "another's" };

/** The row a pool device was given to last and the apps whose data there is its own, null for every app; null where nobody can say. */
export function dataHolder(db: DatabaseSync, device: string): { row: string; apps: readonly string[] | null } | null {
  const found = db.prepare('SELECT claim_id, apps FROM device_hands WHERE device_id = ?').get(device);
  if (!found) return null;
  const apps = optText(found, 'apps');
  return { row: text(found, 'claim_id'), apps: apps === null ? null : (JSON.parse(apps) as string[]) };
}

export function dataOn(db: DatabaseSync, row: string, device = deviceOf(db, row)): DataOn {
  const holder = device === null ? null : dataHolder(db, device);
  if (holder?.row !== row || holder.apps?.length === 0) return { of: "another's" };
  return holder.apps === null ? { of: 'every' } : { of: 'these', apps: holder.apps };
}

function deviceOf(db: DatabaseSync, row: string): string | null {
  const held = db.prepare('SELECT device_id FROM devices WHERE claim_id = ?').get(row);
  return held ? text(held, 'device_id') : null;
}

/** Has none of the app data on the device `row` gives back count as its own, should it get that device again. */
export function leaveData(db: DatabaseSync, row: string): void {
  db.prepare("UPDATE device_hands SET apps = '[]' WHERE claim_id = ?").run(row);
}

/** Whether `row` is the last the pool gave `device` to, and no run borrowed it since, whosever data is on it. */
export function hadLast(db: DatabaseSync, row: string, device: string): boolean {
  return dataHolder(db, device)?.row === row;
}

/** Records that the device `row` holds went to that row last, where nothing tells who had it before. */
export function noteHolder(db: DatabaseSync, row: string): void {
  db.prepare(
    "INSERT OR IGNORE INTO device_hands (device_id, claim_id, apps) SELECT device_id, claim_id, '[]' FROM devices WHERE claim_id = ?",
  ).run(row);
}

/** Records that the data of `app` on the device `row` holds, or of every app for null, is the row's own from now on. */
export function takeData(db: DatabaseSync, row: string, app: string | null): void {
  const now = dataOn(db, row);
  if (now.of === 'every') return;
  const apps = app === null ? null : JSON.stringify([...new Set([...(now.of === 'these' ? now.apps : []), app])]);
  db.prepare(
    `DELETE FROM device_hands WHERE device_id IN (SELECT device_id FROM devices WHERE claim_id = ?) OR device_id NOT IN
       (SELECT device_id FROM devices WHERE device_id IS NOT NULL UNION SELECT device_id FROM device_leases)`,
  ).run(row);
  db.prepare(
    'INSERT INTO device_hands (device_id, claim_id, apps) SELECT device_id, claim_id, ? FROM devices WHERE claim_id = ?',
  ).run(apps, row);
}
