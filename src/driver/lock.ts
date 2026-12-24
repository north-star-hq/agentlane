import fs from 'node:fs';
import type { ProcessIdentity, ProcessTable } from '../processes.ts';

/** How long a lock that names no holder is left to the process that may still be writing it. */
const UNWRITTEN_MS = 10_000;

export type LockAttempt = { acquired: true } | { acquired: false; holder: ProcessIdentity | undefined };

export function readHolder(file: string): ProcessIdentity | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<ProcessIdentity>;
    return typeof parsed.pid === 'number' && typeof parsed.start === 'string'
      ? { pid: parsed.pid, start: parsed.start }
      : undefined;
  } catch {
    return undefined;
  }
}

export function bestEffort(action: () => void): boolean {
  try {
    action();
    return true;
  } catch {
    return false;
  }
}

function sameHolder(a: ProcessIdentity | undefined, b: ProcessIdentity | undefined): boolean {
  if (!a || !b) return false;
  return a.pid === b.pid && a.start === b.start;
}

/** Creates the lock with its holder already in it, so that one a process could not finish never stands in its place. */
function create(file: string, me: ProcessIdentity): boolean {
  if (fs.existsSync(file)) return false;
  const whole = `${file}.${String(me.pid)}.tmp`;
  try {
    fs.writeFileSync(whole, JSON.stringify(me), { mode: 0o600 });
    fs.linkSync(whole, file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    fs.rmSync(whole, { force: true });
  }
}

/** Whether the lock names no holder and has stood so for UNWRITTEN_MS: an older version creates it first and then writes it. */
function leftUnwritten(file: string): boolean {
  const since = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
  return since !== undefined && Date.now() - since > UNWRITTEN_MS && readHolder(file) === undefined;
}

/**
 * Takes a lock file holding the taker's pid and start time. A lock whose holder is proven gone (no such pid, or the
 * pid now belongs to a process with another start time) is broken, and so is one that names no holder, which a process
 * that ended while creating it leaves, once it has stood for UNWRITTEN_MS; a live holder, or one ps can't judge, keeps it.
 */
export function tryLock(file: string, me: ProcessIdentity, table: ProcessTable): LockAttempt {
  for (let attempt = 0; attempt < 40; attempt++) {
    if (create(file, me)) return { acquired: true };
    const holder = readHolder(file);
    if (holder) {
      if (sameHolder(holder, me)) return { acquired: true };
      const starts = table.startTimes([holder.pid]);
      if (!starts) return { acquired: false, holder };
      if (starts.get(holder.pid) === holder.start) return { acquired: false, holder };
    } else if (!leftUnwritten(file)) {
      if (!fs.existsSync(file)) continue;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      if (attempt < 20) continue;
      return { acquired: false, holder: undefined };
    }
    const aside = `${file}.stale.${String(me.pid)}`;
    try {
      fs.renameSync(file, aside);
    } catch {
      continue;
    }
    if (holder ? !sameHolder(readHolder(aside), holder) : !leftUnwritten(aside)) {
      bestEffort(() => {
        fs.linkSync(aside, file);
      });
    }
    fs.rmSync(aside, { force: true });
  }
  return { acquired: false, holder: readHolder(file) };
}

/** Whether `me` holds the lock. */
export function holdsLock(file: string, me: ProcessIdentity): boolean {
  return sameHolder(readHolder(file), me);
}

export function unlock(file: string, me: ProcessIdentity): void {
  if (holdsLock(file, me)) fs.rmSync(file, { force: true });
}

export function lockHolder(file: string): ProcessIdentity | undefined {
  return readHolder(file);
}

/** The lock's holder while it lives; a holder ps can't judge counts as living. */
export function liveHolder(file: string, table: ProcessTable): ProcessIdentity | undefined {
  const holder = readHolder(file);
  if (!holder) return undefined;
  const starts = table.startTimes([holder.pid]);
  if (starts && starts.get(holder.pid) !== holder.start) return undefined;
  return holder;
}

const running = new Map<string, Promise<void>>();

/**
 * Runs `work` once no other call of this process runs one for `file`. A lock can't tell calls of one process apart: its
 * holder is the process, and gets it again.
 */
export async function oneCallAtATime<T>(file: string, work: () => Promise<T>): Promise<T> {
  const before = running.get(file) ?? Promise.resolve();
  const mine = before.then(work);
  const settled = mine.then(
    () => undefined,
    () => undefined,
  );
  running.set(file, settled);
  try {
    return await mine;
  } finally {
    if (running.get(file) === settled) running.delete(file);
  }
}
