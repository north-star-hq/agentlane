import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { runCommand } from '../driver/exec.ts';
import type { MobileConfig } from '../project/config.ts';
import type { UpPhone } from './apart.ts';
import { fileStamp } from './lane-files.ts';

const GIT_TIMEOUT_MS = 10_000;
/** More uncommitted bytes than this are not read: the next phone then gets a build of its own. */
const MOST_BYTES = 50_000_000;

/**
 * What a build hook makes the app from, as one hash: how the config has it built, the worktree's commit, and every file
 * that differs from it, but for those git ignores. Null where that can't be told, or not soon.
 */
export async function builtFrom(config: MobileConfig, worktree: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const outside = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('GIT_')));
  const git = (args: string[]) =>
    runCommand('git', ['--no-optional-locks', '-C', worktree, ...args], { env: outside, timeoutMs: GIT_TIMEOUT_MS });
  const head = await git(['rev-parse', '--verify', '-q', 'HEAD']);
  const status = await git(['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames']);
  if (status.code !== 0) return null;
  const { bundleId, variant, output } = config.app;
  const hash = createHash('sha256').update(JSON.stringify([config.hooks.build, bundleId, variant, output, head.stdout.trim()]));
  let bytes = 0;
  try {
    for (const entry of status.stdout.split('\0')) {
      if (entry === '') continue;
      hash.update(`\0${entry}\0`);
      const file = path.join(worktree, entry.slice(3));
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (stat?.isDirectory()) return null;
      bytes += stat?.size ?? 0;
      if (bytes > MOST_BYTES) return null;
      if (stat?.isSymbolicLink()) hash.update(fs.readlinkSync(file));
      else if (stat) hash.update(createHash('sha256').update(fs.readFileSync(file)).digest());
    }
  } catch {
    return null;
  }
  return hash.digest('hex');
}

/** The build another phone of the lane runs, when it was made from the same code and its file is still that build. */
export function buildOf(others: readonly UpPhone[], from: string): { name: string; file: string } | null {
  for (const { name, record } of others) {
    const { app, appStamp, appFrom } = record;
    if (app === undefined || appStamp === undefined || appFrom !== from) continue;
    const now = fileStamp(app);
    if (now?.size === appStamp.size && now.mtimeMs === appStamp.mtimeMs) return { name, file: app };
  }
  return null;
}
