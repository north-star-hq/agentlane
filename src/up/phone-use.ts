import fs from 'node:fs';
import path from 'node:path';
import { isPhone } from '../driver/choose.ts';
import { deviceRecordingMarked } from '../evidence/files.ts';
import { evidenceDir } from '../hooks/env.ts';
import { CLI } from '../name.ts';
import { startMs, type ProcessTable } from '../processes.ts';
import { formatAge, shellQuote } from '../registry/format.ts';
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

/** The lane's phone when it has only one, which a command, a hook or a browser's `up` gets without naming it. */
export function onlyPhone(screens: readonly LaneScreen[]): LaneScreen | null {
  const [phone = null, ...others] = screens.filter(isPhone);
  return others.length === 0 ? phone : null;
}

const NOTE = /^(\d+)-.+\.json$/;

interface UseFiles {
  /** The folder with a note for each call at work on the phone, named by its process. */
  using: string;
  /** When the phone had its last call: the time in it, or when it was emptied. */
  last: string;
  told: string;
  /** What was said of the row as it was brought up or back last, and by which attempt. */
  back: string;
  /** The process that puts the phone away, while it does. */
  leaving: string;
}

function filesOf(stateDir: string, rowId: string): UseFiles {
  const using = path.join(laneDir(stateDir, rowId), 'using');
  const [last = '', told = '', back = '', leaving = ''] = ['last', 'told', 'back', 'leaving'].map(f => path.join(using, f));
  return { using, last, told, back, leaving };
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

/** The notes of one call on the phones it comes to work on, each made once, until `done`. */
export function phoneNotes(stateDir: string, what: string): { use: (rowId: string) => void; done: () => void } {
  const ends = new Map<string, () => void>();
  return {
    use: rowId => {
      if (!ends.has(rowId)) ends.set(rowId, usePhone(stateDir, rowId, what));
    },
    done: () => {
      for (const end of ends.values()) end();
    },
  };
}

/**
 * Shell that notes the same for the process it runs in, which `what` in words then takes over, and runs `refusal` when the
 * phone of row `rowId` is being put away by then.
 */
export function usePhoneInShell(stateDir: string, rowId: string, what: string, refusal: string): string {
  const { using, last, told, leaving } = filesOf(stateDir, rowId);
  fs.mkdirSync(using, { recursive: true, mode: 0o700 });
  const note = `${shellQuote(`${using}${path.sep}`)}"$$"-shell.json`;
  return `{
  printf '' > ${shellQuote(last)}
  if [ -e ${shellQuote(told)} ]; then rm -f ${shellQuote(told)}; fi
  printf '{"pid":%s,"what":"%s"}' "$$" ${shellQuote(what)} > ${note}
} 2>/dev/null
if { read -r by < ${shellQuote(leaving)} && kill -0 "$by"; } 2>/dev/null; then
  ${refusal}fi
`;
}

/** Notes that this process puts the phone of row `rowId` away, for shells, which can't read the registry, until the returned function runs. */
export function noteLeaving(stateDir: string, rowId: string): () => void {
  const { using, leaving } = filesOf(stateDir, rowId);
  fs.mkdirSync(using, { recursive: true, mode: 0o700 });
  fs.writeFileSync(leaving, `${String(process.pid)}\n`, { mode: 0o600 });
  return () => {
    fs.rmSync(leaving, { force: true });
  };
}

/** Drops the note that a process which ended while it put the phone of row `rowId` away may have left. */
export function dropLeaving(stateDir: string, rowId: string): void {
  quietly(() => {
    fs.rmSync(filesOf(stateDir, rowId).leaving, { force: true });
  });
}

/** Keeps what was `said` of row `rowId` as `attempt` brought it up or back, for the calls that waited for that. */
export function leaveWord(stateDir: string, rowId: string, attempt: string, said: readonly string[]): void {
  const { using, back } = filesOf(stateDir, rowId);
  quietly(() => {
    fs.mkdirSync(using, { recursive: true, mode: 0o700 });
    fs.writeFileSync(back, JSON.stringify({ attempt, said }), { mode: 0o600 });
  });
}

/** What `leaveWord` kept of that attempt; null when it kept nothing that can be read. */
export function wordOf(stateDir: string, rowId: string, attempt: string): string[] | null {
  try {
    const kept = JSON.parse(fs.readFileSync(filesOf(stateDir, rowId).back, 'utf8')) as { attempt?: unknown; said?: unknown };
    return kept.attempt === attempt && Array.isArray(kept.said) ? kept.said.map(String) : null;
  } catch {
    return null;
  }
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

/**
 * The note in `file`, by its name a call of process `pid`: what can't be made out of it is left open, since that process may
 * be at work all the same. Null once it has gone.
 */
function readUse(file: string, pid: number): PhoneUse | null {
  let raw: string;
  let since: number;
  try {
    since = fs.statSync(file).mtimeMs;
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  let note: Partial<PhoneUse>;
  try {
    note = JSON.parse(raw) as Partial<PhoneUse>;
  } catch {
    note = {};
  }
  return {
    pid,
    what: typeof note.what === 'string' ? note.what : 'a call',
    since: typeof note.since === 'number' ? note.since : since,
  };
}

/**
 * The calls at work on the phone of row `rowId`, oldest first. The note of a call whose process has ended goes. Throws when
 * the notes can't be read, since then nobody can say that no call is.
 */
export function phoneUses(stateDir: string, rowId: string, processes: ProcessTable): PhoneUse[] {
  const { using } = filesOf(stateDir, rowId);
  let names: string[];
  try {
    names = fs.readdirSync(using);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const found = names.flatMap(name => {
    const pid = NOTE.exec(name)?.[1];
    if (pid === undefined) return [];
    const file = path.join(using, name);
    const use = readUse(file, Number(pid));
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

/** Drops the notes shells left on the phone of row `rowId`, which none of them takes back as it ends. */
export function dropEndedUses(stateDir: string, rowId: string, processes: ProcessTable): void {
  quietly(() => {
    phoneUses(stateDir, rowId, processes);
  });
}

/** When the phone of row `rowId` had its last call; for one no call has noted, when its record last changed. */
function lastUse(stateDir: string, rowId: string): number | null {
  const { last } = filesOf(stateDir, rowId);
  try {
    return Number(fs.readFileSync(last, 'utf8')) || fs.statSync(last).mtimeMs;
  } catch {
    return readRowRecord(laneDir(stateDir, rowId))?.updatedAt ?? null;
  }
}

/** Whether nothing is known to be at work on the phone; false when that can't be read. */
function isIdle(stateDir: string, rowId: string, processes: ProcessTable): boolean {
  try {
    return phoneUses(stateDir, rowId, processes).length === 0;
  } catch {
    return false;
  }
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
    if (!isIdle(stateDir, row.id, processes) || !tellsFirst(stateDir, row.id)) return [];
    return [
      `${name} has had no call for ${formatAge(now - last)}. If nothing on it has to go on in the background, ${CLI} park --on ${name} frees its memory, and the next call with --on ${name} brings it back, on the same screen unless another lane uses its emulator first`,
    ];
  });
}
