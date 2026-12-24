import fs from 'node:fs';
import path from 'node:path';
import { runCommand } from '../driver/exec.ts';
import type { MobileConfig } from '../project/config.ts';
import type { UpPhone } from './apart.ts';
import { fileStamp, type BuildTime } from './lane-files.ts';

const GIT_TIMEOUT_MS = 10_000;
/** How far apart a folder's last change and the times of the entry that made it can be. */
const SAME_CHANGE_MS = 20;

/** The files git tracks in the worktree and those it would add; null where that can't be told, or not soon. */
async function filesIn(worktree: string, env: NodeJS.ProcessEnv): Promise<string[] | null> {
  const outside = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('GIT_')));
  const args = ['--no-optional-locks', '-C', worktree, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'];
  const { code, stdout } = await runCommand('git', args, { env: outside, timeoutMs: GIT_TIMEOUT_MS });
  return code === 0 ? stdout.split('\0').filter(file => file !== '') : null;
}

/** Whether the last file that came or went in `dir` since `at` was one of `source`, or can't be told to be another. */
function lostSource(dir: string, at: number, source: ReadonlySet<string>): boolean {
  const changed = fs.statSync(dir, { throwIfNoEntry: false })?.mtimeMs;
  if (changed === undefined || changed <= at) return false;
  return !fs.readdirSync(dir).some(name => {
    const file = path.join(dir, name);
    const stat = source.has(file) ? undefined : fs.lstatSync(file, { throwIfNoEntry: false });
    return stat && [stat.birthtimeMs, stat.ctimeMs].some(time => Math.abs(time - changed) <= SAME_CHANGE_MS);
  });
}

/**
 * Whether what a build hook makes the app from is as it was when the hook ran: the config, every file that git tracks or
 * would add, and which of them there are. A nested repository can't be told, and counts as changed.
 */
async function unchangedSince(
  { began, ended }: BuildTime,
  config: MobileConfig,
  worktree: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const listed = await filesIn(worktree, env);
  if (listed === null) return false;
  const source = new Set([config.file, ...listed.map(file => path.join(worktree, file))]);
  const folders = new Set([worktree]);
  try {
    for (const file of source) {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (stat && (stat.isDirectory() || Math.max(stat.mtimeMs, stat.ctimeMs) > began)) return false;
      for (let dir = path.dirname(file); dir.startsWith(worktree) && !folders.has(dir); dir = path.dirname(dir)) folders.add(dir);
    }
    for (const dir of folders) source.add(dir);
    return ![...folders].some(dir => lostSource(dir, ended, source));
  } catch {
    return false;
  }
}

/** The build another phone of the lane runs, when it would be made the same again and its file is still that build. */
export async function buildOf(
  others: readonly UpPhone[],
  at: { config: MobileConfig; worktree: string; env: NodeJS.ProcessEnv },
): Promise<{ name: string; file: string; built: BuildTime } | null> {
  for (const { name, record } of others) {
    const { app, appStamp, built } = record;
    if (app === undefined || appStamp === undefined || built === undefined) continue;
    const now = fileStamp(app);
    if (now?.size !== appStamp.size || now.mtimeMs !== appStamp.mtimeMs) continue;
    if (await unchangedSince(built, at.config, at.worktree, at.env)) return { name, file: app, built };
  }
  return null;
}
