import os from 'node:os';
import { applyHygiene, type HygieneOptions } from '../devices/hygiene.ts';
import type { SimTools } from '../devices/tools.ts';
import { DEVICES_ENV } from '../hooks/env.ts';
import { CLI, TOOL } from '../name.ts';
import type { ProjectPlatform } from '../project/config.ts';
import { findProjectConfig, loadProjectConfig } from '../project/config.ts';
import { WEB_PLATFORM } from '../project/schema.ts';
import { Refusal, UsageError } from '../registry/refusal.ts';
import { Registry } from '../registry/registry.ts';
import type { ClaimedDevice, Lane } from '../registry/types.ts';
import type { EnvDeps } from './deps.ts';
import { bootDevice } from './up.ts';

/** `--devices`'s value: the simulators the command wants, the lane's own included. */
export function parseDevices(raw: string): number {
  const count = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new UsageError(
      `--devices ${raw} is not a number of simulators`,
      "pass a whole number, 1 or more: the simulators the command gets, the lane's own included, such as --devices 3",
    );
  }
  return count;
}

function refusal(problem: string): UsageError {
  return new UsageError(
    `--devices gives the command iOS simulators, and ${problem}`,
    `drop --devices; for a project with an iOS app, ${CLI} exec --platform ios --devices <n> -- <command>`,
  );
}

function androidLater(problem: string): UsageError {
  return new UsageError(
    `--devices lends iOS simulators only, and ${problem}; Android emulators come in a later version`,
    `drop --devices to run the command on the lane's emulator alone`,
  );
}

function configPlatformAt(cwd: string): ProjectPlatform | undefined {
  try {
    const file = findProjectConfig(cwd);
    return file === null ? undefined : loadProjectConfig(file).platform;
  } catch {
    return undefined;
  }
}

/**
 * Refuses `--devices` before exec brings anything up, when the platform it would run the command for has no iOS
 * simulator: the one `--platform` names, or, with no lane here, the one up would bring up from the config. A lane
 * already here is judged once exec is in it, by `refuseDevicesOn`.
 */
export function refuseDevicesBefore(platform: ProjectPlatform | undefined, held: Lane | null, cwd: string): void {
  const asked = platform !== undefined;
  const bringing = platform ?? (held === null ? configPlatformAt(cwd) : undefined);
  if (bringing === WEB_PLATFORM) {
    throw refusal(
      asked ? '--platform web asks for the web app, which has none' : "this folder's config brings up a web app, which has none",
    );
  }
  if (bringing === 'android') {
    throw androidLater(
      asked ? '--platform android asks for an Android emulator' : "this folder's config brings up an Android app",
    );
  }
}

/** Refuses `--devices` on a lane that holds no iOS simulator: a web lane, a lane with the project's data alone, or an Android lane. */
export function refuseDevicesOn(lane: Lane, platform: ProjectPlatform | null | undefined): void {
  if (lane.device === null) {
    const what =
      platform === WEB_PLATFORM
        ? 'is up for the web app, with no simulator'
        : platform === null
          ? "has the project's data alone, with no simulator"
          : 'holds no simulator';
    throw refusal(`lane ${lane.id} ${what}`);
  }
  if (lane.device.platform === 'android') throw androidLater(`lane ${lane.id} holds an Android emulator`);
}

/** The simulators a command under `exec --devices` runs with, or the exit code of an exec stopped before it ran. */
export type Lending =
  | {
      kind: 'lent';
      /** The UDIDs the command gets, the lane's own first. */
      ids: string[];
      /** Gives back every simulator still lent, saying nothing on stderr when `quiet`. Never throws. */
      giveBack: (quiet: boolean) => void;
    }
  | { kind: 'stopped'; code: number };

interface Borrowed {
  devices: ClaimedDevice[];
  reasons: string[];
  notes: string[];
}

function openRegistry(deps: EnvDeps, state: string): Registry {
  return Registry.open({
    dir: state,
    processes: deps.processes,
    ports: deps.ports,
    devices: deps.devices,
    clock: deps.clock,
    ...(deps.lockWaitMs === undefined ? {} : { lockWaitMs: deps.lockWaitMs }),
  });
}

function borrowFor(deps: EnvDeps, state: string, lane: Lane, count: number): Borrowed {
  try {
    const registry = openRegistry(deps, state);
    try {
      const got = registry.borrow({ id: lane.id, token: lane.token }, count);
      return { devices: got.devices, reasons: got.short ? [got.short.reason] : [], notes: got.notes };
    } finally {
      registry.close();
    }
  } catch (error) {
    if (error instanceof Refusal && error.code === 'registry-busy') return { devices: [], reasons: [error.summary], notes: [] };
    throw error;
  }
}

function firstLine(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '';
}

/** Boots each device and applies the hygiene; the reason each one is unfit, or null for one ready. */
async function prepare(sim: SimTools, devices: readonly ClaimedDevice[], hygiene: HygieneOptions): Promise<(string | null)[]> {
  // The keyboard step's `defaults write ... DevicePreferences -dict-add` reads the Simulator app's whole DevicePreferences
  // from the host's defaults and writes it back with one device's entry added, so two at once can drop each other's.
  let hygieneTurn: Promise<unknown> = Promise.resolve();
  const settled = await Promise.allSettled(
    devices.map(async device => {
      try {
        await bootDevice(sim, device.id, false);
      } catch (error) {
        throw new Error(`${device.name} did not boot (${firstLine(error)})`, { cause: error });
      }
      const applying = hygieneTurn.then(() => applyHygiene(sim, device.id, hygiene));
      hygieneTurn = applying.catch(() => undefined);
      try {
        await applying;
      } catch (error) {
        throw new Error(`${device.name}: ${firstLine(error)}`, { cause: error });
      }
    }),
  );
  return settled.map(s => (s.status === 'fulfilled' ? null : firstLine(s.reason)));
}

function describe(asked: number, kept: readonly ClaimedDevice[], reasons: readonly string[]): string {
  const got = kept.length + 1;
  const head =
    got === asked
      ? `the command has ${String(got)} simulator${got === 1 ? '' : 's'} in ${DEVICES_ENV}`
      : `the command has ${String(got)} of the ${String(asked)} simulators it asked for in ${DEVICES_ENV}`;
  const which =
    kept.length === 0
      ? "the lane's own"
      : `the lane's own and ${String(kept.length)} borrowed from the pool until it ends (${kept.map(d => d.name).join(', ')})`;
  return `${head}: ${which}${reasons.length > 0 ? `, because ${reasons.join('; ')}` : ''}`;
}

/**
 * For `exec --devices`: borrows up to `asked - 1` more simulators of the lane's own type and runtime from the pool in
 * one pass that never waits, boots each and applies the lane's hygiene, and says on stderr how many the command has
 * and why not more. A simulator that does not boot, or whose hygiene does not take, goes back at once. Stopped by
 * SIGINT or SIGTERM while it prepares them, it gives every one back and returns the code to exit with.
 */
export async function lendDevices(
  deps: EnvDeps,
  state: string,
  lane: Lane,
  asked: number,
  hygiene: HygieneOptions,
): Promise<Lending> {
  if (lane.device?.platform !== 'ios') throw new Error(`lane ${lane.id} holds no iOS simulator to lend beside`);
  const say = (line: string) => {
    deps.log(`${TOOL} exec: ${line}`);
  };
  const giveBack = (devices: readonly ClaimedDevice[], quiet: boolean) => {
    const notes: string[] = [];
    try {
      const registry = openRegistry(deps, state);
      try {
        registry.returnBorrowed(
          devices.map(d => d.name),
          notes,
        );
      } finally {
        registry.close();
      }
    } catch (error) {
      notes.push(
        `could not give back the borrowed simulators (${firstLine(error)}); once this exec has ended, the next claim, borrow or sweep on this Mac shuts them down and puts them back in the pool`,
      );
    }
    if (!quiet) for (const note of notes) say(note);
  };
  const own = lane.device;
  const lent = (kept: readonly ClaimedDevice[], all: readonly ClaimedDevice[]): Lending => ({
    kind: 'lent',
    ids: [own.id, ...kept.map(d => d.id)],
    giveBack: quiet => {
      if (all.length > 0) giveBack(all, quiet);
    },
  });

  if (asked === 1) {
    say(describe(asked, [], []));
    return lent([], []);
  }
  const sim = deps.sim;
  if (!sim) {
    say(describe(asked, [], ['this machine has no iOS simulator tools']));
    return lent([], []);
  }
  const borrowed = borrowFor(deps, state, lane, asked - 1);
  for (const note of borrowed.notes) say(note);
  const all = borrowed.devices;
  if (all.length === 0) {
    say(describe(asked, [], borrowed.reasons));
    return lent([], []);
  }

  const stopping: { by: NodeJS.Signals | null } = { by: null };
  const stop = (signal: NodeJS.Signals) => {
    stopping.by ??= signal;
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  let unfit: (string | null)[];
  try {
    unfit = await prepare(sim, all, hygiene);
  } catch (error) {
    giveBack(all, false);
    throw error;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
  if (stopping.by !== null) {
    giveBack(all, false);
    say(`stopped by ${stopping.by} while it booted the borrowed simulators, so it gave them back and the command did not run`);
    return { kind: 'stopped', code: 128 + os.constants.signals[stopping.by] };
  }
  const failed = all.filter((_, i) => unfit[i] !== null);
  if (failed.length > 0) giveBack(failed, false);
  const kept = all.filter((_, i) => unfit[i] === null);
  say(describe(asked, kept, [...borrowed.reasons, ...unfit.filter(r => r !== null)]));
  return lent(kept, all);
}
