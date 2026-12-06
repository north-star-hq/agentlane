import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

export interface ProcessIdentity {
  pid: number;
  start: string;
}

export interface ProcessInfo extends ProcessIdentity {
  ppid: number;
  command: string;
}

export interface ProcessTable {
  startTimes(pids: readonly number[]): ReadonlyMap<number, string> | undefined;
  info(pid: number): ProcessInfo | undefined;
  cwd(pid: number): string | undefined;
}

const LSTART = String.raw`[A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4}`;
const START_LINE = new RegExp(String.raw`^\s*(\d+)\s+(${LSTART})\s*$`);
const RUNNING_LINE = new RegExp(String.raw`^\s*(\d+)\s+(\S+)\s+(${LSTART})\s*$`);
const PARENTED_LINE = new RegExp(String.raw`^\s*(\d+)\s+(\d+)\s+(\S+)\s+(${LSTART})\s*$`);
const LISTED_LINE = new RegExp(String.raw`^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(${LSTART})\s*$`);
const INFO_LINE = new RegExp(String.raw`^\s*(\d+)\s+(\d+)\s+(${LSTART})\s?(.*)$`);
const START_ONLY = new RegExp(`^${LSTART}$`);

function normalizeStart(lstart: string): string {
  return lstart.replace(/\s+/g, ' ');
}

export function describeStart(start: string): string {
  return `${start} UTC`;
}

/** The start time as milliseconds since the epoch, to the second `ps` reports; NaN when it isn't a `ps` start time. */
export function startMs(start: string): number {
  const normal = normalizeStart(start);
  return START_ONLY.test(normal) ? Date.parse(describeStart(normal)) : Number.NaN;
}

function ps(columns: string, pids: readonly number[] | 'all'): string[] | undefined {
  const which = pids === 'all' ? ['-A'] : ['-p', pids.join(',')];
  const result = spawnSync('ps', ['-o', columns, ...which], {
    encoding: 'utf8',
    env: { PATH: `${process.env.PATH ?? ''}:/bin:/usr/bin`, LC_ALL: 'C', TZ: 'UTC' },
    timeout: 10_000,
  });
  if (result.error) return undefined;
  const lines = result.stdout.split('\n').filter(line => line.trim() !== '');
  if (result.status === 0) return lines;
  if (result.status === 1 && lines.length === 0 && result.stderr.trim() === '') return [];
  return undefined;
}

// Linux appends " (deleted)" to the /proc/<pid>/cwd link once the directory is removed (proc(5)).
const DELETED_SUFFIX = ' (deleted)';

export function cwdOfProcLink(link: string): string {
  return link.endsWith(DELETED_SUFFIX) ? link.slice(0, -DELETED_SUFFIX.length) : link;
}

function lsofCwd(pid: number): string | undefined {
  const result = spawnSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], {
    encoding: 'utf8',
    env: { PATH: `${process.env.PATH ?? ''}:/usr/sbin:/usr/bin`, LC_ALL: 'C' },
    timeout: 10_000,
  });
  if (result.error || result.status !== 0) return undefined;
  const line = result.stdout.split('\n').find(l => l.startsWith('n'));
  return line?.slice(1);
}

function wantedPids(pids: readonly number[]): number[] {
  return [...new Set(pids)].filter(pid => Number.isInteger(pid) && pid > 0);
}

/** The start times of those of `pids` still running. A zombie has exited, though ps lists it until it is reaped. */
export function runningStartTimes(pids: readonly number[]): ReadonlyMap<number, string> | undefined {
  const wanted = wantedPids(pids);
  if (wanted.length === 0) return new Map();
  const lines = ps('pid=,stat=,lstart=', wanted);
  if (!lines) return undefined;
  const table = new Map<number, string>();
  for (const line of lines) {
    const m = RUNNING_LINE.exec(line);
    if (!m?.[1] || !m[2] || !m[3]) return undefined;
    if (!m[2].startsWith('Z')) table.set(Number(m[1]), normalizeStart(m[3]));
  }
  return table;
}

export interface Standing {
  ppid: number;
  start: string;
}

/** The parent pids and start times of those of `pids` still running. A zombie has exited, though ps lists it until it is reaped. */
export function runningWithParents(pids: readonly number[]): ReadonlyMap<number, Standing> | undefined {
  const wanted = wantedPids(pids);
  if (wanted.length === 0) return new Map();
  const lines = ps('pid=,ppid=,stat=,lstart=', wanted);
  if (!lines) return undefined;
  const table = new Map<number, Standing>();
  for (const line of lines) {
    const m = PARENTED_LINE.exec(line);
    if (!m?.[1] || !m[2] || !m[3] || !m[4]) return undefined;
    if (!m[3].startsWith('Z')) table.set(Number(m[1]), { ppid: Number(m[2]), start: normalizeStart(m[4]) });
  }
  return table;
}

/** A running process as a listing of every process shows it. */
export interface Listed extends Standing {
  pid: number;
  pgid: number;
}

/** Every running process, with its parent, its process group and its start time, in one listing; a zombie is not running. */
export function allRunning(): Listed[] | undefined {
  const lines = ps('pid=,ppid=,pgid=,stat=,lstart=', 'all');
  if (!lines) return undefined;
  const listed: Listed[] = [];
  for (const line of lines) {
    const m = LISTED_LINE.exec(line);
    if (!m?.[1] || !m[2] || !m[3] || !m[4] || !m[5]) return undefined;
    if (!m[4].startsWith('Z')) {
      listed.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), start: normalizeStart(m[5]) });
    }
  }
  return listed;
}

export const systemProcesses: ProcessTable = {
  startTimes(pids) {
    const wanted = wantedPids(pids);
    if (wanted.length === 0) return new Map();
    const lines = ps('pid=,lstart=', wanted);
    if (!lines) return undefined;
    const table = new Map<number, string>();
    for (const line of lines) {
      const m = START_LINE.exec(line);
      if (!m?.[1] || !m[2]) return undefined;
      table.set(Number(m[1]), normalizeStart(m[2]));
    }
    return table;
  },

  info(pid) {
    const lines = ps('pid=,ppid=,lstart=,args=', [pid]);
    const m = lines?.[0] ? INFO_LINE.exec(lines[0]) : null;
    if (!m?.[1] || !m[2] || !m[3]) return undefined;
    return { pid: Number(m[1]), ppid: Number(m[2]), start: normalizeStart(m[3]), command: m[4] ?? '' };
  },

  cwd(pid) {
    if (process.platform === 'linux') {
      try {
        return cwdOfProcLink(fs.readlinkSync(`/proc/${String(pid)}/cwd`));
      } catch {
        return undefined;
      }
    }
    return lsofCwd(pid);
  },
};

/** A process's environment, where the OS shows it to its owner; undefined when it can't be read. */
export function environmentOf(pid: number): string | undefined {
  if (process.platform === 'linux') {
    try {
      return fs.readFileSync(`/proc/${String(pid)}/environ`, 'utf8').replaceAll('\0', ' ');
    } catch {
      return undefined;
    }
  }
  const result = spawnSync('ps', ['eww', '-o', 'command=', '-p', String(pid)], {
    encoding: 'utf8',
    env: { PATH: `${process.env.PATH ?? ''}:/usr/bin:/bin`, LC_ALL: 'C' },
    timeout: 10_000,
  });
  return result.status === 0 ? result.stdout : undefined;
}

/** Sends `signal` to a process, or to a process group by its negated id, and throws as `process.kill` does. */
export type Signaller = (pid: number, signal: NodeJS.Signals) => void;

const systemSignaller: Signaller = (pid, signal) => {
  process.kill(pid, signal);
};

/** Sends SIGKILL to every process of group `pgid`; false when none was left, or none could be signalled. */
export function killGroup(pgid: number, signal: Signaller = systemSignaller): boolean {
  try {
    signal(-pgid, 'SIGKILL');
    return true;
  } catch {
    return false;
  }
}

const MAX_CHAIN = 32;

/** `pid` and the processes above it, nearest first, as far as `table` can read them, stopping before pid 1. */
export function* chainFrom(table: ProcessTable, pid: number): Generator<ProcessInfo> {
  for (let at = pid, read = 0; at > 1 && read < MAX_CHAIN; read++) {
    const info = table.info(at);
    if (!info) return;
    yield info;
    at = info.ppid;
  }
}

export function identityOf(table: ProcessTable, pid: number): ProcessIdentity | undefined {
  const start = table.startTimes([pid])?.get(pid);
  return start === undefined ? undefined : { pid, start };
}
