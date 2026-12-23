import type { DatabaseSync } from 'node:sqlite';
import type { Platform } from '../devices/backend.ts';
import { DEVICE_MEMORY_MB } from './config.ts';
import type { Row } from './store.ts';
import { int, optText, text } from './store.ts';

/**
 * What the pool device, or the reservation, named `name` was recorded to count for in the memory budget under `lane`;
 * null when nothing was. A lane an older version gave the device to has no record here, whatever the lane before it had.
 */
export function recordedMemory(db: DatabaseSync, name: string, lane: string | null): number | null {
  const row = db.prepare('SELECT memory_mb FROM device_memory WHERE name = ? AND lane IS ?').get(name, lane);
  return row ? int(row, 'memory_mb') : null;
}

export function recordMemory(db: DatabaseSync, name: string, lane: string | null, memoryMb: number): void {
  db.prepare(
    `INSERT INTO device_memory (name, lane, memory_mb) VALUES (?, ?, ?)
     ON CONFLICT (name) DO UPDATE SET lane = excluded.lane, memory_mb = excluded.memory_mb`,
  ).run(name, lane, memoryMb);
}

export function platformMemory(row: Row): number {
  return DEVICE_MEMORY_MB[text(row, 'platform') as Platform];
}

export function memoryOf(db: DatabaseSync, row: Row): number {
  return recordedMemory(db, text(row, 'name'), optText(row, 'claim_id')) ?? platformMemory(row);
}
