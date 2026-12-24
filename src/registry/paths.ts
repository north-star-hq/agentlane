import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Platform } from '../devices/backend.ts';
import { EMULATOR_NAME_PREFIX, envName, FORMER, POOL_NAME_PREFIX, TEMPLATE_NAME_PREFIX, TOOL } from '../name.ts';

export const STATE_DIR_ENV = envName('STATE_DIR');

/**
 * The registry's folder. On a Mac where 0.2.x keeps its registry and this version has none of its own, it is 0.2.x's
 * folder, because 0.2.x reads only that one: both versions then hand out ports, devices and browsers from one registry.
 */
export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[STATE_DIR_ENV];
  if (override) return path.resolve(override);
  const own = path.join(stateBase(env), TOOL);
  const former = formerStateDir(env);
  return !fs.existsSync(databasePath(own)) && fs.existsSync(databasePath(former)) ? former : own;
}

function homeStateBase(env: NodeJS.ProcessEnv): string {
  return path.join(env.HOME && path.isAbsolute(env.HOME) ? env.HOME : os.homedir(), '.local', 'state');
}

function stateBase(env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_STATE_HOME;
  return xdg && path.isAbsolute(xdg) ? xdg : homeStateBase(env);
}

function stateBases(env: NodeJS.ProcessEnv): string[] {
  return [...new Set([stateBase(env), homeStateBase(env)])];
}

function formerStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(stateBase(env), FORMER.tool);
}

export const FORMER_STATE_DIR_ENV = `${FORMER.envPrefix}_STATE_DIR`;

export function formerRegistryDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const override = env[FORMER_STATE_DIR_ENV];
  return [
    ...new Set([...(override ? [path.resolve(override)] : []), ...stateBases(env).map(base => path.join(base, FORMER.tool))]),
  ];
}

export function isFormerRegistryDir(env: NodeJS.ProcessEnv, dir: string): boolean {
  return path.basename(dir) === FORMER.tool || formerRegistryDirs(env).includes(dir);
}

export function registryDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  return [...new Set([stateDir(env), ...stateBases(env).map(base => path.join(base, TOOL)), ...formerRegistryDirs(env)])];
}

export interface DiskNames {
  /** The folder of per-lane folders. */
  lanes: string;
  /** The prefix of the driver's socket folder, when it moves to the temp folder. */
  tool: string;
  /** The prefix of the pool devices this version creates. */
  pool: Readonly<Record<Platform, string>>;
}

/** The names this version writes in a state folder: in 0.2.x's folder, 0.2.x's names, because 0.2.x reads them there. */
export function diskNames(dir: string): DiskNames {
  if (path.basename(dir) === FORMER.tool) {
    return {
      lanes: FORMER.lanesFolder,
      tool: FORMER.tool,
      pool: { ios: FORMER.poolNamePrefix, android: FORMER.emulatorNamePrefix },
    };
  }
  return { lanes: 'lanes', tool: TOOL, pool: { ios: POOL_NAME_PREFIX, android: EMULATOR_NAME_PREFIX } };
}

const POOL_NAMES: Readonly<Record<Platform, RegExp>> = {
  ios: new RegExp(`^(?:${POOL_NAME_PREFIX}|${FORMER.poolNamePrefix})[0-9a-f]{6}$`),
  android: new RegExp(`^(?:${EMULATOR_NAME_PREFIX}|${FORMER.emulatorNamePrefix})[0-9a-f]{6}$`),
};

/** Whether a device of this platform has a name the registry gives pool devices, in this version or 0.2.x. */
export function isPoolName(platform: Platform, name: string): boolean {
  return POOL_NAMES[platform].test(name);
}

const TEMPLATE_NAME = new RegExp(`^${TEMPLATE_NAME_PREFIX}[0-9a-f]{6}(?:-setup)?$`);

/** The device a template's data is made on, which is deleted once the template has it. */
export function templateSetupName(template: string): string {
  return `${template}-setup`;
}

/** The pool's record of the place a template being made holds, which is no device's name. */
export function templatePlaceName(template: string): string {
  return `${template}.place`;
}

/** Whether a device has a name the registry gives, to a pool device or to a template and the device it is made on. */
export function isRegistryName(platform: Platform, name: string): boolean {
  return isPoolName(platform, name) || (platform === 'ios' && TEMPLATE_NAME.test(name));
}

export function lanesRoot(dir: string): string {
  return path.join(dir, diskNames(dir).lanes);
}

/** The file in a lane's folder with what `up` recorded of it. */
export const UP_FILE = 'up.json';

/** The file in a lane's folder that holds the time of its last call. */
export const LAST_CALL_FILE = 'last-call.json';

/** The folder in a lane's folder with a `bin` for each choice of its phones and browsers a command under `exec` made. */
export const AIMED_BINS = 'aimed-bins';

export function databasePath(dir: string): string {
  return path.join(dir, 'registry.sqlite');
}

export function configPath(dir: string): string {
  return path.join(dir, 'config.json');
}

export function lockHolderPath(dir: string): string {
  return path.join(dir, 'lock-holder.json');
}
