import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const MAX_OUTPUT = 64 * 1024 * 1024;
export const GIT_TIMEOUT_MS = 20_000;
const WALK_LIMIT = 20_000;
const WALK_DEPTH = 6;

/** What git prints for `args` in `dir`; null when it fails, `dir` is in no repository, or there is no git. */
export function git(dir: string, args: readonly string[]): string | null {
  const result = spawnSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    maxBuffer: MAX_OUTPUT,
    timeout: GIT_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return result.error === undefined && result.status === 0 ? result.stdout : null;
}

export function lines(text: string | null | undefined, separator = '\n'): string[] {
  return (text ?? '').split(separator).filter(line => line !== '');
}

function walk(top: string): string[] {
  const found: string[] = [];
  const visit = (folder: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(top, folder), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= WALK_LIMIT) return;
      const at = path.posix.join(folder, entry.name);
      if (entry.isFile()) found.push(at);
      else if (entry.isDirectory() && depth < WALK_DEPTH && entry.name !== 'node_modules' && !entry.name.startsWith('.'))
        visit(at, depth + 1);
    }
  };
  visit('', 0);
  return found;
}

/** The files under `top` that git tracks or would, without installed packages; outside a repository, those a walk finds. */
export function projectFiles(top: string): string[] {
  const listed = git(top, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
  if (listed === null) return walk(top);
  const own = lines(listed, '\0').filter(file => !/(?:^|\/)node_modules\//.test(file));
  return [...new Set(own)].filter(file => fs.existsSync(path.join(top, file)));
}

/** The files of `top`'s submodules, which git lists only by folder. */
export function submoduleFiles(top: string): string[] {
  return [...readText(path.join(top, '.gitmodules')).matchAll(/^\s*path\s*=\s*(.+?)\s*$/gm)].flatMap(([, folder = '']) => {
    const inside = path.join(top, folder);
    if (!fs.existsSync(path.join(inside, '.git'))) return [];
    return [...projectFiles(inside), ...submoduleFiles(inside)].map(file => path.posix.join(folder, file));
  });
}

/** The other worktrees of `top`'s repository that have files on disk, its main checkout first. */
export function otherWorktrees(top: string): string[] {
  const listed = lines(git(top, ['worktree', 'list', '--porcelain']))
    .filter(line => line.startsWith('worktree '))
    .map(line => line.slice('worktree '.length));
  return listed.filter(dir => fs.existsSync(path.join(dir, '.git')) && fs.realpathSync(dir) !== top);
}

export function readText(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}
