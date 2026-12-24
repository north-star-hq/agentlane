import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setupStatus } from '../agents/setup-status.ts';
import { setupFix } from '../agents/skills.ts';
import {
  describeSavedLogin,
  hasBrowser,
  openWebApp,
  planSignIn,
  readyBrowser,
  SHIM,
  signedOutNote,
  signInBrowser,
  startFailureTrace,
  startSignedOut,
  stopEndedBrowsers,
  type BrowserContext,
} from '../browser/lane-browser.ts';
import type { BrowserDriverName } from '../browser/kinds.ts';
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
import type { DeviceSpec, Platform } from '../devices/backend.ts';
import { pinBundler } from '../devices/bundler.ts';
import { requireInstalled } from '../devices/common.ts';
import { dialDefaults, writeDialDefaults } from '../devices/dial.ts';
import { applyHygiene } from '../devices/hygiene.ts';
import { readIosBundle } from '../devices/variant.ts';
import { ensureSchemeApproval, launchApp, launchDevClient } from '../devices/launch.ts';
import type { FeatureUse, SlimPlan } from '../devices/slim.ts';
import type { SimTools } from '../devices/tools.ts';
import { isPhone, needsNames } from '../driver/choose.ts';
import {
  BRINGING_UP_ENV,
  laneEnvironment,
  laneVariables,
  hookEnvironment,
  LAUNCH_ARGS_ENV,
  ON_ENV,
  resourceVariables,
  webUrl,
} from '../hooks/env.ts';
import type { HookRun } from '../hooks/run.ts';
import { runHook } from '../hooks/run.ts';
import { CLI, CONFIG_FILE, TOOL } from '../name.ts';
import { aimOn, partOfCall, upAgain, upIt } from '../printed.ts';
import { identityOf, type ProcessIdentity } from '../processes.ts';
import type {
  HookName,
  MobileConfig,
  PlatformConfig,
  ProjectConfig,
  ProjectPlatform,
  ServiceConfig,
  SharedServiceConfig,
} from '../project/config.ts';
import { envNotes, type WorkedOut, type WorkedOutIos } from '../project/detect.ts';
import { expoBuildLack, isExpoBuild } from '../project/expo.ts';
import {
  asMobile,
  findProjectConfig,
  isOthersBundler,
  loadLaneConfig,
  loadProjectConfig,
  viewOrNull,
  withoutApp,
} from '../project/config.ts';
import { WEB_PLATFORM } from '../project/schema.ts';
import { missingEnvFiles } from '../project/signs.ts';
import { otherWorktrees } from '../project/worktree.ts';
import { loadConfig, withProjectBlocks } from '../registry/config.ts';
import { formatAge, formatTime, listed, shellQuote } from '../registry/format.ts';
import { ownerKey, resolveOwner, type Owner } from '../registry/owner.ts';
import type { LanePark } from '../registry/parks.ts';
import { describeRestarts, parkRef } from '../registry/parks.ts';
import { databasePath, stateDir } from '../registry/paths.ts';
import { Refusal, UsageError } from '../registry/refusal.ts';
import { describeWait, readLane, readLaneId, readScreens, readTie, Registry } from '../registry/registry.ts';
import type { LaneScreen } from '../registry/screens.ts';
import { keepTouching, laneHasEnded, recordCall } from '../registry/touch.ts';
import type { ClaimedDevice, Lane, LaneRef } from '../registry/types.ts';
import { resolveFolder } from '../registry-cli.ts';
import { explainInspection, inspectService } from '../services/services.ts';
import { aimUp, goesOnOwnRow, openedElsewhere, seenFrom, withoutItsPhone, type Aim } from './aim.ts';
import { comeBack } from './coming-back.ts';
import { laneAt } from './standing.ts';
import {
  changeRowRecord,
  changeUpRecord,
  fileStamp,
  LANE_FILES_KEEP_MS,
  laneDir,
  configOf,
  laneBeside,
  laneUpFor,
  laneUps,
  isEnding,
  isLastUp,
  lastUpFailed,
  hookLog,
  noteComing,
  noteGivenBack,
  ownPlatforms,
  pruneEndedLaneFiles,
  readOnRecord,
  readRowRecord,
  readUpRecord,
  startsSignedOut,
  stillRuns,
  sameStamp,
  upEnded,
  upPlatforms,
  upStarting,
  withoutPhone,
  writeOnRecord,
  type AppStamp,
  type BuildTime,
  type FileStamp,
  type OnRecord,
  type UpFor,
  type UpRecord,
} from './lane-files.ts';
import {
  claimedPort,
  forServer,
  laneConfig,
  laneHas,
  laneNeeds,
  laneServices,
  neededAndLeft,
  refuseSameServer,
  serverEnvironment,
  sharedByName,
  recordedProcess,
  wholeLaneNeeds,
  startClaimedService,
  stopClaimedService,
  type FoundInLane,
  type LaneServices,
} from './lane-services.ts';
import { rememberAnswers } from './answers.ts';
import { changeDataNote, dataGone } from './app-data.ts';
import { clearAppData, gaveBack, hasCompany, isSecond, samePhones, type UpPhone } from './apart.ts';
import { runSetupHook } from './cut-install.ts';
import type { EnvDeps } from './deps.ts';
import { firstLine } from './exec-devices.ts';
import { checkedOf } from './checked.ts';
import type { DoctorReport } from './doctor.ts';
import { serversTurnFile, stopLeftBundlers } from './idle-bundlers.ts';
import { bringUpMark, checkVariables, insideBringUp, type LaneSeat } from './exec-up.ts';
import { forNoOther, withLostAndroid } from './no-phone.ts';
import { attemptId } from './park.ts';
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
import { phoneOf, refuseOtherType, typeOf, withType } from './phone-type.ts';
import { clearDeviceState, clearLeftByApps, type Teardown } from './release.ts';
import { createResources, tearDownEndedResources } from './resources.ts';
import { startSharedForLane, type SharedStarted } from './shared.ts';
import { buildOf } from './shared-build.ts';
import { appUses, describePackages, emulatorPlan, fitEmulator, startNote, startsStock } from './emulator.ts';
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
import { canPutAway, leaveWord, onlyPhone, phoneNotes } from './phone-use.ts';
import { endWatch } from './returned.ts';
import { buildUnderWay, inTurn, noteBuilding, simulatorSettingsTurn, untilFree, type OnWait, type SetupTurn } from './turns.ts';
import { LANE_WAIT_MS, settleWake, takeLane, untilSettled, type LaneEntry, type WakeHandle } from './wake.ts';
import {
  bringBackOthers,
  bringBackRest,
  changedSince,
  notAsItWas,
  startedAnew,
  stillRan,
  type AwaitedPlace,
  type Rest,
} from './waker.ts';
import { upForRow, upNamed } from './up-command.ts';

/** How long `up` queues for a pool device when not told otherwise. */
export const UP_WAIT_MS = 600_000;

export interface UpOptions {
  setup: boolean;
  cacheMode: CacheMode;
  waitMs: number;
  worktree?: string | undefined;
  platform?: ProjectPlatform | undefined;
  /** The phone or browser to bring up, by name: one the lane has, or a new one. Without it, the project's usual one. */
  on?: string | undefined;
  /** The type of phone to make, as `device types` names them; a name keeps its phone's type from then on. */
  deviceType?: string | undefined;
  /**
   * False to bring up the project's data alone (`--no-app`): preflight, setup, the shared services the resources need,
   * and the resources. It claims no device, browser or port, and builds, starts and launches nothing; for a waking lane,
   * it starts the services of everything the lane is up for. A name brings up that app of the config's `apps`.
   */
  app?: boolean | string | undefined;
  /** Run the signin hook on a phone or browser that starts signed out, as a second one for the same app or website does. */
  signin?: boolean | undefined;
  /** The caller is waking a parked lane, and holds it for that: the resources it made stay as they are. */
  waking?: boolean | undefined;
  /**
   * The app stamp an earlier `up` of this same wake wrote, which this one keeps while the lane still holds its device, or
   * `any` for a browser that comes back beside the lane's own phone, whose `up` settles that stamp.
   */
  stampOfWake?: AppStamp | 'any' | undefined;
  /** Called once this has its phone or browser from the registry. */
  placed?: (() => void) | undefined;
  /** Called when this has to wait for its phone or browser, in line or for another call. */
  waits?: (() => void) | undefined;
  /** Set for one of several `up`s of one call: which of them runs the setup hook. Each says its name on every line. */
  among?: SetupTurn | undefined;
  /**
   * Set where another `up` of the same call is for the same app on the same platform, and so for another person: the names
   * of what the lane had before the call, whose data stays.
   */
  pairedBeside?: readonly string[] | undefined;
}

export interface StepTime {
  step: string;
  ms: number;
  detail: string;
}

export type BuildSummary =
  | CachedBuildResult
  /** The build the lane's phone of that name runs, made from the same code. */
  | { source: 'lane'; name: string }
  | { source: 'installed'; reason: 'no-build-hook' }
  | { source: 'build'; reason: 'no-cache-config' };

export interface UpResult {
  /** The lane as the phone or browser this brought up sees it. */
  lane: Lane;
  created: boolean;
  /** The name of the phone or browser this brought up, in a lane that has another one too. */
  on?: string;
  /** Null for a lane with the project's data only. */
  platform: ProjectPlatform | null;
  /** The web app's URL on this lane, when the config has a web app. */
  url: string | null;
  /** Of a phone or browser the signin hook did not run on: that it is signed out or may be, and how to sign it in. */
  signedOut?: string;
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

function projectBlocks(services: readonly ServiceConfig[]): Record<string, { first: number; last: number }> {
  const blocks: Record<string, { first: number; last: number }> = {};
  for (const s of services) if (s.ports) blocks[s.type] = { first: s.ports[0], last: s.ports[1] };
  return blocks;
}

class Run {
  readonly steps: StepTime[] = [];
  /** What each line starts with: the name of the phone or browser at work, in a lane that has another one too. */
  prefix = '';
  private readonly deps: EnvDeps;

  constructor(deps: EnvDeps) {
    this.deps = deps;
  }

  say(line: string): void {
    this.deps.log(`${TOOL} up: ${this.prefix}${line}`);
  }

  async step<T>(name: string, work: () => Promise<T>, describe: (value: T) => string): Promise<T> {
    const started = this.deps.clock.now();
    const value = await work();
    const ms = this.deps.clock.now() - started;
    const detail = describe(value);
    this.steps.push({ step: name, ms, detail });
    this.say(`${name}: ${detail} (${seconds(ms)})`);
    return value;
  }
}

type Target = { platform: 'ios'; sim: SimTools; udid: string } | { platform: 'android'; adb: AdbTools; serial: string };

interface Ctx {
  /** The command the work runs for, which prefixes what it says: `up`, or `device reset-app`. */
  command: string;
  /** What follows it: the name of the phone or browser at work, in a lane that has another one too. */
  prefix: string;
  deps: EnvDeps;
  registry: Registry;
  ref: LaneRef;
  /** The lane as the phone or browser at work sees it. */
  lane: Lane;
  /**
   * The same by the lane's row that holds it, whose id and token its driver, browser session, evidence and record go by:
   * the lane's own, or one beside it.
   */
  row: Lane;
  config: ProjectConfig;
  /** The folder of `row`. */
  dir: string;
  env: NodeJS.ProcessEnv;
  /** The command that brings the phone or browser at work up again. */
  again: () => string;
}

interface DeviceCtx extends Ctx {
  target: Target;
  config: MobileConfig;
  /** Set for a first up, whose config takes the app's bundle id from its build. */
  first?: FirstUp<WorkedOutIos>;
}

/** A phone that `up` brings up, among the lane's others. */
interface PhoneCtx extends DeviceCtx {
  /** The name `--on` takes. */
  name: string;
  /** The lane's other phones for the same app and platform, as they are now. */
  same: () => UpPhone[];
  /** Whether the lane had, or had had, another phone of this platform as it was given this one. */
  company: boolean;
  /** Whether this phone was put away and comes back now. */
  returning: boolean;
}

function say({ deps, command, prefix }: Pick<Ctx, 'deps' | 'command' | 'prefix'>, line: string): void {
  deps.log(`${TOOL} ${command}: ${prefix}${line}`);
}

/** The lane's phones and browsers, as what `up` runs for it may not take another's place for any of them. */
function lanesScreens({ registry, ref }: Pick<Ctx, 'registry' | 'ref'>): readonly LaneScreen[] {
  const own = registry.rowOf(ref);
  const screens = registry.screens(ref.id);
  return own ? withLostAndroid(registry.dir, own, screens) : screens;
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
  say(ctx, `${name}: ${command}   (log: ${log})`);
  ctx.registry.touch(ctx.ref, `${ctx.command}: ${name}`);
  requireHeld(ctx);
  const screens = lanesScreens(ctx);
  const isForOne = ctx.config.platform !== WEB_PLATFORM || screens.filter(isPhone).length < 2;
  const others = forNoOther(screens, isForOne ? ctx.lane : { device: null });
  const stopTouching = keepTouching(
    { dir: ctx.registry.dir, processes: ctx.deps.processes, clock: ctx.deps.clock },
    ctx.ref,
    `${ctx.command}: ${name}`,
    ctx.deps.heartbeatMs,
  );
  try {
    return await runHook(name, command, {
      cwd: ctx.config.dir,
      env: { ...ctx.env, ...others, ...extraEnv },
      log,
      ...(onStart ? { onStart } : {}),
    });
  } finally {
    stopTouching();
  }
}

/** What tells the phone or browser of `platform` on a row from another that takes its place there. */
function heldOn({ device, browser }: Lane, platform: ProjectPlatform): string | number | undefined {
  return platform === WEB_PLATFORM ? browser?.createdAt : device?.id;
}

/**
 * Refuses to go on with a phone or browser the lane held as the work began and has lost since, as after `release --on`:
 * another lane may be using it by now.
 */
function requireHeld(ctx: Ctx): void {
  const { command, registry, ref, row, config, dir, again } = ctx;
  const { platform } = config;
  if (platform === null) return;
  const now = registry.rowOf(row);
  if (now && heldOn(now, platform) === heldOn(row, platform)) return;
  registry.touch(ref, `${command}: device`);
  const web = platform === WEB_PLATFORM;
  const givenBack = now === null || (readUpRecord(dir)?.released ?? []).includes(platform);
  const why = registry.parkOf(row.id) ? ', since it was put away' : givenBack ? ', since it was given back' : '';
  throw new UsageError(
    `${registry.describeRow(row.id)} lost ${web ? 'its browser' : (row.device?.name ?? 'its device')} while ${command} was at work${why}, so nothing more is done on it`,
    `${again()}   (gives the lane a ${web ? 'browser' : 'device'} again)`,
  );
}

/** Why a step failed whose phone or browser the lane had lost by then, while the lane itself stays; null for any other failure. */
function lostUnder(ctx: Ctx | null): unknown {
  if (!ctx?.registry.rowOf(ctx.ref)) return null;
  try {
    requireHeld(ctx);
    return null;
  } catch (error) {
    return error;
  }
}

/** A phone's tools, each call of which first makes sure that the lane still holds that phone. */
function whileHeld<T extends SimTools | AdbTools>(tools: T, check: () => void): T {
  return new Proxy(tools, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      const act = (value as (...args: unknown[]) => unknown).bind(target);
      if (property === 'now' || property === 'sleep') return act;
      return (...args: unknown[]) =>
        Promise.resolve().then(() => {
          check();
          return act(...args);
        });
    },
  });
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
function recordApp(
  ctx: DeviceCtx,
  installed: { file: string; stamp: FileStamp; built?: BuildTime | null } | { notFound: string } | null,
): void {
  const device = ctx.row.device?.id;
  const { bundleId } = ctx.config.app;
  changeRowRecord(ctx.dir, record => {
    const next = { ...record, updatedAt: ctx.deps.clock.now() };
    delete next.app;
    delete next.appStamp;
    delete next.built;
    delete next.appNotFound;
    if (installed && 'notFound' in installed) next.appNotFound = { file: installed.notFound, bundleId };
    else if (installed && device !== undefined) {
      next.app = installed.file;
      next.appStamp = { ...installed.stamp, device, bundleId };
      if (installed.built) next.built = installed.built;
    }
    return next;
  });
}

/** Puts the bundle id of a first up's build in its config and its lane's record. */
function settleBundleId(ctx: DeviceCtx, first: FirstUp<WorkedOutIos>, file: string): void {
  takeBundleId(first, file);
  const config = asMobile(first.config);
  if (!config) throw new Error('a first up for iOS has an app');
  ctx.config = config;
  const { bundleId } = config.app;
  changeRowRecord(ctx.dir, record => ({ ...record, bundleId, updatedAt: ctx.deps.clock.now() }));
}

async function buildApp(ctx: PhoneCtx, mode: CacheMode): Promise<BuildSummary> {
  const { config, target } = ctx;
  const { output } = config.app;
  const install = async (file: string, built: BuildTime | null = null): Promise<void> => {
    if (target.platform === 'ios') {
      const restarted = await restartForServices(target.sim, target.udid, planFor(ctx, readUses(file)), () => {
        requireHeld(ctx);
      });
      if (restarted !== null) {
        ctx.registry.countDevice(target.udid, await measureSimulator(target.sim, target.udid));
        say(ctx, `background services: ${restarted}`);
      }
    }
    const stamp = fileStamp(file);
    if (ctx.first) settleBundleId(ctx, ctx.first, file);
    const { bundleId } = ctx.config.app;
    requireHeld(ctx);
    await installer(target)(file);
    if (stamp === null) recordApp(ctx, null);
    else if (await appOnDevice(target, bundleId)) recordApp(ctx, { file, stamp, built });
    else recordApp(ctx, { notFound: file });
  };
  if (!config.hooks.build) {
    recordApp(ctx, null);
    await requireAppOnDevice(target, config.app.bundleId);
    return { source: 'installed', reason: 'no-build-hook' };
  }
  const expo = isExpoBuild(config.hooks.build);
  const builds = expoBuildsDir(ctx);
  const laneEnv = expo ? { ...ctx.env, ...expoVariables(config, await ctx.deps.toolchain.xcodeVersion()) } : ctx.env;
  const env = config.app.platform === 'android' ? await androidBuildEnvironment(laneEnv, ctx.deps.toolchain) : laneEnv;
  const cacheConfig = config.buildCache;
  const sharing = output !== null && !cacheConfig;
  const lent: { by: string | null } = { by: null };
  const build = async (): Promise<string> => {
    requireHeld(ctx);
    const others = sharing && mode === 'use' ? ctx.same() : [];
    const made = await buildOf(others, { config, worktree: ctx.lane.worktree, env: ctx.deps.env });
    if (made) {
      await install(made.file, made.built);
      lent.by = made.name;
      return made.file;
    }
    const began = ctx.deps.clock.now();
    if (output === null && !expo) recordApp(ctx, null);
    if (expo) say(ctx, expoBuildNote(builds));
    await hook({ ...ctx, env }, 'build');
    const ended = ctx.deps.clock.now();
    const app = expo ? builtApp(builds) : output === null ? null : path.resolve(config.dir, output);
    if (app === null) return installedApp(ctx, config.app.bundleId);
    await install(app, sharing ? { began, ended } : null);
    return app;
  };
  if (!cacheConfig) {
    await build();
    if (expo) {
      recordExpoApp(ctx, null);
      await leaveExpoBuilds(builds, ctx.deps.log);
    }
    return lent.by === null ? { source: 'build', reason: 'no-cache-config' } : { source: 'lane', name: lent.by };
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
  const builtKey = () => key(builtVariable(builds));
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
                say(ctx, `build: ${line}`);
              },
            },
          }
        : {}),
    });
  if (!expo) return run();
  const runExpo = async (): Promise<CachedBuildResult> => {
    const result = await run().catch(async (error: unknown) => {
      if (buildFailed(builds)) await leaveExpoBuilds(builds, ctx.deps.log);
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
    await leaveExpoBuilds(builds, ctx.deps.log);
    say(ctx, "the app's native code changed while it was being built, so up builds it again from what is there now");
    result = await runExpo();
  }
  await leaveExpoBuilds(builds, ctx.deps.log);
  return result;
}

/** The folder a build hook for Expo's iOS app gets as AGENTLANE_LOGS, where the script links the builds of each `up`. */
function expoBuildsDir({ registry, ref }: Ctx): string {
  return laneDir(registry.dir, ref.id);
}

/** Has the lane's record name an app it can keep, the cache's copy or its own, before the build it was installed from goes. */
function recordExpoApp(ctx: DeviceCtx, cached: string | null): void {
  const app = builtApp(expoBuildsDir(ctx));
  if (readRowRecord(ctx.dir)?.app !== app) return;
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
  if (result.source === 'lane') return `the one ${result.name} runs, since nothing it is made from has changed`;
  if (result.reason === 'no-cache-config') return 'built (no build cache configured)';
  const stored = result.stored ? `, stored as ${result.storedKey?.slice(0, 12) ?? ''}` : '';
  const waited = result.waited ? [`waited ${formatAge(result.waited.ms)} for ${result.waited.worktree}'s build first`] : [];
  const notes = [...waited, ...result.problems];
  const problems = notes.length > 0 ? `; ${notes.join('; ')}` : '';
  return `built (cache ${result.reason}${stored})${problems}`;
}

async function ensureService(ctx: LaneServices, service: ServiceConfig): Promise<string> {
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

/**
 * Notes the service that `open` opens the app or website of a phone or browser on. While that is another than before, and
 * after an `open` that didn't get through, nothing says which one it is.
 */
async function openingOn<T>(dir: string, platform: ProjectPlatform, service: string | null, open: () => Promise<T>): Promise<T> {
  const note = (openedOn: UpRecord['openedOn']) => {
    changeRowRecord(dir, record => {
      const others = Object.entries(record.openedOn ?? {}).filter(([other]) => other !== platform);
      return { ...record, openedOn: { ...Object.fromEntries(others), ...openedOn } };
    });
  };
  if (readRowRecord(dir)?.openedOn?.[platform] === service) return open();
  note({});
  const opened = await open();
  note({ [platform]: service });
  return opened;
}

function launch(ctx: DeviceCtx): Promise<string> {
  return openingOn(ctx.dir, ctx.target.platform, ctx.config.app.bundler, () => launchOn(ctx));
}

async function launchOn(ctx: DeviceCtx): Promise<string> {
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
      const dials = dialDefaults(launchArgs);
      changeRowRecord(ctx.dir, record => {
        const keys = [...new Set([...(record.dials ?? []), ...dials.map(d => d.key)])];
        return { ...record, pinned: true, dials: keys, updatedAt: ctx.deps.clock.now() };
      });
      const pin = await pinBundler(sim, { udid, bundleId, port });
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
  if (restored.size > 0) say(ctx, describeRestored(restored, ctx.target.serial, after));
  return restored.size > 0;
}

const DETAILED_FINDINGS = new Set(['Xcode', 'simulator runtime', 'Android SDK', 'emulator image', 'Java 17']);

/** The phone at work, which no step can reach once the lane has lost it. */
function deviceTarget(ctx: Ctx): Target {
  const { deps, config, row } = ctx;
  const claimed = row.device;
  const check = () => {
    requireHeld(ctx);
  };
  if (claimed?.platform !== config.platform) throw new Error(`lane ${row.id} holds no ${config.platform ?? ''} device`);
  if (claimed.platform === 'android') {
    if (claimed.serial === null) throw new Error(`lane ${row.id}'s emulator ${claimed.name} has no adb serial`);
    return { platform: 'android', adb: whileHeld(adbTools(deps, claimed.serial), check), serial: claimed.serial };
  }
  if (!deps.sim) throw new UsageError('this machine has no iOS simulators', 'run up on a Mac with Xcode installed');
  return { platform: 'ios', sim: whileHeld(deps.sim, check), udid: claimed.id };
}

/** What the lane's row `row` holds as its hooks and its launch see it: `lane` with that phone or browser alone. */
function rowOnLane(
  lane: Lane,
  row: Lane,
  config: ProjectConfig,
  { name, state, base }: { name: string | null; state: string; base: NodeJS.ProcessEnv },
): Pick<Ctx, 'lane' | 'row' | 'dir' | 'env'> {
  const own = row.id === lane.id;
  const seen = seenFrom(lane, { own, row });
  const dir = laneDir(state, row.id);
  return {
    lane: seen,
    row: own ? seen : { ...seen, id: row.id, token: row.token },
    dir,
    env: laneEnvironment(base, seen, config, laneDir(state, lane.id), name === null ? {} : { [ON_ENV]: name }, dir),
  };
}

function onLaneDevice<T>(deps: EnvDeps, row: Lane, config: MobileConfig, work: (ctx: DeviceCtx) => Promise<T>): Promise<T> {
  return onLanePhone(deps, row, config, ctx => work({ ...ctx, config }));
}

/** The same for a phone whose app the config may have no more: `config` then says its platform alone. */
async function onLanePhone<T>(
  deps: EnvDeps,
  row: Lane,
  config: ProjectConfig,
  work: (ctx: Ctx & { target: Target }) => Promise<T>,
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
    const beside = readTie(state, row.id);
    const lane = beside ? readLane(state, { id: beside.lane }) : row;
    if (!lane) throw new Error(`lane ${beside?.lane ?? row.id} has ended`);
    const seat = { state, owner: lane.owner, worktree: lane.worktree };
    const told = needsNames(registry.screens(lane.id)) ? bringUpMark(seat, identityOf(deps.processes, process.pid)) : {};
    const base = { ...deps.env, ...told };
    const ctx: Ctx = {
      command: 'device reset-app',
      prefix: beside ? `${beside.name}: ` : '',
      deps,
      registry,
      ref: { id: lane.id, token: lane.token },
      ...rowOnLane(lane, row, config, { name: beside?.name ?? config.platform, state, base }),
      config,
      again: () => upIt(),
    };
    return await work({ ...ctx, target: deviceTarget(ctx) });
  } finally {
    registry.close();
  }
}

/**
 * Launches the app on the phone of a lane's row as `up` launches it, for one `up` brought up, and says how: the lane's own
 * row, or one beside it, which runs the app on the lane's servers. On an emulator, reverse rules an adb transport reset
 * dropped during the launch are put back and the app is launched once more.
 */
export function relaunchApp(deps: EnvDeps, row: Lane, config: MobileConfig): Promise<string> {
  return onLaneDevice(deps, row, config, async ctx => {
    const launched = await launch(ctx);
    const wanted = deviceNetwork(ctx);
    if (!(await keepDeviceNetwork(ctx, wanted, 'launch'))) return launched;
    const again = await launch(ctx);
    await keepDeviceNetwork(ctx, wanted, 'relaunch');
    return `${again}, a second time, so the app loads its bundle over the reverse rules put back after the first`;
  });
}

function viewOfPhone(record: UpRecord | OnRecord): ProjectConfig {
  return loadLaneConfig(configOf(record, 'android'), 'android', 'appName' in record ? record.appName : null);
}

/** The config the Android phone of `record` was brought up with; null when that has no Android app for it any more. */
export function configOfPhone(record: UpRecord | OnRecord): MobileConfig | null {
  const config = asMobile(viewOfPhone(record));
  return config?.platform === 'android' ? config : null;
}

/** The reverse rules an Android phone was launched with; null for an app that an older version launched. */
function rulesOf({ reversed = [], launch, openedOn }: UpRecord | OnRecord, lane: Lane): Map<number, number> | null {
  const bundler = openedOn?.android;
  if (bundler === undefined) return null;
  const pinned = launch === 'bundler-pin' && bundler !== null ? claimedPort(lane, bundler) : undefined;
  return new Map(reversed.map(port => [port, port === REACT_NATIVE_DEVICE_PORT ? (pinned ?? port) : port]));
}

/**
 * Gives an emulator that is back from its snapshot, which `record` says `up` brought up, its way to the lane's servers
 * again, as its app was launched with, so that the app on its screen can go on, also once the config has that app no more.
 * Says whether that app loads its code from a bundler.
 */
export async function reconnectPhone(deps: EnvDeps, row: Lane, record: UpRecord | OnRecord): Promise<boolean> {
  const view = viewOfPhone(record);
  const config = asMobile(view);
  await onLanePhone(deps, row, { ...view, platform: 'android' }, async ({ target, lane }) => {
    const rules = rulesOf(record, lane) ?? (config ? reversePorts(config, lane) : new Map<number, number>());
    if (target.platform === 'android') await ensureReverse(target.adb, rules);
  });
  return (record.openedOn?.android ?? config?.app.bundler ?? null) !== null;
}

/**
 * Runs the project's signin hook on the phone of a lane's row as `up` runs it after the launch, putting back on an emulator
 * the reverse rules an adb transport reset dropped meanwhile; null without a hook.
 */
export function signInApp(deps: EnvDeps, row: Lane, config: MobileConfig): Promise<HookRun | null> {
  return onLaneDevice(deps, row, config, async ctx => {
    const run = await signIn(ctx);
    if (run) await keepDeviceNetwork(ctx, deviceNetwork(ctx), 'signin');
    return run;
  });
}

async function signIn(ctx: DeviceCtx): Promise<HookRun | null> {
  return hook(ctx, 'signin', await driverVariables(ctx.deps, ctx.config, ctx.lane, ctx.dir, null, ctx.row));
}

function deviceOf(lane: Lane): ClaimedDevice {
  if (!lane.device) throw new Error(`lane ${lane.id} holds no device`);
  return lane.device;
}

function planFor(ctx: DeviceCtx, uses?: readonly FeatureUse[]): SlimPlan {
  const { deps, config, row } = ctx;
  return slimPlan({ state: stateDir(deps.env), lane: row.id, config }, deviceOf(row).runtime, uses);
}

/**
 * Says which background services the simulator goes without, having it keep on those the installed app uses. A build `up`
 * installs has them on by then; for an app installed another way, this restarts the simulator when one is off.
 */
async function backgroundServices(ctx: DeviceCtx, { sim, udid }: Extract<Target, { platform: 'ios' }>): Promise<string> {
  const { deps, config, row, registry } = ctx;
  registry.touch(ctx.ref, 'up: background services');
  const { bundleId } = config.app;
  const bundle = await sim.appContainer(udid, bundleId);
  const uses = readUses(bundle);
  if (uses) rememberUses(stateDir(deps.env), row.id, bundleId, uses);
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
    describeServices(plan, off, deviceOf(row).runtimeName),
  ].join('; ');
}

/** Says which preinstalled apps the emulator goes without, having turned on those the installed app uses and the rest off. */
async function preinstalledApps(ctx: DeviceCtx, { adb }: Extract<Target, { platform: 'android' }>): Promise<string> {
  const { deps, config, row, registry } = ctx;
  registry.touch(ctx.ref, 'up: background services');
  const source = { state: stateDir(deps.env), lane: row.id, config };
  const plan = emulatorPlan(source, await appUses(adb, config.app.bundleId), deps.devices.android);
  const { turnedOn, off } = await fitEmulator(adb, plan, () => {
    requireHeld(ctx);
  });
  return [
    ...(turnedOn.length === 0 ? [] : [`turned ${listed(turnedOn)} on`]),
    describePackages(plan, off),
    ...startNote(deps.devices.android),
  ].join('; ');
}

interface Booted {
  ok: true;
  detail: string;
  ms: number;
}

type Booting = Promise<Booted | { ok: false; error: unknown }>;

/** What goes on around the steps on a phone: before them, beside them and once its app is built. */
interface Around {
  approval: { changed: boolean } | null;
  /** Whether the phone booted alongside the setup hook. */
  setup: boolean;
  /** Tells the lane's other `up`s that this one no longer builds. */
  built: () => void;
  servers: () => Promise<void>;
}

async function deviceSteps(
  ctx: PhoneCtx,
  run: Run,
  options: UpOptions,
  booting: Booting,
  { approval, setup, built, servers }: Around,
): Promise<{ build: BuildSummary; signedOut: string | null }> {
  const { deps, target, registry, dir, first, row } = ctx;
  const udid = target.platform === 'ios' ? target.udid : target.serial;
  const booted = await booting;
  if (!booted.ok) throw booted.error;
  run.steps.push({ step: 'boot', ms: booted.ms, detail: booted.detail });
  run.say(
    `boot: ${row.device?.name ?? udid} ${booted.detail}${approval?.changed ? `, ${ctx.config.app.scheme ?? ''}:// approved before boot` : ''} (${seconds(booted.ms)}${setup ? ', alongside setup' : ''})`,
  );

  const record = readRowRecord(dir);
  const second = startsSignedOut(record, target.platform);
  const signs = ctx.config.hooks.signin !== undefined && (!second || record?.hookSignsIn === true);
  const returning = ctx.returning || record?.app !== undefined;
  const emptied = await ownAppData(ctx, run, { second, returning });
  await clearOtherApps(ctx, run);
  const build = await run.step(
    'build',
    () => buildTurn(ctx, run)(() => buildApp(ctx, options.cacheMode)).finally(built),
    describeBuild,
  );
  const { config } = ctx;
  if (target.platform === 'ios' && build.source !== 'installed') {
    const container = await target.sim.appContainer(udid, config.app.bundleId);
    const sha256 = container === undefined ? undefined : readIosBundle(container).sha256;
    if (sha256 !== undefined) {
      const installed = { variant: config.app.variant, sha256 };
      changeRowRecord(dir, record => ({ ...record, installed, updatedAt: deps.clock.now() }));
    }
  }

  await run.step(
    'background services',
    () => (target.platform === 'ios' ? backgroundServices(ctx, target) : preinstalledApps(ctx, target)),
    detail => detail,
  );

  if (!first) sayUnfinished(ctx);
  await servers();
  if (first) {
    await run.step(
      'JavaScript',
      () => bundleCode(first, bundlerPort(config, ctx.lane) ?? 0),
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
        changeRowRecord(dir, record => ({ ...record, reversed: [...wanted.keys()], updatedAt: deps.clock.now() }));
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
        ? applyHygiene(target.sim, udid, { ...config.hygiene, settingsTurn: simulatorSettingsTurn(deps) })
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

  if (signs) {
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
        requireHeld(ctx);
        try {
          await deps.startDriver(row, stateDir(deps.env), (await deps.toolchain.findJava17(deps.env))?.home);
          return 'started; the first look is warm';
        } catch (error) {
          return `not started (${(error instanceof Error ? error.message : String(error)).split('\n')[0] ?? ''}); the first look starts it`;
        }
      },
      detail => detail,
    );
    if (signs) await keepDeviceNetwork(ctx, wanted, 'the driver started');
    else await relaunchIfDropped('the driver started');
  }
  return { build, signedOut: describeSignIn(ctx, { second, signs, waking: options.waking === true, emptied }) };
}

/** Clears off the phone what other apps were launched with there before, while nobody can give the phone back. */
async function clearOtherApps({ registry, ref, name, dir, row, target, ...ctx }: PhoneCtx, run: Run): Promise<void> {
  const udid = row.device?.id;
  if (udid === undefined || (readRowRecord(dir)?.leftByApps ?? []).length === 0) return;
  const cleared: Teardown = { lane: ref.id, notes: [], problems: [] };
  const held = () => {
    requireHeld({ registry, ref, dir, row, ...ctx });
    return true;
  };
  const { sim, adb } = target.platform === 'ios' ? { sim: target.sim, adb: null } : { sim: null, adb: target.adb };
  await registry.inTurn(ref.id, name, () => clearLeftByApps({ dir, udid, sim, adb, held }, cleared));
  held();
  for (const line of [...cleared.notes, ...cleared.problems]) run.say(line);
}

interface PhoneBack {
  /** Whether it is for another user than the signin hook's. */
  second: boolean;
  /** Whether the signin hook ran on it. */
  signs: boolean;
  waking: boolean;
  /** Whether this `up` took data off it that wasn't its own, so that nobody is signed in there. */
  emptied: boolean;
}

/** What the caller hears of a phone that lost its data, or that the signin hook left out; null when it is as it was. */
function describeSignIn(
  { name, config, dir, registry, row }: PhoneCtx,
  { second, signs, waking, emptied }: PhoneBack,
): string | null {
  const hook = config.hooks.signin !== undefined;
  const { cleared, say: untold } = readRowRecord(dir)?.appData ?? {};
  if (waking && !emptied && untold !== undefined) return untold;
  const lost = cleared === 'lost' || untold !== undefined;
  const gone = dataGone(name);
  if (signs || !second) return lost ? `${gone}${signs ? '; the signin hook has signed it in again' : ''}` : null;
  if (!lost && cleared === undefined && (waking || !hook)) return null;
  const how = `${upForRow(registry.dir, row, 'phone')} --signin`;
  const empty = hook
    ? `${name} ${emptied ? 'is' : 'started'} signed out, since the signin hook runs by itself only for an app's first phone on each platform, so that no two get its user`
    : `${name} ${emptied ? 'starts' : 'started'} with no data in its app, as a phone nobody has used`;
  const kept = `${name} kept the data its app had, and the signin hook did not run there`;
  const state = lost ? gone : cleared === undefined ? kept : empty;
  if (!hook) return state;
  const unless = lost || cleared !== undefined ? 'unless somebody has signed in there since, ' : 'to ';
  const signIn = emptied ? 'sign in there through the app, or ' : unless;
  return `${state}\n${signIn}run the hook for it, which sees ${ON_ENV}=${name}: ${how}`;
}

/**
 * Has the app on a phone start with no data but its own. What is on a pool device may be another lane's, or that of another
 * of the lane's people, signed in as somebody. A lane's only phone, as long as it has had no other, is cleared only on a
 * device the pool has just given it: the one it has held all along may have been signed in under an earlier agentlane, which
 * kept no note of that. While the data is cleared the phone can't be given back, and it is left alone once the lane has lost it all the same.
 * That it was cleared stays noted until an `up` ends ready; `returning` says whether the phone had an app of its own before.
 * Returns whether it cleared any.
 */
async function ownAppData(
  ctx: PhoneCtx,
  run: Run,
  { second, returning }: { second: boolean; returning: boolean },
): Promise<boolean> {
  const { config, dir, registry, row, target, name, ref } = ctx;
  const { bundleId } = config.app;
  const data = registry.dataOn(row.id);
  if (data.of === 'every' || (data.of === 'these' && data.apps.includes(bundleId))) return false;
  const clears = second || ctx.company || readRowRecord(dir)?.appData?.owed === true;
  if (clears) {
    const held = () => {
      requireHeld(ctx);
    };
    const clearing = { scratch: dir, keepApp: !config.hooks.build, keychain: data.of === "another's", held };
    await run.step(
      'app data',
      () =>
        registry.inTurn(ref.id, name, () => {
          held();
          recordApp(ctx, null);
          changeDataNote(dir, note => {
            const lost = data.of === 'these' ? false : returning;
            return { cleared: lost || note?.cleared === 'lost' || note?.say !== undefined ? 'lost' : 'new' };
          });
          return clearAppData(target, bundleId, clearing);
        }),
      found => `${bundleId} starts with none on ${deviceOf(row).name}${found ? ', which had some from an earlier use' : ''}`,
    );
  }
  registry.takeData(row, clears ? bundleId : null);
  return clears;
}

function missingEnvNotes({ config, lane }: Ctx): string[] {
  if (config.setup === null) return [];
  const dirs = [config.dir, ...config.services.map(s => s.cwd), lane.worktree].map(dir => path.relative(lane.worktree, dir));
  return envNotes(missingEnvFiles(lane.worktree, dirs, otherWorktrees(lane.worktree)));
}

/** Says what a project that isn't set up yet may trip over, before its app starts. */
function sayUnfinished(ctx: Ctx): void {
  for (const note of missingEnvNotes(ctx)) say(ctx, note);
}

/** Notes on the lane that its config is a file now. */
function noteWritten(ctx: Ctx): void {
  if (readUpRecord(ctx.dir) === null) return;
  changeRowRecord(ctx.dir, record => {
    const next = { ...record, updatedAt: ctx.deps.clock.now() };
    if ('unwritten' in next) delete next.unwritten;
    return next;
  });
}

/** A first up's one service: started as `up` worked it out, and its config written once it answers. */
async function firstServiceStep(ctx: Ctx, servers: Whole, run: Run, first: FirstUp<WorkedOut>): Promise<void> {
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
        ensure: (declared, system) => ensureService({ ...servers, deps: { ...ctx.deps, system } }, declared),
      }),
    detail => detail,
  );
  ctx.config = first.config;
  noteWritten(ctx);
}

/**
 * Ends what a first up that failed left in `lane`: its server, and the lane unless another up runs in it, another call has
 * added a phone or browser to it, or `own` is false.
 */
async function dropFirstUp(ctx: Ctx, first: FirstUp, lane: Lane, owner: Owner, own: boolean): Promise<void> {
  const { registry, deps, ref } = ctx;
  const tell = (line: string) => {
    say(ctx, line);
  };
  tell(`wrote no ${CONFIG_FILE}, because the app didn't start with what up worked out`);
  const by = readUpRecord(ctx.dir)?.unready?.find(u => u.platform === first.plan.platform)?.by;
  const another = by !== undefined && by.pid !== process.pid && stillRuns(deps.system, by);
  const added = registry.screens(ref.id).flatMap(s => (s.row.id === ctx.row.id ? [] : [s.name]));
  const release = own && !another && added.length === 0;
  for (const recorded of lane.processes) {
    if (!release && recorded.pid !== first.leader) continue;
    try {
      await stopClaimedService(ctx, recorded);
    } catch (error) {
      if (laneHasEnded(error)) break;
      tell(`kept lane ${ref.id}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
  }
  if (release) {
    const cleared: Teardown = { lane: ref.id, notes: [], problems: [] };
    await stopExpoBuild(expoBuildsDir(ctx), cleared);
    await clearDeviceState(deps, registry.dir, lane, readUpRecord(ctx.dir), cleared);
    for (const line of cleared.problems) tell(line);
  }
  if (readLane(registry.dir, ref) === null) {
    tell(`lane ${ref.id} has ended meanwhile`);
    return;
  }
  if (release) registry.release(ref, owner);
  const kept = another
    ? `another up (pid ${String(by.pid)}) runs in it`
    : own
      ? `another call added ${listed(added)} to it`
      : 'this folder had it before this run';
  tell(release ? `released lane ${ref.id}, which this run made` : `kept lane ${ref.id}: ${kept}`);
}

/** How often an up whose step failed looks whether a release has ended its lane yet. */
const ENDING_POLL_MS = 100;

/** The lane as a step that failed finds it, once a release that has begun to end it is through; null when it has ended. */
async function laneAfterFailure({ registry, deps, ref }: Ctx): Promise<Lane | null> {
  while (readLane(registry.dir, ref) !== null && isEnding(laneDir(registry.dir, ref.id), deps.system))
    await deps.clock.sleep(ENDING_POLL_MS);
  return readLane(registry.dir, ref);
}

/** Ends what a first up left whose lane ended under it, as by a release, and returns the refusal that says who ended it. */
async function leaveEndedLane(ctx: Ctx): Promise<Refusal | null> {
  const { registry, ref } = ctx;
  say(ctx, `wrote no ${CONFIG_FILE}, because lane ${ref.id} ended while up was starting the app in it`);
  const cleared: Teardown = { lane: ref.id, notes: [], problems: [] };
  await stopExpoBuild(expoBuildsDir(ctx), cleared);
  for (const line of cleared.problems) say(ctx, line);
  try {
    registry.touch(ref, 'up');
  } catch (error) {
    if (error instanceof Refusal && laneHasEnded(error))
      return new Refusal(error.code, error.summary, error.holders, [`${upAgain()}   (starts the app in a new lane)`]);
  }
  return null;
}

interface BrowserWish {
  driverChanged: boolean;
  name: string;
  /** Whether `up` was asked to run the signin hook on it. */
  asked: boolean;
  justAdded: boolean;
}

const TRACE_NOTE = "; the driver's actions are traced from here, and the trace is kept when a command under exec fails";

/** Opens the web app in the browser at work and signs it in; returns what an agent has to hear of one left signed out. */
async function browserSteps(
  ctx: Ctx,
  run: Run,
  tools: BrowserTools,
  { driverChanged, name, asked, justAdded }: BrowserWish,
): Promise<string | null> {
  const { row, deps } = ctx;
  if (!hasBrowser(row)) throw new Error(`lane ${row.id} holds no browser`);
  const browserCtx: BrowserContext = {
    tools,
    stateDir: stateDir(deps.env),
    lane: row,
    config: ctx.config,
    url: webUrl(ctx.config, row),
    env: deps.env,
    laneEnv: ctx.env,
    cwd: ctx.config.dir,
    log: line => {
      say(ctx, `browser: ${line}`);
    },
  };
  const hasHook = ctx.config.hooks.signin !== undefined;
  const opened = await run.step(
    'browser',
    async () => {
      ctx.registry.touch(ctx.ref, 'up: browser');
      requireHeld(ctx);
      const { browser, left } = await readyBrowser(browserCtx, deps.clock, driverChanged);
      const forAnother = startsSignedOut(readRowRecord(ctx.dir), WEB_PLATFORM);
      const plan = await planSignIn(browser, { hook: hasHook, asked, forAnother });
      const service = ctx.config.web?.service ?? null;
      const done = await openingOn(ctx.dir, WEB_PLATFORM, service, () => openWebApp(browserCtx, browser, plan.how));
      if (forAnother) startSignedOut(browser);
      const traced = plan.how !== 'hook' && (await startFailureTrace(browser));
      const detail = `${[done.detail, ...(left === null ? [] : [left])].join('; ')}${traced ? TRACE_NOTE : ''}`;
      return { browser, how: plan.how, maybeSignedOut: plan.maybeSignedOut || done.lostSignIn, detail };
    },
    o => o.detail,
  );
  if (opened.how !== 'hook') {
    if (!opened.maybeSignedOut) return null;
    const up = upForRow(browserCtx.stateDir, row, 'browser');
    return signedOutNote({ name, cli: SHIM[row.browser.driver], up, hook: hasHook, justAdded });
  }
  await run.step(
    'signin',
    async () => {
      fs.rmSync(opened.browser.setting.paths.storageState, { force: true });
      await hook(ctx, 'signin', opened.browser.vars);
      requireHeld(ctx);
      const login = await signInBrowser(browserCtx, opened.browser);
      const traced = await startFailureTrace(opened.browser);
      return `the browser starts with the saved login, ${describeSavedLogin(login)}${traced ? TRACE_NOTE : ''}`;
    },
    detail => detail,
  );
  return null;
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
  { deps, registry, ref, config }: Whole,
  run: Run,
  needed: readonly SharedServiceConfig[],
  checkVars: Readonly<Record<string, string>>,
): Promise<void> {
  const bringUp = () => {
    if (needed.length > 0) registry.touch(ref, 'up: shared');
    const log = (line: string) => {
      run.say(`shared: ${line}`);
    };
    const env = hookEnvironment(deps.env, {}, [...resourceVariables(config), BRINGING_UP_ENV]);
    return startSharedForLane({ env, clock: deps.clock, log, readyEnv: checkVars }, registry, ref, needed);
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

/**
 * Ends a lane the `up`s of one call made and left with nothing, as when each was refused before its build, and says which;
 * null when the lane stays.
 */
export function releaseLeft(registry: Registry, owner: Owner, worktree: string): string | null {
  const lane = registry.find(owner, worktree);
  if (!lane || lane.resources.length > 0 || lane.processes.length > 0) return null;
  return releaseUnshared(registry, lane, owner) ? lane.id : null;
}

/** Ends a lane this run made, unless another call has put a phone or browser in it since, one that isn't `mine`, or data. */
function releaseUnshared(registry: Registry, ref: LaneRef, owner: Owner, mine: LaneScreen | null = null): boolean {
  if (registry.hasMore(ref, s => s.name === mine?.name)) return false;
  registry.release(ref, owner);
  return true;
}

/** What an `up` has from the registry: the lane, and the row of it that holds the phone or browser it is for. */
interface Placed {
  lane: Lane;
  /** The lane's own row, which is `lane`, or one beside it. */
  row: Lane;
  /** Whether this run made the lane. */
  created: boolean;
  /** Whether the lane had no phone or browser by that name before; false on its own row. */
  added: LaneScreen | null;
  notes: string[];
  replacedDriver: BrowserDriverName | null;
  /** Whether the pool made the phone's device for it. */
  madeDevice: boolean;
}

/** What a claim got; `typed` to say the phone's device type too, where the lane has more than one or one was named. */
function describeClaim({ lane, row, created, added }: Placed, typed: boolean): string {
  const seen = seenFrom(lane, { own: row.id === lane.id, row });
  const held = [
    ...(seen.device ? [`${seen.device.name} (${typed ? `${seen.device.deviceTypeName}, ` : ''}${seen.device.id})`] : []),
    ...(seen.browser ? [`a ${seen.browser.driver} browser`] : []),
    ...seen.ports.map(p => `${p.service} ${String(p.port)}`),
  ];
  const what = held.length === 0 ? 'no device, browser or port' : [...(seen.device ? [] : ['no device']), ...held].join(', ');
  return `${created ? 'claimed lane' : added ? 'added to lane' : 'reusing lane'} ${lane.id}: ${what}`;
}

/** What an `up` asks the registry for. */
interface Wanted {
  owner: Owner;
  worktree: string;
  projectRoot: string;
  waitMs: number;
  /** The services everything the lane is up for needs, what this `up` adds included. */
  services: readonly ServiceConfig[];
  /** Null for the project's data alone. */
  aim: Aim | null;
  /** Called once the phone is this lane's, before it boots. */
  placed: (row: Lane) => void;
  /** The device type `--device-type` names; null without one. */
  type: DeviceSpec | null;
  /** Whether it is one of several in one call, which work in the lane this one may make. */
  among: boolean;
  /** Whether the phone takes off its device what isn't its own, as where the lane has, or has had, another of the platform. */
  clears: boolean;
}

/**
 * Gets the lane, which this makes when its owner has none here, and in it the phone or browser `aim` names. On the lane's
 * own row that is one claim. A phone or browser beside it, or one put away by itself, is added first, so that a refusal
 * changes nothing; a lane made for it here goes again with the refusal, and `made` tells of it meanwhile, for a cancel.
 */
async function place(
  registry: Registry,
  { owner, worktree, projectRoot, waitMs, services, aim, type, among, clears, placed }: Wanted,
  held: Held | null,
  made: (lane: LaneRef | null) => void,
): Promise<Placed> {
  const mobile = aim && asMobile(aim.config);
  const web = aim?.config.platform === WEB_PLATFORM ? aim.config.web : null;
  const there = held?.screens.find(s => s.name === aim?.name);
  if (aim && type) refuseOtherType(aim.name, phoneOf(there), type);
  const device = mobile && {
    platform: mobile.platform,
    prefer: clears ? phoneOf(there)?.name : undefined,
    clears,
    settlesData: true,
    deviceType: mobile.app.device.type,
    runtime: mobile.app.device.runtime,
    strict: mobile.app.device.strict,
    prepare: (row: Lane) => {
      placed(row);
      return Promise.resolve([]);
    },
    stock: (row: Lane) => startsStock({ state: registry.dir, lane: row.id, config: mobile }),
  };
  const browser = web && { driver: web.browser.driver };
  const request = {
    owner,
    worktree,
    projectRoot,
    services: services.map(s => ({ name: s.name, type: s.type })),
    device: null,
    browser: null,
    waitMs,
    action: 'up',
  };
  let known: { lane: Lane; created: boolean; notes: string[] } | null = held && { lane: held.lane, created: false, notes: [] };
  if (aim === null || (goesOnOwnRow(aim, held?.screens ?? []) && !aim.screen?.park?.phone)) {
    const outcome = await registry.claim({ ...request, device, browser });
    const { lane } = outcome;
    if (!device || lane.device?.platform === device.platform) return { ...outcome, row: lane, added: null };
    known = outcome;
  }
  known ??= await registry.claim(request);
  const { created, notes } = known;
  const ref = { id: known.lane.id, token: known.lane.token };
  if (created) made(ref);
  try {
    const { name, config } = aim;
    const asked = { name, app: config.appName, waitMs, action: 'up' };
    if (!device && !browser) throw new Error(`${name} is neither a phone nor a browser`);
    const added = await registry.addScreen(
      ref,
      device ? { ...asked, device } : { ...asked, browser: browser ?? { driver: 'playwright' } },
    );
    const { screen } = added;
    let { lane } = added;
    if (services.some(s => claimedPort(lane, s.name) === undefined)) {
      try {
        lane = (await registry.claim(request)).lane;
      } catch (error) {
        if (added.created) {
          await registry.inTurn(ref.id, name, () => Promise.resolve(registry.releaseScreen(ref, screen, owner, null)));
        }
        throw error;
      }
    }
    const row = screen.own ? lane : screen.row;
    const told = [...notes, ...added.notes];
    const { replacedDriver, madeDevice } = added;
    return { lane, row, created, added: added.created ? screen : null, notes: told, replacedDriver, madeDevice };
  } catch (error) {
    if (created && !among) releaseUnshared(registry, ref, owner);
    throw error;
  } finally {
    made(null);
  }
}

/**
 * Whether the record's stamp still names the build on the lane's device: an earlier up of this same wake wrote it for
 * the device the lane holds, or the lane held that device from before this run's claim to after it, so no other lane
 * could install on it meanwhile.
 */
function keepsStamp(
  stamp: AppStamp,
  before: Lane | null,
  woken: boolean,
  lane: Lane,
  ofWake: AppStamp | 'any' | undefined,
): boolean {
  if (lane.device?.id !== stamp.device) return false;
  if (ofWake === 'any' || (ofWake !== undefined && sameStamp(stamp, ofWake))) return true;
  return !woken && before?.id === lane.id && before.device?.id === stamp.device;
}

function refuseAppLane(lane: Lane, record: UpRecord | null): void {
  const platforms = laneUpFor(record).map(up => up.name);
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
    `run the command under ${CLI} exec in this lane, which gives it the resources' values (${CLI} up creates any it lacks)`,
  );
}

/** How far an `up` got, for noting how it ended: the process running it, the platform it brings up, and its row's folder. */
interface Attempt {
  me: ProcessIdentity | undefined;
  platform: ProjectPlatform | null;
  /** The folder of the lane's row this up is for; until the claim, of the one the lane had for it as the up began; null with none. */
  dir: string | null;
  /** Tells this up from any other, also of the same process. */
  run: string;
  /** Ends the record that this process is bringing a lane up; null before there is one. */
  endStart: (() => void) | null;
  /** The seat whose lane this up is for, and the name of the phone or browser it brings up there. */
  aimed: { seat: LaneSeat; name: string } | null;
  /** Whether this up is on record as the one at work on its phone or browser. */
  noted: boolean;
  /** How far this up is with its place, for the rest of a parked lane, which comes back once it has it. */
  place: Place;
  /** The rest of a lane this up found parked, on its way back; null for a lane that was awake. */
  others: ReturnType<typeof bringBackOthers> | null;
}

/** The place an `up` asks for its phone or browser, which the rest of its lane comes after. */
interface Place extends AwaitedPlace {
  waits: () => void;
  placed: () => void;
  /** The `up` has ended, without a place if it had none by then. */
  over: () => void;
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

/** The caller's lane, with every phone and browser it has. */
interface Held {
  lane: Lane;
  screens: LaneScreen[];
  /** The phone of its own that it came back without, which an `up` for its name gives it as one it never had. */
  lost: LaneScreen | null;
  /** Both: every phone and browser that a name can mean. */
  all: LaneScreen[];
}

function heldNow(registry: Registry, lane: Lane): Held {
  const screens = registry.screens(lane.id);
  const lost = screens.find(s => s.state === 'lost') ?? null;
  return { lane, screens: screens.filter(s => s !== lost), lost, all: screens };
}

/**
 * The lane `owner` holds in `worktree`, for a call on it, which is recorded before its phones are read, so that none of
 * them is put away while it runs; null with none. A wake has done both.
 */
function heldLane(deps: EnvDeps, { state, owner, worktree }: LaneSeat, waking: boolean): Held | null {
  if (!fs.existsSync(databasePath(state))) return null;
  const registry = Registry.open({ dir: state, processes: deps.processes, ports: deps.ports, devices: {}, clock: deps.clock });
  try {
    const lane = waking ? registry.find(owner, worktree) : registry.takeBack(owner, worktree);
    if (!lane) return null;
    if (!waking) recordCall(state, lane, deps.clock.now());
    return heldNow(registry, lane);
  } finally {
    registry.close();
  }
}

/** The phone or browser an `up` failed on in a lane that has others, which stay as they were. */
export interface FailedBeside {
  name: string;
  /** Whether the lane still has it. */
  there: boolean;
}

const besideOthers = new WeakMap<Error, FailedBeside>();

/** What the `up` that ended with `error` was for, where the lane has other phones and browsers; null elsewhere. */
export function failedBeside(error: unknown): FailedBeside | null {
  return error instanceof Error ? (besideOthers.get(error) ?? null) : null;
}

/** Notes that `error` is about the phone or browser `name` of a lane that has others. */
export function failedOn(error: Error, name: string): void {
  besideOthers.set(error, { name, there: true });
}

/** Notes on the error an `up` ended with whether the lane has more now than the phone or browser it was for. */
function noteOthers(error: unknown, { aimed }: Attempt): void {
  if (!aimed || !(error instanceof Error) || besideOthers.has(error)) return;
  const { seat, name } = aimed;
  let screens: LaneScreen[];
  try {
    const lane = readLaneId(seat.state, seat.owner, seat.worktree);
    screens = lane === null ? [] : readScreens(seat.state, lane);
  } catch {
    return;
  }
  const mine = screens.find(s => s.name === name);
  const others = screens.filter(s => s !== mine);
  if (others.length > 0 && (!mine?.own || others.some(s => !s.own))) besideOthers.set(error, { name, there: mine !== undefined });
}

export function up(deps: EnvDeps, options: UpOptions): Promise<UpResult> {
  return partOfCall(() => bringUp(deps, options));
}

async function bringUp(deps: EnvDeps, options: UpOptions): Promise<UpResult> {
  const attempt: Attempt = {
    me: identityOf(deps.processes, process.pid),
    platform: options.app === false ? null : (options.platform ?? null),
    dir: null,
    run: attemptId(),
    endStart: null,
    aimed: null,
    noted: false,
    place: placeInLine(options),
    others: null,
  };
  let result: UpResult;
  try {
    result = await attemptUp(deps, options, attempt);
  } catch (error) {
    noteFailed(deps, attempt);
    noteOthers(error, attempt);
    if (options.waking !== true) sayGone(deps, attempt);
    throw error;
  } finally {
    attempt.endStart?.();
    attempt.place.over();
    options.among?.over();
  }
  if (attempt.dir !== null && attempt.platform !== null) {
    upEnded(attempt.dir, attempt.platform, attempt.me, result.doctor.ok, deps.clock.now());
    if (attempt.platform !== WEB_PLATFORM && (options.waking || result.doctor.ok)) {
      const { signedOut } = result;
      changeDataNote(attempt.dir, () => (options.waking && signedOut !== undefined ? { say: signedOut } : null));
      if (signedOut !== undefined) leaveWord(stateDir(deps.env), path.basename(attempt.dir), attempt.run, [signedOut]);
    }
  }
  await attempt.others?.ended;
  deps.passBy?.();
  return result;
}

/** The place an `up` asks for, for the rest of its lane, which hears of it as those do that the `up` itself tells. */
function placeInLine({ placed, waits }: Pick<UpOptions, 'placed' | 'waits'>): Place {
  const waiting = Promise.withResolvers<undefined>();
  const end = Promise.withResolvers<boolean>();
  return {
    waits: () => {
      waits?.();
      waiting.resolve(undefined);
    },
    placed: () => {
      placed?.();
      end.resolve(true);
    },
    over: () => {
      end.resolve(false);
    },
    waiting: waiting.promise,
    end: end.promise,
  };
}

/**
 * Notes on the caller's lane that this up for its platform failed, so `exec --platform` brings it up again, also when
 * it failed before its claim. Leaves the lane's record as it is when it can't be read or written.
 */
function noteFailed(deps: EnvDeps, { platform, dir, me, noted }: Attempt): void {
  if (platform === null || dir === null) return;
  try {
    upEnded(dir, platform, me, false, deps.clock.now(), noted ? 'failed' : 'refused');
  } catch {
    return;
  }
}

/** Says of a phone whose `up` failed that its app's data is gone. */
function sayGone(deps: EnvDeps, { platform, dir, aimed }: Attempt): void {
  if (platform === null || platform === WEB_PLATFORM || dir === null || !aimed) return;
  if (readRowRecord(dir)?.appData?.cleared === 'lost') deps.log(`${TOOL} up: ${dataGone(aimed.name)}`);
}

/** What the lane as a whole runs, as the registry has it now: its servers and its data, for all its phones and browsers. */
interface Whole extends LaneServices {
  deps: EnvDeps;
  lane: Lane;
  config: ProjectConfig;
}

type Turn = <T>(work: () => Promise<T>) => Promise<T>;

/** What another process is `doing` in `folder` that this `up` waits for; `waits` says it to who watches this one. */
interface Awaited {
  folder: string;
  who: string;
  doing: string;
  waits: string;
}

/** Says once what an `up` waits for, and at last gives up. */
function patience({ clock }: EnvDeps, run: Run, { folder, who, doing, waits }: Awaited): OnWait {
  let told = false;
  return (pid, waited) => {
    const other = `${who} (pid ${String(pid ?? 'unknown')})`;
    if (waited >= LANE_WAIT_MS) {
      throw new Refusal(
        'lane-busy',
        `${other} has been ${doing} for ${formatAge(waited)}`,
        [{ who: other, folder, since: formatTime(clock.now() - waited) }],
        [`${upAgain()}   (once it has ended)`, `kill ${String(pid ?? '<pid>')}   (only if that process is hung)`],
      );
    }
    if (told) return;
    told = true;
    run.say(`waiting for ${other}, which is ${waits}`);
  };
}

/** Has one `up` at a time do what `awaited` says, under `file`: a call that waits says so, once, and at last gives up. */
function upTurn(
  deps: EnvDeps,
  me: ProcessIdentity | undefined,
  run: Run,
  { file, ...awaited }: Awaited & { file: string },
): Turn {
  const { processes, system, clock } = deps;
  const onWait = patience(deps, run, awaited);
  return work => inTurn({ processes, system, clock, me }, file, work, onWait);
}

/**
 * One `up` at a time works on what is the lane's: its setup, shared services, resources and services. One that such a
 * step of the lane's own `up` runs goes ahead, since that `up` waits for it.
 */
function lanesTurn(deps: EnvDeps, me: ProcessIdentity | undefined, seat: LaneSeat, lane: Lane, run: Run): Turn {
  if (insideBringUp(deps, seat)) return work => work();
  return upTurn(deps, me, run, {
    file: serversTurnFile(seat.state, lane.id),
    folder: lane.worktree,
    who: 'another up of this lane',
    doing: `starting lane ${lane.id}'s servers and data`,
    waits: 'starting its servers and data; they are started once',
  });
}

/**
 * Whose servers `startServersFor` starts: those of the phone or browser called `name`, or those of the lane as it comes back,
 * by the `config` of one it still has.
 */
type Served = { name: string } | { config: string };

/** Does the `work` for a server that only an app the lane gave back is for: the lane goes on without it when that fails. */
async function goOnWithout(run: Run, { name }: { name: string }, work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch (error) {
    run.say(
      `${name} did not start, and this lane goes on without it, since only an app it gave back is for it: ${firstLine(error)}`,
    );
  }
}

/**
 * Starts the servers that the phone or browser called `name`, on row `row`, needs and that don't run, as its `up` would, for
 * one that comes back without an `up`: a lane that comes back without it leaves down those that only it needs. Of one whose
 * app has left the config, it starts those that belong to no app and the one its app was opened on. For the lane whose own row
 * that is, as a wake has it back, it starts what the lane ran as it was parked, but for what one phone alone needs that isn't
 * there yet, which is for that phone's `up`, and goes on without what only an app it gave back is for. Returns the names of those the lane has no port
 * for yet, which only an `up` claims.
 */
export async function startServersFor(deps: EnvDeps, row: Lane, whose: Served): Promise<string[]> {
  const state = stateDir(deps.env);
  const beside = readTie(state, row.id);
  const lane = beside ? readLane(state, { id: beside.lane }) : row;
  if (!lane) throw new Error(`lane ${beside?.lane ?? row.id} has ended`);
  const seat = { state, owner: lane.owner, worktree: lane.worktree };
  const dir = laneDir(state, lane.id);
  const { processes, ports, devices, clock } = deps;
  const me = identityOf(processes, process.pid);
  const run = new Run(deps);
  const registry = Registry.open({ dir: state, processes, ports, devices, clock });
  const isLanes = 'config' in whose;
  const lacking = () => {
    const known = registry.rowOf(lane) ?? registry.touch(lane, 'bring back');
    const screens = registry.screens(lane.id);
    const record = readUpRecord(dir);
    const ups = laneUps(state, record, screens, deps.system);
    const mine = isLanes ? null : ups.find(up => up.name === whose.name);
    const file = isLanes ? whose.config : mine?.config;
    if (isLanes && !fs.existsSync(whose.config)) throw new Error(`${whose.config} is gone`);
    if (file === undefined || !fs.existsSync(file)) return null;
    const project = loadProjectConfig(file);
    const has = laneHas(known, registry.needsOf(lane.id), registry.parkOf(lane.id), mine?.name);
    const { shared, services: its } = mine
      ? { shared: laneNeeds(project, ups, has).shared, services: laneServices(project, [mine], has) }
      : wholeLaneNeeds(project, { ups, screens, has });
    const opened = project.allServices.filter(service => service.name === mine?.opened && !its.includes(service));
    const services = [...its, ...opened].filter(service => {
      const recorded = recordedProcess(known, service.name);
      return recorded === null || !stillRuns(deps.system, recorded);
    });
    const sharedToo = shared.some(service => isLanes || !has.shared.includes(service.name));
    const isUnclaimed = (service: ServiceConfig) => claimedPort(known, service.name) === undefined;
    const left = isLanes ? neededAndLeft(project, ups, has).left : { services: [], shared: [] };
    return { known, screens, ups, mine, project, shared, sharedToo, services, unclaimed: services.filter(isUnclaimed), left };
  };
  try {
    const found = lacking();
    if (!found || (found.services.length === 0 && !found.sharedToo)) return [];
    if (found.unclaimed.length > 0) return found.unclaimed.map(service => service.name);
    const inTurnOfLane = lanesTurn(deps, me, seat, lane, run);
    await inTurnOfLane(async () => {
      const now = lacking() ?? found;
      const { known, ups, screens, mine, project, left } = now;
      const config = beside || !mine ? project : (viewOrNull(project, mine) ?? withoutApp(project));
      const whole = (service: ServiceConfig | null): Whole => {
        const seen = forServer({ lane: known, config, ups, screens }, service);
        const all = withLostAndroid(state, known, screens);
        const env = serverEnvironment({ ...deps.env, ...bringUpMark(seat, me) }, { ...seen, screens: all }, dir);
        return { deps, registry, ref: lane, dir, ...seen, env };
      };
      if (isLanes) registry.followResourceNeeds(lane, project.resources);
      const share = (some: typeof now.shared) => sharedStep(whole(null), run, some, checkVariables(seat, me));
      const start = (service: ServiceConfig) =>
        run.step(
          `service ${service.name}`,
          () => ensureService(whole(service), service),
          detail => detail,
        );
      const isLeft = (some: readonly { name: string }[], { name }: { name: string }) => some.some(one => one.name === name);
      if (now.sharedToo) {
        await share(now.shared.filter(one => !isLeft(left.shared, one)));
        for (const one of now.shared) if (isLeft(left.shared, one)) await goOnWithout(run, one, () => share([one]));
      }
      for (const service of now.services) if (!isLeft(left.services, service)) await start(service);
      for (const service of now.services) {
        if (isLeft(left.services, service)) await goOnWithout(run, service, () => start(service));
      }
    });
    return [];
  } finally {
    registry.close();
  }
}

/** One `up` at a time builds and installs the app of one platform in a lane: two builds would write the same files. */
function buildTurn({ deps, registry, ref, lane, target: { platform } }: DeviceCtx, run: Run): Turn {
  return upTurn(deps, identityOf(deps.processes, process.pid), run, {
    file: path.join(laneDir(registry.dir, ref.id), `building-${platform}.lock`),
    folder: lane.worktree,
    who: 'another up of this lane',
    doing: `building its ${platform} app`,
    waits: `building the ${platform} app here`,
  });
}

/**
 * The lane's turn for an `up` that runs the setup hook, which can take away what a build reads, as a fresh install of the
 * dependencies does: the turn comes once no other `up` of the lane builds. An `up` builds outside its turn, and notes it
 * within, so no build begins during a setup.
 */
function setupTurn(deps: EnvDeps, seat: LaneSeat, lane: Lane, run: Run, turn: Turn): Turn {
  if (insideBringUp(deps, seat)) return turn;
  const { system, clock } = deps;
  const dir = laneDir(seat.state, lane.id);
  const building = () => buildUnderWay(dir, system);
  const onWait = patience(deps, run, {
    folder: lane.worktree,
    who: 'another up of this lane',
    doing: `building in lane ${lane.id}`,
    waits: 'building; the setup hook runs once it is done',
  });
  return async work => {
    for (;;) {
      await untilFree(clock, building, onWait);
      const done = await turn(async () => (building() === undefined ? { result: await work() } : null));
      if (done) return done.result;
    }
  };
}

/**
 * One `up` at a time gets the phone or browser called `name`, or gives back the one it got: so none gives back a phone
 * that a later `up` for the same name has been given meanwhile.
 */
function claimTurn(deps: EnvDeps, me: ProcessIdentity | undefined, seat: LaneSeat, name: string | null, run: Run): Turn {
  const which = createHash('sha256')
    .update([ownerKey(seat.owner), seat.worktree, name ?? ''].join('\0'))
    .digest('hex');
  return upTurn(deps, me, run, {
    file: path.join(seat.state, 'claiming', `${which.slice(0, 32)}.lock`),
    folder: seat.worktree,
    who: `another up of ${name ?? 'this lane'}`,
    doing: 'claiming it',
    waits: 'claiming it',
  });
}

async function attemptUp(given: EnvDeps, options: UpOptions, attempt: Attempt): Promise<UpResult> {
  const { deps, forgetDeviceStates } = rememberAnswers(given);
  const started = deps.clock.now();
  const run = new Run(deps);
  const start = options.worktree ?? deps.cwd;
  const folder = resolveFolder(start);
  const state = stateDir(deps.env);
  const owner = resolveOwner(deps.env, deps.processes, deps.selfPid);
  const seat: LaneSeat = { state, owner, worktree: folder.worktree };
  const waking = options.waking === true;
  let held = heldLane(deps, seat, waking);
  attempt.dir = held && options.on === undefined ? laneDir(state, held.lane.id) : null;
  const withApp = options.app !== false;
  const mayWorkOut = withApp && !waking;
  const missing = findProjectConfig(start) === null;
  if (missing && options.platform === 'android') {
    throw new UsageError(
      `no ${CONFIG_FILE} in ${start} or the folders above it in this repository, and up works one out only for a web app or an Expo app on iOS`,
      setupFix(`write one with an app block for Android ('${CLI} schema' prints its JSON Schema)`),
    );
  }
  const first = mayWorkOut && missing ? await beginFirstUp(deps, start, options.platform) : null;
  const located = first?.config ?? locateConfig(start);
  if (!withApp && !waking && located.resources.length === 0) {
    throw new UsageError(
      `${located.file} declares no resources, so up --no-app has no data to bring up`,
      `declare the data under resources in ${CONFIG_FILE}, and the server it lives on under shared; or run ${CLI} up for the app`,
    );
  }
  const { on, platform, app } = options;
  const asked = { on, platform, app: typeof app === 'string' ? app : undefined };
  const elsewhere = openedElsewhere(state, located);
  /** What this up is for. A wake gives the lane back the phone that it came back without as the one it had. */
  const aimIn = (found: Held | null): Aim => {
    const now = aimUp(located, asked, found?.all ?? [], elsewhere);
    const lost = waking && found?.lost?.name === now.name ? found.lost : null;
    return { ...now, screen: now.screen ?? lost };
  };
  let aim = withApp ? aimIn(held) : null;
  /** The lane's folder and that of the row this up is for, null while the lane has none. */
  const rowDirNow = () => {
    if (!held) return null;
    const row = !aim || goesOnOwnRow(aim, held.screens) ? held.lane : aim.screen?.row;
    return row ? laneDir(state, row.id) : null;
  };
  let type: DeviceSpec | null = null;
  if (aim) {
    const { platform: kind } = aim.config;
    const recorded = held ? readUpRecord(laneDir(state, held.lane.id)) : null;
    const known = kind !== WEB_PLATFORM && ownPlatforms(recorded).includes(kind);
    const beside = aim.screen && !aim.screen.own ? readOnRecord(laneDir(state, aim.screen.row.id)) : null;
    const typed = withType(aim, kind === WEB_PLATFORM ? undefined : deps.devices[kind], {
      asked: options.deviceType,
      company: hasCompany(null, held?.screens ?? [], kind, aim.name),
      recorded: { type: known ? recorded?.deviceType : undefined, phone: beside?.phone },
    });
    aim = typed.aim;
    type = typed.asked;
  }
  const config = aim?.config ?? withoutApp(located);
  if (options.signin && config.hooks.signin === undefined) {
    throw new UsageError(
      `${config.file} has no signin hook for ${aim?.name ?? 'this lane'} to run; nothing was changed`,
      'leave --signin out and sign in through the app, or write the hook under hooks.signin',
    );
  }
  const all = held?.all ?? [];
  const others = all.filter(s => s.name !== aim?.name);
  /** Whether this up is on record as on its way before it has its phone or browser, for the calls that go on in its lane. */
  let isComing = false;
  let notComing: () => void = () => undefined;
  /** What this up finds in the lane `id` by its `record`, to ask whose servers it would share. */
  const foundIn = (id: string, record: UpRecord | null, screens: readonly LaneScreen[]): FoundInLane => {
    const ups = laneUps(state, record, screens, deps.system);
    return {
      name: aim?.name ?? '',
      ups: ups.map(up => (up.name === aim?.name && isComing ? { ...up, standing: 'failed' as const } : up)),
      running: (readLane(state, { id })?.processes ?? []).map(p => p.service),
    };
  };
  if (aim && held) {
    const { id } = held.lane;
    attempt.dir = null;
    refuseSameServer(aim.config, foundIn(id, readUpRecord(laneDir(state, id)), all));
  }
  attempt.platform = config.platform;
  attempt.dir = rowDirNow();
  let named =
    aim !== null &&
    (options.among !== undefined || (others.length > 0 && (!goesOnOwnRow(aim, held?.screens ?? []) || others.some(s => !s.own))));
  if (aim) attempt.aimed = { seat, name: aim.name };
  if (aim && named) run.prefix = `${aim.name}: `;
  const mobile = asMobile(config);
  const backend = mobile ? deps.devices[mobile.platform] : undefined;
  const { me } = attempt;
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

  /** The project's config, which a first up settles once the app answers. */
  const project = () => first?.config ?? located;
  const upFor = aim && { name: aim.name, platform: aim.config.platform, app: aim.config.appName, config: config.file };
  const needed = (record: UpRecord | null) => laneServices(project(), [...laneUpFor(record), ...(upFor ? [upFor] : [])]);
  const recordNow = () => (held ? readUpRecord(laneDir(state, held.lane.id)) : null);
  const registry = Registry.open({
    dir: state,
    processes: deps.processes,
    ports: deps.ports,
    devices: deps.devices,
    config: withProjectBlocks(loadConfig(state), projectBlocks(needed(recordNow())), config.file),
    clock: deps.clock,
    ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
    ...(deps.passBy ? { sweepSoon: deps.passBy } : {}),
    onWait: wait => {
      run.say(describeWait(wait));
      attempt.place.waits();
    },
  });
  const woken: WakeHandle[] = [];
  /** Whether this up brings back a lane that was parked, or a phone or browser of it, and whether that lane has several. */
  let isWoken = false;
  let isSeveral = false;
  /** The phones this up works on, or whose serial its hooks get, noted before it looks whether one is being put away. */
  const working = phoneNotes(state, upFor ? `up for ${upFor.name}` : 'up');
  /** Why the lane, or the phone or browser asked for, could not be brought back, which leaves it parked for the next call. */
  let leftParked: unknown = null;
  /** Whether another call brings the lane's own phone back, or puts it away, which an `up` for a browser then goes without. */
  let isPhoneOut = false;
  let firstLane: { ctx: Ctx; own: boolean } | null = null;
  let atWork: Ctx | null = null;
  let built: () => void = () => undefined;
  const entry: LaneEntry = {
    stateDir: state,
    processes: deps.processes,
    clock: deps.clock,
    inside: insideBringUp(deps, seat),
  };
  /** Has the lane that this up found parked up for other calls, which then find what still comes of it on its way. */
  const settleLane = () => {
    const at = woken.findIndex(({ ref }) => !ref.phone && ref.id === held?.lane.id);
    const [handle] = at < 0 ? [] : woken.splice(at, 1);
    if (!handle) return;
    if (me && upFor && aim && !attempt.noted && goesOnOwnRow(aim, held?.screens ?? [])) {
      isComing = true;
      notComing = noteComing(laneDir(state, handle.ref.id), upFor.platform, me, attempt.run);
    }
    settleWake(entry, handle, null);
  };
  const tell = (line: string) => {
    deps.log(`${TOOL} up: ${line}`);
  };
  const stopLeft = async (lane: LaneRef) => {
    const left = await stopLeftBundlers(deps, registry, lane);
    for (const line of [...left.notes, ...left.problems]) run.say(line);
  };
  try {
    const runEnv: NodeJS.ProcessEnv = { ...deps.env, ...marked };
    if (held && !waking) {
      const { lane } = held;
      if (!withApp) refuseAppLane(lane, recordNow());
      const phone = mobile ? aim?.screen : onlyPhone(held.screens);
      if (phone && canPutAway(phone)) {
        working.use(phone.row.id);
        if (!mobile) await untilSettled(entry, { id: phone.row.id, token: phone.row.token, phone: true });
      }
      const handle = registry.parkOf(lane.id) ? await takeLane(entry, lane, tell) : null;
      if (handle) {
        woken.push(handle);
        isWoken = true;
        const { park, what } = handle;
        const { screens } = held;
        isSeveral = needsNames(screens);
        const isBeside = aim !== null && !goesOnOwnRow(aim, screens);
        const own = hasOwn(recordNow(), park) ? ('whole' as const) : null;
        const bringBack = (name: string, rest: Rest) =>
          bringBackOthers(given, lane, park, tell, { name, rest, ...(isSeveral ? { awake: settleLane } : {}) });
        if (aim && !isBeside) {
          const rest = screens.some(s => !s.own) ? ('other' as const) : null;
          attempt.others = bringBack(aim.name, { but: [aim.name], own: rest, after: attempt.place });
        } else if (aim?.screen) {
          if (own)
            run.say(`${what} was parked, so what it had comes back beside ${aim.name}: ${describeRestarts(park.restarts)}`);
          attempt.others = bringBack(aim.name, { but: [aim.name], own, after: attempt.place });
        } else if (aim) {
          const { name } = aim;
          const usual = mobile && screens.find(isPhone);
          const first = usual && !usual.own ? usual.name : null;
          if (own) run.say(`${what} was parked, so it comes back first, with ${describeRestarts(park.restarts)}`);
          if (first !== null) run.say(`${what} was parked, so ${first} comes back first`);
          const others = screens.map(s => s.name);
          const came = await bringBack(name, { but: others.filter(other => other !== first), own }).ended;
          if (came.length > 0) settleLane();
          const but = [name, ...(first === null ? [] : [first])];
          attempt.others = bringBack(name, { but, own: null, after: attempt.place });
          forgetDeviceStates();
        }
      }
      const now = registry.rowOf(lane);
      held = now && heldNow(registry, now);
      const there = held?.screens.find(s => s.name === aim?.name) ?? null;
      if (aim) aim = { ...aim, screen: there };
      if (held && !mobile) {
        const { screens } = held;
        const plan = comeBack(laneAt(entry, { parked: false, screens }), { names: aim ? [aim.name] : [] });
        isPhoneOut = screens.some((screen, at) => screen.own && isPhone(screen) && screen.row.device && !plan[at]?.gets);
        if (isPhoneOut) working.done();
      }
      const alone = there && (!there.own || there.park?.phone) ? there.park : null;
      const back = there && alone ? await takeLane(entry, parkRef(there.row, alone), tell) : null;
      if (back) {
        woken.push(back);
        isWoken = true;
      }
    }
    const phoneAway = woken.find(handle => handle.ref.phone);
    const ran = phoneAway !== undefined && stillRan(deps, registry.rowOf(phoneAway.ref), phoneAway.park);
    const before = waking ? null : (aim?.screen?.row ?? held?.lane ?? null);
    const made: { lane: LaneRef | null } = { lane: null };
    /** What this up says of the services its app shares with another config's by their name alone. */
    const shares: { line: string | null } = { line: null };
    /**
     * Records that this up starts for what it was given, before any other `up` is given the same, and returns the record
     * before. Refused, with nothing recorded, once the `up` of another config has recorded that it needs a server by the name
     * of the one this app loads from.
     */
    const noteStarting = ({ lane, row, created, added }: Placed): UpRecord | null => {
      const dir = laneDir(state, lane.id);
      if (aim) {
        const found = foundIn(lane.id, readUpRecord(dir), registry.screens(lane.id));
        refuseSameServer(aim.config, found);
        shares.line = waking ? null : sharedByName(aim.config, found);
      }
      const stayed = before?.id === row.id && before.device?.id === row.device?.id;
      const now = deps.clock.now();
      const stays = (stamp: AppStamp) => keepsStamp(stamp, before, isWoken, row, options.stampOfWake);
      const previous = readUpRecord(dir);
      const { platform: kind, appName } = config;
      const wrote = (had: UpRecord | OnRecord | null) => {
        const there = had !== null && (kind === null || 'name' in had || ownPlatforms(had).includes(kind));
        const opened = kind === null || there ? had?.openedOn : { ...had?.openedOn, [kind]: null };
        return { ...writtenThere(had, mobile, row.device, stayed), ...(opened ? { openedOn: opened } : {}) };
      };
      /** Who a phone or browser is for is `settled` with its first `up`, and stays so when the one before it is given back. */
      const signsIn = (
        record: UpRecord | OnRecord | null,
        settled: boolean,
      ): Pick<UpRecord, 'startsSignedOut' | 'hookSignsIn'> => {
        const starts = new Set(record?.startsSignedOut);
        let byHook = record?.hookSignsIn === true;
        if (kind !== null && !settled) {
          if (mobile) byHook = false;
          const mine = { row: row.id, platform: kind, appName, file: config.file, bundleId: mobile?.app.bundleId ?? null };
          if (isSecond(located, registry.screens(lane.id), state, mine)) starts.add(kind);
          else starts.delete(kind);
        }
        if (mobile && options.signin === true && starts.has(mobile.platform)) byHook = true;
        return { ...(starts.size > 0 ? { startsSignedOut: [...starts] } : {}), ...(byHook ? { hookSignsIn: true } : {}) };
      };
      if (mobile && added) {
        const [first, ...others] = (held?.screens ?? []).filter(s => s.platform === mobile.platform);
        const own = first && options.pairedBeside?.includes(first.name) !== false;
        const alone = own && others.length === 0 && !hasCompany(previous, [], mobile.platform, first.name) ? first.row : null;
        const isOwed = alone && readRowRecord(laneDir(state, alone.id))?.appData?.owed === true;
        if (alone && !isOwed && registry.screens(lane.id).some(s => s.row.id === alone.id)) registry.takeData(alone, null);
      }
      if (row.id === lane.id) {
        const madeLane = created || previous?.unwritten?.madeLane === true;
        changeUpRecord(dir, record => ({
          ...ownRecord(record, { lane: lane.id, config, mobile, now, stays, deviceType: type?.deviceType }),
          ...wrote(record),
          ...signsIn(record, kind !== null && ownPlatforms(record).includes(kind)),
          ...(first ? { unwritten: { madeLane } } : {}),
          ...upStarting(record, config.platform, me, attempt.run),
        }));
      } else if (upFor) {
        const rowDir = laneDir(state, row.id);
        const { name, app: appName } = upFor;
        changeUpRecord(dir, known => {
          const record = readOnRecord(rowDir);
          writeOnRecord(rowDir, {
            version: 1,
            lane: lane.id,
            name,
            appName,
            config: config.file,
            platform: upFor.platform,
            bundleId: mobile?.app.bundleId ?? null,
            launch: mobile?.app.launch ?? null,
            ...(row.device ? { phone: typeOf(row.device) } : {}),
            ...signsIn(record, record !== null),
            ...keptFacts(record, stays),
            ...wrote(record),
            ...upStarting(record, upFor.platform, me, attempt.run),
            updatedAt: now,
          });
          return withBeside(known, upFor, { lane: lane.id, now });
        });
      }
      attempt.dir = laneDir(state, row.id);
      attempt.noted = true;
      return previous;
    };
    /** Has one `up` of the lane at a time look at what the others have recorded, and record what it starts for. */
    const noting = ({ id, worktree }: Lane): Turn =>
      upTurn(deps, me, run, {
        file: path.join(laneDir(state, id), 'noting.lock'),
        folder: worktree,
        who: 'another up of this lane',
        doing: 'noting what it brings up',
        waits: 'noting what it brings up',
      });
    let claiming = claimTurn(deps, me, seat, aim?.name ?? null, run);
    /** Goes on under the name this up gets instead of the one that another gave its own phone or browser just before. */
    const goBy = (name: string) => {
      if (upFor) upFor.name = name;
      if (attempt.aimed) attempt.aimed.name = name;
      run.prefix = `${name}: `;
      named = true;
      claiming = claimTurn(deps, me, seat, name, run);
    };
    const placed = await run
      .step(
        'claim',
        async () => {
          const stop = deps.onCancel?.(() => {
            registry.cancelPending();
            if (made.lane) releaseUnshared(registry, made.lane, owner);
          });
          try {
            const { waitMs } = options;
            const placed = (row: Lane) => {
              if (mobile && canPutAway(mobile)) working.use(row.id);
              attempt.place.placed();
            };
            const wanted = { owner, worktree: folder.worktree, projectRoot: folder.projectRoot, waitMs, placed };
            for (;;) {
              const got = await claiming(async () => {
                const lane = held ? registry.rowOf(held.lane) : aim && registry.find(owner, folder.worktree);
                const there = lane && heldNow(registry, lane);
                held ??= there;
                if (aim && upFor && !aim.screen) {
                  const now = aimIn(there);
                  aim = { ...aim, name: now.name, screen: now.screen };
                  if (now.name !== upFor.name) return null;
                }
                const known = recordNow();
                const mine = rowDirNow();
                const company =
                  aim !== null &&
                  (hasCompany(known, there?.screens ?? [], aim.config.platform, aim.name) ||
                    gaveBack(known, there?.screens ?? [], aim.name) ||
                    (mine !== null && startsSignedOut(readRowRecord(mine), aim.config.platform)));
                const among = options.among !== undefined;
                const paired = options.pairedBeside !== undefined;
                const wants = { ...wanted, services: needed(known), aim, type, among, clears: company || paired };
                const placed = await place(registry, wants, there, ref => {
                  made.lane = ref;
                });
                try {
                  const previous = await noting(placed.lane)(() => Promise.resolve(noteStarting(placed)));
                  const got = before?.device?.id !== placed.row.device?.id;
                  const clears = company || (paired && got);
                  if (mobile && (clears || (got && !placed.madeDevice)) && registry.dataOn(placed.row.id).of === "another's") {
                    changeDataNote(laneDir(state, placed.row.id), note => ({ ...note, owed: true }));
                  }
                  return { ...placed, company: clears, previous };
                } catch (error) {
                  if (!(error instanceof UsageError)) throw error;
                  attempt.dir = null;
                  const tell = (line: string) => {
                    run.say(line);
                  };
                  const undo = () => {
                    giveBackClaimed(registry, placed, { owner, among, platform: config.platform, tell });
                    return Promise.resolve();
                  };
                  await registry.inTurn(placed.lane.id, aim?.name ?? '', undo);
                  throw error;
                }
              });
              if (got) return got;
              goBy(aim?.name ?? '');
            }
          } finally {
            stop?.();
          }
        },
        got => describeClaim(got, named || type !== null),
      )
      .catch((error: unknown) => {
        leftParked = error;
        throw error;
      });
    attempt.place.placed();
    if (mobile && upFor) registry.refuseLeaving(placed.lane, { name: upFor.name, row: placed.row });
    for (const note of placed.notes) run.say(note);
    if (shares.line !== null) run.say(shares.line);
    if (phoneAway) {
      const { ref, park, said } = phoneAway;
      const why =
        changedSince(registry.parkAt(ref) ?? park, placed.row.device) ?? (await startedAnew(deps, placed.row, park, ran));
      const lost = why === null ? null : notAsItWas(aim?.name ?? '', why);
      if (lost !== null) {
        said.push(lost);
        tell(lost);
      }
    }
    if (placed.created && Object.values(config.setup ?? {}).includes('open')) {
      run.say(
        `a first start can take minutes, so give this command time or run it in the background. If it gets cut off, run ${upAgain()} again`,
      );
    }
    const browsers = deps.browser ?? realBrowserTools;
    const ended = [
      ...(await stopEndedBrowsers(browsers, registry, state, deps.clock)),
      ...(await tearDownEndedResources(deps, registry, state)),
    ];
    for (const stopped of ended) {
      for (const line of [...stopped.notes, ...stopped.problems]) tell(`lane ${stopped.lane}: ${line}`);
    }

    const { lane, row, previous } = placed;
    const own = row.id === lane.id;
    const dir = laneDir(state, lane.id);
    const rowDir = laneDir(state, row.id);
    pruneEndedLaneFiles(state, registry.keptLaneIds(deps.clock.now() - LANE_FILES_KEEP_MS), deps.clock.now(), deps.env);
    const ref: LaneRef = { id: lane.id, token: lane.token };
    const seen = (from: Lane) =>
      rowOnLane(isPhoneOut ? withoutItsPhone(from) : from, row, config, { name: upFor?.name ?? null, state, base: runEnv });
    const again = (plain?: string) => upForRow(state, row, config.platform === WEB_PLATFORM ? 'browser' : 'phone', plain);
    aimOn(null, again);
    const ctx: Ctx = { command: 'up', prefix: run.prefix, deps, registry, ref, config, ...seen(lane), again: () => again() };
    atWork = ctx;
    const target = mobile ? deviceTarget(ctx) : null;
    const leftover =
      previous?.unwritten?.madeLane === true && lastUpFailed(previous, config.platform ?? WEB_PLATFORM, deps.system);
    const mine = placed.created || leftover;
    if (first) firstLane = { ctx, own: mine };
    const firstApp = first && isIosStart(first) ? { first } : {};
    const phone = (platform: Platform, name: string): Omit<PhoneCtx, keyof DeviceCtx> => ({
      name,
      same: () => {
        const mine = {
          row: row.id,
          platform,
          appName: config.appName,
          file: config.file,
          bundleId: mobile?.app.bundleId ?? null,
        };
        return samePhones(located, registry.screens(lane.id), state, mine);
      },
      company: placed.company,
      returning: waking || (aim?.screen?.park ?? null) !== null,
    });
    const device: PhoneCtx | null =
      mobile && target && upFor ? { ...ctx, config: mobile, target, ...phone(mobile.platform, upFor.name), ...firstApp } : null;
    const beforeResources: Ctx = { ...ctx, env: seen({ ...lane, resources: [] }).env };
    const turn = lanesTurn(deps, me, seat, lane, run);
    /** What the lane is up for, with what it has, as they are now. */
    const lanes = () => {
      const known = registry.rowOf(ref) ?? registry.touch(ref, 'up');
      const screens = registry.screens(lane.id);
      const ups = laneUps(state, readUpRecord(dir), screens, deps.system);
      const has = laneHas(known, registry.needsOf(lane.id), registry.parkOf(lane.id), upFor?.name);
      const { needed: needs, left } = neededAndLeft(project(), ups, has);
      return { known, screens, ups, needs, left };
    };
    /** The lane as one of its servers sees it, or its data for null. */
    const whole = (service: ServiceConfig | null): Whole => {
      const { known, screens, ups } = lanes();
      const wide = !own ? project() : upFor ? ctx.config : laneConfig(project(), readUpRecord(dir));
      const seenThere = forServer({ lane: known, config: wide, ups, screens }, service);
      const all = withLostAndroid(state, known, screens);
      return { deps, registry, ref, dir, ...seenThere, env: serverEnvironment(runEnv, { ...seenThere, screens: all }, dir) };
    };
    /** What the lane runs, but for bundlers that only other apps of the project load from, which are for their own `up`. */
    const ownServices = () => lanes().needs.services.filter(service => !isOthersBundler(ctx.config, service.name));
    const startOne = (service: ServiceConfig) =>
      run.step(
        `service ${service.name}`,
        () => ensureService(whole(service), service),
        detail => detail,
      );
    const servers = () =>
      turn(async () => {
        for (const service of ownServices()) {
          await startOne(service);
        }
        if (!waking || own) for (const service of lanes().left.services) await goOnWithout(run, service, () => startOne(service));
      });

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
              slimPlan({ state, lane: row.id, config }, deviceOf(row).runtime),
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
    const runsSetup =
      setup !== undefined &&
      (await (options.among?.mine() ?? Promise.resolve(true)).catch(async (error: unknown) => {
        if (bootingWithSetup) await bootingWithSetup;
        throw error;
      }));
    const prepares = runsSetup ? setupTurn(deps, seat, lane, run, turn) : turn;
    const { boots: booting } = await prepares(async () => {
      try {
        if (runsSetup) {
          const setUp = run.step(
            'setup',
            () =>
              runSetupHook('up', deps, config, setup, (command, onStart) =>
                hook(beforeResources, 'setup', {}, { command, ...(onStart ? { onStart } : {}) }),
              ),
            () => 'the setup hook ran',
          );
          setUp.then(
            () => options.among?.ran(),
            (error: unknown) => options.among?.ran(error instanceof Error ? error : new Error(String(error))),
          );
          await setUp;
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
        if (error instanceof Unmet) {
          atWork = null;
          const undo = () => {
            undoClaim(ctx, placed, owner, attempt.run, options.among !== undefined);
            return Promise.resolve();
          };
          await claiming(() => (upFor ? registry.inTurn(lane.id, upFor.name, undo) : undo()));
        }
        throw error;
      }
      const boots = bootingWithSetup ?? (target ? startBoot(target) : null);
      try {
        registry.followResourceNeeds(ref, config.resources);
        await sharedStep(whole(null), run, lanes().needs.shared, checkVars);
        if (!waking || own) {
          for (const shared of lanes().left.shared)
            await goOnWithout(run, shared, () => sharedStep(whole(null), run, [shared], checkVars));
        }
        if (config.resources.length > 0 && !waking) {
          const all = whole(null);
          const made = await run.step(
            'resources',
            () => {
              const data = { ...all.config, resources: config.resources };
              const env = { ...runEnv, ...forNoOther(lanesScreens(ctx), all.lane) };
              return createResources({ ...all, config: data, deps: { ...deps, env } }, all.lane);
            },
            describeResources,
          );
          const { lane: view, env } = seen({ ...lanes().known, resources: made.lane.resources });
          for (const at of device ? [ctx, device] : [ctx]) Object.assign(at, { lane: view, env });
        }
      } catch (error) {
        if (boots) await boots;
        throw error;
      }
      if (device?.config.hooks.build) built = noteBuilding(dir, me, attempt.run);
      return { boots };
    });

    let build: BuildSummary | null = null;
    let signedOut: string | null = null;
    if (device && booting) {
      const around = { approval, setup: setup !== undefined, built, servers };
      ({ build, signedOut } = await deviceSteps(device, run, options, booting, around));
      ctx.config = device.config;
    } else {
      if (first && isWebStart(first)) await turn(() => firstServiceStep(ctx, whole(null), run, first));
      else {
        sayUnfinished(ctx);
        await servers();
      }
      if (config.platform === WEB_PLATFORM) {
        signedOut = await browserSteps(ctx, run, browsers, {
          driverChanged: placed.replacedDriver !== null,
          name: upFor?.name ?? WEB_PLATFORM,
          asked: options.signin === true,
          justAdded: placed.added !== null,
        });
      }
    }

    await stopLeft(ref);
    const fresh = registry.touch(ref, 'up: doctor');
    requireHeld(ctx);
    forgetDeviceStates();
    const setUp = setupStatus(ctx.config, state);
    const screens = registry.screens(lane.id);
    const brought = upFor && { ...upFor, own, row: own ? fresh : (registry.rowOf(row) ?? row), state: 'running' as const };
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
          checked: brought ? [checkedOf({ stateDir: state, located: project(), lane: fresh, screens }, brought, ctx.config)] : [],
          services: ownServices(),
          readyEnv: checkVars,
        }),
      report => (report.ok ? 'ready' : `${String(report.checks.filter(c => !c.ok).length)} check(s) failed`),
    );
    requireHeld(ctx);
    if (brought && canPutAway(brought)) endWatch(state, row.id);
    if (phoneAway?.said.length === 0) {
      phoneAway.said.push(
        `${aim?.name ?? ''} is back with its app at its start, not on the screen it was put away with: an up brought it back`,
      );
    }
    const asleep = woken.find(({ ref }) => !ref.phone && ref.id === lane.id);
    if (isSeveral) attempt.others?.release();
    else if (asleep && attempt.others?.own) await attempt.others.own;
    else if (asleep && aim && own) await bringBackRest(given, lane, asleep.park, tell, aim.config.platform);
    const shown = seen(fresh).lane;
    return {
      lane: shown,
      created: placed.created,
      ...(named && upFor ? { on: upFor.name } : {}),
      platform: config.platform,
      url: webUrl(ctx.config, shown),
      ...(signedOut === null ? {} : { signedOut }),
      config: config.file,
      logs: rowDir,
      env: laneVariables(shown, ctx.config, dir, rowDir),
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
  } catch (failure) {
    built();
    if (atWork) await stopLeft(atWork.ref);
    woken
      .find(handle => handle.ref.phone)
      ?.said.push(
        `${aim?.name ?? ''} is back, but the up that brought it back failed, so its app may not be on the screen it was put away with, and may not reach the lane's servers: run ${held && aim ? upNamed(state, held.lane, aim.name) : upAgain()} before you go on`,
      );
    attempt.place.over();
    const came = (await attempt.others?.ended.catch(() => null)) ?? [];
    const hasBeside = held !== null && registry.screens(held.lane.id).some(s => !s.own);
    if (came.length > 0 || !hasBeside) settleLane();
    if (others.length > 0) leftParked ??= failure;
    const error = lostUnder(atWork) ?? failure;
    if (!first || first.written || firstLane === null) throw error;
    const { ctx, own } = firstLane;
    const left = await laneAfterFailure(ctx);
    if (left === null) throw (await leaveEndedLane(ctx)) ?? error;
    await dropFirstUp(ctx, first, left, owner, own);
    throw firstUpFailure(first, error) ?? error;
  } finally {
    for (const handle of woken) settleWake(entry, handle, leftParked);
    if (!attempt.noted) notComing();
    working.done();
    registry.close();
  }
}

/** Whether a parked lane has a phone or browser of its own to bring back. */
function hasOwn(record: UpRecord | null, park: LanePark): boolean {
  return park.restarts.device !== null || ownPlatforms(record).length > 0;
}

/**
 * What the record notes of `up`'s writes on the phone `device` as one for `mobile` starts there: those for the app it has,
 * and once another has its place, those for every app before it, until they are cleared. `stayed` says whether the lane has
 * had that phone all along. An app that an older version launched has no note of its dials, which then stay in its defaults.
 */
function writtenThere(
  had: UpRecord | OnRecord | null,
  mobile: MobileConfig | null,
  device: ClaimedDevice | null,
  stayed: boolean,
): Partial<Pick<UpRecord, 'pinned' | 'dials' | 'reversed' | 'leftByApps'>> {
  if (!had || !mobile || !device) return {};
  const { bundleId, pinned, dials = [], reversed = [], leftByApps } = had;
  const before = leftByApps?.filter(left => left.device === device.id);
  if (!stayed || bundleId === null || bundleId === mobile.app.bundleId) return before ? { leftByApps: before } : {};
  const others = (before ?? []).filter(left => left.bundleId !== bundleId);
  const left = pinned || reversed.length > 0 ? [{ bundleId, device: device.id, pinned, dials, reversed }] : [];
  return { pinned: false, dials: [], reversed: [], leftByApps: [...others, ...left] };
}

type Facts = Pick<
  UpRecord,
  | 'pinned'
  | 'dials'
  | 'reversed'
  | 'leftByApps'
  | 'openedOn'
  | 'installed'
  | 'app'
  | 'appStamp'
  | 'built'
  | 'appNotFound'
  | 'appData'
>;

/** What an earlier `up` noted of the app on the phone at work, which this one goes on from: `stays` says whether a stamp still holds. */
function keptFacts(record: Facts | null, stays: (stamp: AppStamp) => boolean): Facts {
  return {
    pinned: record?.pinned ?? false,
    ...(record?.dials === undefined ? {} : { dials: record.dials }),
    ...(record?.reversed === undefined ? {} : { reversed: record.reversed }),
    ...(record?.leftByApps === undefined ? {} : { leftByApps: record.leftByApps }),
    ...(record?.openedOn === undefined ? {} : { openedOn: record.openedOn }),
    ...(record?.app === undefined ? {} : { app: record.app }),
    ...(record?.appNotFound === undefined ? {} : { appNotFound: record.appNotFound }),
    ...(record?.appStamp !== undefined && stays(record.appStamp) ? { appStamp: record.appStamp } : {}),
    ...(record?.built === undefined ? {} : { built: record.built }),
    ...(record?.appData === undefined ? {} : { appData: record.appData }),
  };
}

/** The record of a lane as an `up` starts for `config` on what the lane's own row holds, or for its data alone. */
function ownRecord(
  known: UpRecord | null,
  at: {
    lane: string;
    config: ProjectConfig;
    mobile: MobileConfig | null;
    now: number;
    stays: (stamp: AppStamp) => boolean;
    /** What `--device-type` named, if it did. */
    deviceType: string | undefined;
  },
): UpRecord {
  const { config, mobile, now } = at;
  const { platform } = config;
  const was = ownPlatforms(known);
  const replaced = mobile ? was.filter(p => p !== WEB_PLATFORM && p !== platform) : [];
  const previous = known && replaced.length > 0 ? withoutPhone(known) : known;
  const platforms = [...new Set([...was.filter(p => !replaced.includes(p)), ...(platform === null ? [] : [platform])])];
  const released = [...new Set([...(previous?.released ?? []), ...replaced])].filter(p => p !== platform);
  const beside = laneBeside(previous).filter(up => up.name !== platform);
  const configs =
    previous &&
    Object.fromEntries(
      [...platforms, ...released].flatMap(p => {
        const file = p === platform ? config.file : configOf(previous, p);
        return file === config.file ? [] : [[p, file]];
      }),
    );
  const deviceType = at.deviceType ?? previous?.deviceType;
  const last = platforms.length > 0 || previous?.config === config.file ? (previous?.platform ?? null) : null;
  return {
    version: 1,
    lane: at.lane,
    config: config.file,
    ...(configs && Object.keys(configs).length > 0 ? { configs } : {}),
    platform: platform ?? last,
    platforms,
    ...(released.length > 0 ? { released } : {}),
    ...(beside.length > 0 ? { beside } : {}),
    bundleId: mobile?.app.bundleId ?? previous?.bundleId ?? null,
    launch: mobile?.app.launch ?? previous?.launch ?? null,
    ...keptFacts(previous, at.stays),
    ...(deviceType === undefined ? {} : { deviceType }),
    ...(mobile === null && previous?.installed !== undefined ? { installed: previous.installed } : {}),
    ...(mobile === null && previous?.lostClaim !== undefined ? { lostClaim: previous.lostClaim } : {}),
    updatedAt: now,
  };
}

/** The lane's record once an `up` for `up` runs beside the lane's own phone and browser, which keep the config they have. */
function withBeside(known: UpRecord | null, up: UpFor & { config: string }, at: { lane: string; now: number }): UpRecord {
  const before = laneBeside(known);
  const beside = before.some(b => b.name === up.name) ? before.map(b => (b.name === up.name ? up : b)) : [...before, up];
  const fresh = { version: 1, lane: at.lane, platform: null, bundleId: null, launch: null, pinned: false } as const;
  const platforms = upPlatforms(known).filter(p => p !== up.name);
  const released = (known?.released ?? []).filter(p => p !== up.name);
  const goesBy = platforms.length > 0 || released.length > 0 ? known?.config : beside[0]?.config;
  const next: UpRecord = { ...(known ?? fresh), config: goesBy ?? up.config, platforms, beside, updatedAt: at.now };
  if (released.length > 0) next.released = released;
  else delete next.released;
  return next;
}

/**
 * After a refusal before any build, gives back what this run got: the lane it made, unless another call has added to it
 * since, or its phone or browser alone. One that a later `up` has been given stays. Runs in this name's turn. An `up`
 * `among` those of one call leaves the lane to `releaseLeft`, since the others are still at work in it.
 */
function undoClaim(ctx: Ctx, placed: Placed & { previous: UpRecord | null }, owner: Owner, run: string, among: boolean): void {
  const { registry, ref } = ctx;
  const { platform } = ctx.config;
  const { created, added, previous } = placed;
  if (!created && !added) return;
  if (platform !== null && !isLastUp(ctx.dir, platform, run)) {
    say(ctx, `lane ${ref.id} keeps it, since another up has been given it meanwhile`);
    return;
  }
  const tell = (line: string) => {
    say(ctx, line);
  };
  const got = giveBackClaimed(registry, placed, { owner, among, platform, tell });
  if (!got) return;
  const dir = laneDir(registry.dir, ref.id);
  if (got.own) {
    const stays = ownPlatforms(previous).includes(got.platform) || previous?.lostClaim === got.platform;
    noteGivenBack(dir, got.platform, ctx.deps.clock.now(), { stays });
  } else {
    changeRowRecord(dir, record =>
      'beside' in record ? { ...record, beside: (record.beside ?? []).filter(up => up.name !== got.name) } : record,
    );
  }
}

/** Gives that back where nobody else has been given it since, and returns the phone or browser when the lane is left. */
function giveBackClaimed(
  registry: Registry,
  { lane, row, created, added }: Placed,
  how: { owner: Owner; among: boolean; platform: ProjectPlatform | null; tell: (line: string) => void },
): LaneScreen | null {
  const { owner, among, platform, tell } = how;
  if (!created && !added) return null;
  const ref = { id: lane.id, token: lane.token };
  const got = registry.screens(lane.id).find(s => s.row.id === row.id && s.platform === platform) ?? null;
  if (created && !among && releaseUnshared(registry, ref, owner, got)) {
    tell(`released lane ${lane.id}, which this run made, so the refusal leaves nothing behind`);
    return null;
  }
  if (!got || !registry.releaseScreen(ref, got, owner, null)) return null;
  tell(`gave ${got.name} back, which this run added, so the refusal leaves the rest of the lane as it was`);
  return got;
}
