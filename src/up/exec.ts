import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { laneBrowser, hasBrowser } from '../browser/lane-browser.ts';
import { keepFailureEvidence } from '../browser/evidence.ts';
import { realBrowserTools } from '../browser/tools.ts';
import { adbTools } from '../devices/adb.ts';
import { describeRestored, restoreReverse } from '../devices/android.ts';
import { setHygieneLocation, stoppedByTestSession, type HygieneOptions } from '../devices/hygiene.ts';
import type { SimTools } from '../devices/tools.ts';
import { addCommand } from '../driver/add-command.ts';
import { aimAtScreen } from '../driver/caller.ts';
import { isPhone, needsNames } from '../driver/choose.ts';
import { RUNNER_TOKEN_ENV } from '../driver/maestro-child.ts';
import {
  APP_ENV,
  DEVICES_ENV,
  endingLane,
  evidenceDir,
  EXEC_CALL_ENV,
  laneEnvironment,
  LOAN_ENV,
  ON_ENV,
  ONE_APPS,
  sharedByApps,
  webUrl,
} from '../hooks/env.ts';
import { CLI, envName, TOOL } from '../name.ts';
import { aimOn, oneCall, upIt } from '../printed.ts';
import type { MobileConfig, ProjectConfig, ProjectPlatform } from '../project/config.ts';
import { asMobile, findProjectConfig, loadLaneConfig, loadProjectConfig, upEach, viewOrNull } from '../project/config.ts';
import { PROJECT_PLATFORMS } from '../project/schema.ts';
import type { ProcessInfo, Standing } from '../processes.ts';
import { describeOwner, resolveOwner, sessionChain } from '../registry/owner.ts';
import { stateDir } from '../registry/paths.ts';
import { NotClaimed, Refusal, UsageError } from '../registry/refusal.ts';
import { readLane, readScreens, Registry } from '../registry/registry.ts';
import { sameScreen, screenOnRow, type LaneScreen } from '../registry/screens.ts';
import { keepTouching, laneHasEnded, recordCall, TOUCH_WAIT_MS, touchLane } from '../registry/touch.ts';
import { resolveFolder } from '../registry-cli.ts';
import type { LanePark } from '../registry/parks.ts';
import type { ClaimedDevice, Lane, LaneRef } from '../registry/types.ts';
import type { ServiceSystem } from '../services/system.ts';
import { goneFrom } from './aim.ts';
import {
  configOf,
  laneDir,
  laneUpFor,
  ownPlatforms,
  readRowRecord,
  readUpRecord,
  unwrittenConfig,
  upPlatforms,
  type UpRecord,
} from './lane-files.ts';
import { laneServices } from './lane-services.ts';
import type { EnvDeps } from './deps.ts';
import { reversePorts } from './doctor.ts';
import {
  BORROW_WAIT_MS,
  deviceNoun,
  firstLine,
  inheritedDevices,
  lendDevices,
  refuseDevicesBefore,
  refuseDevicesOn,
  type DeviceSetup,
  type Inherited,
  type Lending,
} from './exec-devices.ts';
import { laneForCommand, type CommandLane } from './exec-lane.ts';
import { aimsOf, execCall, settledByOuter, type ExecCall } from './exec-aim.ts';
import { byLine, forEachName, namedDeps, type Ended, type Output, type Together } from './exec-several.ts';
import { browserVariablesFor, phoneVariables, withoutOuter } from './exec-tools.ts';
import { insideBringUp, throughDoor, type Door, type LaneSeat } from './exec-up.ts';
import { takePhone } from './exec-phone.ts';
import { noPhoneVariables } from './no-phone.ts';
import { dataOnPhones, onceEach, type DataSaid } from './app-data.ts';
import { idlePhoneLines } from './phone-use.ts';
import { insideRun, RUN_ENV, RunCheck, webUrlVariable } from './run-check.ts';
import { goneApp } from './standing.ts';
import { untrustedReason, upAppFile } from './up-app.ts';
import { upForRow } from './up-command.ts';
import { enterFor } from './enter.ts';
import type { WakeCall } from './wake.ts';
import { upWaker } from './waker.ts';

type RowRecord = ReturnType<typeof readRowRecord>;

function withoutConfig(problem: string, log: (line: string) => void): { config: null; problem: string } {
  log(`${TOOL} exec: only the lane's own variables are set, and maestro refuses to run, because ${problem}`);
  return { config: null, problem };
}

function lenientConfig(
  file: string | null,
  { platform, app, site }: Pick<CommandLane, 'platform' | 'app' | 'site'>,
  log: (line: string) => void,
): { config: ProjectConfig | null; problem: string | null } {
  if (!file) return { config: null, problem: null };
  try {
    const config = loadLaneConfig(file, platform, app);
    const web = config.web ?? (site ? loadLaneConfig(file, site.platform, site.app).web : null);
    return { config: { ...config, web }, problem: null };
  } catch (error) {
    return withoutConfig((error as Error).message, log);
  }
}

/** A project's config; null where it can't be read, which the commands that need one say. */
function configAt(file: string): ProjectConfig | null {
  try {
    return loadProjectConfig(file);
  } catch {
    return null;
  }
}

/** The config file a phone or browser of the lane was brought up with; null for one that wasn't, such as one only claimed. */
function upConfigOf(state: string, { row, platform, own }: LaneScreen): string | null {
  const record = readRowRecord(laneDir(state, row.id));
  if (record === null || (own && 'platforms' in record && !ownPlatforms(record).includes(platform))) return null;
  return configOf(record, platform);
}

/** The config a phone or browser of the lane was brought up with, or `config`, the one at hand, for one that wasn't. */
function configOfScreen(state: string, config: ProjectConfig, screen: LaneScreen): ProjectConfig | null {
  const file = upConfigOf(state, screen) ?? config.file;
  return file === config.file ? config : configAt(file);
}

/**
 * Says of each phone and browser the command gets, one it named or the only one of its kind, that its app has left the
 * config it was brought up with: the command then goes without what that says of it. Of a project without `apps`, whose
 * commands took no name in agentlane 0.8.0, it says so of one that the command named.
 */
function sayGone(
  state: string,
  config: ProjectConfig | null,
  { screens, openPhones, openBrowsers }: CommandLane,
  { screen: named, told }: Aim,
  log: (line: string) => void,
): void {
  if (config === null) return;
  const given = screens.filter(s => s.state === 'running' && (isPhone(s) ? openPhones : openBrowsers).length === 0);
  for (const screen of named ? [named] : given) {
    if (upConfigOf(state, screen) === null) continue;
    const { name } = screen;
    const its = configOfScreen(state, config, screen);
    const gone = its && (goneFrom(its, screen) ?? (told ? goneApp(state, screen) : null));
    if (!gone) continue;
    log(`${TOOL} exec: ${name} is up, but ${gone.problem}, so the command goes without its app's own values`);
    log(`to fix: ${gone.fix}`);
  }
}

/**
 * The command's variables without those that would name one app of `apps` or its services, where it named no phone or
 * browser, or one whose app has left the config: it keeps those that all it could be for agree on. In a project without
 * `apps` it has them all.
 */
function forItsApps(
  env: NodeJS.ProcessEnv,
  state: string,
  config: ProjectConfig | null,
  { lane, screens }: CommandLane,
  named: LaneScreen | null,
): NodeJS.ProcessEnv {
  if (config === null) return env;
  const some = named ? [named] : screens;
  const configs = some.map(screen => configOfScreen(state, config, screen));
  if ([config, ...configs].every(c => c === null || c.apps.length === 0)) return env;
  const views = some.map((screen, at) => viewOrNull(configs[at] ?? null, screen));
  return { ...without(env, ONE_APPS), ...sharedByApps(lane, views) };
}

/** The `up` for what a command names, where one is an app of the project's `apps`; null where none is. */
function upForApps(cwd: string, on: readonly string[]): string | null {
  const file = on.length === 0 ? null : findProjectConfig(cwd);
  const apps = (file === null ? null : configAt(file)?.apps) ?? [];
  const isKnown = (name: string) => apps.some(app => app.name === name) || PROJECT_PLATFORMS.some(p => p === name);
  const known = on.filter(isKnown);
  if (!known.some(name => apps.some(app => app.name === name))) return null;
  const others = on
    .filter(name => !isKnown(name))
    .map(name => `, then for ${name}, which is no app of this project, ${upEach(apps, undefined, name)}`);
  return `${CLI} up --on ${known.join(',')}${others.join('')}`;
}

/**
 * The config as `up` sees it for the platform of the lane's device, even on a lane `up` ran for the web after it; null
 * when it has no app for that platform.
 */
function deviceConfig(config: ProjectConfig | null, lane: Lane, app: string | null, file?: string): MobileConfig | null {
  const platform = lane.device?.platform;
  if (!config || !platform) return null;
  const own = file ?? config.file;
  if (config.platform === platform && config.file === own && config.apps.length === 0) return asMobile(config);
  try {
    return asMobile(loadLaneConfig(own, platform, app));
  } catch {
    return null;
  }
}

/**
 * What `up` gives the lane's device beyond booting it, for the ones `exec --devices` borrows: the hygiene, and on a
 * simulator the scheme approval, on an emulator the adb reverse rules that reach the lane's servers.
 */
function deviceSetup(config: ProjectConfig | null, mobile: MobileConfig | null, lane: Lane, state: string): DeviceSetup {
  const app = mobile?.app;
  return {
    hygiene: config?.hygiene ?? {},
    approval: app?.platform === 'ios' && app.scheme ? { scheme: app.scheme, bundleId: app.bundleId } : null,
    slim: { state, lane: lane.id, config },
    reverse: mobile && lane.device?.platform === 'android' ? reversePorts(mobile, lane) : new Map(),
  };
}

/**
 * The adb reverse rules `up` set on the lane's emulator, which `exec` puts back before its command and after it. adb
 * keeps an emulator's reverse rules on its transport, so a transport reset drops them. Maestro's `launchApp` pulls the
 * app's whole APK to the Mac to set its permissions, and on a busy emulator that stream can reset the transport.
 */
interface DeviceNetwork {
  device: ClaimedDevice;
  serial: string;
  wanted: ReadonlyMap<number, number>;
}

function deviceNetwork(config: MobileConfig | null, lane: Lane, dir: string): DeviceNetwork | null {
  const device = lane.device;
  if (!config || device?.platform !== 'android' || device.serial === null) return null;
  if ((readRowRecord(dir)?.reversed ?? []).length === 0) return null;
  const wanted = reversePorts(config, lane);
  return wanted.size === 0 ? null : { device, serial: device.serial, wanted };
}

/**
 * Puts back the rules missing on the lane's emulator once it answers, if `stillHeld` then says the lane holds it; false
 * when it didn't answer or adb failed.
 */
async function restoreDeviceNetwork(
  deps: EnvDeps,
  network: DeviceNetwork,
  reset: string,
  when: string,
  stillHeld?: () => boolean,
): Promise<boolean> {
  try {
    const restored = await restoreReverse(adbTools(deps, network.serial), network.wanted, reset, stillHeld);
    if (restored.size > 0) deps.log(`${TOOL} exec: ${describeRestored(restored, network.serial, when)}`);
    return true;
  } catch (error) {
    deps.log(
      `${TOOL} exec: could not restore adb reverse on ${network.serial} (${firstLine(error)}); ${CLI} doctor names the fix`,
    );
    return false;
  }
}

/** The lane as the registry has it now, touched for `action`; null once it has ended. Throws when the registry stays busy. */
function laneNow(deps: EnvDeps, state: string, ref: LaneRef, action: string): Lane | null {
  const registry = Registry.open({
    dir: state,
    processes: deps.processes,
    ports: deps.ports,
    clock: deps.clock,
    lockWaitMs: TOUCH_WAIT_MS,
  });
  try {
    return registry.touch(ref, action);
  } catch (error) {
    if (laneHasEnded(error)) return null;
    throw error;
  } finally {
    registry.close();
  }
}

function sameDevice(now: ClaimedDevice | null | undefined, device: ClaimedDevice): boolean {
  return now?.id === device.id && now.serial === device.serial;
}

/**
 * Whether the lane still holds `device` as it did, by id and serial; false, saying it `left` the device as the command
 * left it, when the registry can't be read.
 */
function holdsDevice(
  deps: EnvDeps,
  state: string,
  ref: LaneRef,
  action: string,
  device: ClaimedDevice,
  left: string,
  log: (line: string) => void = deps.log,
): () => boolean {
  return () => {
    let held: Lane | null;
    try {
      held = laneNow(deps, state, ref, action);
    } catch (error) {
      log(
        `${TOOL} exec: ${left} as the command left it, because whether lane ${ref.id} still holds it can't be read (${firstLine(error)})`,
      );
      return false;
    }
    return sameDevice(held?.device, device);
  };
}

/**
 * After the command: puts back the rules missing on the lane's emulator, waiting for it to answer, but only while the
 * lane still holds it, before the wait and again once it answers, since a released lane's emulator serial can name
 * another lane's emulator next.
 */
async function restoreAfterCommand(
  deps: EnvDeps,
  network: DeviceNetwork,
  state: string,
  ref: LaneRef,
  action: string,
): Promise<void> {
  const stillHeld = holdsDevice(deps, state, ref, action, network.device, `left adb reverse on ${network.serial}`);
  if (!stillHeld()) return;
  let rules: Map<number, number> | null;
  try {
    rules = await adbTools(deps, network.serial).reverses();
  } catch {
    rules = null;
  }
  if (rules && [...network.wanted].every(([devicePort, hostPort]) => rules.get(devicePort) === hostPort)) return;
  await restoreDeviceNetwork(deps, network, 'while the command ran', 'after the command', stillHeld);
}

/**
 * An `xcodebuild test-without-building` that ran no test ended its XCTest session 2.5 s after it started at the soonest
 * (Xcode 26.6, iOS 26.5).
 */
const SHORTEST_TEST_RUN_MS = 1000;
const LOCATION_WINDOW_MS = 60_000;
const LOCATION_READ_TIMEOUT_MS = 10_000;

/** The lane's own simulator and the hygiene `up` gave it, whose simulated location `exec` sets again after the command. */
interface DeviceLocation {
  sim: SimTools;
  device: ClaimedDevice;
  hygiene: HygieneOptions;
}

function deviceLocation(deps: EnvDeps, mobile: MobileConfig | null, lane: Lane, record: RowRecord): DeviceLocation | null {
  const device = lane.device;
  if (!deps.sim || device?.platform !== 'ios' || mobile?.platform !== 'ios') return null;
  if (record === null || (!('name' in record) && !upPlatforms(record).includes('ios'))) return null;
  return { sim: deps.sim, device, hygiene: mobile.hygiene };
}

/**
 * After the command: sets the hygiene location on the lane's simulator again when an XCTest session that ended in the
 * last LOCATION_WINDOW_MS of the command, such as a test run's, stopped its simulated location, as long as the simulator
 * is booted and the lane still holds it. A command shorter than SHORTEST_TEST_RUN_MS ran no test, and costs nothing here.
 * Says nothing when `quiet`, as the caller is gone or hung up.
 */
async function restoreLocationAfterCommand(
  deps: EnvDeps,
  location: DeviceLocation,
  ran: { start: Date; end: Date },
  state: string,
  ref: LaneRef,
  action: string,
  quiet: boolean,
): Promise<void> {
  if (ran.end.getTime() - ran.start.getTime() < SHORTEST_TEST_RUN_MS) return;
  const { sim, device } = location;
  const udid = device.id;
  const log = quiet ? () => undefined : deps.log;
  const since = new Date(Math.max(ran.start.getTime(), ran.end.getTime() - LOCATION_WINDOW_MS));
  const fix = `if ${CLI} doctor's hygiene line warns, ${upIt()} sets it again`;
  let stopped: boolean;
  try {
    if ((await sim.device(udid))?.state !== 'Booted') return;
    stopped = stoppedByTestSession(await sim.readLocationSimulation(udid, since, LOCATION_READ_TIMEOUT_MS));
  } catch (error) {
    log(
      `${TOOL} exec: could not read whether the command stopped the simulated location on ${udid} (${firstLine(error)}); ${fix}`,
    );
    return;
  }
  if (!stopped) return;
  if (!holdsDevice(deps, state, ref, action, device, `left the simulated location on ${udid}`, log)()) return;
  try {
    const report = await setHygieneLocation(sim, udid, location.hygiene);
    log(
      `${TOOL} exec: set the simulated location on ${udid} back to ${report.wanted}, which an XCTest session that ended while the command ran had stopped${report.unconfirmed ? `; locationd has not reported it back yet, as it reports a location only while an app is receiving one` : ''}`,
    );
  } catch (error) {
    log(
      `${TOOL} exec: could not set the simulated location on ${udid} back after an XCTest session that ended while the command ran stopped it (${firstLine(error)}); ${upIt()} sets it again`,
    );
  }
}
/**
 * The command's ANDROID_SERIAL when it gets an emulator: that one's, as its hooks get, unless the command is an exec run
 * inside a live loan of the lane's and the caller's names one of the loan's emulators, as a shard's does. A command that
 * gets no emulator in a lane with several phones or an Android one gets a serial that no phone has: with none, Gradle's
 * device tasks run on every emulator there is. In any other lane whose calls need names it gets none from its caller, whose
 * exec may have been for one.
 */
function withAndroidSerial(
  env: NodeJS.ProcessEnv,
  caller: NodeJS.ProcessEnv,
  { lane, names, bin, screens }: Pick<CommandLane, 'lane' | 'names' | 'bin' | 'screens'>,
  outer: Inherited | null,
): NodeJS.ProcessEnv {
  if (lane.device?.platform !== 'android') {
    const { ANDROID_SERIAL } = bin === null ? {} : noPhoneVariables(screens, lane);
    if (ANDROID_SERIAL !== undefined) return { ...env, ANDROID_SERIAL };
    return names ? without(env, ['ANDROID_SERIAL']) : env;
  }
  const asked = caller.ANDROID_SERIAL;
  const inLoan = outer !== null && outer.loan !== null;
  const kept = inLoan && asked !== undefined && outer.devices.includes(asked) ? asked : lane.device.serial;
  const next = { ...env };
  delete next.ANDROID_SERIAL;
  return kept === null ? next : { ...next, ANDROID_SERIAL: kept };
}

export const CALLER_POLL_MS = 1000;
export const CALLER_START_CHECK_MS = 10_000;
export const STOP_GRACE_MS = 5000;
const STOP_CHECK_MS = 100;
const EXITING_SETTLE_MS = 300;
const CALLER_GONE_EXIT = 128 + os.constants.signals.SIGHUP;

interface Caller {
  gone(): boolean;
}

function callerOf(deps: EnvDeps): Caller {
  const { system, clock } = deps;
  const parentPid = deps.parentPid ?? (() => process.ppid);
  const pid = parentPid();
  const above = sessionChain(system.processes, pid, deps.env).ancestors;
  let startsReadAt = clock.now();
  const startsDue = () => above.length > 0 && clock.now() - startsReadAt >= CALLER_START_CHECK_MS;
  return {
    gone: () => {
      if (parentPid() !== pid || above.some(p => !system.exists(p.pid))) return true;
      if (!startsDue()) return false;
      startsReadAt = clock.now();
      const now = system.runningWithParents(above.map(p => p.pid));
      return now !== undefined && above.some(p => endedOrReplaced(p, now.get(p.pid)));
    },
  };
}

function endedOrReplaced(recorded: ProcessInfo, now: Standing | undefined): boolean {
  return now === undefined || (now.start !== recorded.start && now.ppid !== recorded.ppid);
}

interface Exited {
  kind: 'exited';
  code: number;
  hungUp: boolean;
  /** False for a command that could not start. */
  started: boolean;
}

type Ending = Exited | { kind: 'caller-gone' };

export interface ExecOptions {
  /** The names of the phones and browsers of the lane the command is for: it runs once for each, at the same time. */
  on?: readonly string[];
  /**
   * What the command asks of the lane, and how to bring the lane up when the caller holds none or holds one not up for
   * its platform. Without it, exec refuses a caller with no lane.
   */
  door?: Door;
  /**
   * The simulators or emulators the command wants, the lane's own included: exec borrows the rest from the pool for as
   * long as the command runs, takes what it can get at once, and sets AGENTLANE_DEVICES, and AGENTLANE_APP to the file
   * `up` installed the lane's app from. Refused on a lane with no device.
   */
  devices?: number;
  /** Says why the command for one name did not run, and gives the code for it; without it, the error is thrown. */
  refused?: (error: unknown, deps: EnvDeps) => Promise<number>;
  /** Where the output of several commands goes, each line behind its name; the process's own when absent. */
  stdout?: (text: string) => void;
}

interface Held {
  lane: Lane;
  park: LanePark | null;
  screens: LaneScreen[];
}

function takeHeldLane(deps: EnvDeps, seat: LaneSeat): Held | null {
  const registry = Registry.open({
    dir: seat.state,
    processes: deps.processes,
    ports: deps.ports,
    devices: deps.devices,
    clock: deps.clock,
  });
  try {
    const lane = registry.takeBack(seat.owner, seat.worktree);
    if (!lane) return null;
    recordCall(seat.state, { id: lane.id, token: lane.token }, deps.clock.now());
    return { lane, park: registry.parkOf(lane.id), screens: registry.screens(lane.id) };
  } finally {
    registry.close();
  }
}

/** The caller's lane, awake, as every command of one `exec` finds it. */
interface Entered {
  caller: Caller;
  state: string;
  lane: Lane;
  record: UpRecord | null;
  screens: readonly LaneScreen[];
  /** Whether `up` runs this exec, in a hook or a resource of the lane. */
  inside: boolean;
  unwritten: ReturnType<typeof unwrittenConfig>;
  argv: readonly string[];
  call: ExecCall;
  /** The same call as what comes back for it goes by it. */
  wakeCall: WakeCall;
  /** What it was told of what came back. */
  heard: Set<string>;
  devices: number | undefined;
  platform: ProjectPlatform | undefined;
}

/** The phone or browser one command is for, and whether AGENTLANE_ON says so. */
interface Aim {
  screen: LaneScreen | null;
  told: boolean;
}

/**
 * Runs a command with the lane's environment and returns its exit code. With several names it runs once for each, at the
 * same time. When the process that started exec, or any process above it, goes away while the command runs, exec ends the
 * command and every process below it, and returns 129 as a hung-up command would.
 */
export async function execInLane(deps: EnvDeps, argv: readonly string[], options: ExecOptions = {}): Promise<number> {
  const atEnd: (() => Promise<void>)[] = [];
  try {
    return await oneCall(() => execute(deps, argv, options, atEnd));
  } finally {
    for (const end of atEnd) await end();
  }
}

async function execute(
  deps: EnvDeps,
  argv: readonly string[],
  options: ExecOptions,
  atEnd: (() => Promise<void>)[],
): Promise<number> {
  const [command, ...args] = argv;
  if (command === undefined) throw new UsageError('exec needs a command', `${CLI} exec -- <command> [args...]`);
  const caller = callerOf(deps);
  const ended = endingLane(deps.env);
  if (ended) return execForEnded(deps, caller, command, args, ended, options.devices);
  const folder = resolveFolder(deps.cwd);
  const owner = resolveOwner(deps.env, deps.processes, deps.selfPid);
  const state = stateDir(deps.env);
  const seat: LaneSeat = { state, owner, worktree: folder.worktree };
  let held = takeHeldLane(deps, seat);
  const { devices, door, on = [] } = options;
  const platform = door?.platform;
  const named = { on, platform, devices };
  const call = execCall(argv, devices, deps.env, deps.cwd);
  const inside = insideBringUp(deps, seat);
  const aimedAt = ({ lane, screens }: Pick<Held, 'lane' | 'screens'>) => {
    return { stateDir: state, lane, screens, inside, underExec: insideRun(deps, lane) !== null };
  };
  if (devices !== undefined && on.length === 0) refuseDevicesBefore(platform, held?.lane ?? null, deps.cwd);
  const settled = held !== null && settledByOuter(aimedAt(held), named, deps.env, call);
  if (door) {
    const asks = { ...door, platform: settled ? undefined : platform, needsLane: on.length > 0 };
    const result = await throughDoor(deps, seat, held?.lane ?? null, asks);
    if (result.kind === 'exit') return result.code;
    if (result.changed) held = takeHeldLane(deps, seat);
  }
  if (!held) {
    const wanted = PROJECT_PLATFORMS.find(p => on.includes(p));
    const up = upForApps(deps.cwd, on) ?? `${CLI} up${wanted === undefined ? '' : ` --platform ${wanted}`}`;
    throw new NotClaimed(
      `${describeOwner(owner)} holds no lane in ${folder.worktree}`,
      `${up}${on.length === 0 ? '' : '   (--on takes a phone or browser the lane has), then call again'}`,
    );
  }
  const unwritten = unwrittenConfig(readUpRecord(laneDir(state, held.lane.id)), deps.system);
  if (unwritten?.madeLane && !inside) throw new NotClaimed(`${unwritten.found}, and the command did not run`, unwritten.fix);
  let { screens } = held;
  let aims = aimsOf(aimedAt(held), named, deps.env, call);
  const entry = { stateDir: state, processes: deps.processes, clock: deps.clock, inside };
  const tell = (line: string) => {
    deps.log(`${TOOL} exec: ${line}`);
  };
  const names = aims.screens.length > 0 ? aims.screens.map(s => s.name) : null;
  const wakeCall: WakeCall = { names, takes: true, inside, failed: new Map() };
  const heard = new Set<string>();
  const entering = { entry, wake: upWaker(deps), log: tell, say: onceEach(heard, tell) };
  const lane = await enterFor(entering, held, wakeCall);
  if (held.park) {
    screens = readScreens(state, lane.id);
    aims = aimsOf(aimedAt({ lane, screens }), named, deps.env, call);
  }
  if (!inside && insideRun(deps, lane) === null) for (const line of idlePhoneLines(entry, lane.id, screens)) tell(line);
  const record = readUpRecord(laneDir(state, lane.id));
  const about = { inside, unwritten, argv, call, wakeCall, heard, devices, platform };
  const entered = { caller, state, lane, record, screens, ...about };
  const found = held.screens;
  /** Tells the caller of the app data on the phones the command is for, all of the lane's for null. */
  const tellOfData = (own: EnvDeps, screen: LaneScreen | null): DataSaid | null => {
    if (inside || insideRun(deps, lane) !== null) return null;
    const called = screen ? found.filter(s => s.row.id === screen.row.id && s.platform === screen.platform) : found;
    const data = dataOnPhones(entry, lane, { screens: found, called, heard });
    for (const line of data.lines) own.log(`${TOOL} exec: ${line}`);
    return data;
  };
  const aimed = (own: EnvDeps, screen: LaneScreen, together: Together | null): Promise<Ended> =>
    oneCall(async () => {
      aimAtScreen({ stateDir: state, screens, screen });
      try {
        const { screen: now, ...from } = await awake(own, entered, screen, atEnd);
        const data = tellOfData(own, screen);
        const ended = await execFor(own, { ...entered, ...from }, { screen: now, told: aims.told }, together);
        if (ended.code === 0) data?.told();
        return ended;
      } catch (error) {
        if (!options.refused) throw error;
        return { code: await options.refused(error, own), command: null };
      }
    });
  const [first = null, ...others] = aims.screens;
  if (first === null) {
    aimOn(null, plain => upForRow(state, lane, 'phone', plain));
    if (inside) return (await execFor(deps, entered, { screen: null, told: false }, null)).code;
    const { done, ...from } = await takePhone(deps, state, entered, null, {
      what: commandWords(argv),
      log: tell,
      call: wakeCall,
      heard,
    });
    atEnd.push(done);
    const data = tellOfData(deps, null);
    const { code } = await execFor(deps, { ...entered, ...from }, { screen: null, told: false }, null);
    if (code === 0) data?.told();
    return code;
  }
  if (others.length > 0) {
    const stdout = options.stdout ?? (text => process.stdout.write(text));
    const names = aims.screens.map(s => s.name);
    return forEachName(deps, names, stdout, (index, own, together) => aimed(own, aims.screens[index] ?? first, together));
  }
  return (await aimed(needsNames(screens) ? namedDeps(deps, first.name) : deps, first, null)).code;
}

/** A phone the command could reach, with what `exec` puts right on it. */
interface KeptPhone {
  ref: LaneRef;
  /** Does some work with what it prints aimed at this phone. */
  aimed: (work: () => Promise<void>) => Promise<void>;
  network: DeviceNetwork | null;
  /** Whether the emulator answered before the command. */
  answered: boolean;
  location: DeviceLocation | null;
}

/** After the command: puts back what it changed on each phone it could reach, one phone after another. */
async function tidyPhones(
  deps: EnvDeps,
  phones: readonly KeptPhone[],
  ran: { state: string; action: string; ending: Ending; commandStart: Date | null; quiet: boolean },
): Promise<void> {
  const { state, action, ending, commandStart, quiet } = ran;
  for (const { network, answered, ref, aimed } of phones) {
    if (network && answered) await aimed(() => restoreAfterCommand(deps, network, state, ref, action));
  }
  if (!commandStart || (ending.kind === 'exited' && !ending.started)) return;
  for (const { location, ref, aimed } of phones) {
    if (!location) continue;
    const during = { start: commandStart, end: location.sim.now() };
    await aimed(() => restoreLocationAfterCommand(deps, location, during, state, ref, action, quiet));
  }
}

function without(env: NodeJS.ProcessEnv, names: readonly string[]): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !names.includes(name)));
}

function commandWords([command = '']: readonly string[]): string {
  return `exec -- ${path.basename(command)}`;
}

/** The phone or browser a command named, with its lane, once `takePhone` has it ready; for a hook, as it is. */
async function awake(
  deps: EnvDeps,
  entered: Entered,
  screen: LaneScreen,
  atEnd: (() => Promise<void>)[],
): Promise<Pick<Entered, 'lane' | 'screens'> & { screen: LaneScreen }> {
  const { state, lane, screens, inside, argv, wakeCall: call, heard } = entered;
  if (inside) return { lane: screen.own ? screen.row : lane, screens, screen };
  const log = (line: string) => {
    deps.log(`${TOOL} exec: ${line}`);
  };
  const { done, ...taken } = await takePhone(deps, state, entered, screen, { what: commandWords(argv), log, call, heard });
  atEnd.push(done);
  const now = screenOnRow(taken.screens, screen);
  if (now?.state === 'running') return { lane: now.own ? now.row : taken.lane, screens: taken.screens, screen: now };
  throw new NotClaimed(`lane ${lane.id} no longer has ${screen.name}`, addCommand(state, lane, screen.name));
}

/** Runs the command for one phone or browser of the lane, or for none when it named none. */
async function execFor(deps: EnvDeps, entered: Entered, aim: Aim, together: Together | null): Promise<Ended> {
  const { caller, state, record, inside, unwritten, argv, call, devices } = entered;
  const [command = '', ...args] = argv;
  const dir = laneDir(state, entered.lane.id);
  const screens = entered.screens.map(s => (s.row.id === aim.screen?.row.id && s.name === aim.screen.name ? aim.screen : s));
  const seen = laneForCommand(state, entered.lane, record, screens, { named: aim.screen, platform: entered.platform });
  const { lane, phone, kept, browser: site, names } = seen;
  const callers = withoutOuter(deps.env, state, seen);
  const on = aim.told ? (aim.screen?.name ?? null) : null;
  if (devices !== undefined) refuseDevicesOn(lane, seen.platform);
  const registry = { dir: state, processes: deps.processes, clock: deps.clock };
  const ref = { id: lane.id, token: lane.token };
  touchLane(registry, ref, `exec: ${command}`);
  const { config, problem } = unwritten
    ? withoutConfig(inside ? unwritten.found : `${unwritten.found}. To fix: ${unwritten.fix}`, deps.log)
    : lenientConfig(seen.config ?? findProjectConfig(deps.cwd), seen, deps.log);
  const outerRun = insideRun(deps, lane);
  if (!inside && outerRun === null) sayGone(state, config, seen, aim, deps.log);
  const checked = {
    lane: phone ? lane : { ...lane, device: kept[0]?.row.device ?? null },
    config: config && names && !aim.screen ? { ...config, services: laneServices(config, laneUpFor(record)) } : config,
  };
  const check = outerRun !== null || inside ? null : new RunCheck(deps, checked.lane, dir, checked.config, argv, on);
  const phones = kept.map(({ row, dir: phoneDir, app, name, config: file }): KeptPhone => {
    const mobile = deviceConfig(config, row, app, file);
    return {
      ref: { id: row.id, token: row.token },
      aimed: work =>
        oneCall(() => {
          aimOn(names ? name : null, plain => upForRow(state, row, 'phone', plain));
          return work();
        }),
      network: deviceNetwork(mobile, row, phoneDir),
      location: deviceLocation(deps, mobile, row, readRowRecord(phoneDir)),
      answered: false,
    };
  });
  const tools = await phoneVariables({ ...deps, env: callers }, config, seen, problem);
  let env = laneEnvironment(callers, lane, config, dir, tools);
  if (seen.openPhones.length > 0) env = { ...env, ...noPhoneVariables(seen.screens, lane) };
  if (seen.openPhones.length > 1 && !aim.screen) env = without(env, [envName('PLATFORM')]);
  env = forItsApps(env, state, config, seen, aim.screen);
  if (!phone) env = without(env, [RUNNER_TOKEN_ENV]);
  if (on !== null && aim.screen) env = { ...env, [ON_ENV]: on, [envName('PLATFORM')]: aim.screen.platform };
  if (seen.openPhones.length + seen.openBrowsers.length > 0) env[EXEC_CALL_ENV] = `${call.start}\n${call.command}`;
  await Promise.all(
    phones.map(kept =>
      kept.aimed(async () => {
        if (!kept.network) return;
        const { device } = kept.network;
        const stillHeld = () => sameDevice(readLane(state, kept.ref, deps.lockWaitMs ?? BORROW_WAIT_MS)?.device, device);
        kept.answered = await restoreDeviceNetwork(deps, kept.network, 'since the last command', 'before the command', stillHeld);
      }),
    ),
  );
  const browser =
    site && hasBrowser(site)
      ? await laneBrowser({
          tools: deps.browser ?? realBrowserTools,
          stateDir: state,
          lane: site,
          config,
          url: webUrl(config, lane),
          env: callers,
          laneEnv: env,
          cwd: config?.dir ?? deps.cwd,
          log: line => {
            deps.log(`${TOOL} exec: ${line}`);
          },
        })
      : null;
  if (browser) env = { ...env, ...browserVariablesFor(seen, browser, aim.screen) };
  if (outerRun !== null) env = { ...env, [RUN_ENV]: outerRun };
  if (check) env = await check.begin(env, webUrlVariable(config, lane, env));

  if (devices !== undefined || together) {
    const refused = unrunnable(command, env, deps.cwd);
    if (refused) {
      const { code } = cannotRun(deps, refused);
      await check?.end(code, false, true);
      return { code, command: null };
    }
  }
  const stopTouching = keepTouching(registry, ref, `exec: ${command}`, deps.heartbeatMs);
  let lending: Lending | null = null;
  let commandStart: Date | null = null;
  let ending: Ending | null = null;
  try {
    let outer: Inherited | null = null;
    if (phone && devices !== undefined) {
      lending = await lendDevices(
        deps,
        state,
        phone.row,
        devices,
        deviceSetup(config, deviceConfig(config, phone.row, phone.app), phone.row, state),
      );
      if (lending.kind === 'stopped') {
        await check?.end(lending.code, false, true);
        return { code: lending.code, command: null };
      }
      const phoneRef = { id: phone.row.id, token: phone.row.token };
      if (lending.loan !== null) refuseLostDevice(lane, readLane(state, phoneRef, deps.lockWaitMs ?? BORROW_WAIT_MS));
      const app = upAppFile(readRowRecord(phone.dir), lane, deviceConfig(config, lane, phone.app));
      if ('why' in app) deps.log(`${TOOL} exec: the command gets no ${APP_ENV}, because ${untrustedReason(app)}`);
      env = {
        ...env,
        [DEVICES_ENV]: lending.ids.join(','),
        ...(lending.loan === null ? {} : { [LOAN_ENV]: lending.loan }),
        ...('file' in app ? { [APP_ENV]: app.file } : {}),
      };
    } else if (phone) {
      outer = inheritedDevices(deps, state, phone.row);
      if (outer) {
        const app = upAppFile(readRowRecord(phone.dir), lane, deviceConfig(config, lane, phone.app));
        const inherited = deps.env[APP_ENV];
        const kept = 'file' in app && inherited === app.file;
        if (inherited !== undefined && !kept) {
          const why =
            'why' in app ? untrustedReason(app) : `${inherited} is not the file up installed the lane's app from, ${app.file}`;
          deps.log(`${TOOL} exec: the command gets no ${APP_ENV}, because ${why}`);
        }
        env = {
          ...env,
          [DEVICES_ENV]: outer.devices.join(','),
          ...(outer.loan === null ? {} : { [LOAN_ENV]: outer.loan }),
          ...(kept ? { [APP_ENV]: app.file } : {}),
        };
      }
    }
    env = withAndroidSerial(env, deps.env, seen, outer);
    const lent = lending?.kind === 'lent' && lending.loan !== null ? `giving back the borrowed ${deviceNoun(lane)}s` : null;
    await together?.ready();
    const lost = aim.screen && lostMeanwhile(state, entered.lane, aim.screen, deps.lockWaitMs ?? BORROW_WAIT_MS);
    if (lost) {
      await check?.end(EXIT_NOT_CLAIMED, false, true);
      throw lost;
    }
    commandStart = phones.find(p => p.location)?.location?.sim.now() ?? null;
    ending = await run(deps, caller, command, args, env, { before: lent, output: together?.output ?? null });
  } finally {
    const quiet = ending !== null && (ending.kind === 'caller-gone' || ending.hungUp);
    if (ending !== null) await tidyPhones(deps, phones, { state, action: `exec: ${command}`, ending, commandStart, quiet });
    stopTouching();
    if (lending?.kind === 'lent') lending.giveBack(quiet);
  }
  if (ending.kind === 'caller-gone') {
    await check?.cutShort(CALLER_GONE_EXIT);
    return { code: CALLER_GONE_EXIT, command: CALLER_GONE_EXIT };
  }
  const { code } = ending;
  const result = (await check?.end(code, ending.started, ending.hungUp)) ?? { exit: code, wrong: false };
  try {
    touchLane(registry, ref, `exec: ${command}`);
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
  }
  const looked = browser && seen.openBrowsers.length === 0 ? browser : null;
  if (code !== 0 && !result.wrong && looked && (await looked.control.isOpen().catch(() => false))) {
    const which = names && site ? (screens.find(s => s.row.id === site.id && !isPhone(s))?.name ?? null) : null;
    const label = [command, ...args].join(' ');
    const kept = await keepFailureEvidence(looked.control, evidenceDir(dir), label, new Date(), which);
    deps.log(
      `${TOOL} exec: ${command} exited ${String(code)}; kept ${which === null ? "the lane's browser" : `the lane's browser ${which}`} as it was in ${kept.dir}: ${kept.files.map(f => path.basename(f)).join(', ') || 'nothing could be read'}${kept.problems.length > 0 ? ` (${kept.problems.join('; ')})` : ''}`,
    );
  }
  return { code: result.exit, command: ending.started ? code : null };
}

/** Runs the command of an exec in a ready check run for the teardown of a lane that has ended, which holds nothing to look up. */
async function execForEnded(
  deps: EnvDeps,
  caller: Caller,
  command: string,
  args: readonly string[],
  ended: { lane: string; env: NodeJS.ProcessEnv },
  devices: number | undefined,
): Promise<number> {
  if (devices !== undefined) {
    throw new NotClaimed(
      `lane ${ended.lane} has ended, and this check runs for its teardown, so there is no device to add to`,
      "leave --devices out of the shared service's ready",
    );
  }
  const ending = await run(deps, caller, command, args, ended.env, { before: null, output: null });
  return ending.kind === 'caller-gone' ? CALLER_GONE_EXIT : ending.code;
}

/**
 * Refuses to start the command under `exec --devices` once `now`, the lane as the registry has it after the borrowed
 * devices were prepared, no longer holds the device it held before: the lane was released meanwhile, and its device's
 * id, or its emulator's serial, can name another lane's.
 */
function refuseLostDevice(before: Lane, now: Lane | null): void {
  const device = before.device;
  if (!device || sameDevice(now?.device, device)) return;
  const noun = deviceNoun(before);
  throw new NotClaimed(
    `lane ${before.id} no longer holds its ${noun} ${device.serial ?? device.name}, which it gave back while exec prepared the borrowed ${noun}s, so exec gave those back too and the command did not run`,
    `run the command under ${CLI} exec again, which brings the lane up first`,
  );
}

const EXIT_NOT_CLAIMED = 3;

/**
 * Why the command for `screen` can't start any more; null while the lane still has it as it was when exec prepared the
 * command. Meanwhile it may have been given back or put away, and its id or its emulator's serial can name another lane's.
 */
function lostMeanwhile(state: string, lane: Lane, screen: LaneScreen, lockWaitMs: number): NotClaimed | null {
  const { name, row } = screen;
  const now = readScreens(state, lane.id, lockWaitMs).find(s => s.row.id === row.id && s.name === name);
  const still = now?.state === 'running' && sameScreen(now, screen);
  if (still && (!isPhone(screen) || now.row.device?.serial === row.device?.serial)) return null;
  return new NotClaimed(
    `lane ${lane.id} gave ${name} back while exec prepared the command for it, so that command did not run`,
    addCommand(state, lane, name),
  );
}

/** Why a command can't start, with the code a shell exits with for it: 127 when it isn't there, 126 when it can't run. */
interface Unrunnable {
  code: 126 | 127;
  why: string;
}

const DEFAULT_PATH = '/usr/bin:/bin';

function statOf(file: string): fs.Stats | null {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
}

function executable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Why `command` would not start from `cwd`, found as a shell finds it: as a path from `cwd` when it has a slash, and
 * otherwise as the first executable file of that name in a PATH folder, an empty or relative one taken from `cwd`. Null
 * when it would start.
 */
function unrunnable(command: string, env: NodeJS.ProcessEnv, cwd: string): Unrunnable | null {
  const missing: Unrunnable = { code: 127, why: `${command}: command not found` };
  const denied = (file: string, stat: fs.Stats): Unrunnable => ({
    code: 126,
    why: `${command}: permission denied, because ${file} is ${stat.isFile() ? 'not executable' : 'not a file'}`,
  });
  if (command.includes('/')) {
    const file = path.resolve(cwd, command);
    const stat = statOf(file);
    if (!stat) return missing;
    return stat.isFile() && executable(file) ? null : denied(file, stat);
  }
  let first: Unrunnable | null = null;
  for (const dir of (env.PATH ?? DEFAULT_PATH).split(path.delimiter)) {
    const file = path.resolve(cwd, dir, command);
    const stat = statOf(file);
    if (!stat?.isFile()) continue;
    if (executable(file)) return null;
    first ??= denied(file, stat);
  }
  return first ?? missing;
}

function cannotRun(deps: EnvDeps, refused: Unrunnable): Exited {
  deps.log(`${TOOL} exec: ${refused.why}`);
  return { kind: 'exited', code: refused.code, hungUp: false, started: false };
}

interface Running {
  /** What exec does once the command has ended that no process of it may outlive, in words; null for nothing. */
  before: string | null;
  /** Where its output goes, when it runs beside others; null for a command that has exec's own input and output. */
  output: Output | null;
}

/** How long exec waits, once a command with `output` and its session have ended, for the last of what they wrote. */
const OUTPUT_WAIT_MS = 1000;

/**
 * Runs the command. With devices to give back after it, or `output` to pass on beside another command's, it runs in a
 * session of its own, which exec ends whole once the command has ended. In a session, SIGINT, SIGTERM and SIGHUP to exec
 * go to every process of the command. Otherwise the command shares exec's process group, so a terminal's Ctrl-C reaches
 * it directly, and SIGTERM to exec goes to the command.
 */
function run(
  deps: EnvDeps,
  caller: Caller,
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  { before, output }: Running,
): Promise<Ending> {
  const apart = before !== null || output !== null;
  if (caller.gone()) return Promise.resolve({ kind: 'caller-gone' });
  const graceMs = deps.stopGraceMs ?? STOP_GRACE_MS;
  return new Promise((resolve, reject) => {
    const child = apart
      ? spawn('/bin/sh', ['-c', sessionScript(graceMs), 'sh', command, ...args], {
          cwd: deps.cwd,
          env,
          stdio: output ? ['ignore', 'pipe', 'pipe', 'pipe'] : ['inherit', 'inherit', 'inherit', 'pipe'],
          detached: true,
        })
      : spawn(command, args, { cwd: deps.cwd, env, stdio: 'inherit' });
    const said = output ? passOn(child, output) : null;
    const session = apart ? sessionOf(deps.system, child) : null;
    let hungUp = false;
    const forward = (signal: NodeJS.Signals) => {
      if (signal === 'SIGHUP') hungUp = true;
      if (session) session.signal(signal);
      else child.kill(signal);
    };
    const ignore = () => undefined;
    const onInterrupt = session ? forward : ignore;
    process.on('SIGINT', onInterrupt);
    process.on('SIGTERM', forward);
    if (session) process.on('SIGHUP', forward);
    let stopping: Promise<void> | null = null;
    const watch = setInterval(() => {
      if (!caller.gone()) return;
      clearInterval(watch);
      stopping = stopTree(deps.system, child, graceMs);
    }, deps.callerPollMs ?? CALLER_POLL_MS);
    const done = () => {
      clearInterval(watch);
      process.off('SIGINT', onInterrupt);
      process.off('SIGTERM', forward);
      process.off('SIGHUP', forward);
    };
    child.once('error', error => {
      done();
      session?.close();
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'EACCES') {
        reject(error);
        return;
      }
      const fallback: Unrunnable =
        code === 'ENOENT'
          ? { code: 127, why: `${command}: command not found` }
          : { code: 126, why: `${command}: permission denied` };
      resolve(cannotRun(deps, unrunnable(command, env, deps.cwd) ?? fallback));
    });
    child.once(session ? 'exit' : 'close', (code: number | null, signal: NodeJS.Signals | null) => {
      done();
      const ended: Promise<Ending> = stopping
        ? stopping.then(() => ({ kind: 'caller-gone' }))
        : Promise.resolve({
            kind: 'exited',
            code: code ?? 128 + (signal ? os.constants.signals[signal] : 0),
            hungUp,
            started: true,
          });
      if (!session) {
        ended.then(resolve, reject);
        return;
      }
      ended
        .then(async ending => {
          const left = await session.stop(graceMs);
          if (left.length > 0 && ending.kind === 'exited' && !ending.hungUp) {
            deps.log(
              `${TOOL} exec: stopped ${String(left.length)} process${left.length === 1 ? '' : 'es'} the command left running (pid ${left.join(', ')})${before === null ? '' : ` before ${before}`}`,
            );
          }
          await said?.();
          return ending;
        })
        .then(resolve, reject);
    });
  });
}

/**
 * Passes on what the command writes, a line at a time. Once nobody reads it any more, the command's own next write fails,
 * as for a command that writes there itself. What this returns waits for the end of the output, and gives up on a process
 * outside the command's session that still has it open.
 */
function passOn({ stdout, stderr }: ChildProcess, output: Output): () => Promise<void> {
  const streams = [stdout, stderr].flatMap(stream => (stream ? [stream] : []));
  const ends = streams.map(stream => new Promise(resolve => stream.once('close', resolve)));
  if (stdout) byLine(stdout, output.stdout);
  if (stderr) byLine(stderr, output.stderr);
  for (const [stream, unread] of [
    [stdout, output.unread.stdout],
    [stderr, output.unread.stderr],
  ] as const) {
    const cut = () => stream?.destroy();
    if (unread.aborted) cut();
    unread.addEventListener('abort', cut);
    stream?.once('close', () => {
      unread.removeEventListener('abort', cut);
    });
  }
  return async () => {
    const gaveUp = sleep(OUTPUT_WAIT_MS, undefined, { ref: false });
    await Promise.race([Promise.all(ends), gaveUp]);
    for (const stream of streams) stream.destroy();
    await Promise.all(ends);
  };
}

/**
 * The script that starts a command in a session of its own: a watcher, reading fd 3, and the command,
 * which `exec "$@"` runs as the session's leader without fd 3. The other end of fd 3 is exec's, so the watcher reads
 * the end of it once exec has ended by any means, and then stops the session, as exec would have: SIGTERM, then after
 * the grace SIGKILL. It ignores SIGINT, SIGHUP and SIGTERM, so a signal exec forwards to the session leaves it there.
 * Its pid is the first line on fd 3.
 */
function sessionScript(graceMs: number): string {
  const seconds = Math.max(1, Math.ceil(graceMs / 1000));
  const watcher = `trap '' INT HUP TERM; read -r line <&3; kill -TERM 0; sleep ${String(seconds)}; kill -KILL 0`;
  return `( ( ${watcher} ) </dev/null >/dev/null 2>&1 & echo "$!" >&3 ) 3<&3\nexec "$@" 3<&-`;
}

interface Session {
  signal: (signal: NodeJS.Signals) => void;
  /**
   * Ends every process of the session, the watcher last; the pids, other than the watcher's, still running when it
   * signalled them, once those already on their way out have had a moment to go.
   */
  stop: (graceMs: number) => Promise<number[]>;
  close: () => void;
}

const KILL_ROUNDS = 5;
const WATCHER_WAIT_MS = 500;

function sessionOf(system: ServiceSystem, child: ChildProcess): Session {
  const pgid = child.pid ?? 0;
  const leads = Number.isSafeInteger(pgid) && pgid > 1;
  const end = child.stdio[3];
  const socket = end instanceof Socket ? end : null;
  let watcher: number | null = null;
  let heard = '';
  let watcherKnown: () => void = () => undefined;
  const known = new Promise<void>(resolve => {
    watcherKnown = resolve;
  });
  socket?.setEncoding('utf8');
  socket?.on('data', (chunk: string) => {
    heard += chunk;
    const line = /^(\d+)\n/.exec(heard)?.[1];
    if (watcher === null && line !== undefined && Number(line) > 1) {
      watcher = Number(line);
      watcherKnown();
    }
  });
  socket?.on('error', () => undefined);
  socket?.unref();
  const members = () => (leads ? system.groupMembers(pgid) : []);
  const close = () => {
    socket?.destroy();
  };
  return {
    signal: signal => {
      if (leads) system.signalGroup(pgid, signal);
    },
    stop: async graceMs => {
      if (socket && watcher === null) {
        await Promise.race([known, new Promise(resolve => setTimeout(resolve, WATCHER_WAIT_MS).unref())]);
      }
      const others = () => members()?.filter(pid => pid !== watcher);
      let found = others() ?? [];
      const settled = Date.now() + EXITING_SETTLE_MS;
      while (found.length > 0 && Date.now() < settled) {
        await sleep(STOP_CHECK_MS);
        found = others() ?? found;
      }
      let left = found;
      if (found.length > 0) {
        if (leads) system.signalGroup(pgid, 'SIGTERM');
        const deadline = Date.now() + graceMs;
        while (left.length > 0 && Date.now() < deadline) {
          await sleep(Math.min(STOP_CHECK_MS, Math.max(0, deadline - Date.now())));
          left = others() ?? left;
        }
      }
      for (let round = 0; round < KILL_ROUNDS && (members()?.length ?? 1) > 0; round++) {
        if (leads) system.signalGroup(pgid, 'SIGKILL');
        await sleep(STOP_CHECK_MS);
      }
      close();
      return found;
    },
    close,
  };
}

interface Tracked {
  pid: number;
  start: string | null;
}

function track(system: ServiceSystem, pids: readonly number[]): Tracked[] {
  const starts = system.running(pids);
  if (!starts) return pids.map(pid => ({ pid, start: null }));
  return pids.flatMap(pid => {
    const start = starts.get(pid);
    return start === undefined ? [] : [{ pid, start }];
  });
}

function stillRunning(system: ServiceSystem, tracked: readonly Tracked[]): Tracked[] {
  if (tracked.length === 0) return [];
  const starts = system.running(tracked.map(p => p.pid));
  if (!starts) return [...tracked];
  return tracked.filter(p => {
    const start = starts.get(p.pid);
    return start !== undefined && (p.start === null || start === p.start);
  });
}

async function stopTree(system: ServiceSystem, child: ChildProcess, graceMs: number): Promise<void> {
  const root = child.pid;
  if (root === undefined) return;
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  const below = track(
    system,
    (system.descendants(root) ?? []).map(d => d.pid),
  );
  child.kill('SIGTERM');
  for (const p of below) system.signal(p.pid, 'SIGTERM');
  const deadline = Date.now() + graceMs;
  let left = stillRunning(system, below);
  while ((left.length > 0 || !exited()) && Date.now() < deadline) {
    await sleep(Math.min(STOP_CHECK_MS, Math.max(0, deadline - Date.now())));
    left = stillRunning(system, left);
  }
  if (left.length === 0 && exited()) return;
  const doomed = new Set(left.map(p => p.pid));
  for (const pid of exited() ? [...doomed] : [root, ...doomed]) {
    for (const d of system.descendants(pid) ?? []) doomed.add(d.pid);
  }
  child.kill('SIGKILL');
  for (const pid of doomed) system.signal(pid, 'SIGKILL');
}
