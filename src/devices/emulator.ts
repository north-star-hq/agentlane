import { execFile, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { systemClock, type Clock } from '../clock.ts';
import { rotateLog } from '../disk-limits.ts';
import { JAVA_HOME_ENV } from '../hooks/env.ts';
import { EMULATOR_NAME_PREFIX, FORMER } from '../name.ts';
import { identityOf, systemProcesses, type ProcessIdentity } from '../processes.ts';
import { emulatorSerial, STOCK_EMULATOR_MB } from '../registry/config.ts';
import { listed } from '../registry/format.ts';
import { isPoolName } from '../registry/paths.ts';
import { UsageError } from '../registry/refusal.ts';
import type { DeviceMemory } from '../registry/memory.ts';
import type { BackendDevice, BootWatch, DeviceBackend, DeviceSpec, SpecRequest } from './backend.ts';
import { DeviceBackendError, DeviceRunningError } from './backend.ts';
import { parsePackages } from './common.ts';
import { SLIMMABLE_PACKAGES, turnOnAndSaveCommand } from './slim-android.ts';
import {
  awakeAge,
  awakeTimer,
  macWokeAt,
  savedWithoutSmallPackets,
  settingsOf,
  SMALL_MEMORY_MB,
  startFlags,
  stillRuns,
  watchedStarts,
  type StartSettings,
  type WatchedStart,
} from './watched-start.ts';

export const MAESTRO_DRIVER_PACKAGE = 'dev.mobile.maestro';
export const DEFAULT_DEVICE_PROFILE = 'pixel_8';
export const EMULATOR_FLAGS = ['-no-window', '-no-audio', '-no-boot-anim'] as const;
/** Starts Android from cold, and still has the emulator save its state when it stops. */
const COLD_FLAG = '-no-snapshot-load';

const BOOT_TIMEOUT_MS = 300_000;
/**
 * How old a start with agentlane's settings is when silence from its Android means a hang: twice the 75 s the slowest
 * healthy one on the GPU took to answer adb, on a Mac at a load of 380. It leaves as long again of BOOT_TIMEOUT_MS for a
 * start without them, which took up to 125 s there.
 */
const HUNG_AFTER_MS = 150_000;
/** How long a claim listens to an emulator it finds running, whose Android may have answered with no claim there to hear it. */
const LISTEN_MS = 60_000;
/** How long a boot goes on before its caller hears that it does. */
const SLOW_BOOT_MS = 30_000;
const STOP_TIMEOUT_MS = 60_000;
export const EMULATOR_LOG_MAX_BYTES = 5 * 1024 * 1024;
const execFileAsync = promisify(execFile);

export interface AndroidSdk {
  root: string;
  adb: string;
  emulator: string;
  avdmanager: string | null;
  avdHome: string;
}

export interface SystemImage {
  id: string;
  api: string;
  tag: string;
  tagName: string;
  abi: string;
}

export interface Avd {
  name: string;
  deviceType: string;
  runtime: string;
  ini: string;
  dir: string;
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function listDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function homeOf(env: NodeJS.ProcessEnv): string {
  return env.HOME && path.isAbsolute(env.HOME) ? env.HOME : os.homedir();
}

export function parseProperties(text: string): Map<string, string> {
  const props = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq <= 0 || line.trimStart().startsWith('#')) continue;
    props.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  return props;
}

function readProperties(file: string): Map<string, string> {
  try {
    return parseProperties(fs.readFileSync(file, 'utf8'));
  } catch {
    return new Map();
  }
}

export function avdHome(env: NodeJS.ProcessEnv): string {
  if (env.ANDROID_AVD_HOME) return env.ANDROID_AVD_HOME;
  if (env.ANDROID_USER_HOME) return path.join(env.ANDROID_USER_HOME, 'avd');
  return path.join(env.ANDROID_SDK_HOME ?? homeOf(env), '.android', 'avd');
}

export function findAndroidSdk(env: NodeJS.ProcessEnv): AndroidSdk | null {
  const home = homeOf(env);
  const roots = [
    env.ANDROID_HOME,
    env.ANDROID_SDK_ROOT,
    path.join(home, 'Library', 'Android', 'sdk'),
    path.join(home, 'Android', 'Sdk'),
  ];
  for (const root of roots) {
    if (!root || !path.isAbsolute(root)) continue;
    const adb = path.join(root, 'platform-tools', 'adb');
    const emulator = path.join(root, 'emulator', 'emulator');
    if (!isFile(adb) || !isFile(emulator)) continue;
    const versions = listDir(path.join(root, 'cmdline-tools')).sort((a, b) => (a === 'latest' ? -1 : b === 'latest' ? 1 : 0));
    const avdmanager = versions.map(v => path.join(root, 'cmdline-tools', v, 'bin', 'avdmanager')).find(isFile) ?? null;
    return { root, adb, emulator, avdmanager, avdHome: avdHome(env) };
  }
  return null;
}

function compareApi(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

export function readSystemImages(sdkRoot: string): SystemImage[] {
  const images: SystemImage[] = [];
  const base = path.join(sdkRoot, 'system-images');
  for (const platformDir of listDir(base)) {
    const api = /^android-(\d+(?:\.\d+)?)$/.exec(platformDir)?.[1];
    if (!api) continue;
    for (const tag of listDir(path.join(base, platformDir))) {
      for (const abi of listDir(path.join(base, platformDir, tag))) {
        const props = readProperties(path.join(base, platformDir, tag, abi, 'source.properties'));
        if (props.size === 0) continue;
        images.push({
          id: `system-images;${platformDir};${tag};${abi}`,
          api,
          tag,
          tagName: props.get('SystemImage.TagDisplay') ?? tag,
          abi,
        });
      }
    }
  }
  return images;
}

export function hostAbi(arch: string = process.arch): string {
  return arch === 'arm64' ? 'arm64-v8a' : 'x86_64';
}

export function deviceProfileName(profile: string): string {
  return profile
    .split('_')
    .map(word => (word === '' ? word : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(' ');
}

const PROFILE_ID = /^[A-Za-z0-9_.-]+$/;
const NOT_A_PHONE = /^(ai_glasses|automotive|desktop|tv|wearos|xr)_/;

/** The profiles for phones and tablets in what `avdmanager list device -c` prints, one id a line. */
export function phoneProfiles(printed: string): string[] {
  return printed
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(id => PROFILE_ID.test(id) && !NOT_A_PHONE.test(id));
}

function installHint(abi: string): string {
  return `install one with: sdkmanager "system-images;android-36;google_apis;${abi}"`;
}

export function resolveAndroidSpec(images: readonly SystemImage[], request: SpecRequest, abi: string): DeviceSpec {
  const wanted = request.runtime?.trim();
  let image: SystemImage | undefined;
  if (wanted) {
    image =
      images.find(i => i.id === wanted) ??
      images.find(i => i.abi === abi && i.tag === 'google_apis' && (`android-${i.api}` === wanted || i.api === wanted));
    if (!image) {
      throw new UsageError(
        `no installed Android system image matches '${wanted}'`,
        `pass --runtime with one of: ${images.map(i => i.id).join(', ') || '(none installed)'}; or ${installHint(abi)}`,
      );
    }
  } else {
    image = images.filter(i => i.abi === abi && i.tag === 'google_apis').sort((a, b) => compareApi(b.api, a.api))[0];
    if (!image) throw new UsageError(`no Google APIs system image for ${abi} is installed`, installHint(abi));
  }
  const given = request.deviceType?.trim();
  const profile = given === undefined || given === '' ? DEFAULT_DEVICE_PROFILE : given;
  if (!PROFILE_ID.test(profile)) {
    throw new UsageError(`'${profile}' is not an Android device profile id`, 'pass --device-type with an id such as pixel_8');
  }
  return {
    deviceType: profile,
    deviceTypeName: deviceProfileName(profile),
    runtime: image.id,
    runtimeName: `Android API ${image.api} (${image.tagName}, ${image.abi})`,
  };
}

export function sysdirToImage(sysdir: string): string {
  const parts = sysdir.split('/').filter(part => part !== '' && part !== 'system-images');
  return parts.length === 0 ? '' : ['system-images', ...parts].join(';');
}

export function readAvds(home: string): Avd[] {
  let files: string[];
  try {
    files = fs.readdirSync(home).filter(f => f.endsWith('.ini'));
  } catch {
    return [];
  }
  return files.map(file => {
    const name = file.slice(0, -'.ini'.length);
    const ini = path.join(home, file);
    const dir = readProperties(ini).get('path') ?? path.join(home, `${name}.avd`);
    const config = readProperties(path.join(dir, 'config.ini'));
    return {
      name,
      deviceType: config.get('hw.device.name') ?? '',
      runtime: sysdirToImage(config.get('image.sysdir.1') ?? ''),
      ini,
      dir,
    };
  });
}

export function parseRunningEmulators(lines: readonly string[]): Map<string, number | null> {
  const running = new Map<string, number | null>();
  for (const line of lines) {
    const args = line.trim().split(/\s+/);
    const executable = path.basename(args[0] ?? '');
    if (!executable.startsWith('emulator') && !executable.startsWith('qemu-system')) continue;
    const flag = args.indexOf('-avd');
    const name = flag >= 0 ? args[flag + 1] : args.find(a => a.startsWith('@'))?.slice(1);
    if (!name) continue;
    const portFlag = args.indexOf('-port');
    const port = portFlag >= 0 ? Number(args[portFlag + 1]) : NaN;
    const known = running.get(name);
    running.set(name, Number.isInteger(port) ? port : (known ?? null));
  }
  return running;
}

export function parseAdbDevices(output: string): string[] {
  return output
    .split(/\r?\n/)
    .slice(1)
    .map(line => line.trim().split(/\s+/)[0] ?? '')
    .filter(serial => /^emulator-\d+$/.test(serial));
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function tail(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8').trim().split('\n').slice(-15).join('\n');
  } catch {
    return '(no log)';
  }
}

export function findJavaHome(env: NodeJS.ProcessEnv): string | null {
  const candidates = [
    env[JAVA_HOME_ENV],
    env.JAVA_HOME,
    '/opt/homebrew/opt/openjdk@17',
    '/usr/local/opt/openjdk@17',
    '/opt/homebrew/opt/openjdk',
    '/Applications/Android Studio.app/Contents/jbr/Contents/Home',
  ];
  return candidates.find((home): home is string => !!home && isFile(path.join(home, 'bin', 'java'))) ?? null;
}

export interface EmulatorBackendOptions {
  env: NodeJS.ProcessEnv;
  logDir: string;
  sdk?: AndroidSdk | null;
  host?: NodeJS.Platform;
  clock?: Clock;
  wokeAt?: () => number | null;
  /** Waits while nothing else runs, by `clock`. */
  pause?: (ms: number) => void;
}

interface EmulatorChild {
  pid: number | undefined;
  /** How the process ended; null while it runs. */
  exited: string | null;
  /** Whether it ended as an emulator does that something else stopped, such as a release of its lane. */
  toldToStop: boolean;
}

/** Why a start with agentlane's settings gives way to one with fewer of them. */
interface Failure {
  why: string;
  /** What to try next. */
  next: StartSettings;
}

const SETTINGS = ['gpu', 'smallMemory'] as const satisfies readonly (keyof StartSettings)[];

/** How a message names each setting, and the file that has later starts go without it. agentlane 0.8.0 reads the GPU's too. */
const SETTING_TEXT = {
  gpu: {
    file: 'no-gpu.json',
    had: "drew on the Mac's GPU",
    now: 'without it',
    costs: 'uses more processor time',
    later: 'without the GPU',
    again: 'without the GPU',
    tries: 'the GPU',
  },
  smallMemory: {
    file: 'no-small-memory.json',
    had: `had ${String(SMALL_MEMORY_MB)} MB of memory`,
    now: "with the emulator's own memory",
    costs: "takes about 2 GB more of the Mac's memory",
    later: 'with their own memory',
    again: "with the emulator's own memory, which is more",
    tries: 'the smaller memory',
  },
} as const satisfies Record<keyof StartSettings, object>;

/** What a start with neither setting also goes without: the smaller adb packets. */
const LINK_COST = 'can lose its adb connection under load';

function usedIn(settings: StartSettings): (keyof StartSettings)[] {
  return SETTINGS.filter(s => settings[s]);
}

function flagsOf(settings: StartSettings): string {
  return startFlags(settings).join(' ');
}

const NO_SETTINGS: StartSettings = { gpu: false, smallMemory: false };

/** What to try once a start with `tried` has exited, which costs seconds, so the GPU gets a try of its own. */
function afterExit(tried: StartSettings): StartSettings {
  return { gpu: tried.gpu && tried.smallMemory, smallMemory: false };
}

/** One caller's wait for an emulator to boot. */
interface Boot {
  id: string;
  consolePort: number;
  serial: string;
  /** Milliseconds this wait has lasted, less what the Mac slept. */
  waited: () => number;
  watch: BootWatch;
  saidSlow: boolean;
}

const STOP_SIGNALS: readonly (NodeJS.Signals | null)[] = ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGKILL'];

function seconds(ms: number): string {
  return `${String(Math.round(ms / 1000))} s`;
}

function sendKill(pid: number): void {
  try {
    if (pid > 1) process.kill(pid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

function assertPoolAvd(id: string): void {
  if (!isPoolName('android', id)) {
    throw new DeviceBackendError(
      `${id} is not an AVD the registry created (${EMULATOR_NAME_PREFIX}<6 hex>, or ${FORMER.emulatorNamePrefix}<6 hex> from 0.2.x), so it is left alone`,
    );
  }
}

export function createEmulatorBackend(options: EmulatorBackendOptions): DeviceBackend {
  const clock = options.clock ?? systemClock;
  let found = options.sdk;
  const sdk = (): AndroidSdk => {
    found ??= findAndroidSdk(options.env);
    if (!found) {
      throw new UsageError(
        'no Android SDK found (looked at ANDROID_HOME, ANDROID_SDK_ROOT and ~/Library/Android/sdk)',
        'install Android Studio or the SDK command-line tools, and set ANDROID_HOME',
      );
    }
    return found;
  };
  const toolEnv = (): NodeJS.ProcessEnv => ({ ...options.env, ANDROID_HOME: sdk().root, ANDROID_SDK_ROOT: sdk().root });

  const adb = (args: string[], timeoutMs = 20_000) =>
    spawnSync(sdk().adb, args, { encoding: 'utf8', timeout: timeoutMs, env: toolEnv(), stdio: ['ignore', 'pipe', 'pipe'] });

  const adbAsync = async (args: string[], timeoutMs = 10_000): Promise<string | null> => {
    try {
      const { stdout } = await execFileAsync(sdk().adb, args, { timeout: timeoutMs, env: toolEnv() });
      return stdout;
    } catch {
      return null;
    }
  };

  const processList = (): { pid: number; args: string }[] => {
    const ps = spawnSync('ps', ['-A', '-o', 'pid=,args='], {
      encoding: 'utf8',
      env: { PATH: '/bin:/usr/bin', LC_ALL: 'C' },
      timeout: 10_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (ps.error || ps.status !== 0) throw new DeviceBackendError(`ps could not list the running emulators: ${ps.stderr}`);
    return ps.stdout.split('\n').map(line => {
      const [, pid = '', args = ''] = /^\s*(\d+)\s+(.*)$/.exec(line) ?? [];
      return { pid: Number(pid), args };
    });
  };

  const runningByProcess = (): Map<string, number | null> => parseRunningEmulators(processList().map(p => p.args));

  const running = (): Map<string, string | null> => {
    const byProcess = runningByProcess();
    const serials = new Map<string, string | null>(
      [...byProcess].map(([name, port]) => [name, port === null ? null : emulatorSerial(port)]),
    );
    if (![...serials.values()].includes(null)) return serials;
    const devices = adb(['devices']);
    if (devices.status !== 0) return serials;
    for (const serial of parseAdbDevices(devices.stdout)) {
      const named = adb(['-s', serial, 'emu', 'avd', 'name'], 5_000);
      const name = named.status === 0 ? (named.stdout.split(/\r?\n/)[0] ?? '').trim() : '';
      if (serials.get(name) === null) serials.set(name, serial);
    }
    return serials;
  };

  const stopped = (id: string): boolean => !runningByProcess().has(id);

  const stopsInTime = (id: string): boolean => {
    const deadline = clock.now() + STOP_TIMEOUT_MS;
    while (!stopped(id)) {
      if (clock.now() >= deadline) return false;
      (options.pause ?? pause)(200);
    }
    return true;
  };

  const starts = watchedStarts(options.logDir);
  const onMac = (options.host ?? process.platform) === 'darwin';
  const withoutFile = (setting: keyof StartSettings): string => path.join(options.logDir, SETTING_TEXT[setting].file);
  const emulatorVersion = (): string =>
    readProperties(path.join(sdk().root, 'emulator', 'source.properties')).get('Pkg.Revision') ?? 'unknown';

  /** Whether starts here use the setting, which they don't where this version of the emulator couldn't. */
  const uses = (setting: keyof StartSettings): boolean => {
    if (!onMac) return false;
    try {
      const { emulator } = JSON.parse(fs.readFileSync(withoutFile(setting), 'utf8')) as { emulator?: unknown };
      return emulator !== emulatorVersion();
    } catch {
      return true;
    }
  };

  const forgetting = (settings: readonly (keyof StartSettings)[]): string => {
    const files = settings.map(withoutFile);
    return `the Android emulator is updated or ${listed(files)} ${files.length > 1 ? 'are' : 'is'} deleted`;
  };

  /** Has later starts go without the settings, and says for how long, or why they won't. A failure noted earlier stands. */
  const remember = (settings: readonly (keyof StartSettings)[], why: string): string => {
    const text = settings.map(s => SETTING_TEXT[s]);
    try {
      const record = `${JSON.stringify({ emulator: emulatorVersion(), why }, null, 2)}\n`;
      for (const setting of settings.filter(uses)) fs.writeFileSync(withoutFile(setting), record, { mode: 0o600 });
    } catch (error) {
      return `The next emulator here tries ${listed(text.map(t => t.tries))} again, because that could not be written down (${(error as Error).message})`;
    }
    return `Emulators here start ${listed(text.map(t => t.later))} until ${forgetting(settings)}`;
  };

  /** Why starts here go without the setting. */
  const whyWithout = (setting: keyof StartSettings): string => {
    const { why } = JSON.parse(fs.readFileSync(withoutFile(setting), 'utf8')) as { why?: unknown };
    return typeof why === 'string' ? why : 'an earlier start failed';
  };

  const logOf = (id: string): string => path.join(options.logDir, `${id}.log`);

  const assertHeld = ({ id, watch }: Boot): void => {
    if (watch.held?.() === false) throw new DeviceBackendError(`the lane ended while emulator ${id} was starting for it`);
  };

  const start = (boot: Boot, flags: readonly string[]): EmulatorChild => {
    assertHeld(boot);
    const { id, consolePort } = boot;
    const log = logOf(id);
    fs.mkdirSync(options.logDir, { recursive: true, mode: 0o700 });
    rotateLog(log, EMULATOR_LOG_MAX_BYTES);
    const out = fs.openSync(log, 'a');
    const started = spawn(sdk().emulator, ['-avd', id, '-port', String(consolePort), ...EMULATOR_FLAGS, ...flags], {
      detached: true,
      stdio: ['ignore', out, out],
      env: toolEnv(),
    });
    fs.closeSync(out);
    const child: EmulatorChild = { pid: started.pid, exited: null, toldToStop: false };
    started.once('error', error => (child.exited = error.message));
    started.once('exit', (code, signal) => {
      child.exited = signal ? `signal ${signal}` : `exit code ${String(code)}`;
      child.toldToStop = code === 0 || STOP_SIGNALS.includes(signal);
    });
    started.unref();
    return child;
  };

  const startWatched = (boot: Boot, settings: StartSettings): { child: EmulatorChild; watched: WatchedStart } => {
    const avd = readAvds(sdk().avdHome).find(({ name }) => name === boot.id);
    const cold = avd !== undefined && savedWithoutSmallPackets(avd.dir);
    const child = start(boot, [...(cold ? [COLD_FLAG] : []), ...startFlags(settings)]);
    const pid = child.pid ?? 0;
    const began = identityOf(systemProcesses, pid)?.start;
    if (began === undefined) return { child, watched: { pid, start: '', answered: false, shared: false } };
    return { child, watched: starts.write(boot.id, { pid, start: began, answered: false }) };
  };

  /** Ends a hung start, which may not answer adb. SIGKILL also keeps the emulator from saving a snapshot of it. */
  const kill = async (id: string, watched: WatchedStart, child: EmulatorChild | null): Promise<void> => {
    const runs = (): boolean => (child ? child.exited === null : stillRuns(id, watched));
    const deadline = clock.now() + STOP_TIMEOUT_MS;
    try {
      if (runs()) sendKill(watched.pid);
      while (runs()) {
        if (clock.now() >= deadline) throw new DeviceBackendError(`emulator ${id} hung as it started and could not be killed`);
        await clock.sleep(200);
      }
    } catch (error) {
      starts.giveBack(id);
      throw error;
    }
    starts.ended(id);
  };

  /**
   * Waits for the emulator to boot, and resolves to null once it has. A watched start that exited, or was killed because it
   * hung or was found unbooted with a setting that has failed here, resolves to its failure, for a start with fewer of
   * agentlane's settings. Rejects when the emulator was stopped or is out of time.
   */
  const booted = async (
    boot: Boot,
    settings: StartSettings,
    started: EmulatorChild | null,
    toWatch: WatchedStart | null = null,
  ): Promise<Failure | null> => {
    const { id, serial, waited } = boot;
    const from = waited();
    const age = started === null && toWatch ? awakeAge(toWatch.start, clock.now(), (options.wokeAt ?? macWokeAt)()) : 0;
    let child = started;
    let watched = toWatch;
    let shared = toWatch?.shared ? toWatch : null;
    const unfailed: StartSettings = {
      gpu: settings.gpu && uses('gpu'),
      smallMemory: settings.smallMemory && uses('smallMemory'),
    };
    const failedHere = started === null && usedIn(unfailed).length < usedIn(settings).length;
    for (;;) {
      assertHeld(boot);
      if (shared) {
        const now = starts.read(id);
        watched = now?.pid === shared.pid && now.start === shared.start ? now : null;
        if (watched === null) child = null;
      }
      if (child?.exited != null) {
        const why = `emulator ${id} exited before it booted (${child.exited})`;
        if (watched !== null && !child.toldToStop) {
          starts.forget(id);
          return { why, next: afterExit(settings) };
        }
        throw new DeviceBackendError(`${why}; its log, ${logOf(id)}:\n${tail(logOf(id))}`);
      }
      const done = await adbAsync(['-s', serial, 'shell', 'getprop', 'sys.boot_completed']);
      if (done?.trim() === '1') {
        starts.forget(id);
        return null;
      }
      const time = waited() - from;
      if (failedHere && watched !== null && (done !== null || time >= LISTEN_MS) && starts.take(id, watched)) {
        await kill(id, watched, child);
        return { why: `emulator ${id} had not booted ${seconds(age + time)} after it started`, next: unfailed };
      }
      if (watched !== null && !watched.answered) {
        if (done !== null) {
          watched = starts.write(id, { ...watched, answered: true });
          shared = watched.shared ? watched : null;
        } else if (age + time >= HUNG_AFTER_MS && (child !== null || time >= LISTEN_MS) && starts.take(id, watched)) {
          await kill(id, watched, child);
          return { why: `emulator ${id} did not answer adb in the ${seconds(age + time)} after it started`, next: NO_SETTINGS };
        }
      }
      if (waited() >= BOOT_TIMEOUT_MS) {
        const late = `emulator ${id} did not finish booting as ${serial} within ${seconds(time)}`;
        const failed = watched === null ? [] : usedIn(settings);
        const later = failed.length === 0 ? '' : `. ${remember(failed, late)}`;
        const next = failed.some(uses) ? '' : listed(failed.map(s => SETTING_TEXT[s].again));
        throw new DeviceBackendError(
          `${late}; its log is ${logOf(id)}${later}${next === '' ? '' : `. The next claim starts it again ${next}`}`,
        );
      }
      if (!boot.saidSlow && waited() >= SLOW_BOOT_MS) {
        boot.saidSlow = true;
        boot.watch.slow?.(
          `emulator ${id} is still booting after ${seconds(waited())}, which can take minutes on a busy Mac; this waits ${seconds(BOOT_TIMEOUT_MS)} at most`,
        );
      }
      await clock.sleep(1000);
    }
  };

  /** Kills an emulator that was told to stop and didn't, when it is a watched start whose Android has never answered. */
  const killSilent = (id: string, serial: string): boolean => {
    const watched = starts.read(id);
    if (watched === null || watched.answered || !stillRuns(id, watched)) return false;
    if (adb(['-s', serial, 'shell', 'getprop', 'sys.boot_completed'], 10_000).status === 0) return false;
    sendKill(watched.pid);
    return true;
  };

  const startWith = (boot: Boot, settings: StartSettings): Promise<Failure | null> => {
    if (usedIn(settings).length === 0) return booted(boot, settings, start(boot, []));
    const { child, watched } = startWatched(boot, settings);
    return booted(boot, settings, child, watched);
  };

  /** Starts the emulator with fewer of agentlane's settings, after a start with `tried` failed, until it boots. */
  const startWithFewer = async (
    boot: Boot,
    tried: StartSettings,
    failure: Failure,
    tell?: (note: string) => void,
    asked = tried,
  ): Promise<void> => {
    const { id } = boot;
    const { why, next } = failure;
    if (!stopped(id)) throw new DeviceBackendError(`${why}, and another process runs ${id} now`);
    let again: Failure | null;
    try {
      again = await startWith(boot, next);
      if (again !== null) {
        await startWithFewer(boot, next, again, tell, asked);
        return;
      }
    } catch (second) {
      throw new DeviceBackendError(`${(second as Error).message}\nBefore that, with ${flagsOf(tried)}: ${why}`);
    }
    const blamed = usedIn(tried).filter(s => !next[s]);
    const dropped = usedIn(asked).filter(s => !next[s]);
    const text = (settings: readonly (keyof StartSettings)[], key: 'had' | 'now') =>
      listed(settings.map(s => SETTING_TEXT[s][key]));
    const costs = listed([...dropped.map(s => SETTING_TEXT[s].costs), ...(usedIn(next).length === 0 ? [LINK_COST] : [])]);
    tell?.(
      `${why}. That start ${text(blamed, 'had')}, so ${id} was started again ${text(dropped, 'now')}, which ${costs}. ${remember(blamed, why)}`,
    );
  };

  const avdmanager = (): { tool: string; java: string } => {
    const tool = sdk().avdmanager;
    if (!tool) {
      throw new DeviceBackendError(
        `avdmanager is not under ${sdk().root}/cmdline-tools; install the Android SDK Command-line Tools`,
      );
    }
    const java = findJavaHome(options.env);
    if (!java) throw new DeviceBackendError('avdmanager needs a JDK 17 or newer: brew install openjdk@17, or set JAVA_HOME');
    return { tool, java };
  };

  const processOf = (id: string): { process: ProcessIdentity; settings: StartSettings } | null => {
    for (const { pid, args } of processList()) {
      if (!parseRunningEmulators([args]).has(id)) continue;
      const process = identityOf(systemProcesses, pid);
      if (process) return { process, settings: settingsOf(args) };
    }
    return null;
  };

  /**
   * Has an emulator that goes back to the pool run every preinstalled app: the next lane there may belong to a project whose
   * agentlane is from before slim emulators and couldn't turn on what its app needs.
   */
  const turnPackagesOn = (serial: string): void => {
    const off = adb(['-s', serial, 'shell', 'pm', 'list', 'packages', '-d']);
    const ours = off.status === 0 ? parsePackages(off.stdout).filter(pkg => SLIMMABLE_PACKAGES.has(pkg)) : [];
    if (ours.length > 0) adb(['-s', serial, 'shell', turnOnAndSaveCommand(ours)], STOP_TIMEOUT_MS);
  };

  const backend: DeviceBackend = {
    platform: 'android',

    resolveSpec(request) {
      return resolveAndroidSpec(readSystemImages(sdk().root), request, hostAbi());
    },

    deviceTypes() {
      const { tool, java } = avdmanager();
      const listed = spawnSync(tool, ['list', 'device', '-c'], {
        encoding: 'utf8',
        timeout: 60_000,
        env: { ...toolEnv(), JAVA_HOME: java },
      });
      if (listed.status !== 0) {
        throw new DeviceBackendError(`avdmanager list device failed: ${listed.error?.message ?? listed.stderr.trim()}`);
      }
      return phoneProfiles(listed.stdout);
    },

    list(): BackendDevice[] {
      const live = running();
      return readAvds(sdk().avdHome).map(avd => {
        const serial = live.get(avd.name);
        return {
          id: avd.name,
          name: avd.name,
          deviceType: avd.deviceType,
          runtime: avd.runtime,
          booted: live.has(avd.name),
          stopped: !live.has(avd.name),
          disk: { paths: [avd.ini, avd.dir], bytes: null },
          ...(serial ? { serial } : {}),
        };
      });
    },

    create(name, spec) {
      assertPoolAvd(name);
      const { tool, java } = avdmanager();
      const made = spawnSync(tool, ['create', 'avd', '-n', name, '-k', spec.runtime, '-d', spec.deviceType], {
        input: 'no\n',
        encoding: 'utf8',
        timeout: 180_000,
        env: { ...toolEnv(), JAVA_HOME: java },
      });
      if (made.status !== 0 || !isFile(path.join(sdk().avdHome, `${name}.ini`))) {
        const output = `${made.stderr}\n${made.stdout}`.trim().split('\n').slice(-5).join('\n');
        throw new DeviceBackendError(`avdmanager create avd ${name} failed: ${output || (made.error?.message ?? '')}`);
      }
      return name;
    },

    delete(id, whenRunning = 'shut-down') {
      assertPoolAvd(id);
      if (whenRunning === 'shut-down') backend.shutdown(id);
      else if (!stopped(id)) throw new DeviceRunningError(id);
      const tool = sdk().avdmanager;
      const java = findJavaHome(options.env);
      if (!tool || !java) throw new DeviceBackendError(`deleting ${id} needs avdmanager and a JDK 17 or newer`);
      const removed = spawnSync(tool, ['delete', 'avd', '-n', id], {
        encoding: 'utf8',
        timeout: 120_000,
        env: { ...toolEnv(), JAVA_HOME: java },
      });
      if (removed.status !== 0) throw new DeviceBackendError(`avdmanager delete avd ${id} failed: ${removed.stderr.trim()}`);
    },

    shutdown(id) {
      assertPoolAvd(id);
      const live = running();
      if (!live.has(id)) return;
      const serial = live.get(id);
      if (!serial) {
        throw new DeviceBackendError(`emulator ${id} is running but adb does not list it, so it cannot be stopped through adb`);
      }
      const answers = adb(['-s', serial, 'shell', 'am', 'force-stop', MAESTRO_DRIVER_PACKAGE]).status === 0;
      if (answers) turnPackagesOn(serial);
      const told = adb(['-s', serial, 'emu', 'kill']);
      if (!stopsInTime(id) && !(killSilent(id, serial) && stopsInTime(id))) {
        throw new DeviceBackendError(
          `emulator ${id} (${serial}) did not stop within ${seconds(STOP_TIMEOUT_MS)} of adb emu kill${told.status === 0 ? '' : `: ${told.stderr.trim()}`}`,
        );
      }
      starts.forget(id);
    },

    async boot(id, consolePort, tell, watch = {}) {
      assertPoolAvd(id);
      if (consolePort === undefined) throw new DeviceBackendError(`emulator ${id} has no claimed console port to boot on`);
      const serial = emulatorSerial(consolePort);
      const live = running();
      const now = live.get(id) === serial ? processOf(id) : null;
      const runs = live.get(id) === serial && !(watch.stock === true && now?.settings.smallMemory === true);
      if (!runs && live.has(id)) backend.shutdown(id);
      const boot: Boot = { id, consolePort, serial, waited: awakeTimer(clock), watch, saidSlow: false };
      const settings = runs
        ? (now?.settings ?? NO_SETTINGS)
        : { gpu: uses('gpu'), smallMemory: watch.stock !== true && uses('smallMemory') };
      let failure: Failure | null;
      if (runs) {
        const known = starts.read(id);
        failure = await booted(boot, settings, null, known && stillRuns(id, known) ? known : null);
      } else failure = await startWith(boot, settings);
      if (failure !== null) await startWithFewer(boot, settings, failure, tell);
      const name = ((await adbAsync(['-s', serial, 'emu', 'avd', 'name'])) ?? '').split(/\r?\n/)[0]?.trim();
      if (name !== id) throw new DeviceBackendError(`${serial} is the emulator '${name ?? ''}', not ${id}`);
    },

    slims: onMac,

    startsWithout() {
      const settings = onMac ? SETTINGS.filter(s => !uses(s)) : [];
      if (settings.length === 0) return null;
      const reasons = [...new Set(settings.map(whyWithout))];
      const link = settings.length === SETTINGS.length ? ', where each can lose its adb connection under load,' : '';
      return `emulators on this Mac start ${listed(settings.map(s => SETTING_TEXT[s].later))}${link} until ${forgetting(settings)}, because ${listed(reasons)}`;
    },

    measure(id): DeviceMemory | null {
      const now = onMac ? processOf(id) : null;
      return now === null || now.settings.smallMemory ? null : { memoryMb: STOCK_EMULATOR_MB, process: now.process };
    },
  };
  return backend;
}
