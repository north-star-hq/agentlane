import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const MAX_OUTPUT = 64 * 1024 * 1024;
export const GIT_TIMEOUT_MS = 20_000;
export const WALK_LIMIT = 20_000;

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

/** The files under `top`, a folder in no repository, without installed packages and hidden folders; null when there are too many. */
export function walkedFiles(top: string): string[] | null {
  const found: string[] = [];
  const folders = [''];
  for (const folder of folders) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(top, folder), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const at = path.posix.join(folder, entry.name);
      if (entry.isFile()) found.push(at);
      else if (entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.')) folders.push(at);
    }
    if (found.length + folders.length > WALK_LIMIT) return null;
  }
  return found.sort();
}

/** The files of the repository at `top` that git tracks or would, without installed packages; null when git can't say. */
export function repositoryFiles(top: string): string[] | null {
  const listed = git(top, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
  if (listed === null) return null;
  const own = lines(listed, '\0').filter(file => !/(?:^|\/)node_modules\//.test(file));
  return [...new Set(own)].filter(file => fs.existsSync(path.join(top, file)));
}

/**
 * The files of the repositories inside `top`'s, its submodules and clones among its `files`, which git lists only by
 * folder; null when git can't say. Worktrees aren't among them.
 */
export function nestedRepositoryFiles(top: string, files: readonly string[]): string[] | null {
  const submodules = [...readText(path.join(top, '.gitmodules')).matchAll(/^\s*path\s*=\s*(.+?)\s*$/gm)].map(m => m[1] ?? '');
  const clones = files.filter(file => file.endsWith('/') && fs.existsSync(path.join(top, file, '.git', 'HEAD')));
  const found: string[] = [];
  for (const folder of new Set([...submodules, ...clones])) {
    const inside = path.join(top, folder);
    if (!fs.existsSync(path.join(inside, '.git'))) continue;
    const own = repositoryFiles(inside);
    const below = own && nestedRepositoryFiles(inside, own);
    if (own === null || below === null) return null;
    found.push(...[...own, ...below].map(file => path.posix.join(folder, file)));
  }
  return found;
}

/** `dir` and the folders above it, up to the top of the repository it's in; `dir` alone outside one. */
export function foldersInRepository(dir: string): string[] {
  const folders = [dir];
  for (let at = dir; !fs.existsSync(path.join(at, '.git')); folders.push(at)) {
    if (path.dirname(at) === at) return [dir];
    at = path.dirname(at);
  }
  return folders;
}

/** The other worktrees of `top`'s repository that have files on disk, its main checkout first. */
export function otherWorktrees(top: string): string[] {
  const listed = lines(git(top, ['worktree', 'list', '--porcelain']))
    .filter(line => line.startsWith('worktree '))
    .map(line => line.slice('worktree '.length));
  return listed.filter(dir => fs.existsSync(path.join(dir, '.git')) && fs.realpathSync(dir) !== top);
}

export function withoutComments(code: string): string {
  return code.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
}

/** A text in TOML or JSON, with its quotes. */
export const QUOTED_TEXT = String.raw`("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:[^"\\\n]|\\.)*"|'[^'\n]*')`;

/** A TOML or JSON file's text without its comments; what looks like one inside a text stays. */
export function withoutConfigComments(config: string): string {
  const comments = new RegExp(String.raw`${QUOTED_TEXT}|\/\*[\s\S]*?\*\/|(?:\/\/|#).*`, 'g');
  return config.replace(comments, (_whole, text?: string) => text ?? '');
}

/** Whether something is there by this name that can't be read. */
export function isUnreadable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.R_OK);
    return false;
  } catch (error) {
    const isMissing = (error as NodeJS.ErrnoException).code === 'ENOENT';
    return !isMissing || fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
  }
}

export function readText(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}
