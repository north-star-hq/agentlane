import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { EXPO_IOS_SCRIPT } from '../project/expo.ts';
import type { Teardown } from './release.ts';

const execFileAsync = promisify(execFile);

/** Whether a lane whose files are in `dir` has an iOS build that an `up` which was cut off left, running or not. */
const leftBuild = (dir: string) => fs.existsSync(path.join(dir, 'expo-ios'));

/** What to say as Expo's iOS app starts to build for a lane whose files are in `dir`. */
export function expoBuildNote(dir: string): string {
  return leftBuild(dir)
    ? "an earlier up was cut off in this lane's iOS build, so this one goes on with it"
    : 'building the iOS app, which takes minutes. Later lanes reuse the build until the native code changes';
}

/** Ends an iOS build that an `up` which was cut off left in the lane whose files are in `dir`, and says so in `into`. */
export async function stopExpoBuild(dir: string, into: Pick<Teardown, 'notes' | 'problems'>): Promise<void> {
  if (!leftBuild(dir)) return;
  try {
    await execFileAsync('sh', [EXPO_IOS_SCRIPT, 'stop', dir]);
    into.notes.push('ended the iOS build that an up which was cut off had left, and removed its files');
  } catch (error) {
    into.problems.push(`could not end the iOS build in ${dir}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
