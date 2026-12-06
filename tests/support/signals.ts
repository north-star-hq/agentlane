import fs from 'node:fs';
import { realServiceSystem } from '../../src/services/system.ts';

function isPid(pid: unknown): pid is number {
  return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 1;
}

/**
 * Signals the process `pid` names, when it is a process id. `process.kill` takes 0 as the caller's own process group,
 * a negative number as a group and -1 as every process the caller may signal, so a pid read as 0 from an empty file, or
 * from a child that never started, would reach the test runner.
 */
export function signalProcess(pid: unknown, signal: NodeJS.Signals): boolean {
  if (!isPid(pid)) return false;
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

/** Signals the process group `leader` leads, when it is a process id and the group has a live member. */
export function signalGroupOf(leader: unknown, signal: NodeJS.Signals): boolean {
  if (!isPid(leader) || (realServiceSystem.groupMembers(leader) ?? []).length === 0) return false;
  try {
    process.kill(-leader, signal);
    return true;
  } catch {
    return false;
  }
}

/** The pids a file lists, one per line, leaving out any line that isn't one. */
export function pidsIn(file: string): number[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(line => /^\d+$/.test(line.trim()))
    .map(Number)
    .filter(isPid);
}
