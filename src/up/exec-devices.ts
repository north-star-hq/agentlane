import os from 'node:os';
import { applyHygiene, type HygieneOptions } from '../devices/hygiene.ts';
import { ensureSchemeApproval, type SchemeApprovalReport } from '../devices/launch.ts';
import type { SimTools } from '../devices/tools.ts';
import { DEVICES_ENV, LOAN_ENV } from '../hooks/env.ts';
import { CLI, TOOL } from '../name.ts';
import { identityOf } from '../processes.ts';
import type { ProjectPlatform } from '../project/config.ts';
import { findProjectConfig, loadProjectConfig } from '../project/config.ts';
import { WEB_PLATFORM } from '../project/schema.ts';
import { Refusal, UsageError } from '../registry/refusal.ts';
import { Registry } from '../registry/registry.ts';
import type { ClaimedDevice, Lane } from '../registry/types.ts';
import type { EnvDeps } from './deps.ts';
import { laneDir } from './lane-files.ts';
import { endLoan, liveLoan, loansDir, newLoanId, writeLoan } from './loans.ts';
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
      /** The id of the loan of the borrowed ones, recorded for the lane's maestro; null when none was borrowed. */
      loan: string | null;
      /**
       * Ends the loan and gives back every simulator still lent, saying nothing on stderr when `quiet`. Never throws.
       * Until it is called, SIGINT, SIGTERM and SIGHUP leave exec running.
       */
      giveBack: (quiet: boolean) => void;
    }
  | { kind: 'stopped'; code: number };

/** What `up` would prepare on the lane's own simulator and `exec --devices` prepares on each borrowed one. */
export interface DeviceSetup {
  hygiene: HygieneOptions;
  /** The app's URL scheme to approve before boot, and the app it opens; null when the config names no scheme. */
  approval: { scheme: string; bundleId: string } | null;
}

const HELD_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

interface SignalHold {
  /** The first of SIGINT, SIGTERM and SIGHUP exec got since the hold began; null when none. */
  by: () => NodeJS.Signals | null;
  release: () => void;
}

/** Keeps SIGINT, SIGTERM and SIGHUP from ending exec while it holds borrowed simulators, and notes the first. */
function holdSignals(): SignalHold {
  let by: NodeJS.Signals | null = null;
  const note = (signal: NodeJS.Signals) => {
    by ??= signal;
  };
  for (const signal of HELD_SIGNALS) process.on(signal, note);
  return {
    by: () => by,
    release: () => {
      for (const signal of HELD_SIGNALS) process.off(signal, note);
    },
  };
}

/** Resolves once a signal that came during synchronous work has reached its handlers. */
async function signalsDelivered(): Promise<void> {
  for (let turn = 0; turn < 2; turn++) await new Promise(resolve => setImmediate(resolve));
}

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

/**
 * Approves the app's scheme on each device, boots it and applies the hygiene; the reason each one is unfit, or null for
 * one ready.
 */
async function prepare(sim: SimTools, devices: readonly ClaimedDevice[], setup: DeviceSetup): Promise<(string | null)[]> {
  const { approval, hygiene } = setup;
  // The keyboard step's `defaults write ... DevicePreferences -dict-add` reads the Simulator app's whole DevicePreferences
  // from the host's defaults and writes it back with one device's entry added, so two at once can drop each other's.
  let hygieneTurn: Promise<unknown> = Promise.resolve();
  const settled = await Promise.allSettled(
    devices.map(async device => {
      let approved: SchemeApprovalReport | null;
      try {
        approved = approval ? await ensureSchemeApproval(sim, { udid: device.id, ...approval }) : null;
      } catch (error) {
        throw new Error(`${device.name}: ${firstLine(error)}`, { cause: error });
      }
      try {
        await bootDevice(sim, device.id, approved?.needsReboot ?? false);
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
 * one pass that never waits, approves the app's scheme on each, boots it and applies the lane's hygiene, and says on
 * stderr how many the command has and why not more. A simulator that does not boot, or whose setup does not take,
 * goes back at once. Stopped by SIGINT, SIGTERM or SIGHUP while it borrows or prepares them, it gives every one back
 * and returns the code to exit with. The loan of the ones it keeps is recorded in the lane's loans folder until
 * `giveBack`.
 */
export async function lendDevices(deps: EnvDeps, state: string, lane: Lane, asked: number, setup: DeviceSetup): Promise<Lending> {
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
  const nothingLent: Lending = { kind: 'lent', ids: [own.id], loan: null, giveBack: () => undefined };

  if (asked === 1) {
    say(describe(asked, [], []));
    return nothingLent;
  }
  const sim = deps.sim;
  if (!sim) {
    say(describe(asked, [], ['this machine has no iOS simulator tools']));
    return nothingLent;
  }
  const hold = holdSignals();
  let held = false;
  try {
    const stopped = (signal: NodeJS.Signals, doing: string, gaveBack: boolean): Lending => {
      if (signal !== 'SIGHUP') {
        say(`stopped by ${signal} while it ${doing}${gaveBack ? ', so it gave them back and' : ', and'} the command did not run`);
      }
      return { kind: 'stopped', code: 128 + os.constants.signals[signal] };
    };
    const borrowed = borrowFor(deps, state, lane, asked - 1);
    for (const note of borrowed.notes) say(note);
    const all = borrowed.devices;
    await signalsDelivered();
    const early = hold.by();
    if (early !== null) {
      if (all.length > 0) giveBack(all, early === 'SIGHUP');
      return stopped(early, 'borrowed simulators', all.length > 0);
    }
    if (all.length === 0) {
      say(describe(asked, [], borrowed.reasons));
      return nothingLent;
    }

    let unfit: (string | null)[];
    try {
      unfit = await prepare(sim, all, setup);
    } catch (error) {
      giveBack(all, false);
      throw error;
    }
    const failed = all.filter((_, i) => unfit[i] !== null);
    if (failed.length > 0) giveBack(failed, false);
    await signalsDelivered();
    const late = hold.by();
    if (late !== null) {
      giveBack(all, late === 'SIGHUP');
      return stopped(late, 'booted the borrowed simulators', true);
    }
    const kept = all.filter((_, i) => unfit[i] === null);
    say(describe(asked, kept, [...borrowed.reasons, ...unfit.filter(r => r !== null)]));
    if (kept.length === 0) return nothingLent;

    const ids = [own.id, ...kept.map(d => d.id)];
    const loans = loansDir(laneDir(state, lane.id));
    const loan = newLoanId();
    const holder = identityOf(deps.processes, process.pid);
    try {
      if (!holder) throw new Error("this process's start time can't be read");
      writeLoan(loans, { id: loan, holder, devices: ids }, deps.system);
    } catch (error) {
      say(`could not record the loan for the lane's maestro (${firstLine(error)}), so it refuses the borrowed simulators`);
    }
    held = true;
    return {
      kind: 'lent',
      ids,
      loan,
      giveBack: quiet => {
        try {
          endLoan(loans, loan);
        } catch {
          if (!quiet) say(`could not end the loan ${loan} in ${loans}; the lane's maestro takes it as ended once this exec has`);
        }
        giveBack(all, quiet);
        hold.release();
      },
    };
  } finally {
    if (!held) hold.release();
  }
}

/** The simulators an outer `exec --devices` on the lane gave the command, and the id of their loan; null for none. */
export interface Inherited {
  devices: string[];
  loan: string | null;
}

/**
 * What a plain exec run by a command under an outer `exec --devices` on this lane passes on to its own command: the
 * outer loan's simulators while that loan lives, and otherwise the lane's own. Null when no outer exec on this lane
 * started the command.
 */
export function inheritedDevices(deps: EnvDeps, state: string, lane: Lane): Inherited | null {
  if (lane.device?.platform !== 'ios') return null;
  const own = lane.device.id;
  const id = deps.env[LOAN_ENV];
  const loan = id === undefined ? null : liveLoan(loansDir(laneDir(state, lane.id)), id, deps.system);
  if (loan?.devices[0] === own) return { devices: loan.devices, loan: loan.id };
  return deps.env[DEVICES_ENV]?.split(',')[0] === own ? { devices: [own], loan: null } : null;
}
