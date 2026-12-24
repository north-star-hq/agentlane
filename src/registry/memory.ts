import type { DatabaseSync } from 'node:sqlite';
import type { Platform } from '../devices/backend.ts';
import type { ProcessIdentity } from '../processes.ts';
import { DEVICE_MEMORY_MB } from './config.ts';
import type { Row } from './store.ts';
import { int, optText, text } from './store.ts';

/** What a running device counts for in the memory budget, for as long as the process it runs in lives. */
export interface DeviceMemory {
  memoryMb: number;
  /** The simulator's launchd, or the emulator itself. Whoever restarts the device starts another. */
  process: ProcessIdentity;
}

/** Records what the pool device `id` counts for from now on; null for its platform's figure. */
export function recordMemory(db: DatabaseSync, id: string, memory: DeviceMemory | null): void {
  db.prepare(
    `DELETE FROM running_memory WHERE device_id = ? OR device_id NOT IN
       (SELECT device_id FROM devices WHERE device_id IS NOT NULL UNION SELECT device_id FROM device_leases)`,
  ).run(id);
  if (memory === null) return;
  db.prepare('INSERT INTO running_memory (device_id, memory_mb, pid, start) VALUES (?, ?, ?, ?)').run(
    id,
    memory.memoryMb,
    memory.process.pid,
    memory.process.start,
  );
}

/** The processes whose start times `memoryOf` needs. */
export function memoryPids(db: DatabaseSync): number[] {
  return db
    .prepare('SELECT pid FROM running_memory')
    .all()
    .map(row => int(row, 'pid'));
}

export function platformMemory(row: Row): number {
  return DEVICE_MEMORY_MB[text(row, 'platform') as Platform];
}

/**
 * What a pool row's device counts for: the figure recorded for it while the process that was recorded with is among
 * `running`, start times by pid, and its platform's figure for any other device.
 */
export function memoryOf(db: DatabaseSync, row: Row, running: ReadonlyMap<number, string> | undefined): number {
  const recorded = db
    .prepare(
      `SELECT memory_mb, pid, start FROM running_memory
         WHERE device_id = COALESCE(?, (SELECT device_id FROM device_leases WHERE reservation = ?))`,
    )
    .get(optText(row, 'device_id'), text(row, 'name'));
  if (recorded && running?.get(int(recorded, 'pid')) === text(recorded, 'start')) return int(recorded, 'memory_mb');
  return platformMemory(row);
}
