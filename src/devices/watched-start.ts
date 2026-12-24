import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Clock } from '../clock.ts';
import { runningStartTimes, startMs, systemProcesses, type ProcessIdentity } from '../processes.ts';

/** What agentlane starts an emulator with on a Mac, where the emulator would choose otherwise. */
export interface StartSettings {
  /** Without a window the emulator draws on the processor unless it is told to use the Mac's GPU. */
  gpu: boolean;
  /** The emulator raises its own `-memory` to 2560 MB for Android 16, so the smaller figure goes to its QEMU. */
  smallMemory: boolean;
}

/** What Android gets of the Mac's memory under `smallMemory`. */
export const SMALL_MEMORY_MB = 1536;

const GPU_FLAGS = ['-gpu', 'host'] as const;
const SMALL_MEMORY_FLAGS = ['-qemu', '-m', String(SMALL_MEMORY_MB)] as const;

/**
 * Has Android's kernel send adb's data in packets of 16 KB. For each of its usual 64 KB ones, Android 16's kernel needs
 * 128 KB of memory in one piece, and Android's adbd ends the link when there is none.
 */
export const SMALL_PACKETS = 'vmw_vsock_virtio_transport_common.virtio_transport_max_vsock_pkt_buf_size=16384';

/** The emulator passes all that follows `-qemu` on, so that comes last. A start with neither setting is the emulator's own. */
export function startFlags({ gpu, smallMemory }: StartSettings): string[] {
  if (!gpu && !smallMemory) return [];
  return [...(gpu ? GPU_FLAGS : []), ...(smallMemory ? SMALL_MEMORY_FLAGS : ['-qemu']), '-append', SMALL_PACKETS];
}

/**
 * Whether an AVD has a saved state from a start without the small packets. Android goes on from it with the packets it had,
 * whatever the new start says. The emulator writes the command line of the start that saved a state beside it.
 */
export function savedWithoutSmallPackets(avdDir: string): boolean {
  try {
    return !fs.readFileSync(path.join(avdDir, 'snapshots', 'default_boot', 'snapshot.pb')).includes(SMALL_PACKETS);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/** What an emulator was started with, from its command line. */
export function settingsOf(command: string): StartSettings {
  const args = ` ${command.trim().split(/\s+/).join(' ')} `;
  const has = (flags: readonly string[]) => args.includes(` ${flags.join(' ')} `);
  return { gpu: has(GPU_FLAGS), smallMemory: has(SMALL_MEMORY_FLAGS) };
}

/** An emulator started with either of the settings that no claim has seen boot yet. */
export interface WatchedStart extends ProcessIdentity {
  /** Whether a claim has heard its Android answer adb. */
  answered: boolean;
  /** Whether its file holds it, so that other claims know of it too. */
  shared: boolean;
}

/** The starts with those settings that have not booted, a file each beside the emulators' logs, for whichever claim waits next. */
export interface WatchedStarts {
  /** The start as the claims share it; null when there is none, or while a claim that still runs is ending it. */
  read(id: string): WatchedStart | null;
  write(id: string, start: Omit<WatchedStart, 'shared'>): WatchedStart;
  /**
   * Takes the start away from every other claim that waits for it; false when another took it first, or heard it answer
   * since `start` was read. Its file stays, under this process's name, so that the next claim finds it when this one dies
   * before `ended`.
   */
  take(id: string, start: WatchedStart): boolean;
  /** Forgets a start this process took, whose emulator has stopped. */
  ended(id: string): void;
  /** Gives back a start this process took and couldn't end. */
  giveBack(id: string): void;
  forget(id: string): void;
}

/** Whether the process that took a start, as its file's name says, is gone. */
function takerIsGone(file: string): boolean {
  const [, pid, start] = /\.ending\.(\d+)\.(\d+)\.json$/.exec(file) ?? [];
  const running = runningStartTimes([Number(pid)]);
  const now = running?.get(Number(pid));
  return running !== undefined && (now === undefined || startMs(now) !== Number(start));
}

export function watchedStarts(dir: string): WatchedStarts {
  const fileOf = (id: string): string => path.join(dir, `${id}.starting.json`);
  let began: number | undefined;
  const takenBy = (id: string): string => {
    began ??= startMs(runningStartTimes([process.pid])?.get(process.pid) ?? '') || 0;
    return path.join(dir, `${id}.ending.${String(process.pid)}.${String(began)}.json`);
  };
  /** The files of starts whose taker died before it ended them. */
  const abandoned = (id: string): string[] => {
    try {
      const files = fs.readdirSync(dir).filter(name => name.startsWith(`${id}.ending.`));
      return files.filter(takerIsGone).map(name => path.join(dir, name));
    } catch {
      return [];
    }
  };
  const startIn = (file: string): WatchedStart | null => {
    try {
      const { pid, start, answered } = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      if (typeof pid !== 'number' || pid <= 1 || typeof start !== 'string') return null;
      return { pid, start, answered: answered !== false, shared: true };
    } catch {
      return null;
    }
  };
  /** The file that holds the start for whoever takes it next. */
  const held = (id: string): string => (fs.existsSync(fileOf(id)) ? fileOf(id) : (abandoned(id)[0] ?? fileOf(id)));
  const remove = (file: string): void => {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      return;
    }
  };
  return {
    read(id) {
      return startIn(held(id));
    },
    write(id, { pid, start, answered }) {
      const temp = `${fileOf(id)}.${String(process.pid)}.tmp`;
      try {
        fs.writeFileSync(temp, `${JSON.stringify({ pid, start, answered })}\n`, { mode: 0o600 });
        fs.renameSync(temp, fileOf(id));
        return { pid, start, answered, shared: true };
      } catch {
        return { pid, start, answered, shared: false };
      }
    },
    take(id, start) {
      if (!start.shared) return true;
      const file = held(id);
      const now = startIn(file);
      if (now?.answered !== start.answered || now.pid !== start.pid || now.start !== start.start) return false;
      try {
        fs.renameSync(file, takenBy(id));
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code !== 'ENOENT';
      }
    },
    ended(id) {
      remove(takenBy(id));
    },
    giveBack(id) {
      try {
        fs.renameSync(takenBy(id), fileOf(id));
      } catch {
        return;
      }
    },
    forget(id) {
      for (const file of [fileOf(id), ...abandoned(id)]) remove(file);
    },
  };
}

/** Whether the start's process still runs: the same pid, started at the same time, for this AVD and with either setting. */
export function stillRuns(id: string, start: ProcessIdentity): boolean {
  const info = systemProcesses.info(start.pid);
  if (info?.start !== start.start) return false;
  const args = info.command.split(/\s+/);
  const { gpu, smallMemory } = settingsOf(info.command);
  return args[args.indexOf('-avd') + 1] === id && (gpu || smallMemory);
}

/** When the Mac last woke from sleep, in milliseconds since the epoch, 0 when it hasn't slept; null when it can't be read. */
export function macWokeAt(): number | null {
  const read = spawnSync('/usr/sbin/sysctl', ['-n', 'kern.waketime'], { encoding: 'utf8', timeout: 10_000 });
  const seconds = read.status === 0 ? /sec = (\d+)/.exec(read.stdout)?.[1] : undefined;
  return seconds === undefined ? null : Number(seconds) * 1000;
}

/** How long a process has run without the Mac sleeping, counted from the last wake, or from now when that can't be read. */
export function awakeAge(start: string, now: number, wokeAt: number | null): number {
  const from = Math.max(startMs(start), wokeAt ?? now);
  return Number.isNaN(from) ? 0 : Math.max(0, now - from);
}

/** The most one turn of a wait counts for: a longer one is the Mac asleep. */
const LONGEST_TURN_MS = 30_000;

/** Milliseconds passed since it was made, less what the Mac slept, as long as it is asked on every turn of a wait. */
export function awakeTimer(clock: Clock): () => number {
  let last = clock.now();
  let passed = 0;
  return () => {
    const now = clock.now();
    passed += Math.min(Math.max(0, now - last), LONGEST_TURN_MS);
    last = now;
    return passed;
  };
}
