import path from 'node:path';
import { ENV_PREFIX, envName } from '../name.ts';
import { isOthersBundler, type ProjectConfig } from '../project/config.ts';
import { BUILT_IN_SERVICE_TYPES, WEB_PLATFORM } from '../project/schema.ts';
import { USER_TEMP_ENV } from '../driver/paths.ts';
import { OWNER_PID_ENV, ownerPin } from '../registry/owner.ts';
import { STATE_DIR_ENV } from '../registry/paths.ts';
import type { LaneInfo } from '../registry/types.ts';

/** glibc has C.UTF-8 built in, but en_US.UTF-8 only where the locales package generated it; macOS has no C.UTF-8. */
export function hookLocale(platform: NodeJS.Platform = process.platform): string {
  return platform === 'linux' ? 'C.UTF-8' : 'en_US.UTF-8';
}

export const HOOK_LOCALE = hookLocale();
export const JAVA_HOME_ENV = envName('JAVA_HOME');
export const LOGS_ENV = envName('LOGS');
export const VARIANT_ENV = envName('VARIANT');
export const LAUNCH_ARGS_ENV = envName('LAUNCH_ARGS');
export const LANE_TOKEN_ENV = envName('LANE_TOKEN');
export const WEB_URL_ENV = envName('WEB_URL');
export const EVIDENCE_ENV = envName('EVIDENCE');
/**
 * For the hooks `up` runs, the name of the phone or browser it brings up, and for a command `exec` aims, that of the one it
 * is for, as `--on` takes it.
 */
export const ON_ENV = envName('ON');
export const PLATFORM_ENV = envName('PLATFORM');
/** Which of the config's `apps` a hook, a command under `exec` or a flow is for, by its name there. */
export const APP_NAME_ENV = envName('APP_NAME');
/** The phone: a simulator's UDID or an emulator's adb serial. */
export const DEVICE_ENV = envName('DEVICE');
/** For a flow under `run`: the app id `up` installed on its phone. */
export const APP_ID_ENV = envName('APP_ID');
/**
 * For a command that named none of several phones or browsers: how to run it again for one, which the lane's `maestro`,
 * `adb` and browser drivers print as they refuse. What starts the call is on the first line, and the command follows.
 */
export const EXEC_CALL_ENV = envName('EXEC_CALL');
/**
 * For a command under `exec --devices`: the devices it has, the lane's own first, separated by commas, each as
 * AGENTLANE_DEVICE names the lane's own: a simulator's UDID or an emulator's adb serial.
 */
export const DEVICES_ENV = envName('DEVICES');
/** For a command under `exec --devices`: the id of the run's loan, which the lane's maestro checks is still live. */
export const LOAN_ENV = envName('LOAN');
/**
 * For a command under `exec --devices`: the file `up` installed the lane's app from, a simulator's app bundle or an
 * emulator's APK, for the command to install on the devices it borrowed.
 */
export const APP_ENV = envName('APP');
/**
 * Set for what `up` runs, and for the shared services' ready checks `doctor` and `restart` run: the process running it
 * and the owner and folder of its lane, so an `agentlane exec` in one goes straight into the lane.
 */
export const BRINGING_UP_ENV = envName('BRINGING_UP');
/**
 * Set for what runs as a lane ends, which is its teardown hook, its resources' teardowns and the ready checks of the
 * shared services those need: that lane's variables, which an `agentlane exec` in one gives its command without looking
 * for a lane.
 */
export const ENDING_ENV = envName('ENDING');

/** Where a lane keeps recordings, traces, screenshots and logs taken on demand or on failure; it outlives the lane. */
export function evidenceDir(logsDir: string): string {
  return path.join(logsDir, 'evidence');
}

const SETTINGS = new Set([STATE_DIR_ENV, USER_TEMP_ENV, OWNER_PID_ENV, JAVA_HOME_ENV, BRINGING_UP_ENV]);

export function portVariable(service: string): string {
  return envName(`${service.toUpperCase().replaceAll('-', '_')}_PORT`);
}

/**
 * The port that the variable of a service type names, such as AGENTLANE_METRO_PORT: that of the lane's only service of the
 * type. For an app of `apps` it is that of the app's own bundler or website, and never of a bundler that only others use.
 */
function portOfType(type: string, lane: LaneInfo, config: ProjectConfig | null): number | undefined {
  const all = lane.ports.filter(p => p.type === type);
  const app = config !== null && config.appName !== null ? config : null;
  const own = all.filter(p => p.service === (app?.app ? app.app.bundler : app?.web?.service));
  const [only, ...others] = own.length > 0 ? own : all.filter(p => !(app && isOthersBundler(app, p.service)));
  return others.length === 0 ? only?.port : undefined;
}

/** The web app's URL on this lane's port for its service, or null when the config has no web app or the lane no port. */
export function webUrl(config: ProjectConfig | null, lane: LaneInfo): string | null {
  const web = config?.web;
  const port = web ? lane.ports.find(p => p.service === web.service)?.port : undefined;
  return web && port !== undefined ? `http://localhost:${String(port)}${web.path}` : null;
}

/**
 * The variables a command run for a lane gets, as one of its phones or browsers sees it (`seenFrom`): `logsDir` is the
 * lane's folder, and `rowDir` that of the phone's or browser's own row, which holds its evidence.
 */
export function laneVariables(
  lane: LaneInfo & { token?: string },
  config: ProjectConfig | null,
  logsDir: string | null,
  rowDir: string | null = logsDir,
): Record<string, string> {
  const vars: Record<string, string> = { [envName('LANE')]: lane.id };
  if (lane.token !== undefined) vars[LANE_TOKEN_ENV] = lane.token;
  vars[envName('WORKTREE')] = lane.worktree;
  if (config?.platform === WEB_PLATFORM) vars[PLATFORM_ENV] = WEB_PLATFORM;
  else if (lane.device) vars[PLATFORM_ENV] = lane.device.platform;
  if (lane.device) vars[DEVICE_ENV] = lane.device.serial ?? lane.device.id;
  if (config !== null && config.appName !== null) vars[APP_NAME_ENV] = config.appName;
  for (const p of lane.ports) vars[portVariable(p.service)] = String(p.port);
  for (const type of BUILT_IN_SERVICE_TYPES) {
    const port = portVariable(type) in vars ? undefined : portOfType(type, lane, config);
    if (port !== undefined) vars[portVariable(type)] = String(port);
  }
  const url = webUrl(config, lane);
  if (url !== null) vars[WEB_URL_ENV] = url;
  if (config?.app) vars[VARIANT_ENV] = config.app.variant;
  if (logsDir) {
    vars[LOGS_ENV] = logsDir;
    vars[EVIDENCE_ENV] = evidenceDir(rowDir ?? logsDir);
  }
  for (const resource of lane.resources) Object.assign(vars, resource.exports);
  return vars;
}

/** On a lane that holds an emulator, ANDROID_SERIAL naming it, so `adb` with no `-s` and Gradle's device tasks stay on it. */
export function emulatorSerial(lane: Pick<LaneInfo, 'device'>): Record<string, string> {
  const device = lane.device;
  return device?.platform === 'android' && device.serial !== null ? { ANDROID_SERIAL: device.serial } : {};
}

/** Every variable the config's resources export, which a lane's commands never take from the caller's environment. */
export function resourceVariables(config: ProjectConfig | null): string[] {
  return config ? config.resources.flatMap(r => r.exports) : [];
}

export function hookEnvironment(
  base: NodeJS.ProcessEnv,
  vars: Readonly<Record<string, string>>,
  cleared: readonly string[] = [],
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const unset = new Set(cleared);
  for (const [key, value] of Object.entries(base)) {
    if ((key.startsWith(`${ENV_PREFIX}_`) && !SETTINGS.has(key)) || unset.has(key)) continue;
    env[key] = value;
  }
  return { ...env, ...vars, LANG: HOOK_LOCALE, LC_ALL: HOOK_LOCALE };
}

interface EndingLane {
  lane: string;
  vars: Record<string, string>;
  /** The variables the lane's resources export, never taken from the caller. */
  cleared: readonly string[];
}

export function endingVariables(ending: EndingLane): Record<string, string> {
  return { [ENDING_ENV]: JSON.stringify(ending) };
}

/** The ended lane a ready check run for its teardown passes on, with the environment of a command run for it; null elsewhere. */
export function endingLane(base: NodeJS.ProcessEnv): { lane: string; env: NodeJS.ProcessEnv } | null {
  const raw = base[ENDING_ENV];
  if (raw === undefined) return null;
  const { lane, vars, cleared } = JSON.parse(raw) as EndingLane;
  return { lane, env: hookEnvironment(base, { ...vars, [ENDING_ENV]: raw }, cleared) };
}

/**
 * The environment of a command run for a lane: its variables, ANDROID_SERIAL on a lane that holds an emulator,
 * OWNER_PROCESS naming the lane's owner when that is a process with no agent behind it, and none of its resources'
 * names from the caller.
 */
export function laneEnvironment(
  base: NodeJS.ProcessEnv,
  lane: LaneInfo & { token?: string },
  config: ProjectConfig | null,
  logsDir: string | null,
  extra: Readonly<Record<string, string>> = {},
  rowDir: string | null = logsDir,
): NodeJS.ProcessEnv {
  return hookEnvironment(
    base,
    { ...laneVariables(lane, config, logsDir, rowDir), ...emulatorSerial(lane), ...ownerPin(lane.owner), ...extra },
    resourceVariables(config),
  );
}
