import fs from 'node:fs';
import path from 'node:path';
import { CLI } from '../name.ts';
import { onIt, upIt } from '../printed.ts';
import type { AdbTools } from './adb.ts';
import { requireEmulatorBooted } from './android.ts';
import { DeviceStateError, requireBooted } from './common.ts';
import { setHygieneLocation, type HygieneOptions, type HygieneStepReport } from './hygiene.ts';
import type { SimTools } from './tools.ts';
import { SPRINGBOARD_READY_LINE } from './xcrun.ts';

export const APP_STOP_WAIT_MS = 10_000;
export const SPRINGBOARD_READY_WAIT_MS = 20_000;
const STOP_POLL_MS = 100;
const READY_POLL_MS = 500;

/** The build `up` installed the app from, which reset-app installs when the app is missing; or why there is none to trust. */
export type UpBuild = { file: string } | { why: string; fix: string };

export interface ResetAppOptions {
  udid: string;
  bundleId: string;
  upBuild: () => UpBuild;
  hygiene: HygieneOptions;
  /** The folder that holds a copy of the installed build while the app is removed. */
  scratch: string;
  /** Launches the app the lane's way, and says how. */
  launch: () => Promise<string>;
  /** Signs in to the launched app the lane's way, and says how; a lane without a way skips it. */
  signIn?: () => Promise<string>;
  /** Whether nobody signs in after it, so that a sign-in in the app's defaults, which outlast the app, has to go too. */
  leavesSignedOut?: boolean;
  stopWaitMs?: number;
  readyWaitMs?: number;
}

export interface ResetAppReport {
  /** The installed bundle's folder name, which went back in. */
  build: string;
  /** The file reset-app installed the app from because the app was missing. */
  installedMissing: string | undefined;
  /** From SpringBoard's SIGTERM until it could launch apps. */
  readyMs: number;
  /** The signal the SpringBoard before ended by, as the next one logged it. */
  exitSignal: string | undefined;
  location: HygieneStepReport;
  launched: string;
  signedIn: string | undefined;
  ms: number;
}

export class ResetAppError extends DeviceStateError {
  override name = 'ResetAppError';
}

function again(): string {
  return `run ${CLI} device${onIt()} reset-app again`;
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

async function stopApp(tools: SimTools, udid: string, bundleId: string, waitMs: number): Promise<void> {
  const from = tools.now().getTime();
  await tools.terminate(udid, bundleId);
  while (await tools.appRunning(udid, bundleId)) {
    if (tools.now().getTime() - from >= waitMs) {
      // A SpringBoard restarted while the app runs goes on handing the app the scene it had, so the app restores the
      // state it saved before (iOS 26.5).
      throw new ResetAppError(
        `${bundleId} was still running on ${udid} ${seconds(waitMs)} after it was told to stop, so reset-app did not restart SpringBoard: a restart with the app running keeps the app's old scene`,
        `A debugger attached to the app keeps it running: detach it, then ${again()}`,
      );
    }
    await tools.sleep(STOP_POLL_MS);
  }
}

async function restartSpringBoard(
  tools: SimTools,
  udid: string,
  waitMs: number,
): Promise<{ readyMs: number; exitSignal: string | undefined }> {
  const killedAt = tools.now();
  await tools.restartSpringBoard(udid);
  for (;;) {
    await tools.sleep(READY_POLL_MS);
    const events = await tools.readSpringBoardEvents(udid, killedAt);
    const ready = events.find(e => e.kind === 'ready');
    if (ready) {
      const exited = events.find(e => e.kind === 'exited');
      return {
        readyMs: ready.at.getTime() - killedAt.getTime(),
        exitSignal: exited?.kind === 'exited' ? exited.signal : undefined,
      };
    }
    if (tools.now().getTime() - killedAt.getTime() >= waitMs) {
      throw new ResetAppError(
        `SpringBoard on ${udid} did not log "${SPRINGBOARD_READY_LINE}" within ${seconds(waitMs)} of its restart, so reset-app left the location as it was and did not launch the app`,
        `${upIt()} launches the app and sets the location once SpringBoard is back`,
      );
    }
  }
}

async function step<T>(doing: string, work: () => Promise<T>, fix: string): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ResetAppError) throw error;
    throw new ResetAppError(`reset-app failed ${doing}: ${error instanceof Error ? error.message : String(error)}`, fix);
  }
}

async function signIn(work: () => Promise<string>, bundleId: string): Promise<string> {
  try {
    return await work();
  } catch (error) {
    throw new ResetAppError(
      `${error instanceof Error ? error.message : String(error)}\nreset-app had given ${bundleId} a clean start and launched it, but it is not signed in: fix this, then ${again()}`,
    );
  }
}

function trustedBuild(upBuild: () => UpBuild, pkg: string, device: string): string {
  const build = upBuild();
  if ('file' in build) return build.file;
  throw new ResetAppError(
    `${pkg} is not installed on ${device}, and there is no build reset-app can trust to install: ${build.why}`,
    build.fix,
  );
}

function missingFix(pkg: string): string {
  return `${pkg} was missing before reset-app ran; ${again()}`;
}

interface CleanStart {
  readyMs: number;
  exitSignal: string | undefined;
  location: HygieneStepReport;
  launched: string;
  signedIn: string | undefined;
}

async function startInstalledClean(tools: SimTools, options: ResetAppOptions, stopWaitMs: number): Promise<CleanStart> {
  const { udid, bundleId } = options;
  const relaunch = `${upIt()} launches the app and sets the location again`;
  await step("resetting the simulator's keychain", () => tools.resetKeychain(udid), relaunch);
  if (await tools.appRunning(udid, bundleId)) await stopApp(tools, udid, bundleId, stopWaitMs);
  if (options.leavesSignedOut) {
    await step("clearing the app's defaults", () => tools.deleteAppDefaults(udid, bundleId), relaunch);
  }
  const restart = await step(
    'restarting SpringBoard',
    () => restartSpringBoard(tools, udid, options.readyWaitMs ?? SPRINGBOARD_READY_WAIT_MS),
    relaunch,
  );
  const location = await step('setting the location again', () => setHygieneLocation(tools, udid, options.hygiene), relaunch);
  const launched = await step('launching the app', options.launch, `${upIt()} launches it`);
  const signedIn = options.signIn && (await signIn(options.signIn, bundleId));
  return { ...restart, location, launched, signedIn };
}

/**
 * Gives the app a clean start without erasing the simulator: stops it, removes it and installs the same build again,
 * resets the keychain, restarts SpringBoard and waits until it can launch apps, sets the location again, launches
 * the app with `launch` and then signs in with `signIn`. With the app missing, it installs the build `up` installed
 * instead, when `upBuild` trusts it: unchanged since, and recorded as a build of the lane's app.
 */
export async function resetApp(tools: SimTools, options: ResetAppOptions): Promise<ResetAppReport> {
  const { udid, bundleId } = options;
  const started = tools.now().getTime();
  await requireBooted(tools, udid);
  const stopWaitMs = options.stopWaitMs ?? APP_STOP_WAIT_MS;
  const container = await tools.appContainer(udid, bundleId);
  if (container === undefined) {
    const file = trustedBuild(options.upBuild, bundleId, udid);
    await step("installing the lane's build", () => tools.installApp(udid, file), missingFix(bundleId));
    const clean = await startInstalledClean(tools, options, stopWaitMs);
    return { build: path.basename(file), installedMissing: file, ...clean, ms: tools.now().getTime() - started };
  }
  fs.mkdirSync(options.scratch, { recursive: true });
  const copies = fs.mkdtempSync(path.join(options.scratch, 'reset-app-'));
  const build = path.join(copies, path.basename(container));
  let removing = false;
  let installed = false;
  try {
    await step(
      'copying the installed build',
      () => fs.promises.cp(container, build, { recursive: true, mode: fs.constants.COPYFILE_FICLONE, verbatimSymlinks: true }),
      `nothing on the simulator changed; make room in ${options.scratch}, then ${again()}`,
    );
    await stopApp(tools, udid, bundleId, stopWaitMs);
    const putBack = `the build is kept in ${build}: 'xcrun simctl install ${udid} ${build}' puts it back, then ${upIt()} launches it`;
    removing = true;
    await step('removing the app', () => tools.uninstallApp(udid, bundleId), putBack);
    await step('installing its build again', () => tools.installApp(udid, build), putBack);
    installed = true;
    const clean = await startInstalledClean(tools, options, stopWaitMs);
    return { build: path.basename(container), installedMissing: undefined, ...clean, ms: tools.now().getTime() - started };
  } finally {
    if (!removing || installed) fs.rmSync(copies, { recursive: true, force: true });
  }
}

export interface ResetAndroidAppOptions {
  pkg: string;
  upBuild: () => UpBuild;
  /** Launches the app the lane's way, and says how. */
  launch: () => Promise<string>;
  /** Signs in to the launched app the lane's way, and says how; a lane without a way skips it. */
  signIn?: () => Promise<string>;
}

export interface ResetAndroidAppReport {
  /** The file reset-app installed the app from because the app was missing. */
  installedMissing: string | undefined;
  launched: string;
  signedIn: string | undefined;
  ms: number;
}

/**
 * Gives the app a clean start on an emulator: stops it, clears its data with the package manager, which also takes
 * back its runtime permissions, launches it with `launch` and then signs in with `signIn`. With the app missing, it
 * installs the build `up` installed instead, when `upBuild` trusts it: unchanged since, and recorded as a build of the
 * lane's app.
 */
export async function resetAndroidApp(adb: AdbTools, options: ResetAndroidAppOptions): Promise<ResetAndroidAppReport> {
  const { pkg } = options;
  const started = adb.now().getTime();
  await requireEmulatorBooted(adb);
  let installedMissing: string | undefined;
  if (await adb.appInstalled(pkg)) {
    await step('stopping the app', () => adb.forceStop(pkg), `its data is as it was; ${again()}`);
    await step(
      "clearing the app's data",
      () => adb.clearData(pkg),
      `${pkg} is stopped, with its data as far as pm clear got; ${again()}`,
    );
  } else {
    const file = trustedBuild(options.upBuild, pkg, adb.serial);
    await step("installing the lane's build", () => adb.install(file), missingFix(pkg));
    installedMissing = file;
  }
  const launched = await step(
    'launching the app',
    options.launch,
    `${pkg}'s data is ${installedMissing === undefined ? 'cleared' : 'that of a fresh install'}, and it may not be running; ${upIt()} launches it`,
  );
  const signedIn = options.signIn && (await signIn(options.signIn, pkg));
  return { installedMissing, launched, signedIn, ms: adb.now().getTime() - started };
}
