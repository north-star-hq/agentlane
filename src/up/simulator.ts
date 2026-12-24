import fs from 'node:fs';
import path from 'node:path';
import { readAppFacts } from '../devices/app-facts.ts';
import { requireBooted } from '../devices/common.ts';
import { rebootDevice } from '../devices/launch.ts';
import {
  featuresLacking,
  featuresOff,
  isFeature,
  memoryOfServices,
  planSlim,
  ROWS,
  runsSlim,
  servicesLacking,
  SLIMMABLE,
  usedFeatures,
  type FeatureUse,
  type SlimPlan,
} from '../devices/slim.ts';
import { isKeepName, type KeepAny } from '../devices/slim-android.ts';
import type { SimTools } from '../devices/tools.ts';
import { CLI, CONFIG_FILE, TOOL } from '../name.ts';
import { upIt } from '../printed.ts';
import { findProjectConfig, loadProjectConfig, runsOn, type ProjectConfig } from '../project/config.ts';
import { DEVICE_MEMORY_MB } from '../registry/config.ts';
import type { DeviceMemory } from '../registry/memory.ts';
import { NotClaimed } from '../registry/refusal.ts';
import { readLane } from '../registry/registry.ts';
import { notedTie } from '../registry/screens.ts';
import type { ClaimedDevice, DeviceRequest, Lane } from '../registry/types.ts';
import { laneDir } from './lane-files.ts';

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const next = `${file}.${String(process.pid)}.tmp`;
  fs.writeFileSync(next, `${JSON.stringify(value)}\n`);
  fs.renameSync(next, file);
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** The features the last build of the app that any lane on this Mac had read used, for a lane that has had none read. */
function lastSeenFile(state: string, bundleId: string): string {
  return path.join(state, 'app-features', `${bundleId}.json`);
}

function laneUsesFile(dir: string): string {
  return path.join(dir, 'app-features.json');
}

function parseUses(raw: unknown): FeatureUse[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return (raw as Partial<FeatureUse>[]).flatMap(({ feature, sign }) =>
    feature !== undefined && isFeature(feature) && typeof sign === 'string' ? [{ feature, sign }] : [],
  );
}

/** The features the app used in the last build of it read in this lane; undefined before one was. */
function laneUses(dir: string, bundleId: string): FeatureUse[] | undefined {
  const raw = readJson(laneUsesFile(dir)) as { bundleId?: unknown; uses?: unknown } | null;
  return raw?.bundleId === bundleId ? parseUses(raw.uses) : undefined;
}

function keepFile(dir: string): string {
  return path.join(dir, 'simulator-keep.json');
}

/** Records what `claim --keep` named, for the lane's device to keep each time the lane gets one. */
function writeLaneKeep(dir: string, keep: KeepAny): void {
  writeJson(keepFile(dir), keep);
}

/** Names the config file whose `simulator.keep` a lane that was only claimed goes by. */
function claimedConfigFile(dir: string): string {
  return path.join(dir, 'simulator-config.json');
}

function laneKeep(dir: string): KeepAny {
  const raw = readJson(keepFile(dir));
  if (raw === 'all') return raw;
  return Array.isArray(raw) ? raw.filter((f): f is string => typeof f === 'string').filter(isKeepName) : [];
}

export interface SlimSource {
  state: string;
  /** The id of the lane's row that holds the simulator: its own, or one beside it, which keeps what the lane's does. */
  lane: string;
  config: ProjectConfig | null;
}

/** What the project's config and the lane's `claim --keep` name between them. */
export function keepsOf({ state, lane, config }: SlimSource): KeepAny {
  const beside = notedTie(state, lane);
  const keeps = [
    config?.simulator.keep ?? [],
    ...[lane, ...(beside ? [beside.lane] : [])].map(id => laneKeep(laneDir(state, id))),
  ];
  return keeps.includes('all') ? 'all' : keeps.flatMap(k => (k === 'all' ? [] : k));
}

/** The bundle id on iOS of the app this view is for, whatever platform it is on, else of the first app of `apps` for iOS. */
function iosBundleId(config: ProjectConfig | null): string | null {
  const phone = config?.baseApp ? config : config?.apps.find(app => runsOn(app, 'ios'));
  return phone?.platformApps.ios?.bundleId ?? phone?.baseApp?.bundleId ?? null;
}

/**
 * What a simulator of `runtime` goes without for this project and lane. `uses` is what the app there was just read to use;
 * without it, the last build read in this lane decides, and before there is one, another lane's build only guesses.
 */
export function slimPlan(source: SlimSource, runtime: string, uses?: readonly FeatureUse[]): SlimPlan {
  const { state, lane, config } = source;
  const dir = laneDir(state, lane);
  const keep = keepsOf(source);
  const bundleId = iosBundleId(config);
  const read = uses ?? (bundleId === null ? undefined : laneUses(dir, bundleId));
  const guess = read === undefined && bundleId !== null ? parseUses(readJson(lastSeenFile(state, bundleId))) : undefined;
  return planSlim(runtime, keep === 'all' ? keep : keep.filter(isFeature), read ?? [], guess);
}

/** The features the app in `bundle` uses; undefined when the bundle can't be read. */
export function readUses(bundle: string | undefined): FeatureUse[] | undefined {
  try {
    return bundle === undefined ? undefined : usedFeatures(readAppFacts(bundle));
  } catch {
    return undefined;
  }
}

/** Records what the build of the app in this lane uses. */
export function rememberUses(state: string, lane: string, bundleId: string, uses: readonly FeatureUse[]): void {
  writeJson(laneUsesFile(laneDir(state, lane)), { bundleId, uses });
  writeJson(lastSeenFile(state, bundleId), uses);
}

/** Which background services are off in a running simulator, and what it counts for in the memory budget with them off. */
export async function readServices(sim: SimTools, udid: string): Promise<{ off: string[]; memory: DeviceMemory | null }> {
  const launchd = await sim.launchd(udid);
  const off = await sim.readServicesOff(udid);
  return { off, memory: launchd && runsSlim(off) ? { memoryMb: memoryOfServices(off), process: launchd } : null };
}

/** What a running simulator counts for in the memory budget; null for a stock one's figure, as when that can't be told. */
export async function measureSimulator(sim: SimTools, udid: string): Promise<DeviceMemory | null> {
  try {
    return (await readServices(sim, udid)).memory;
  } catch {
    return null;
  }
}

/** Turns the plan's services off for the next boot of a simulator that is shut down; why it couldn't, or null. */
export async function leaveOff(sim: SimTools, udid: string, plan: SlimPlan): Promise<string | null> {
  try {
    await sim.writeServicesOff(udid, plan.off, SLIMMABLE);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export function andList(names: readonly string[]): string {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}`;
}

function turnedOn(plan: SlimPlan, off: readonly string[]): string {
  return plan.full === null ? `${andList(featuresLacking(plan, off))} can be on` : 'every background service can be on';
}

async function restart(
  sim: SimTools,
  udid: string,
  plan: SlimPlan,
  reasons: readonly string[],
  requireHeld: () => void,
): Promise<string> {
  let problem: string | null = null;
  requireHeld();
  await rebootDevice(sim, udid, async () => {
    requireHeld();
    problem = await leaveOff(sim, udid, plan);
  });
  return `rebooted so ${andList(reasons)}${unset(problem)}`;
}

function unset(problem: string | null): string {
  return problem === null ? '' : `, but its background services stayed as they were (${problem})`;
}

/**
 * Boots the simulator with the plan's services off. One that is running restarts only for `forApproval`, or when a service
 * the plan keeps on is off in it; with more on than the plan needs it runs on, and goes without them from its next boot.
 * `requireHeld` throws once the simulator may be another lane's, and is called before each step that changes it.
 */
export async function bootSimulator(
  sim: SimTools,
  udid: string,
  plan: SlimPlan,
  forApproval: boolean,
  requireHeld: () => void,
): Promise<string> {
  const device = await sim.device(udid);
  if (device?.state === 'Booted') {
    const off = await sim.readServicesOff(udid);
    const reasons = [
      ...(forApproval ? ['the scheme approval takes effect'] : []),
      ...(servicesLacking(plan, off).length > 0 ? [turnedOn(plan, off)] : []),
    ];
    return reasons.length === 0 ? 'already booted' : restart(sim, udid, plan, reasons, requireHeld);
  }
  requireHeld();
  const problem = device?.state === 'Shutdown' ? await leaveOff(sim, udid, plan) : null;
  requireHeld();
  await sim.boot(udid);
  await requireBooted(sim, udid);
  return `booted${unset(problem)}`;
}

/**
 * Restarts a running simulator when a service the plan keeps on is off in it. Returns why it did, or null. A simulator
 * shut down within seconds of an install forgets where it put the app (iOS 26.5), so `app`, one that is on it already, is
 * copied to `scratch` and installed again after the restart, which keeps its data. `requireHeld` throws once the lane no
 * longer holds the simulator, and is called before each step that changes it.
 */
export async function restartForServices(
  sim: SimTools,
  udid: string,
  plan: SlimPlan,
  requireHeld: () => void,
  app: { bundle: string; scratch: string } | null = null,
): Promise<string | null> {
  const off = await sim.readServicesOff(udid);
  if (servicesLacking(plan, off).length === 0) return null;
  const reasons = [turnedOn(plan, off)];
  if (app === null) return restart(sim, udid, plan, reasons, requireHeld);
  fs.mkdirSync(app.scratch, { recursive: true, mode: 0o700 });
  const copies = fs.mkdtempSync(path.join(app.scratch, 'restart-'));
  try {
    const copy = path.join(copies, path.basename(app.bundle));
    await fs.promises.cp(app.bundle, copy, { recursive: true, mode: fs.constants.COPYFILE_FICLONE, verbatimSymlinks: true });
    const restarted = await restart(sim, udid, plan, reasons, requireHeld);
    requireHeld();
    await sim.installApp(udid, copy);
    return restarted;
  } finally {
    fs.rmSync(copies, { recursive: true, force: true });
  }
}

async function prepareClaimed(
  sim: SimTools,
  plan: SlimPlan,
  device: ClaimedDevice,
  boots: boolean,
  requireHeld: () => void,
): Promise<string[]> {
  const state = (await sim.device(device.id))?.state;
  if (state === 'Booted') {
    const off = await sim.readServicesOff(device.id);
    if (servicesLacking(plan, off).length === 0) return [];
    if (!boots) return [`${device.name} runs on as it is; claim again with --boot to restart it so ${turnedOn(plan, off)}`];
    requireHeld();
    await sim.shutdown(device.id);
    requireHeld();
    return [`restarting ${device.name} so ${turnedOn(plan, off)}${unset(await leaveOff(sim, device.id, plan))}`];
  }
  if (state !== 'Shutdown' || !boots) return [];
  requireHeld();
  const problem = await leaveOff(sim, device.id, plan);
  if (problem !== null) return [notSlimmed(device, problem)];
  if (plan.full !== null) return [];
  return [
    `${device.name} starts without ${featuresOff(plan.off).join(', ')}; claim with --keep and the names of those the app needs, or --keep all, to have them`,
  ];
}

function notSlimmed(device: ClaimedDevice, problem: string): string {
  return `could not turn off the background services ${device.name} doesn't need: ${problem}`;
}

/**
 * The project's config at or above `folder`, as `up` finds it there, which the lane goes by from then on; without a
 * `folder`, the one it goes by. Null without one a claim can read, since a claim needs none.
 */
function claimedConfig(dir: string, worktree: string, folder: string | undefined): ProjectConfig | null {
  try {
    const known = folder === undefined ? readJson(claimedConfigFile(dir)) : null;
    const file = typeof known === 'string' ? known : findProjectConfig(folder ?? worktree);
    if (folder !== undefined) writeJson(claimedConfigFile(dir), file);
    return file === null ? null : loadProjectConfig(file);
  } catch {
    return null;
  }
}

export interface SlimClaim {
  state: string;
  /** Where the claim runs, which may be an app's folder inside the worktree; absent for a lane that is woken. */
  folder?: string;
  /** What the claim's `--keep` names, which the lane then keeps. */
  keep?: KeepAny | undefined;
  /** Whether the claim boots the simulator. */
  boots: boolean;
}

/** What a claimed device is planned from, once what the claim asks the lane to keep is on record. */
export function claimedSource({ state, keep, folder }: Omit<SlimClaim, 'boots'>, lane: Lane): SlimSource {
  const dir = laneDir(state, lane.id);
  const config = claimedConfig(dir, lane.worktree, folder);
  if (keep !== undefined) writeLaneKeep(dir, keep);
  return { state, lane: lane.id, config };
}

/** Throws once the device a claim gave the lane may be another lane's; call it before each step that changes the device. */
export function stillClaimed(state: string, lane: Lane, device: ClaimedDevice): () => void {
  return () => {
    if (readLane(state, lane)?.device?.id === device.id) return;
    throw new NotClaimed(
      `lane ${lane.id} lost ${device.name} while it was being claimed, so nothing more is done on it`,
      `${CLI} claim   (gives this folder a simulator again)`,
    );
  };
}

/** What a claim asks of its simulator for a lane `up` does not run on: to start with only the services the lane needs. */
export function slimDevice(sim: SimTools, claim: SlimClaim): Pick<DeviceRequest, 'prepare' | 'measure'> {
  return {
    prepare: async lane => {
      const { device } = lane;
      if (device === null) return [];
      const requireHeld = stillClaimed(claim.state, lane, device);
      try {
        const plan = slimPlan(claimedSource(claim, lane), device.runtime);
        return await prepareClaimed(sim, plan, device, claim.boots, requireHeld);
      } catch (error) {
        if (error instanceof NotClaimed) throw error;
        return [notSlimmed(device, error instanceof Error ? error.message : String(error))];
      }
    },
    measure: id => measureSimulator(sim, id),
  };
}

/** What the running simulator lacks of what the plan keeps on, and why the plan keeps it; null when it lacks nothing. */
export function describeLacking(plan: SlimPlan, off: readonly string[]): string | null {
  if (servicesLacking(plan, off).length === 0) return null;
  if (plan.full !== null) return `${listOff(off)}, and this simulator should have every one on`;
  return featuresLacking(plan, off)
    .map(feature => {
      const sign = plan.uses.find(u => u.feature === feature)?.sign;
      const why = sign === undefined ? `simulator.keep in ${CONFIG_FILE} names it` : `the app uses it (${sign})`;
      return `${feature} is off in this simulator (${ROWS[feature].what}), and ${why}`;
    })
    .join('; ');
}

function gigabytes(mb: number): string {
  return String(mb / 1000);
}

/** What is off, by the features it is behind, or by the services' own names when it is behind none. */
function listOff(off: readonly string[]): string {
  const features = featuresOff(off);
  return `off: ${(features.length > 0 ? features : off).join(', ')}`;
}

/** What a running simulator with `off` turned off goes without, and how to turn one of those on, which takes `up`. */
export function describeServices(plan: SlimPlan, off: readonly string[], runtimeName: string, up = upIt()): string {
  if (off.length === 0) {
    if (plan.full === 'kept') return `every one is on, as simulator.keep in ${CONFIG_FILE} or claim --keep asks`;
    if (plan.full === 'forgets') {
      return `every one is on: ${runtimeName} forgets at each boot which are off, and iOS 18.5 and later remember`;
    }
    return `every one is on: ${TOOL} didn't start this simulator with them off, and will the next time it starts it, or ${runtimeName} doesn't keep them off`;
  }
  const kept = (plan.full === null ? plan.needed : []).map(f => {
    const sign = plan.uses.find(u => u.feature === f)?.sign;
    return `${f} (${sign ?? 'simulator.keep'})`;
  });
  const counts = `${gigabytes(memoryOfServices(off))} GB in the memory budget`;
  return [
    `${String(off.length)} ${off.length === 1 ? 'is' : 'are'} off, ${runsSlim(off) ? `so the simulator counts ${counts}, not ${gigabytes(DEVICE_MEMORY_MB.ios)}` : `too few for the simulator to count less than ${counts}`}`,
    ...(kept.length > 0 ? [`on for the app: ${kept.join(', ')}`] : []),
    listOff(off),
    ...(plan.full === null && featuresOff(off).length > 0
      ? [`to turn one on, add it to simulator.keep in ${CONFIG_FILE}, then ${up}`]
      : []),
  ].join('; ');
}
