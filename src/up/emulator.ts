import type { AdbTools, PackageStates } from '../devices/adb.ts';
import type { DeviceBackend } from '../devices/backend.ts';
import {
  ANDROID_FEATURES,
  androidFeaturesOff,
  featuresMissing,
  PACKAGE_ROWS,
  planEmulator,
  SLIMMABLE_PACKAGES,
  usedPackages,
  type EmulatorPlan,
  type PackageUse,
} from '../devices/slim-android.ts';
import { CONFIG_FILE, TOOL } from '../name.ts';
import { upIt } from '../printed.ts';
import type { MobileConfig, ProjectConfig } from '../project/config.ts';
import { NotClaimed } from '../registry/refusal.ts';
import type { DeviceRequest, Lane } from '../registry/types.ts';
import { andList, claimedSource, keepsOf, stillClaimed, type SlimClaim, type SlimSource } from './simulator.ts';

/** What the lane's emulator goes without for this project; `uses` is what its app was found to use. */
export function emulatorPlan(source: SlimSource, uses: readonly PackageUse[], backend: DeviceBackend | undefined): EmulatorPlan {
  return planEmulator(keepsOf(source), uses, backend?.slims === true);
}

/** Whether the lane's emulator is to start with the memory it chooses itself. */
export function startsStock(source: SlimSource): boolean {
  return keepsOf(source) === 'all';
}

/** The features the installed app uses; none for one that isn't installed. */
export async function appUses(adb: AdbTools, pkg: string): Promise<PackageUse[]> {
  return (await adb.appInstalled(pkg)) ? usedPackages(await adb.declares(pkg)) : [];
}

/** The apps that are off in the emulator, of those agentlane ever turns off. */
export function offNow({ installed, off }: PackageStates): string[] {
  return off.filter(pkg => SLIMMABLE_PACKAGES.has(pkg) && installed.includes(pkg));
}

export interface Fitted {
  /** The features turned on again, because the plan keeps them. */
  turnedOn: string[];
  /** The apps that are off now, of those agentlane turns off. */
  off: string[];
}

/**
 * Turns off, in a running emulator, exactly the plan's preinstalled apps of those agentlane ever turns off. `requireHeld`
 * throws once the emulator may be another lane's.
 */
export async function fitEmulator(adb: AdbTools, plan: EmulatorPlan, requireHeld: () => void): Promise<Fitted> {
  const before = await adb.packages();
  const wasOff = offNow(before);
  const turnOff = before.installed.filter(pkg => plan.off.has(pkg) && !wasOff.includes(pkg));
  const turnOn = wasOff.filter(pkg => !plan.off.has(pkg));
  if (turnOff.length + turnOn.length === 0) return { turnedOn: [], off: wasOff };
  requireHeld();
  const off = offNow({ ...before, off: await adb.switchPackages(turnOff, turnOn) });
  const stuck = off.filter(pkg => !plan.off.has(pkg));
  if (stuck.length > 0) throw new Error(`${stuck.join(', ')} could not be turned on again on ${adb.serial}`);
  return { turnedOn: featuresMissing(plan, wasOff), off };
}

/** What the running emulator lacks of what the plan keeps on, and why the plan keeps it; null when it lacks nothing. */
export function describeMissing(plan: EmulatorPlan, states: PackageStates): string | null {
  const off = offNow(states);
  if (plan.full !== null) {
    return off.length === 0 ? null : `off: ${off.join(', ')}, and this emulator should have every preinstalled app on`;
  }
  const missing = featuresMissing(plan, off);
  if (missing.length === 0) return null;
  return missing
    .map(feature => {
      const sign = plan.uses.find(u => u.feature === feature)?.sign;
      const why = sign === undefined ? `simulator.keep in ${CONFIG_FILE} names it` : `the app uses it (${sign})`;
      return `${feature} is off in this emulator (${PACKAGE_ROWS[feature].what}), and ${why}`;
    })
    .join('; ');
}

/** What a running emulator goes without, and how to turn one of those on. */
export function describePackages(plan: EmulatorPlan, off: readonly string[], up = upIt()): string {
  if (plan.full === 'kept') return `every preinstalled app is on, as simulator.keep in ${CONFIG_FILE} or claim --keep asks`;
  if (plan.full === 'host') return `every preinstalled app is on: ${TOOL} turns some off on a Mac only`;
  if (off.length === 0)
    return `every preinstalled app is on: this system image has none of those ${TOOL} turns off, or they stayed on`;
  const kept = ANDROID_FEATURES.filter(f => !plan.without.includes(f)).map(
    f => `${f} (${plan.uses.find(u => u.feature === f)?.sign ?? 'simulator.keep'})`,
  );
  const without = androidFeaturesOff(off);
  return [
    `${String(off.length)} preinstalled ${off.length === 1 ? 'app is' : 'apps are'} off`,
    ...(kept.length > 0 ? [`on for the app: ${kept.join(', ')}`] : []),
    ...(without.length === 0
      ? []
      : [`off: ${without.join(', ')}`, `to turn one on, add it to simulator.keep in ${CONFIG_FILE}, then ${up}`]),
  ].join('; ');
}

/** What to say of how emulators start on this machine; nothing where they start as agentlane means them to. */
export function startNote(backend: DeviceBackend | undefined): string[] {
  const without = backend?.startsWithout?.() ?? null;
  return without === null ? [] : [without];
}

/** The packages of every app the project has for Android. */
function androidPackages(config: ProjectConfig | null): string[] {
  const phones = config ? [config, ...config.apps] : [];
  const ids = phones.flatMap(({ platformApps, baseApp }) => platformApps.android?.bundleId ?? baseApp?.bundleId ?? []);
  return [...new Set(ids)];
}

function notSlimmed(name: string, error: unknown): string {
  return `could not turn off the preinstalled apps ${name} doesn't need: ${error instanceof Error ? error.message : String(error)}`;
}

interface SlimRequest {
  prepare: NonNullable<DeviceRequest['prepare']>;
  stock: NonNullable<DeviceRequest['stock']>;
  settle: NonNullable<DeviceRequest['settle']>;
}

interface SlimBy {
  /** What the emulator is planned from. */
  source: (lane: Lane) => SlimSource;
  /** The apps whose needs count. */
  packages: (source: SlimSource) => readonly string[];
  /** What the caller hears of what the emulator goes without. */
  told: (name: string, without: readonly string[]) => string[];
}

function slimAs(
  backend: DeviceBackend | undefined,
  adbOf: (serial: string) => AdbTools,
  { source: sourceOf, packages, told }: SlimBy,
): SlimRequest {
  let source: SlimSource | null = null;
  return {
    prepare: lane => {
      try {
        source = sourceOf(lane);
        return Promise.resolve([]);
      } catch (error) {
        return Promise.resolve([notSlimmed(lane.device?.name ?? 'the emulator', error)]);
      }
    },
    stock: () => source !== null && startsStock(source),
    settle: async lane => {
      const { device } = lane;
      if (!device?.serial || source === null) return [];
      try {
        const adb = adbOf(device.serial);
        const uses = await Promise.all(packages(source).map(pkg => appUses(adb, pkg)));
        const plan = emulatorPlan(source, uses.flat(), backend);
        const { off } = await fitEmulator(adb, plan, stillClaimed(source.state, lane, device));
        return told(device.name, androidFeaturesOff(off));
      } catch (error) {
        if (error instanceof NotClaimed) throw error;
        return [notSlimmed(device.name, error)];
      }
    },
  };
}

/** What a claim asks of its emulator for a lane `up` does not run on: to run without the apps the lane has no need of. */
export function slimEmulator(
  backend: DeviceBackend | undefined,
  adbOf: (serial: string) => AdbTools,
  claim: Omit<SlimClaim, 'boots'>,
): SlimRequest {
  return slimAs(backend, adbOf, {
    source: lane => claimedSource(claim, lane),
    packages: ({ config }) => androidPackages(config),
    told: (name, without) => {
      if (without.length === 0) return [];
      return [
        `${name} runs without ${andList(without)}; claim with --keep and the names of those the app needs, or --keep all, to have them`,
      ];
    },
  });
}

/**
 * What an emulator that comes back asks for: to run as `up` had it with `config`, or for a phone `up` never ran for as its
 * claim did. `say` gets what could not be set so, and nothing else.
 */
export function returningEmulator(
  backend: DeviceBackend | undefined,
  adbOf: (serial: string) => AdbTools,
  { state, config, say }: { state: string; config: MobileConfig | null; say: (line: string) => void },
): SlimRequest {
  const { prepare, stock, settle } = slimAs(backend, adbOf, {
    source: row => (config ? { state, lane: row.id, config } : claimedSource({ state }, row)),
    packages: source => (config ? [config.app.bundleId] : androidPackages(source.config)),
    told: () => [],
  });
  const saying = (work: (row: Lane) => Promise<string[]>) => async (row: Lane) => {
    for (const problem of await work(row)) say(problem);
    return [];
  };
  return { prepare: saying(prepare), stock, settle: saying(settle) };
}
