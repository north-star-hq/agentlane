import fs from 'node:fs';
import path from 'node:path';
import { setupStatus } from '../agents/setup-status.ts';
import { setupFix } from '../agents/skills.ts';
import {
  describeSavedLogin,
  hasBrowser,
  openWebApp,
  signInBrowser,
  startFailureTrace,
  stopEndedBrowsers,
  type BrowserContext,
} from '../browser/lane-browser.ts';
import { realBrowserTools, type BrowserTools } from '../browser/tools.ts';
import type { CachedBuildResult, CacheMode } from '../cache/build.ts';
import { cachedBuild } from '../cache/build.ts';
import { computeKey, type FileDigests } from '../cache/key.ts';
import { BuildCache, cacheDirFor } from '../cache/store.ts';
import { adbTools, type AdbTools } from '../devices/adb.ts';
import {
  applyAndroidHygiene,
  describeRestored,
  describeReverse,
  ensureReverse,
  intentExtras,
  launchAndroidApp,
  launchAndroidDevClient,
  REACT_NATIVE_DEVICE_PORT,
  requireAppInstalled,
  requireEmulatorBooted,
  restoreReverse,
} from '../devices/android.ts';
import { DEVICE_NOUN } from '../devices/backend.ts';
import { pinBundler } from '../devices/bundler.ts';
import { requireInstalled } from '../devices/common.ts';
import { dialDefaults, writeDialDefaults } from '../devices/dial.ts';
import { applyHygiene } from '../devices/hygiene.ts';
import { readIosBundle } from '../devices/variant.ts';
import { ensureSchemeApproval, launchApp, launchDevClient } from '../devices/launch.ts';
import type { FeatureUse, SlimPlan } from '../devices/slim.ts';
import type { SimTools } from '../devices/tools.ts';
import {
  BRINGING_UP_ENV,
  laneEnvironment,
  laneVariables,
  hookEnvironment,
  LAUNCH_ARGS_ENV,
  resourceVariables,
  webUrl,
} from '../hooks/env.ts';
import type { HookRun } from '../hooks/run.ts';
import { runHook } from '../hooks/run.ts';
import { CLI, CONFIG_FILE, TOOL } from '../name.ts';
import { upAgain } from '../printed.ts';
import { identityOf, type ProcessIdentity } from '../processes.ts';
import type { HookName, MobileConfig, PlatformConfig, ProjectConfig, ProjectPlatform, ServiceConfig } from '../project/config.ts';
import { envNotes, type WorkedOut, type WorkedOutIos } from '../project/detect.ts';
import { expoBuildLack, isExpoBuild } from '../project/expo.ts';
import {
  asMobile,
  besideLaneApps,
  findProjectConfig,
  forApp,
  forLaneApp,
  forPlatform,
  loadProjectConfig,
  withoutApp,
} from '../project/config.ts';
import { WEB_PLATFORM } from '../project/schema.ts';
import { missingEnvFiles } from '../project/signs.ts';
import { otherWorktrees } from '../project/worktree.ts';
import { loadConfig, withProjectBlocks } from '../registry/config.ts';
import { formatAge, shellQuote } from '../registry/format.ts';
import { resolveOwner, type Owner } from '../registry/owner.ts';
import { stateDir } from '../registry/paths.ts';
import { Refusal, UsageError } from '../registry/refusal.ts';
import { describeWait, readLane, readLaneId, Registry } from '../registry/registry.ts';
import { keepTouching, laneHasEnded, recordCall, TOUCH_WAIT_MS } from '../registry/touch.ts';
import type { ClaimedDevice, Lane, LaneRef, LaneOutcome } from '../registry/types.ts';
import { resolveFolder } from '../registry-cli.ts';
import { explainInspection, inspectService } from '../services/services.ts';
import {
  fileStamp,
  LANE_FILES_KEEP_MS,
  laneDir,
  isEnding,
  lastUpFailed,
  hookLog,
  pruneEndedLaneFiles,
  readUpRecord,
  stillRuns,
  sameStamp,
  upApps,
  upEnded,
  upPlatforms,
  upStarting,
  writeUpRecord,
  type AppStamp,
  type FileStamp,
  type UpRecord,
} from './lane-files.ts';
import {
  claimedPort,
  recordedProcess,
  servicesOfPlatforms,
  sharedNeedsOfPlatforms,
  startClaimedService,
  stopClaimedService,
} from './lane-services.ts';
import { rememberAnswers } from './answers.ts';
import { runSetupHook } from './cut-install.ts';
import type { EnvDeps } from './deps.ts';
import type { DoctorReport } from './doctor.ts';
import { bringUpMark, checkVariables, type LaneSeat } from './exec-up.ts';
import { bundlerPort, diagnose, dialArguments, reversePorts } from './doctor.ts';
import { beginFirstUp, firstUpFailure, isIosStart, isWebStart, proveFirstUp, type FirstUp } from './first-up.ts';
import {
  buildFailed,
  builtApp,
  builtVariable,
  expoBuildNote,
  expoVariables,
  keepApp,
  leaveExpoBuilds,
  stopExpoBuild,
} from './expo-build.ts';
import { bundleCode, proveApp, takeBundleId } from './first-ios.ts';
import { driverVariables } from './maestro-env.ts';
import { whatsNext, type Next } from './next.ts';
import { androidBuildEnvironment, projectFindings, toolchainFindings, Unmet } from './preflight.ts';
import { clearDeviceState, type Teardown } from './release.ts';
import { createResources, tearDownEndedResources } from './resources.ts';
import { startSharedForLane, type SharedStarted } from './shared.ts';
import {
  bootSimulator,
  describeServices,
  measureSimulator,
  readServices,
  readUses,
  rememberUses,
  restartForServices,
  slimPlan,
} from './simulator.ts';
import { settleWake, takeLane, type LaneEntry, type WakeHandle } from './wake.ts';

/** How long `up` queues for a pool device when not told otherwise. */
export const UP_WAIT_MS = 600_000;

export interface UpOptions {
  setup: boolean;
  cacheMode: CacheMode;
  waitMs: number;
  worktree?: string | undefined;
  platform?: ProjectPlatform | undefined;
  /**
   * False to bring up the project's data alone (`--no-app`): preflight, setup, the shared services the resources need,
   * and the resources. It claims no device, browser or port, and builds, starts and launches nothing. A name brings up
   * that app of the config's `apps`.
   */
  app?: boolean | string | undefined;
  /** With `app: false`, the platforms whose services come up too: those a waking lane has no app for any more. */
  servicesOf?: readonly ProjectPlatform[] | undefined;
  /** The caller is waking a parked lane, and holds it for that: the resources it made stay as they are. */
  waking?: boolean | undefined;
  /** The app stamp an earlier `up` of this same wake wrote, which this one keeps while the lane still holds its device. */
  stampOfWake?: AppStamp | undefined;
}

export interface StepTime {
  step: string;
  ms: number;
  detail: string;
}

export type BuildSummary =
  CachedBuildResult | { source: 'installed'; reason: 'no-build-hook' } | { source: 'build'; reason: 'no-cache-config' };

export interface UpResult {
  lane: Lane;
  created: boolean;
  /** Null for a lane with the project's data only. */
  platform: ProjectPlatform | null;
  /** The web app's URL on this lane, when the config has a web app. */
  url: string | null;
  config: string;
  logs: string;
  env: Record<string, string>;
  /** Null for the web app, which `up` does not build. */
  build: BuildSummary | null;
  /** What `up` worked out for a project that had no config, and the notes on it; null when it had one. */
  workedOut: Pick<WorkedOut, 'guesses' | 'notes' | 'advice'> | null;
  steps: StepTime[];
  totalMs: number;
  doctor: DoctorReport;
  /** What to do next while the project's setup isn't finished; null once it is, and while doctor fails. */
  next: Next | null;
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

export function locateConfig(start: string): PlatformConfig {
  const file = findProjectConfig(start);
  if (!file) {
    throw new UsageError(
      `no ${CONFIG_FILE} in ${start} or the folders above it in this repository`,
      setupFix(`write one at the project's root ('${CLI} schema' prints its JSON Schema)`),
    );
  }
  return loadProjectConfig(file);
}

/** The view of the config this `up` brings up, beside what the lane it may already have is up for. */
function configFor(located: PlatformConfig, options: UpOptions, held: UpRecord | null): ProjectConfig {
  const { app, platform, waking } = options;
  if (app === false) {
    const data = withoutApp(located);
    return { ...data, services: servicesOfPlatforms(data, options.servicesOf ?? []) };
  }
  const name = typeof app === 'string' ? app : undefined;
  if (waking && platform !== undefined) return besideLaneApps(forLaneApp(located, platform, name), held?.apps);
  if (name !== undefined) return besideLaneApps(forApp(located, name, platform), held?.apps);
  return besideLaneApps(platform === undefined ? located : forPlatform(located, platform), held?.apps);
}

function projectBlocks(config: ProjectConfig): Record<string, { first: number; last: number }> {
  const blocks: Record<string, { first: number; last: number }> = {};
  for (const s of config.services) if (s.ports) blocks[s.type] = { first: s.ports[0], last: s.ports[1] };
  return blocks;
}

class Run {
  readonly steps: StepTime[] = [];
  private readonly deps: EnvDeps;

  constructor(deps: EnvDeps) {
    this.deps = deps;
  }

  async step<T>(name: string, work: () => Promise<T>, describe: (value: T) => string): Promise<T> {
    const started = this.deps.clock.now();
    const value = await work();
    const ms = this.deps.clock.now() - started;
    const detail = describe(value);
    this.steps.push({ step: name, ms, detail });
    this.deps.log(`${TOOL} up: ${name}: ${detail} (${seconds(ms)})`);
    return value;
  }
}

type Target = { platform: 'ios'; sim: SimTools; udid: string } | { platform: 'android'; adb: AdbTools; serial: string };

interface Ctx {
  /** The command the work runs for, which prefixes what it says: `up`, or `device reset-app`. */
  command: string;
  deps: EnvDeps;
  registry: Registry;
  ref: LaneRef;
  lane: Lane;
  config: ProjectConfig;
  dir: string;
  env: NodeJS.ProcessEnv;
}

interface DeviceCtx extends Ctx {
  target: Target;
  config: MobileConfig;
  /** Set for a first up, whose config takes the app's bundle id from its build. */
  first?: FirstUp<WorkedOutIos>;
}

interface HookChange {
  /** What runs in place of the config's command. */
  command?: string | undefined;
  onStart?: (pid: number) => void;
}

async function hook(
  ctx: Ctx,
  name: HookName,
  extraEnv: Record<string, string> = {},
  { command = ctx.config.hooks[name], onStart }: HookChange = {},
): Promise<HookRun | null> {
  if (!command) return null;
  const log = hookLog(ctx.dir, name);
  ctx.deps.log(`${TOOL} ${ctx.command}: ${name}: ${command}   (log: ${log})`);
  ctx.registry.touch(ctx.ref, `${ctx.command}: ${name}`);
  const stopTouching = keepTouching(
    { dir: ctx.registry.dir, processes: ctx.deps.processes, clock: ctx.deps.clock },
    ctx.ref,
    `${ctx.command}: ${name}`,
    ctx.deps.heartbeatMs,
  );
  try {
    return await runHook(name, command, {
      cwd: ctx.config.dir,
      env: { ...ctx.env, ...extraEnv },
      log,
      ...(onStart ? { onStart } : {}),
    });
  } finally {
    stopTouching();
  }
}

/** Refuses to change a device the lane held as `up` began and has lost since: another lane may be using it by now. */
function requireHeld(ctx: DeviceCtx): void {
  const { command, lane } = ctx;
  const held = deviceOf(lane);
  if (ctx.registry.touch(ctx.ref, `${command}: device`).device?.id === held.id) return;
  throw new UsageError(
    `lane ${lane.id} lost ${held.name} while ${command} was at work, so nothing more is done on it`,
    `${CLI} up   (gives the lane a device again)`,
  );
}

function installer(target: Target): (app: string) => Promise<void> {
  return target.platform === 'ios' ? app => target.sim.installApp(target.udid, app) : apk => target.adb.install(apk);
}

async function installedApp(ctx: DeviceCtx, bundleId: string): Promise<string> {
  const { target } = ctx;
  if (target.platform === 'ios') {
    await requireInstalled(target.sim, target.udid, bundleId);
    const container = await target.sim.appContainer(target.udid, bundleId);
    if (!container) throw new Error(`${bundleId} is installed on ${target.udid}, but its app bundle can't be read back`);
    return container;
  }
  await requireAppInstalled(target.adb, bundleId);
  const apks = await target.adb.installedApk(bundleId);
  const [apk] = apks;
  if (apks.length !== 1 || apk === undefined) {
    throw new Error(
      `${bundleId} is installed on ${target.serial} as ${String(apks.length)} APKs, which the build cache can't store; set app.android.output to the APK the build hook writes`,
    );
  }
  const local = path.join(ctx.dir, 'installed', `${bundleId}.apk`);
  fs.mkdirSync(path.dirname(local), { recursive: true });
  await target.adb.pull(apk, local);
  return local;
}

async function appOnDevice(target: Target, bundleId: string): Promise<boolean> {
  return target.platform === 'ios' ? target.sim.appInstalled(target.udid, bundleId) : target.adb.appInstalled(bundleId);
}

async function requireAppOnDevice(target: Target, bundleId: string): Promise<void> {
  if (target.platform === 'ios') await requireInstalled(target.sim, target.udid, bundleId);
  else await requireAppInstalled(target.adb, bundleId);
}

/**
 * Records in the lane's up record the file `up` just installed the lane's app from, as a build of the app the config
 * names; or the file it installed when the config's app was not on the lane's device after; or, given null, that the
 * app on the lane's device may have come from no file `up` knows.
 */
function recordApp(ctx: DeviceCtx, installed: { file: string; stamp: FileStamp } | { notFound: string } | null): void {
  const record = readUpRecord(ctx.dir);
  if (!record) return;
  const next: UpRecord = { ...record, updatedAt: ctx.deps.clock.now() };
  delete next.app;
  delete next.appStamp;
  delete next.appNotFound;
  const device = ctx.lane.device?.id;
  if (installed && 'notFound' in installed) {
    next.appNotFound = { file: installed.notFound, bundleId: ctx.config.app.bundleId };
  } else if (installed && device !== undefined) {
    next.app = installed.file;
    next.appStamp = { ...installed.stamp, device, bundleId: ctx.config.app.bundleId };
  }
  writeUpRecord(ctx.dir, next);
}

/** Puts the bundle id of a first up's build in its config and its lane's record. */
function settleBundleId(ctx: DeviceCtx, first: FirstUp<WorkedOutIos>, file: string): void {
  takeBundleId(first, file);
  const config = asMobile(first.config);
  if (!config) throw new Error('a first up for iOS has an app');
  ctx.config = config;
  const record = readUpRecord(ctx.dir);
  if (record) writeUpRecord(ctx.dir, { ...record, bundleId: config.app.bundleId, updatedAt: ctx.deps.clock.now() });
}

async function buildApp(ctx: DeviceCtx, mode: CacheMode): Promise<BuildSummary> {
  const { config, target } = ctx;
  const { output } = config.app;
  const install = async (file: string): Promise<void> => {
    if (target.platform === 'ios') {
      const restarted = await restartForServices(target.sim, target.udid, planFor(ctx, readUses(file)), () => {
        requireHeld(ctx);
      });
      if (restarted !== null) {
        ctx.registry.countDevice(target.udid, await measureSimulator(target.sim, target.udid));
        ctx.deps.log(`${TOOL} ${ctx.command}: background services: ${restarted}`);
      }
    }
    const stamp = fileStamp(file);
    if (ctx.first) settleBundleId(ctx, ctx.first, file);
    const { bundleId } = ctx.config.app;
    requireHeld(ctx);
    await installer(target)(file);
    if (stamp === null) recordApp(ctx, null);
    else if (await appOnDevice(target, bundleId)) recordApp(ctx, { file, stamp });
    else recordApp(ctx, { notFound: file });
  };
  if (!config.hooks.build) {
    recordApp(ctx, null);
    await requireAppOnDevice(target, config.app.bundleId);
    return { source: 'installed', reason: 'no-build-hook' };
  }
  const expo = isExpoBuild(config.hooks.build);
  const laneEnv = expo ? { ...ctx.env, ...expoVariables(config, await ctx.deps.toolchain.xcodeVersion()) } : ctx.env;
  const env = config.app.platform === 'android' ? await androidBuildEnvironment(laneEnv, ctx.deps.toolchain) : laneEnv;
  const build = async (): Promise<string> => {
    requireHeld(ctx);
    if (output === null && !expo) recordApp(ctx, null);
    if (expo) ctx.deps.log(`${TOOL} up: ${expoBuildNote(ctx.dir)}`);
    await hook({ ...ctx, env }, 'build');
    const app = expo ? builtApp(ctx.dir) : output === null ? null : path.resolve(config.dir, output);
    if (app === null) return installedApp(ctx, config.app.bundleId);
    await install(app);
    return app;
  };
  const cacheConfig = config.buildCache;
  if (!cacheConfig) {
    await build();
    if (expo) {
      recordExpoApp(ctx, null);
      await leaveExpoBuilds(ctx.dir, ctx.deps.log);
    }
    return { source: 'build', reason: 'no-cache-config' };
  }
  const cache = new BuildCache({ dir: await cacheDirFor(config.dir), config: cacheConfig });
  const builder = identityOf(ctx.deps.processes, process.pid);
  const digests: FileDigests = new Map();
  const key = async (variables: Record<string, string> = {}) =>
    computeKey({
      root: config.dir,
      inputs: cacheConfig.inputs,
      ...(config.appName === null ? {} : { app: config.appName }),
      platform: config.app.platform,
      variant: config.app.variant,
      toolchain:
        config.app.platform === 'ios'
          ? await ctx.deps.toolchain.xcodeVersion()
          : await ctx.deps.toolchain.androidToolchain(config.dir, env),
      ...(cacheConfig.envFile !== undefined ? { envFile: cacheConfig.envFile } : {}),
      env: { ...laneEnv, ...variables },
      digests,
    });
  const builtKey = () => key(builtVariable(ctx.dir));
  const run = () =>
    cachedBuild({
      cache,
      variant: config.app.variant,
      worktree: ctx.lane.worktree,
      mode,
      key: () => key(),
      ...(expo ? { builtKey } : {}),
      install,
      build,
      ...(builder
        ? {
            wait: {
              builder,
              processes: ctx.deps.processes,
              clock: ctx.deps.clock,
              log: line => {
                ctx.deps.log(`${TOOL} up: build: ${line}`);
              },
            },
          }
        : {}),
    });
  if (!expo) return run();
  const runExpo = async (): Promise<CachedBuildResult> => {
    const result = await run().catch(async (error: unknown) => {
      if (buildFailed(ctx.dir)) await leaveExpoBuilds(ctx.dir, ctx.deps.log);
      throw error;
    });
    if (result.source === 'build') {
      const found = result.storedKey === undefined ? null : await cache.lookup(result.storedKey, config.app.variant);
      recordExpoApp(ctx, found?.hit ? found.entry.output : null);
    }
    return result;
  };
  let result = await runExpo();
  if (result.source === 'build' && (await key()) !== (await builtKey().catch(() => null))) {
    await leaveExpoBuilds(ctx.dir, ctx.deps.log);
    ctx.deps.log(
      `${TOOL} up: the app's native code changed while it was being built, so up builds it again from what is there now`,
    );
    result = await runExpo();
  }
  await leaveExpoBuilds(ctx.dir, ctx.deps.log);
  return result;
}

/** Has the lane's record name an app it can keep, the cache's copy or its own, before the build it was installed from goes. */
function recordExpoApp(ctx: DeviceCtx, cached: string | null): void {
  const app = builtApp(ctx.dir);
  if (readUpRecord(ctx.dir)?.app !== app) return;
  const file = cached ?? keepApp(ctx.dir, app);
  const stamp = fileStamp(file);
  recordApp(ctx, stamp && { file, stamp });
}

function describeBuild(result: BuildSummary): string {
  if (result.source === 'cache') {
    const waited = result.waited ? `, after waiting ${formatAge(result.waited.ms)} for that build` : '';
    return `served from the build cache (key ${result.key.slice(0, 12)}, built in ${result.origin.worktree} at ${result.origin.storedAt.toISOString()}${waited})`;
  }
  if (result.source === 'installed') return 'no build hook; the installed app is used';
  if (result.reason === 'no-cache-config') return 'built (no build cache configured)';
  const stored = result.stored ? `, stored as ${result.storedKey?.slice(0, 12) ?? ''}` : '';
  const waited = result.waited ? [`waited ${formatAge(result.waited.ms)} for ${result.waited.worktree}'s build first`] : [];
  const notes = [...waited, ...result.problems];
  const problems = notes.length > 0 ? `; ${notes.join('; ')}` : '';
  return `built (cache ${result.reason}${stored})${problems}`;
}

async function ensureService(ctx: Ctx, service: ServiceConfig): Promise<string> {
  const { deps, lane } = ctx;
  const port = claimedPort(lane, service.name);
  if (port === undefined) throw new Error(`lane ${lane.id} has no port for ${service.name}`);
  const recorded = recordedProcess(lane, service.name);
  if (recorded) {
    const seen = await inspectService(deps.system, service, port, recorded);
    if (seen.healthy) {
      const unread = seen.listeners === null ? `; the listener on ${String(port)} could not be read` : '';
      return `already running on ${String(port)} (pid ${String(recorded.pid)}); ${seen.readyDetail}${unread}`;
    }
    const stopped = await stopClaimedService(ctx, recorded);
    const started = await startClaimedService(ctx, service, port);
    return `${started}, replacing pid ${String(recorded.pid)}, which failed its check (${explainInspection(seen)}): ${stopped}`;
  }
  return startClaimedService(ctx, service, port);
}

async function launchAndroid(ctx: DeviceCtx, adb: AdbTools): Promise<string> {
  const { config, lane } = ctx;
  const { bundleId } = config.app;
  const launchArgs = dialArguments(config, lane);
  const port = bundlerPort(config, lane);
  switch (config.app.launch) {
    case 'dev-client': {
      if (port === undefined) throw new Error(`no port for the bundler service ${config.app.bundler ?? '(none)'}`);
      if (config.app.scheme === null) {
        throw new UsageError(
          "an Expo dev client on Android opens its bundler through a link in the app's URL scheme, and app.scheme is not set",
          `set app.scheme in ${CONFIG_FILE} to the scheme in app.json`,
        );
      }
      const report = await launchAndroidDevClient(adb, { pkg: bundleId, scheme: config.app.scheme, port, launchArgs });
      return `dev client opened with am start ${report.intent.join(' ')}`;
    }
    case 'bundler-pin': {
      const report = await launchAndroidApp(adb, { pkg: bundleId, launchArgs });
      return `bundler pinned by adb reverse (localhost:${String(REACT_NATIVE_DEVICE_PORT)} on the emulator is Metro); launched with am start ${report.intent.join(' ')}`;
    }
    case 'hook': {
      await hook(ctx, 'launch', { [LAUNCH_ARGS_ENV]: intentLaunchArgs(launchArgs) });
      return 'the launch hook ran';
    }
  }
}

function intentLaunchArgs(launchArgs: readonly string[]): string {
  return intentExtras(launchArgs).map(shellQuote).join(' ');
}

async function launch(ctx: DeviceCtx): Promise<string> {
  ctx.registry.touch(ctx.ref, `${ctx.command}: launch`);
  if (ctx.target.platform === 'android') return launchAndroid(ctx, ctx.target.adb);
  const { config, lane } = ctx;
  const { sim, udid } = ctx.target;
  const { bundleId } = config.app;
  const launchArgs = dialArguments(config, lane);
  const port = bundlerPort(config, lane);
  switch (config.app.launch) {
    case 'dev-client': {
      if (port === undefined) throw new Error(`no port for the bundler service ${config.app.bundler ?? '(none)'}`);
      const report = await launchDevClient(sim, { udid, bundleId, port, launchArgs });
      return `dev client launched with ${report.args.join(' ')}`;
    }
    case 'bundler-pin': {
      if (port === undefined) throw new Error(`no port for the bundler service ${config.app.bundler ?? '(none)'}`);
      const pin = await pinBundler(sim, { udid, bundleId, port });
      const record = readUpRecord(ctx.dir);
      if (record) writeUpRecord(ctx.dir, { ...record, pinned: true, updatedAt: ctx.deps.clock.now() });
      const dials = dialDefaults(launchArgs);
      await writeDialDefaults(sim, { udid, bundleId, dials });
      const report = await launchApp(sim, { udid, bundleId, launchArgs });
      const kept = dials.length > 0 ? `; ${dials.map(d => d.key).join(', ')} kept in its defaults for relaunches` : '';
      return `bundler pinned to ${pin.readBack}; launched with ${report.args.join(' ') || 'no arguments'}${kept}`;
    }
    case 'hook': {
      await hook(ctx, 'launch', { [LAUNCH_ARGS_ENV]: launchArgs.map(shellQuote).join(' ') });
      return 'the launch hook ran';
    }
  }
}

function deviceNetwork(ctx: DeviceCtx): Map<number, number> {
  return ctx.target.platform === 'android' ? reversePorts(ctx.config, ctx.lane) : new Map<number, number>();
}

async function keepDeviceNetwork(ctx: DeviceCtx, wanted: ReadonlyMap<number, number>, step: string): Promise<boolean> {
  if (ctx.target.platform !== 'android' || wanted.size === 0) return false;
  const after = `after ${step}`;
  const restored = await restoreReverse(ctx.target.adb, wanted, after);
  if (restored.size > 0) ctx.deps.log(`${TOOL} ${ctx.command}: ${describeRestored(restored, ctx.target.serial, after)}`);
  return restored.size > 0;
}

const DETAILED_FINDINGS = new Set(['Xcode', 'simulator runtime', 'Android SDK', 'emulator image', 'Java 17']);

function deviceTarget(deps: EnvDeps, config: MobileConfig, lane: Lane, options: Pick<UpOptions, 'platform'>): Target {
  const claimed = lane.device;
  if (!claimed) throw new Error(`lane ${lane.id} holds no device`);
  if (claimed.platform !== config.platform) {
    throw new UsageError(
      `this folder's lane ${lane.id} holds ${claimed.name}, ${DEVICE_NOUN[claimed.platform]}, and up is running for ${config.platform}`,
      `${CLI} release here, then ${CLI} up${options.platform === undefined ? '' : ` --platform ${options.platform}`}; or run ${CLI} up --platform ${claimed.platform}`,
    );
  }
  if (claimed.platform === 'android') {
    if (claimed.serial === null) throw new Error(`lane ${lane.id}'s emulator ${claimed.name} has no adb serial`);
    return { platform: 'android', adb: adbTools(deps, claimed.serial), serial: claimed.serial };
  }
  if (!deps.sim) throw new UsageError('this machine has no iOS simulators', 'run up on a Mac with Xcode installed');
  return { platform: 'ios', sim: deps.sim, udid: claimed.id };
}

async function onLaneDevice<T>(
  deps: EnvDeps,
  lane: Lane,
  config: MobileConfig,
  work: (ctx: DeviceCtx) => Promise<T>,
): Promise<T> {
  const state = stateDir(deps.env);
  const registry = Registry.open({
    dir: state,
    processes: deps.processes,
    ports: deps.ports,
    devices: deps.devices,
    clock: deps.clock,
  });
  try {
    const dir = laneDir(state, lane.id);
    return await work({
      command: 'device reset-app',
      deps,
      registry,
      ref: { id: lane.id, token: lane.token },
      lane,
      config,
      dir,
      env: laneEnvironment(deps.env, lane, config, dir),
      target: deviceTarget(deps, config, lane, {}),
    });
  } finally {
    registry.close();
  }
}

/**
 * Launches the app on the lane's device as `up` launches it, for a lane `up` brought up, and says how. On an emulator,
 * reverse rules an adb transport reset dropped during the launch are put back and the app is launched once more.
 */
export function relaunchApp(deps: EnvDeps, lane: Lane, config: MobileConfig): Promise<string> {
  return onLaneDevice(deps, lane, config, async ctx => {
    const launched = await launch(ctx);
    const wanted = deviceNetwork(ctx);
    if (!(await keepDeviceNetwork(ctx, wanted, 'launch'))) return launched;
    const again = await launch(ctx);
    await keepDeviceNetwork(ctx, wanted, 'relaunch');
    return `${again}, a second time, so the app loads its bundle over the reverse rules put back after the first`;
  });
}

/**
 * Runs the project's signin hook on the lane's device as `up` runs it after the launch, putting back on an emulator
 * the reverse rules an adb transport reset dropped meanwhile; null without a hook.
 */
export function signInApp(deps: EnvDeps, lane: Lane, config: MobileConfig): Promise<HookRun | null> {
  return onLaneDevice(deps, lane, config, async ctx => {
    const run = await signIn(ctx);
    if (run) await keepDeviceNetwork(ctx, deviceNetwork(ctx), 'signin');
    return run;
  });
}

async function signIn(ctx: DeviceCtx): Promise<HookRun | null> {
  return hook(ctx, 'signin', await driverVariables(ctx.deps, ctx.config, ctx.lane, ctx.dir));
}

function deviceOf(lane: Lane): ClaimedDevice {
  if (!lane.device) throw new Error(`lane ${lane.id} holds no device`);
  return lane.device;
}

function planFor(ctx: DeviceCtx, uses?: readonly FeatureUse[]): SlimPlan {
  const { deps, config, lane } = ctx;
  return slimPlan({ state: stateDir(deps.env), lane: lane.id, config }, deviceOf(lane).runtime, uses);
}

/**
 * Says which background services the simulator goes without, having it keep on those the installed app uses. A build `up`
 * installs has them on by then; for an app installed another way, this restarts the simulator when one is off.
 */
async function backgroundServices(ctx: DeviceCtx, { sim, udid }: Extract<Target, { platform: 'ios' }>): Promise<string> {
  const { deps, config, lane, registry } = ctx;
  registry.touch(ctx.ref, 'up: background services');
  const { bundleId } = config.app;
  const bundle = await sim.appContainer(udid, bundleId);
  const uses = readUses(bundle);
  if (uses) rememberUses(stateDir(deps.env), lane.id, bundleId, uses);
  const plan = planFor(ctx, uses);
  const restarted = await restartForServices(
    sim,
    udid,
    plan,
    () => {
      requireHeld(ctx);
    },
    bundle === undefined ? null : { bundle, scratch: ctx.dir },
  );
  const { off, memory } = await readServices(sim, udid);
  registry.countDevice(udid, memory);
  return [
    ...(restarted === null ? [] : [restarted]),
    ...(bundle !== undefined && uses === undefined ? [`what ${bundleId} uses could not be read from ${bundle}`] : []),
    describeServices(plan, off, deviceOf(lane).runtimeName),
  ].join('; ');
}

interface Booted {
  ok: true;
  detail: string;
  ms: number;
}

type Booting = Promise<Booted | { ok: false; error: unknown }>;

async function deviceSteps(
  ctx: DeviceCtx,
  run: Run,
  options: UpOptions,
  booting: Booting,
  approval: { changed: boolean } | null,
  setup: boolean,
): Promise<BuildSummary> {
  const { deps, target, registry, lane, dir, first } = ctx;
  const udid = target.platform === 'ios' ? target.udid : target.serial;
  const booted = await booting;
  if (!booted.ok) throw booted.error;
  run.steps.push({ step: 'boot', ms: booted.ms, detail: booted.detail });
  deps.log(
    `${TOOL} up: boot: ${lane.device?.name ?? udid} ${booted.detail}${approval?.changed ? `, ${ctx.config.app.scheme ?? ''}:// approved before boot` : ''} (${seconds(booted.ms)}${setup ? ', alongside setup' : ''})`,
  );

  const build = await run.step('build', () => buildApp(ctx, options.cacheMode), describeBuild);
  const { config } = ctx;
  if (target.platform === 'ios' && build.source !== 'installed') {
    const container = await target.sim.appContainer(udid, config.app.bundleId);
    const sha256 = container === undefined ? undefined : readIosBundle(container).sha256;
    const record = readUpRecord(dir);
    if (record && sha256 !== undefined) {
      writeUpRecord(dir, { ...record, installed: { variant: config.app.variant, sha256 }, updatedAt: deps.clock.now() });
    }
  }

  if (target.platform === 'ios') {
    await run.step(
      'background services',
      () => backgroundServices(ctx, target),
      detail => detail,
    );
  }

  if (!first) sayUnfinished(ctx);
  await serviceSteps(ctx, run);
  if (first) {
    await run.step(
      'JavaScript',
      () => bundleCode(first, bundlerPort(config, lane) ?? 0),
      detail => detail,
    );
  }

  const wanted = deviceNetwork(ctx);
  if (target.platform === 'android') {
    await run.step(
      'device network',
      async () => {
        registry.touch(ctx.ref, 'up: device network');
        const report = await ensureReverse(target.adb, wanted);
        const record = readUpRecord(dir);
        if (record) writeUpRecord(dir, { ...record, reversed: [...wanted.keys()], updatedAt: deps.clock.now() });
        return report;
      },
      report =>
        wanted.size === 0
          ? 'nothing to forward'
          : `adb reverse ${describeReverse(wanted)}${report.added.length === 0 ? ' (already in place)' : ''}`,
    );
  }

  await run.step(
    'hygiene',
    async () => {
      registry.touch(ctx.ref, 'up: hygiene');
      return target.platform === 'ios'
        ? applyHygiene(target.sim, udid, config.hygiene)
        : applyAndroidHygiene(target.adb, config.hygiene);
    },
    report =>
      report.changed
        ? `applied ${report.steps
            .filter(s => s.changed)
            .map(s => (s.unconfirmed ? `${s.step} (unconfirmed: ${s.unconfirmed})` : s.step))
            .join(', ')}`
        : 'already in place',
  );

  await run.step(
    'launch',
    () => launch(ctx),
    detail => detail,
  );
  let relaunched = false;
  const relaunchIfDropped = async (step: string) => {
    if (!(await keepDeviceNetwork(ctx, wanted, step)) || relaunched) return;
    relaunched = true;
    await run.step(
      'relaunch',
      () => launch(ctx),
      detail => `${detail}, so the app loads its bundle again over the restored rules`,
    );
    await keepDeviceNetwork(ctx, wanted, 'relaunch');
  };
  await relaunchIfDropped('launch');

  if (first && target.platform === 'ios') {
    await run.step(
      'app',
      () => proveApp(deps, first, target.sim, udid),
      detail => detail,
    );
    noteWritten(ctx);
  }

  if (config.hooks.signin) {
    await run.step(
      'signin',
      () => signIn(ctx),
      () => 'done',
    );
    await keepDeviceNetwork(ctx, wanted, 'signin');
  }

  if (config.driver) {
    await run.step(
      'driver',
      async () => {
        registry.touch(ctx.ref, 'up: driver');
        try {
          await deps.startDriver(lane, stateDir(deps.env), (await deps.toolchain.findJava17(deps.env))?.home);
          return 'started; the first look is warm';
        } catch (error) {
          return `not started (${(error instanceof Error ? error.message : String(error)).split('\n')[0] ?? ''}); the first look starts it`;
        }
      },
      detail => detail,
    );
    if (config.hooks.signin) await keepDeviceNetwork(ctx, wanted, 'the driver started');
    else await relaunchIfDropped('the driver started');
  }
  return build;
}

function missingEnvNotes({ config, lane }: Ctx): string[] {
  if (config.setup === null) return [];
  const dirs = [config.dir, ...config.services.map(s => s.cwd), lane.worktree].map(dir => path.relative(lane.worktree, dir));
  return envNotes(missingEnvFiles(lane.worktree, dirs, otherWorktrees(lane.worktree)));
}

/** Says what a project that isn't set up yet may trip over, before its app starts. */
function sayUnfinished(ctx: Ctx): void {
  for (const note of missingEnvNotes(ctx)) ctx.deps.log(`${TOOL} up: ${note}`);
}

/** Notes on the lane that its config is a file now. */
function noteWritten(ctx: Ctx): void {
  const record = readUpRecord(ctx.dir);
  if (!record) return;
  delete record.unwritten;
  writeUpRecord(ctx.dir, { ...record, updatedAt: ctx.deps.clock.now() });
}

/** A first up's one service: started as `up` worked it out, and its config written once it answers. */
async function firstServiceStep(ctx: Ctx, run: Run, first: FirstUp<WorkedOut>): Promise<void> {
  const [service] = first.config.services;
  const port = service && claimedPort(ctx.lane, service.name);
  if (port === undefined) throw new Error(`lane ${ctx.lane.id} has no port for the web app`);
  await run.step(
    `service ${service?.name ?? ''}`,
    () =>
      proveFirstUp(first, {
        deps: ctx.deps,
        port,
        dir: ctx.dir,
        ensure: (declared, system) => ensureService({ ...ctx, deps: { ...ctx.deps, system } }, declared),
      }),
    detail => detail,
  );
  ctx.config = first.config;
  noteWritten(ctx);
}

/** Ends what a first up that failed left in `lane`: its server, and the lane unless another up runs in it or `own` is false. */
async function dropFirstUp(ctx: Ctx, first: FirstUp, lane: Lane, owner: Owner, own: boolean): Promise<void> {
  const { registry, deps, ref } = ctx;
  const say = (line: string) => {
    deps.log(`${TOOL} up: ${line}`);
  };
  say(`wrote no ${CONFIG_FILE}, because the app didn't start with what up worked out`);
  const by = readUpRecord(ctx.dir)?.unready?.find(u => u.platform === first.plan.platform)?.by;
  const another = by !== undefined && by.pid !== process.pid && stillRuns(deps.system, by);
  const release = own && !another;
  for (const recorded of lane.processes) {
    if (!release && recorded.pid !== first.leader) continue;
    try {
      await stopClaimedService(ctx, recorded);
    } catch (error) {
      if (laneHasEnded(error)) break;
      say(`kept lane ${ref.id}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
  }
  if (release) {
    const cleared: Teardown = { lane: ref.id, notes: [], problems: [] };
    await stopExpoBuild(ctx.dir, cleared);
    await clearDeviceState(deps, registry.dir, lane, readUpRecord(ctx.dir), cleared);
    for (const line of cleared.problems) say(line);
  }
  if (readLane(registry.dir, ref) === null) {
    say(`lane ${ref.id} has ended meanwhile`);
    return;
  }
  if (release) registry.release(ref, owner);
  const kept = another ? `another up (pid ${String(by.pid)}) runs in it` : 'this folder had it before this run';
  say(release ? `released lane ${ref.id}, which this run made` : `kept lane ${ref.id}: ${kept}`);
}

/** How often an up whose step failed looks whether a release has ended its lane yet. */
const ENDING_POLL_MS = 100;

/** The lane as a step that failed finds it, once a release that has begun to end it is through; null when it has ended. */
async function laneAfterFailure({ registry, deps, ref, dir }: Ctx): Promise<Lane | null> {
  while (readLane(registry.dir, ref) !== null && isEnding(dir, deps.system)) await deps.clock.sleep(ENDING_POLL_MS);
  return readLane(registry.dir, ref);
}

/** Ends what a first up left whose lane ended under it, as by a release, and returns the refusal that says who ended it. */
async function leaveEndedLane({ registry, deps, ref, dir }: Ctx): Promise<Refusal | null> {
  deps.log(`${TOOL} up: wrote no ${CONFIG_FILE}, because lane ${ref.id} ended while up was starting the app in it`);
  const cleared: Teardown = { lane: ref.id, notes: [], problems: [] };
  await stopExpoBuild(dir, cleared);
  for (const line of cleared.problems) deps.log(`${TOOL} up: ${line}`);
  try {
    registry.touch(ref, 'up');
  } catch (error) {
    if (error instanceof Refusal && laneHasEnded(error))
      return new Refusal(error.code, error.summary, error.holders, [`${upAgain()}   (starts the app in a new lane)`]);
  }
  return null;
}

async function serviceSteps(ctx: Ctx, run: Run): Promise<void> {
  for (const service of ctx.config.services) {
    await run.step(
      `service ${service.name}`,
      () => ensureService(ctx, service),
      detail => detail,
    );
  }
}

const TRACE_NOTE = "; the driver's actions are traced from here, and the trace is kept when a command under exec fails";

async function browserSteps(ctx: Ctx, run: Run, tools: BrowserTools, driverChanged: boolean): Promise<void> {
  const { lane, deps } = ctx;
  if (!hasBrowser(lane)) throw new Error(`lane ${lane.id} holds no browser`);
  const browserCtx: BrowserContext = {
    tools,
    stateDir: stateDir(deps.env),
    lane,
    config: ctx.config,
    url: webUrl(ctx.config, lane),
    env: deps.env,
    laneEnv: ctx.env,
    cwd: ctx.config.dir,
    log: line => {
      deps.log(`${TOOL} up: browser: ${line}`);
    },
  };
  const opened = await run.step(
    'browser',
    async () => {
      ctx.registry.touch(ctx.ref, 'up: browser');
      const done = await openWebApp(browserCtx, deps.clock, driverChanged);
      const traced = !ctx.config.hooks.signin && (await startFailureTrace(done.browser));
      return { ...done, detail: `${done.detail}${traced ? TRACE_NOTE : ''}` };
    },
    o => o.detail,
  );
  if (!ctx.config.hooks.signin) return;
  await run.step(
    'signin',
    async () => {
      fs.rmSync(opened.browser.setting.paths.storageState, { force: true });
      await hook(ctx, 'signin', opened.browser.vars);
      const login = await signInBrowser(browserCtx, opened.browser);
      const traced = await startFailureTrace(opened.browser);
      return `the browser starts with the saved login, ${describeSavedLogin(login)}${traced ? TRACE_NOTE : ''}`;
    },
    detail => detail,
  );
}

const SHARED_OUTCOMES: Record<SharedStarted['outcome'], string> = {
  started: 'started',
  kept: 'running',
  'found-running': 'already up, so its start did not run',
};

function describeShared(started: readonly SharedStarted[]): string {
  if (started.length === 0) return 'none needed';
  return started.map(s => `${s.name} ${SHARED_OUTCOMES[s.outcome]}`).join(', ');
}

async function sharedStep(
  ctx: Ctx,
  run: Run,
  platforms: readonly ProjectPlatform[],
  checkVars: Readonly<Record<string, string>>,
): Promise<void> {
  const { deps, registry, config } = ctx;
  const needed = sharedNeedsOfPlatforms(config, platforms);
  const bringUp = () => {
    if (needed.length > 0) registry.touch(ctx.ref, 'up: shared');
    const log = (line: string) => {
      deps.log(`${TOOL} up: shared: ${line}`);
    };
    const env = hookEnvironment(deps.env, {}, [...resourceVariables(config), BRINGING_UP_ENV]);
    return startSharedForLane({ env, clock: deps.clock, log, readyEnv: checkVars }, registry, ctx.ref, needed);
  };
  if (config.shared.length > 0) await run.step('shared', bringUp, describeShared);
  else await bringUp();
}

function describeResources(made: { created: string[]; kept: string[] }): string {
  const parts = [
    made.created.length > 0 ? `created ${made.created.join(', ')}` : '',
    made.kept.length > 0 ? `kept ${made.kept.join(', ')} from an earlier up of this lane` : '',
  ];
  return parts.filter(p => p !== '').join('; ');
}

function describeClaim(o: LaneOutcome): string {
  const { lane } = o;
  const held = [
    ...(lane.device ? [`${lane.device.name} (${lane.device.id})`] : []),
    ...(lane.browser ? [`a ${lane.browser.driver} browser`] : []),
    ...lane.ports.map(p => `${p.service} ${String(p.port)}`),
  ];
  const what = held.length === 0 ? 'no device, browser or port' : [...(lane.device ? [] : ['no device']), ...held].join(', ');
  return `${o.created ? 'claimed lane' : 'reusing lane'} ${lane.id}: ${what}`;
}

/**
 * Whether the record's stamp still names the build on the lane's device: an earlier up of this same wake wrote it for
 * the device the lane holds, or the lane held that device from before this run's claim to after it, so no other lane
 * could install on it meanwhile.
 */
function keepsStamp(
  stamp: AppStamp,
  before: Lane | null,
  woken: WakeHandle | null,
  lane: Lane,
  ofWake: AppStamp | undefined,
): boolean {
  if (lane.device?.id !== stamp.device) return false;
  if (ofWake !== undefined && sameStamp(stamp, ofWake)) return true;
  return woken === null && before?.id === lane.id && before.device?.id === stamp.device;
}

function refuseAppLane(lane: Lane, record: UpRecord | null): void {
  const platforms = upPlatforms(record);
  const held = [
    ...(lane.device ? [lane.device.name] : []),
    ...(lane.browser ? [`a ${lane.browser.driver} browser`] : []),
    ...(lane.ports.length > 0 ? [`ports for ${lane.ports.map(p => p.service).join(', ')}`] : []),
  ];
  if (platforms.length === 0 && held.length === 0) return;
  const what = [
    ...(platforms.length > 0 ? [`was brought up for ${platforms.join(', ')}`] : []),
    ...(held.length > 0 ? [`holds ${held.join(', ')}`] : []),
  ];
  throw new UsageError(
    `this folder's lane ${lane.id} ${what.join(' and ')}, and up --no-app brings up a lane with the project's data alone`,
    `run the command under ${CLI} exec in this lane, which gives it the resources' values (${CLI} up creates any it lacks); or ${CLI} release, then ${CLI} up --no-app`,
  );
}

/** How far an `up` got, for noting how it ended: the process running it, the platform it brings up, and its lane's folder. */
interface Attempt {
  me: ProcessIdentity | undefined;
  platform: ProjectPlatform | null;
  /** Until the claim, the folder of the lane the caller held as the up began; null with none. */
  dir: string | null;
  /** Ends the record that this process is bringing a lane up; null before there is one. */
  endStart: (() => void) | null;
}

/** Records that this process is bringing a lane up, so that no template is made beside it, until the call it returns. */
function startLane(deps: EnvDeps, me: ProcessIdentity | undefined): () => void {
  const registry = Registry.open({
    dir: stateDir(deps.env),
    processes: deps.processes,
    ports: deps.ports,
    devices: {},
    clock: deps.clock,
    ...(me ? { self: me } : {}),
  });
  const start = registry.beginLaneStart();
  return () => {
    registry.endLaneStart(start);
    registry.close();
  };
}

/** The folder of the lane `owner` holds in `worktree`, read without the registry's write lock; null with none, or when it can't be read. */
function heldLaneDir(state: string, owner: Owner, worktree: string): string | null {
  try {
    const id = readLaneId(state, owner, worktree, TOUCH_WAIT_MS);
    return id === null ? null : laneDir(state, id);
  } catch {
    return null;
  }
}

export async function up(deps: EnvDeps, options: UpOptions): Promise<UpResult> {
  const attempt: Attempt = {
    me: identityOf(deps.processes, process.pid),
    platform: options.app === false ? null : (options.platform ?? null),
    dir: null,
    endStart: null,
  };
  let result: UpResult;
  try {
    result = await attemptUp(deps, options, attempt);
  } catch (error) {
    noteFailed(deps, attempt);
    throw error;
  } finally {
    attempt.endStart?.();
  }
  if (attempt.dir !== null && attempt.platform !== null) {
    upEnded(attempt.dir, attempt.platform, attempt.me, result.doctor.ok, deps.clock.now());
  }
  deps.passBy?.();
  return result;
}

/**
 * Notes on the caller's lane that this up for its platform failed, so `exec --platform` brings it up again, also when
 * it failed before its claim. Leaves the lane's record as it is when it can't be read or written.
 */
function noteFailed(deps: EnvDeps, { platform, dir, me }: Attempt): void {
  if (platform === null || dir === null) return;
  try {
    upEnded(dir, platform, me, false, deps.clock.now());
  } catch {
    return;
  }
}

async function attemptUp(given: EnvDeps, options: UpOptions, attempt: Attempt): Promise<UpResult> {
  const { deps, forgetDeviceStates } = rememberAnswers(given);
  const started = deps.clock.now();
  const run = new Run(deps);
  const start = options.worktree ?? deps.cwd;
  const folder = resolveFolder(start);
  const state = stateDir(deps.env);
  const owner = resolveOwner(deps.env, deps.processes, deps.selfPid);
  attempt.dir = heldLaneDir(state, owner, folder.worktree);
  const withApp = options.app !== false;
  const mayWorkOut = withApp && !options.waking;
  const missing = findProjectConfig(start) === null;
  if (missing && options.platform === 'android') {
    throw new UsageError(
      `no ${CONFIG_FILE} in ${start} or the folders above it in this repository, and up works one out only for a web app or an Expo app on iOS`,
      setupFix(`write one with an app block for Android ('${CLI} schema' prints its JSON Schema)`),
    );
  }
  const first = mayWorkOut && missing ? await beginFirstUp(deps, start, options.platform) : null;
  const located = first?.config ?? locateConfig(start);
  if (!withApp && !options.waking && located.resources.length === 0) {
    throw new UsageError(
      `${located.file} declares no resources, so up --no-app has no data to bring up`,
      `declare the data under resources in ${CONFIG_FILE}, and the server it lives on under shared; or run ${CLI} up for the app`,
    );
  }
  const config = configFor(located, options, attempt.dir === null ? null : readUpRecord(attempt.dir));
  attempt.platform = config.platform;
  const mobile = asMobile(config);
  const backend = mobile ? deps.devices[mobile.platform] : undefined;
  const { me } = attempt;
  const seat: LaneSeat = { state, owner, worktree: folder.worktree };
  const marked = bringUpMark(seat, me);
  const checkVars = checkVariables(seat, me);
  attempt.endStart = startLane(deps, me);

  await run.step(
    'preflight',
    async () => {
      const found = await toolchainFindings(config, { env: deps.env, toolchain: deps.toolchain, backend }, true);
      const failed = found.findings.find(f => !f.ok);
      if (failed) throw new Unmet(failed, deps.clock.now() - started);
      const project = await projectFindings(
        config,
        'claim',
        hookEnvironment(deps.env, checkVars, resourceVariables(config)),
        true,
      );
      const unmet = project.find(f => !f.ok);
      if (unmet) throw new Unmet(unmet, deps.clock.now() - started);
      const lack = expoBuildLack(config);
      if (lack) throw new Unmet({ name: 'iOS build', ok: false, detail: lack.found, fix: lack.fix }, deps.clock.now() - started);
      return [...found.findings, ...project];
    },
    findings => findings.map(f => (DETAILED_FINDINGS.has(f.name) ? f.detail : f.name)).join('; '),
  );
  if (mobile && (!backend || (mobile.platform === 'ios' && !deps.sim))) {
    throw mobile.platform === 'android'
      ? new UsageError('this machine has no Android emulator backend', 'install the Android SDK and set ANDROID_HOME')
      : new UsageError('this machine has no iOS simulators', 'run up on a Mac with Xcode installed');
  }

  const registryConfig = withProjectBlocks(loadConfig(state), projectBlocks(config), config.file);
  const registry = Registry.open({
    dir: state,
    processes: deps.processes,
    ports: deps.ports,
    devices: deps.devices,
    config: registryConfig,
    clock: deps.clock,
    ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
    ...(deps.passBy ? { sweepSoon: deps.passBy } : {}),
    onWait: wait => {
      deps.log(`${TOOL} up: ${describeWait(wait)}`);
    },
  });
  let woken: WakeHandle | null = null;
  let firstLane: { ctx: Ctx; own: boolean } | null = null;
  const entry: LaneEntry = { stateDir: state, processes: deps.processes, clock: deps.clock };
  try {
    const runEnv: NodeJS.ProcessEnv = { ...deps.env, ...marked };
    const before = options.waking ? null : registry.takeBack(owner, folder.worktree);
    if (before) {
      if (!withApp) refuseAppLane(before, readUpRecord(laneDir(state, before.id)));
      const ref = { id: before.id, token: before.token };
      recordCall(state, ref, deps.clock.now());
      if (registry.parkOf(before.id)) woken = await takeLane(entry, ref);
    }
    const outcome = await run.step(
      'claim',
      async () => {
        const stop = deps.onCancel?.(() => registry.cancelPending());
        try {
          return await registry.claim({
            owner,
            worktree: folder.worktree,
            projectRoot: folder.projectRoot,
            services: config.services.map(s => ({ name: s.name, type: s.type })),
            device: mobile
              ? {
                  platform: mobile.platform,
                  deviceType: mobile.app.device.type,
                  runtime: mobile.app.device.runtime,
                  strict: mobile.app.device.strict,
                }
              : null,
            browser: config.platform === WEB_PLATFORM && config.web ? { driver: config.web.browser.driver } : null,
            waitMs: options.waitMs,
            action: 'up',
          });
        } finally {
          stop?.();
        }
      },
      describeClaim,
    );
    for (const note of outcome.notes) deps.log(`${TOOL} up: ${note}`);
    if (outcome.created && Object.values(config.setup ?? {}).includes('open')) {
      deps.log(
        `${TOOL} up: a first start can take minutes, so give this command time or run it in the background. If it gets cut off, run ${upAgain()} again`,
      );
    }
    const browsers = deps.browser ?? realBrowserTools;
    const ended = [
      ...(await stopEndedBrowsers(browsers, registry, state, deps.clock)),
      ...(await tearDownEndedResources(deps, registry, state)),
    ];
    for (const stopped of ended) {
      for (const line of [...stopped.notes, ...stopped.problems]) deps.log(`${TOOL} up: lane ${stopped.lane}: ${line}`);
    }

    const { lane } = outcome;
    const target = mobile ? deviceTarget(deps, mobile, lane, options) : null;
    const dir = laneDir(state, lane.id);
    const previous = readUpRecord(dir);
    const leftover = previous?.unwritten?.madeLane === true;
    const platforms = [...new Set([...upPlatforms(previous), ...(config.platform === null ? [] : [config.platform])])];
    writeUpRecord(dir, {
      version: 1,
      lane: lane.id,
      config: config.file,
      ...(first ? { unwritten: { madeLane: outcome.created || leftover } } : {}),
      platform: config.platform ?? previous?.platform ?? null,
      platforms,
      ...upApps(previous, config),
      bundleId: mobile?.app.bundleId ?? previous?.bundleId ?? null,
      launch: mobile?.app.launch ?? previous?.launch ?? null,
      pinned: previous?.pinned ?? false,
      ...(previous?.reversed === undefined ? {} : { reversed: previous.reversed }),
      ...(mobile === null && previous?.installed !== undefined ? { installed: previous.installed } : {}),
      ...(previous?.app === undefined ? {} : { app: previous.app }),
      ...(previous?.appNotFound === undefined ? {} : { appNotFound: previous.appNotFound }),
      ...(previous?.appStamp !== undefined && keepsStamp(previous.appStamp, before, woken, lane, options.stampOfWake)
        ? { appStamp: previous.appStamp }
        : {}),
      ...upStarting(previous, config.platform, me),
      updatedAt: deps.clock.now(),
    });
    attempt.dir = dir;
    pruneEndedLaneFiles(state, registry.keptLaneIds(deps.clock.now() - LANE_FILES_KEEP_MS), deps.clock.now(), deps.env);
    const ctx: Ctx = {
      command: 'up',
      deps,
      registry,
      ref: { id: lane.id, token: lane.token },
      lane,
      config,
      dir,
      env: laneEnvironment(runEnv, lane, config, dir),
    };
    const own = outcome.created || (leftover && lastUpFailed(previous, config.platform ?? WEB_PLATFORM, deps.system));
    if (first) firstLane = { ctx, own };
    const firstApp = first && isIosStart(first) ? { first } : {};
    const device: DeviceCtx | null = mobile && target ? { ...ctx, config: mobile, target, ...firstApp } : null;
    const beforeResources: Ctx = { ...ctx, env: laneEnvironment(runEnv, { ...lane, resources: [] }, config, dir) };

    const approval =
      target?.platform === 'ios' && mobile?.app.scheme
        ? await ensureSchemeApproval(target.sim, { udid: target.udid, scheme: mobile.app.scheme, bundleId: mobile.app.bundleId })
        : null;
    const startBoot = (t: Target): Booting => {
      const bootStarted = deps.clock.now();
      const booting =
        t.platform === 'ios'
          ? bootSimulator(
              t.sim,
              t.udid,
              slimPlan({ state, lane: lane.id, config }, deviceOf(lane).runtime),
              approval?.needsReboot ?? false,
              () => {
                if (device) requireHeld(device);
              },
            ).then(async detail => {
              registry.countDevice(t.udid, await measureSimulator(t.sim, t.udid));
              return detail;
            })
          : requireEmulatorBooted(t.adb).then(() => `booted by the lane as ${t.serial}`);
      return booting.then(
        detail => ({ ok: true as const, detail, ms: deps.clock.now() - bootStarted }),
        (error: unknown) => ({ ok: false as const, error }),
      );
    };
    const setup = options.setup ? config.hooks.setup : undefined;
    const bootingWithSetup = setup !== undefined && target ? startBoot(target) : null;
    try {
      if (setup !== undefined) {
        await run.step(
          'setup',
          () =>
            runSetupHook('up', deps, config, setup, (command, onStart) =>
              hook(beforeResources, 'setup', {}, { command, ...(onStart ? { onStart } : {}) }),
            ),
          () => 'the setup hook ran',
        );
      }
      await run.step(
        'build preconditions',
        async () => {
          const project = await projectFindings(config, 'build', beforeResources.env, true);
          const unmet = project.find(f => !f.ok);
          if (unmet) throw new Unmet(unmet, deps.clock.now() - started);
          return project;
        },
        found => (found.length === 0 ? 'none declared' : found.map(f => f.name).join('; ')),
      );
    } catch (error) {
      if (bootingWithSetup) await bootingWithSetup;
      if (error instanceof Unmet && outcome.created) {
        registry.release(ctx.ref, owner);
        deps.log(`${TOOL} up: released lane ${lane.id}, which this run made, so the refusal leaves nothing behind`);
      }
      throw error;
    }
    const booting = bootingWithSetup ?? (target ? startBoot(target) : null);
    try {
      registry.followResourceNeeds(ctx.ref, config.resources);
      await sharedStep(ctx, run, platforms, checkVars);
      if (config.resources.length > 0 && !options.waking) {
        const made = await run.step(
          'resources',
          () => createResources({ ...ctx, deps: { ...deps, env: runEnv } }, ctx.lane),
          describeResources,
        );
        ctx.lane = made.lane;
        ctx.env = laneEnvironment(runEnv, made.lane, config, dir);
        if (device) {
          device.lane = made.lane;
          device.env = ctx.env;
        }
      }
    } catch (error) {
      if (booting) await booting;
      throw error;
    }

    let build: BuildSummary | null = null;
    if (device && booting) {
      build = await deviceSteps(device, run, options, booting, approval, setup !== undefined);
      ctx.config = device.config;
    } else {
      if (first && isWebStart(first)) await firstServiceStep(ctx, run, first);
      else {
        sayUnfinished(ctx);
        await serviceSteps(ctx, run);
      }
      if (config.platform === WEB_PLATFORM) await browserSteps(ctx, run, browsers, outcome.replacedDriver !== null);
    }

    const fresh = registry.touch(ctx.ref, 'up: doctor');
    forgetDeviceStates();
    const setUp = setupStatus(ctx.config, state);
    const doctor = await run.step(
      'doctor',
      () =>
        diagnose(deps, {
          config: ctx.config,
          setup: setUp,
          configProblem: null,
          lane: fresh,
          ownerState: 'alive',
          folder: folder.worktree,
          installed: readUpRecord(dir)?.installed,
          readyEnv: checkVars,
        }),
      report => (report.ok ? 'ready' : `${String(report.checks.filter(c => !c.ok).length)} check(s) failed`),
    );
    return {
      lane: fresh,
      created: outcome.created,
      platform: config.platform,
      url: webUrl(ctx.config, fresh),
      config: config.file,
      logs: dir,
      env: laneVariables(fresh, ctx.config, dir),
      build,
      workedOut: first && { guesses: first.plan.guesses, notes: first.plan.notes, advice: first.plan.advice },
      steps: run.steps,
      totalMs: deps.clock.now() - started,
      doctor,
      next: doctor.ok
        ? whatsNext(ctx.config, {
            top: folder.worktree,
            cwd: start,
            env: deps.env,
            setup: setUp,
            advice: first?.plan.advice ?? null,
            notes: first?.plan.notes ?? missingEnvNotes(ctx),
          })
        : null,
    };
  } catch (error) {
    if (!first || first.written || firstLane === null) throw error;
    const { ctx, own } = firstLane;
    const held = await laneAfterFailure(ctx);
    if (held === null) throw (await leaveEndedLane(ctx)) ?? error;
    await dropFirstUp(ctx, first, held, owner, own);
    throw firstUpFailure(first, error) ?? error;
  } finally {
    if (woken) settleWake(entry, woken, null);
    registry.close();
  }
}
