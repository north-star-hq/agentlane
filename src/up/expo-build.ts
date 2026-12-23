import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { envName } from '../name.ts';
import type { ProjectConfig } from '../project/config.ts';
import { EXPO_IOS_ENV, EXPO_IOS_SCRIPT, expoStartVariables } from '../project/expo.ts';
import type { Teardown } from './release.ts';

const execFileAsync = promisify(execFile);

/** Where the script links each build that an `up` of the lane whose files are in `dir` came for, by that up's pid. */
const buildsOf = (dir: string) => path.join(dir, 'expo-ios');
const buildOfThisUp = (dir: string) => fs.readlinkSync(path.join(buildsOf(dir), String(process.pid)));
const leftBuilds = (dir: string) => (fs.existsSync(buildsOf(dir)) ? fs.readdirSync(buildsOf(dir)).length : 0);

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** What the hooks that build an Expo project's iOS app get beside the lane's variables. */
export function expoVariables(config: ProjectConfig, xcode: string): Record<string, string> {
  return {
    [EXPO_IOS_ENV]: EXPO_IOS_SCRIPT,
    [envName('EXPO_IOS_UP')]: String(process.pid),
    [envName('EXPO_IOS_SETS')]: expoStartVariables(config),
    [envName('EXPO_IOS_XCODE')]: xcode,
  };
}

/**
 * Has the script print the key of the build this `up` came for, and not the project's; it fails when a package outside
 * the copy that was built has changed since.
 */
export const builtVariable = (dir: string) => ({ [envName('EXPO_IOS_BUILT')]: buildOfThisUp(dir) });

/** The app in the build this `up` came for, once its build hook has ended well. */
export const builtApp = (dir: string) => path.join(buildOfThisUp(dir), 'App.app');

/** Whether the build this `up` came for ended without an app, which its build hook has said. */
export function buildFailed(dir: string): boolean {
  try {
    return fs.existsSync(path.join(buildOfThisUp(dir), 'failed'));
  } catch {
    return false;
  }
}

/** Gives the lane its own copy of an app that the build cache didn't take. */
export function keepApp(dir: string, app: string): string {
  const kept = path.join(dir, 'installed', path.basename(app));
  fs.rmSync(kept, { recursive: true, force: true });
  fs.cpSync(app, kept, { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE });
  return kept;
}

/** Where the script found the environment taken whole by a plugin of the project's, for a build of which no other lane can know that it fits. */
function takenWhole(dir: string): string | null {
  try {
    return fs.readFileSync(path.join(dir, 'expo-ios-alone'), 'utf8');
  } catch {
    return null;
  }
}

/** What to say as Expo's iOS app starts to build for a lane whose files are in `dir`. */
export function expoBuildNote(dir: string): string {
  const building =
    leftBuilds(dir) > 0
      ? "an earlier up was cut off in this lane's iOS build, so this one goes on with it, or builds again if the native code has changed. If this one is cut off too, run it again"
      : 'building the iOS app, which takes minutes. If this command is cut off, the build goes on: run it again';
  const at = takenWhole(dir);
  const reuse =
    at === null
      ? 'Later lanes reuse the build until the native code changes'
      : `Other lanes can't use this build, because ${at} takes the environment without naming the variables it reads, so up can't tell which ones the app is built with. Read each by its name there, as in process.env.API_URL, to have lanes share one`;
  return `${building}. ${reuse}`;
}

/** Drops the build this `up` came for and those of ups that were cut off, once the lane has its app or the build has failed. */
export async function leaveExpoBuilds(dir: string, log: (line: string) => void): Promise<void> {
  if (leftBuilds(dir) === 0) return;
  try {
    await execFileAsync('sh', [EXPO_IOS_SCRIPT, 'leave', dir, String(process.pid)], { cwd: dir });
  } catch (error) {
    log(`left the files of an iOS build in the project's .expo/agentlane: ${message(error)}`);
  }
}

/**
 * Ends an iOS build that an `up` which was cut off left in the lane whose files are in `dir`, and says so in `into`. A
 * lane that is parked keeps one that is done, for the `up` that wakes it.
 */
export async function stopExpoBuild(
  dir: string,
  into: Pick<Teardown, 'notes' | 'problems'>,
  lane: 'ended' | 'parked' = 'ended',
): Promise<void> {
  const left = leftBuilds(dir);
  if (left === 0) return;
  try {
    await execFileAsync('sh', [EXPO_IOS_SCRIPT, lane === 'parked' ? 'park' : 'stop', dir], { cwd: dir });
    if (leftBuilds(dir) === left) return;
    into.notes.push('ended the iOS build that an up which was cut off had left, and removed its files');
  } catch (error) {
    into.problems.push(`could not end the iOS build in ${dir}: ${message(error)}`);
  }
}
