import fs from 'node:fs';
import path from 'node:path';
import { isPhone } from '../driver/choose.ts';
import { deviceRecordingMarked } from '../evidence/files.ts';
import { evidenceDir } from '../hooks/env.ts';
import { CLI } from '../name.ts';
import { startMs, type ProcessTable } from '../processes.ts';
import { formatAge } from '../registry/format.ts';
import { readScreens } from '../registry/registry.ts';
import type { LaneScreen } from '../registry/screens.ts';
import { laneDir, readRowRecord } from './lane-files.ts';

/** How long a phone goes without a call before an answer on its lane says how to put it away. */
export const IDLE_PHONE_MS = 5 * 60_000;

/** A call at work on a phone. */
export interface PhoneUse {
  pid: number;
  /** The command, without what may be secret in it. */
  what: string;
  since: number;
}

/** Whether `park --on` can put this one away: an emulator, whose screen comes back as it was. */
export function canPutAway({ platform }: Pick<LaneScreen, 'platform'>): boolean {
  return platform === 'android';
}

function filesOf(stateDir: string, rowId: string): { using: string; last: string; told: string } {
  const using = path.join(laneDir(stateDir, rowId), 'using');
  return { using, last: path.join(using, 'last'), told: path.join(using, 'told') };
}

function quietly(work: () => void): void {
  try {
    work();
  } catch {
    return;
  }
}

/** Notes that the phone of row `rowId` had a call just now. */
export function markUsed(stateDir: string, rowId: string): void {
  const { using, last, told } = filesOf(stateDir, rowId);
  quietly(() => {
    fs.mkdirSync(using, { recursive: true, mode: 0o700 });
    fs.writeFileSync(last, String(Date.now()), { mode: 0o600 });
    fs.rmSync(told, { force: true });
  });
}

let notes = 0;

/**
 * Notes that a call of this process is at work on the phone of row `rowId`, until the returned function is called. A call
 * notes this before it looks whether the phone is being put away, and `park --on` looks for notes once it has begun: so
 * neither misses the other.
 */
export function usePhone(stateDir: string, rowId: string, what: string): () => void {
  const file = path.join(filesOf(stateDir, rowId).using, `${String(process.pid)}-${String((notes += 1))}.json`);
  markUsed(stateDir, rowId);
  quietly(() => {
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, what, since: Date.now() } satisfies PhoneUse), { mode: 0o600 });
  });
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    markUsed(stateDir, rowId);
    quietly(() => {
      fs.rmSync(file, { force: true });
    });
  };
}

function readUse(file: string): PhoneUse | null {
  try {
    const { pid, what, since } = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<PhoneUse>;
    return typeof pid === 'number' && typeof what === 'string' && typeof since === 'number' ? { pid, what, since } : null;
  } catch {
    return null;
  }
}

/** The calls at work on the phone of row `rowId`, oldest first. The note of a call whose process has ended goes. */
export function phoneUses(stateDir: string, rowId: string, processes: ProcessTable): PhoneUse[] {
  const { using } = filesOf(stateDir, rowId);
  let names: string[];
  try {
    names = fs.readdirSync(using).filter(name => name.endsWith('.json'));
  } catch {
    return [];
  }
  const found = names.flatMap(name => {
    const file = path.join(using, name);
    const use = readUse(file);
    return use ? [{ file, use }] : [];
  });
  if (found.length === 0) return [];
  const table = processes.startTimes(found.map(({ use }) => use.pid));
  const runs = ({ pid, since }: PhoneUse) => {
    if (!table) return true;
    const start = table.get(pid);
    return start !== undefined && !(startMs(start) > since);
  };
  for (const { file, use } of found) if (!runs(use)) fs.rmSync(file, { force: true });
  return found
    .map(({ use }) => use)
    .filter(runs)
    .sort((a, b) => a.since - b.since);
}

function lastUse(stateDir: string, rowId: string): number | null {
  let noted: number;
  try {
    noted = Number(fs.readFileSync(filesOf(stateDir, rowId).last, 'utf8'));
  } catch {
    noted = 0;
  }
  const last = Math.max(Number.isFinite(noted) ? noted : 0, readRowRecord(laneDir(stateDir, rowId))?.updatedAt ?? 0);
  return last > 0 ? last : null;
}

/** Takes the one telling there is of this stretch without a call; false once another answer has told it. */
function tellsFirst(stateDir: string, rowId: string): boolean {
  const { using, told } = filesOf(stateDir, rowId);
  try {
    fs.mkdirSync(using, { recursive: true, mode: 0o700 });
    fs.closeSync(fs.openSync(told, 'wx', 0o600));
    return true;
  } catch {
    return false;
  }
}

/**
 * What an answer on the lane adds of a phone that no call was made on for IDLE_PHONE_MS, with the command that puts it away:
 * once for each such stretch, and never of a lane's only phone. `screens` is what the call found the lane to have.
 */
export function idlePhoneLines(
  site: { stateDir: string; processes: ProcessTable },
  laneId: string,
  screens: readonly LaneScreen[],
  now = Date.now(),
): string[] {
  const { stateDir, processes } = site;
  if (screens.filter(isPhone).length < 2) return [];
  const idle = screens.flatMap(screen => {
    if (!canPutAway(screen) || screen.state !== 'running') return [];
    const last = lastUse(stateDir, screen.row.id);
    return last !== null && now - last >= IDLE_PHONE_MS ? [{ screen, last }] : [];
  });
  if (idle.length === 0) return [];
  const has = readScreens(stateDir, laneId);
  return idle.flatMap(({ screen: { name, row }, last }) => {
    const still = has.some(s => s.row.id === row.id && s.name === name && s.state === 'running' && s.park === null);
    if (!still || deviceRecordingMarked(evidenceDir(laneDir(stateDir, row.id)))) return [];
    if (phoneUses(stateDir, row.id, processes).length > 0 || !tellsFirst(stateDir, row.id)) return [];
    return [
      `${name} has had no call for ${formatAge(now - last)}. If nothing on it has to go on in the background, ${CLI} park --on ${name} frees its memory, and the next call with --on ${name} brings it back on the same screen`,
    ];
  });
}
