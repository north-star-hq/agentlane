import os from 'node:os';
import { adbTools } from '../devices/adb.ts';
import { applyAndroidHygiene, ensureReverse } from '../devices/android.ts';
import type { DeviceBackend, Platform } from '../devices/backend.ts';
import { applyHygiene, type HygieneOptions } from '../devices/hygiene.ts';
import { ensureSchemeApproval, type SchemeApprovalReport } from '../devices/launch.ts';
import { runningAlso, type SlimPlan } from '../devices/slim.ts';
import type { EmulatorPlan } from '../devices/slim-android.ts';
import type { SimTools } from '../devices/tools.ts';
import { DEVICES_ENV, LOAN_ENV } from '../hooks/env.ts';
import { CLI, TOOL } from '../name.ts';
import { identityOf } from '../processes.ts';
import type { ProjectPlatform } from '../project/config.ts';
import { findProjectConfig, loadProjectConfig } from '../project/config.ts';
import { WEB_PLATFORM } from '../project/schema.ts';
import { consolePortOf, emulatorPorts } from '../registry/config.ts';
import type { DeviceMemory } from '../registry/memory.ts';
import { Refusal, UsageError } from '../registry/refusal.ts';
import { Registry } from '../registry/registry.ts';
import type { ClaimedDevice, Lane } from '../registry/types.ts';
import type { EnvDeps } from './deps.ts';
import { laneDir } from './lane-files.ts';
import { emulatorPlan, fitEmulator, offNow } from './emulator.ts';
import { endLoan, liveLoan, loansDir, newLoanId, writeLoan } from './loans.ts';
import { bootSimulator, measureSimulator, slimPlan, type SlimSource } from './simulator.ts';
import { simulatorSettingsTurn } from './turns.ts';

const NOUN: Readonly<Record<Platform, string>> = { ios: 'simulator', android: 'emulator' };

/** `--devices`'s value: the simulators or emulators the command wants, the lane's own included. */
export function parseDevices(raw: string): number {
  const count = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new UsageError(
      `--devices ${raw} is not a number of simulators or emulators`,
      "pass a whole number, 1 or more: the simulators or emulators the command gets, the lane's own included, such as --devices 3",
    );
  }
  return count;
}

function refusal(problem: string): UsageError {
  return new UsageError(
    `--devices gives the command more simulators or emulators, and ${problem}`,
    `drop --devices; for a project with an iOS or Android app, ${CLI} exec --platform ios --devices <n> -- <command>, or --platform android`,
  );
}

/** What a command under `exec --devices` knows a device by: an emulator's adb serial, or a simulator's UDID. */
function commandId(device: ClaimedDevice): string {
  return device.serial ?? device.id;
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
 * Refuses `--devices` before exec brings anything up, when the platform it would run the command for has no simulator
 * or emulator: the one `--platform` names, or, with no lane here, the one up would bring up from the config. A lane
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
}

/** Refuses `--devices` on a lane that holds no simulator or emulator: a web lane, or a lane with the project's data alone. */
export function refuseDevicesOn(lane: Lane, platform: ProjectPlatform | null | undefined): void {
  if (lane.device !== null) return;
  const what =
    platform === WEB_PLATFORM
      ? 'is up for the web app, with no simulator or emulator'
      : platform === null
        ? "has the project's data alone, with no simulator or emulator"
        : 'holds no simulator or emulator';
  throw refusal(`lane ${lane.id} ${what}`);
}

/** What the lane's device and those borrowed beside it are called: simulators or emulators. */
export function deviceNoun(lane: Lane): string {
  return NOUN[lane.device?.platform ?? 'ios'];
}

/** The devices a command under `exec --devices` runs with, or the exit code of an exec stopped before it ran. */
export type Lending =
  | {
      kind: 'lent';
      /** The ids the command gets, as AGENTLANE_DEVICE names the lane's own: simulators' UDIDs or emulators' adb serials, the lane's own first. */
      ids: string[];
      /** The id of the loan of the borrowed ones, recorded for the lane's maestro; null when none was borrowed. */
      loan: string | null;
      /**
       * Ends the loan and gives back every device still lent, saying nothing on stderr when `quiet`. Never throws.
       * Until it is called, SIGINT, SIGTERM and SIGHUP leave exec running.
       */
      giveBack: (quiet: boolean) => void;
    }
  | { kind: 'stopped'; code: number };

/** What `up` would prepare on the lane's own device and `exec --devices` prepares on each borrowed one. */
export interface DeviceSetup {
  hygiene: HygieneOptions;
  /** On a simulator, the app's URL scheme to approve before boot, and the app it opens; null when there is none to approve. */
  approval: { scheme: string; bundleId: string } | null;
  /** Where to read what this lane's app needs, for what a borrowed device goes without. */
  slim: SlimSource;
  /** On an emulator, the adb reverse rules up sets on the lane's own, device port to Mac port; empty on a simulator. */
  reverse: ReadonlyMap<number, number>;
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

/** How long the borrow waits on a busy registry before it takes nothing, since the command has the lane's own device. */
export const BORROW_WAIT_MS = 2000;

function openRegistry(deps: EnvDeps, state: string, lockWaitMs: number | undefined = deps.lockWaitMs): Registry {
  return Registry.open({
    dir: state,
    processes: deps.processes,
    ports: deps.ports,
    devices: deps.devices,
    clock: deps.clock,
    ...(lockWaitMs === undefined ? {} : { lockWaitMs }),
  });
}

async function borrowFor(deps: EnvDeps, state: string, lane: Lane, count: number): Promise<Borrowed> {
  const listening = lane.device?.platform === 'android' ? await deps.ports.listening(emulatorPorts()) : undefined;
  try {
    const registry = openRegistry(deps, state, deps.lockWaitMs ?? BORROW_WAIT_MS);
    try {
      const got = registry.borrow({ id: lane.id, token: lane.token }, count, listening);
      return { devices: got.devices, reasons: got.short ? [got.short.reason] : [], notes: got.notes };
    } finally {
      registry.close();
    }
  } catch (error) {
    if (error instanceof Refusal && error.code === 'registry-busy') return { devices: [], reasons: [error.summary], notes: [] };
    throw error;
  }
}

export function firstLine(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '';
}

/** Records what a borrowed device counts for in the memory budget. When it can't, its platform's figure stands. */
function countBorrowed(deps: EnvDeps, state: string, id: string, memory: DeviceMemory | null): void {
  if (memory === null) return;
  try {
    const registry = openRegistry(deps, state, deps.lockWaitMs ?? BORROW_WAIT_MS);
    try {
      registry.countDevice(id, memory);
    } finally {
      registry.close();
    }
  } catch {
    return;
  }
}

/** What a simulator borrowed beside `own` goes without: nothing the lane's app needs, and nothing `own` has on. */
async function borrowedPlan(sim: SimTools, slim: SlimSource, own: ClaimedDevice): Promise<SlimPlan> {
  const plan = slimPlan(slim, own.runtime);
  try {
    return runningAlso(plan, await sim.readServicesOff(own.id));
  } catch {
    return plan;
  }
}

/** A borrowed simulator is lent to this process, whatever becomes of the lane, until this process gives it back. */
const staysLent = () => undefined;

/**
 * Approves the app's scheme on each simulator, boots it and applies the hygiene; the reason each one is unfit, or null
 * for one ready.
 */
async function prepareSimulators(
  deps: EnvDeps,
  sim: SimTools,
  own: ClaimedDevice,
  devices: readonly ClaimedDevice[],
  setup: DeviceSetup,
): Promise<(string | null)[]> {
  const { approval, hygiene, slim } = setup;
  const plan = await borrowedPlan(sim, slim, own);
  // The keyboard step's `defaults write ... DevicePreferences -dict-add` reads the Simulator app's whole DevicePreferences
  // from the host's defaults and writes it back with one device's entry added, so two at once can drop each other's.
  const settingsTurn = simulatorSettingsTurn(deps);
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
        await bootSimulator(sim, device.id, plan, approved?.needsReboot ?? false, staysLent);
      } catch (error) {
        throw new Error(`${device.name} did not boot (${firstLine(error)})`, { cause: error });
      }
      countBorrowed(deps, slim.state, device.id, await measureSimulator(sim, device.id));
      const applying = hygieneTurn.then(() => applyHygiene(sim, device.id, { ...hygiene, settingsTurn }));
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

/** What an emulator borrowed beside `own` goes without: nothing `own` has on, which is all the lane's app needs. */
async function borrowedEmulatorPlan(
  deps: EnvDeps,
  backend: DeviceBackend,
  slim: SlimSource,
  own: ClaimedDevice,
): Promise<EmulatorPlan> {
  const plan = emulatorPlan(slim, [], backend);
  try {
    const off = own.serial === null ? [] : offNow(await adbTools(deps, own.serial).packages());
    return { ...plan, off: new Set(off.filter(pkg => plan.off.has(pkg))) };
  } catch {
    return { ...plan, off: new Set() };
  }
}

/**
 * Boots each emulator on the console port lent with it, as the registry boots a lane's own, then sets the lane's adb
 * reverse rules on it and applies the hygiene; the reason each one is unfit, or null for one ready.
 */
async function prepareEmulators(
  deps: EnvDeps,
  backend: DeviceBackend,
  own: ClaimedDevice,
  devices: readonly ClaimedDevice[],
  setup: DeviceSetup,
): Promise<(string | null)[]> {
  const plan = await borrowedEmulatorPlan(deps, backend, setup.slim, own);
  const settled = await Promise.allSettled(
    devices.map(async device => {
      const port = consolePortOf(device.serial);
      if (device.serial === null || port === null) throw new Error(`${device.name} was lent with no console port to boot on`);
      try {
        const say = (note: string) => {
          deps.log(`${TOOL} exec: ${note}`);
        };
        await backend.boot(device.id, port, say, { slow: say, stock: plan.full === 'kept' });
      } catch (error) {
        throw new Error(`${labelOf(device)} did not boot (${firstLine(error)})`, { cause: error });
      }
      countBorrowed(deps, setup.slim.state, device.id, backend.measure?.(device.id) ?? null);
      const adb = adbTools(deps, device.serial);
      try {
        await fitEmulator(adb, plan, staysLent);
        if (setup.reverse.size > 0) await ensureReverse(adb, setup.reverse);
        await applyAndroidHygiene(adb, setup.hygiene);
      } catch (error) {
        throw new Error(`${labelOf(device)}: ${firstLine(error)}`, { cause: error });
      }
    }),
  );
  return settled.map(s => (s.status === 'fulfilled' ? null : firstLine(s.reason)));
}

/** What boots and prepares devices borrowed beside `own` here; null when this machine has nothing for its platform. */
function preparer(
  deps: EnvDeps,
  own: ClaimedDevice,
): ((devices: readonly ClaimedDevice[], setup: DeviceSetup) => Promise<(string | null)[]>) | null {
  if (own.platform === 'ios') {
    const sim = deps.sim;
    return sim ? (devices, setup) => prepareSimulators(deps, sim, own, devices, setup) : null;
  }
  const backend = deps.devices.android;
  return backend ? (devices, setup) => prepareEmulators(deps, backend, own, devices, setup) : null;
}

const NO_TOOLS: Readonly<Record<Platform, string>> = {
  ios: 'this machine has no iOS simulator tools',
  android: 'this machine has no Android emulator tools',
};

function labelOf(device: ClaimedDevice): string {
  return device.serial === null ? device.name : `${device.name} as ${device.serial}`;
}

function describe(noun: string, asked: number, kept: readonly ClaimedDevice[], reasons: readonly string[]): string {
  const got = kept.length + 1;
  const head =
    got === asked
      ? `the command has ${String(got)} ${noun}${got === 1 ? '' : 's'} in ${DEVICES_ENV}`
      : `the command has ${String(got)} of the ${String(asked)} ${noun}s it asked for in ${DEVICES_ENV}`;
  const which =
    kept.length === 0
      ? "the lane's own"
      : `the lane's own and ${String(kept.length)} borrowed from the pool until it ends (${kept.map(labelOf).join(', ')})`;
  return `${head}: ${which}${reasons.length > 0 ? `, because ${reasons.join('; ')}` : ''}`;
}

/**
 * For `exec --devices`: borrows up to `asked - 1` more simulators or emulators of the lane's own type and runtime from
 * the pool in one pass that never waits, prepares each as `up` prepares the lane's own (a simulator: its app's scheme
 * approved, booted, the hygiene applied; an emulator: booted on the console port lent with it, the lane's adb reverse
 * rules and the hygiene applied), and says on stderr how many the command has and why not more. A device that does not
 * boot, or whose setup does not take, goes back at once. Stopped by SIGINT, SIGTERM or SIGHUP while it borrows or
 * prepares them, it gives every one back and returns the code to exit with. The loan of the ones it keeps is recorded
 * in the lane's loans folder until `giveBack`.
 */
export async function lendDevices(deps: EnvDeps, state: string, lane: Lane, asked: number, setup: DeviceSetup): Promise<Lending> {
  const own = lane.device;
  if (!own) throw new Error(`lane ${lane.id} holds no device to lend beside`);
  const noun = NOUN[own.platform];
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
        `could not give back the borrowed ${noun}s (${firstLine(error)}); once this exec has ended, the next claim, borrow or sweep on this Mac shuts them down and puts them back in the pool`,
      );
    }
    if (!quiet) for (const note of notes) say(note);
  };
  const ownId = commandId(own);
  const nothingLent: Lending = { kind: 'lent', ids: [ownId], loan: null, giveBack: () => undefined };

  if (asked === 1) {
    say(describe(noun, asked, [], []));
    return nothingLent;
  }
  const prepare = preparer(deps, own);
  if (!prepare) {
    say(describe(noun, asked, [], [NO_TOOLS[own.platform]]));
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
    const borrowed = await borrowFor(deps, state, lane, asked - 1);
    for (const note of borrowed.notes) say(note);
    const all = borrowed.devices;
    await signalsDelivered();
    const early = hold.by();
    if (early !== null) {
      if (all.length > 0) giveBack(all, early === 'SIGHUP');
      return stopped(early, `borrowed ${noun}s`, all.length > 0);
    }
    if (all.length === 0) {
      say(describe(noun, asked, [], borrowed.reasons));
      return nothingLent;
    }

    let unfit: (string | null)[];
    try {
      unfit = await prepare(all, setup);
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
      return stopped(late, `booted the borrowed ${noun}s`, true);
    }
    const kept = all.filter((_, i) => unfit[i] === null);
    say(describe(noun, asked, kept, [...borrowed.reasons, ...unfit.filter(r => r !== null)]));
    if (kept.length === 0) return nothingLent;

    const ids = [ownId, ...kept.map(commandId)];
    const loans = loansDir(laneDir(state, lane.id));
    const loan = newLoanId();
    const holder = identityOf(deps.processes, process.pid);
    try {
      if (!holder) throw new Error("this process's start time can't be read");
      writeLoan(loans, { id: loan, holder, devices: ids }, deps.system);
    } catch (error) {
      say(`could not record the loan for the lane's maestro (${firstLine(error)}), so it refuses the borrowed ${noun}s`);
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

/** The devices an outer `exec --devices` on the lane gave the command, and the id of their loan; null for none. */
export interface Inherited {
  devices: string[];
  loan: string | null;
}

/**
 * What a plain exec run by a command under an outer `exec --devices` on this lane passes on to its own command: the
 * outer loan's devices while that loan lives, and otherwise the lane's own. Null when no outer exec on this lane
 * started the command.
 */
export function inheritedDevices(deps: EnvDeps, state: string, lane: Lane): Inherited | null {
  if (!lane.device) return null;
  const own = commandId(lane.device);
  const id = deps.env[LOAN_ENV];
  const loan = id === undefined ? null : liveLoan(loansDir(laneDir(state, lane.id)), id, deps.system);
  if (loan?.devices[0] === own) return { devices: loan.devices, loan: loan.id };
  return deps.env[DEVICES_ENV]?.split(',')[0] === own ? { devices: [own], loan: null } : null;
}
