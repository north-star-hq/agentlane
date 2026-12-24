import fs from 'node:fs';
import path from 'node:path';
import type { ProcessIdentity } from '../processes.ts';

type Running = (pids: readonly number[]) => ReadonlyMap<number, string> | undefined;

const endingFile = (dir: string) => path.join(dir, 'ending.json');

/** Notes that `by` has begun to end the lane of this folder, whose processes it stops before the lane itself goes. */
export function noteEnding(dir: string, by: ProcessIdentity | undefined): void {
  if (!by) return;
  const file = endingFile(dir);
  const whole = `${file}.${String(by.pid)}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(whole, JSON.stringify(by), { mode: 0o600 });
    fs.renameSync(whole, file);
  } catch {
    return;
  }
}

/** The process that began to end the lane of this folder and is still at it, and since when; null when none is. */
export function endingBy(dir: string, system: { running: Running }): { by: ProcessIdentity; since: number } | null {
  try {
    const file = endingFile(dir);
    const by = JSON.parse(fs.readFileSync(file, 'utf8')) as ProcessIdentity;
    return system.running([by.pid])?.get(by.pid) === by.start ? { by, since: fs.statSync(file).mtimeMs } : null;
  } catch {
    return null;
  }
}

/** Whether a process that began to end the lane of this folder is still at it. */
export function isEnding(dir: string, system: { running: Running }): boolean {
  return endingBy(dir, system) !== null;
}
