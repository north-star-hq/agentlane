import { runCommand } from '../driver/exec.ts';
import type { TreeState } from './runs.ts';

export const UNKNOWN_TREE: TreeState = { commit: null, dirty: null };
const TREE_TIMEOUT_MS = 2000;

/** The worktree's commit and whether anything in it is uncommitted, untracked files included, from one `git status`. */
export async function treeState(worktree: string, env: NodeJS.ProcessEnv): Promise<TreeState> {
  const outside = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('GIT_')));
  const ran = await runCommand(
    'git',
    ['--no-optional-locks', '-C', worktree, 'status', '--porcelain=v2', '--branch', '--no-ahead-behind', '--no-renames'],
    { env: outside, timeoutMs: TREE_TIMEOUT_MS },
  );
  if (ran.code !== 0) return UNKNOWN_TREE;
  const commit = /^# branch\.oid ([0-9a-f]{40,64})$/m.exec(ran.stdout)?.[1] ?? null;
  return { commit, dirty: ran.stdout.split('\n').some(line => line !== '' && !line.startsWith('#')) };
}
