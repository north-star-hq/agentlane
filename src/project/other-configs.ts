import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { CLI, CONFIG_FILE, FORMER } from '../name.ts';
import { upAgain } from '../printed.ts';
import { shellQuote } from '../registry/format.ts';
import { git, lines, otherWorktrees } from './worktree.ts';

const CONFIG_NAMES = [CONFIG_FILE, FORMER.configFile];

/** A config the project already has where `up` doesn't read it, and how to use it here. */
export interface OtherConfig {
  found: string;
  fix: string;
}

interface Written {
  file: string;
  config: unknown;
}

function recordOf(stateDir: string, file: string): string {
  return path.join(stateDir, 'worked-out', `${createHash('sha256').update(file).digest('hex').slice(0, 16)}.json`);
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/** Keeps what `up` wrote to `file`, so an `up` in another worktree can tell it from a config someone has changed. */
export function rememberWorkedOut(stateDir: string, file: string, config: unknown): void {
  const record = recordOf(stateDir, file);
  const folder = path.dirname(record);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(folder)) {
    const written = readJson(path.join(folder, name)) as Partial<Written> | null | undefined;
    if (!fs.existsSync(written?.file ?? '')) fs.rmSync(path.join(folder, name), { force: true });
  }
  fs.writeFileSync(record, `${JSON.stringify({ file, config } satisfies Written, null, 2)}\n`);
}

/** The config an `up` on this machine wrote to `file`, whether or not someone has changed it since. */
export function workedOutHere(stateDir: string, file: string): unknown {
  const written = readJson(recordOf(stateDir, file)) as Partial<Written> | null | undefined;
  return written?.file === file ? written.config : undefined;
}

function asWorkedOut(stateDir: string, file: string): boolean {
  const written = readJson(recordOf(stateDir, file)) as Partial<Written> | null | undefined;
  return written?.file === file && isDeepStrictEqual(written.config, readJson(file));
}

/** Names a default branch often has, for a repository whose copy here doesn't say which one it is. */
const USUAL = ['main', 'master'];
const ALSO_USUAL = ['develop', 'dev', 'trunk'];

interface SharedBranches {
  /** The commits a worktree's project would take its config from: its own, and its repository's default branch. */
  commits: string[];
  /** Whether git here has the default branch, as far as it can say which one that is. */
  seen: boolean;
  /** The default branch, where git names it and has no copy of it. */
  missing: string | null;
  /** The remote to ask, null for a repository with none. */
  remote: string | null;
}

function sharedBranches(top: string): SharedBranches {
  const configured = lines(git(top, ['config', 'init.defaultBranch']));
  const common = lines(git(top, ['rev-parse', '--git-common-dir'])).map(dir => path.resolve(top, dir))[0] ?? top;
  const bare = lines(git(top, ['--git-dir', common, 'rev-parse', '--is-bare-repository']))[0] === 'true';
  const ofRepository = lines(git(top, ['--git-dir', common, 'symbolic-ref', '--short', '-q', 'HEAD']));
  const linked = lines(git(top, ['rev-parse', '--git-dir'])).some(dir => path.resolve(top, dir) !== common);
  const refs = lines(git(top, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes']));
  const known = new Set(refs.map(ref => ref.replace(/^refs\/(?:heads|remotes)\//, '')));
  const has = (name: string) => known.has(name);
  const usual = [...new Set([...USUAL, ...configured])];
  const local = [...new Set([...usual, ...ofRepository])].filter(has);
  const remotes = lines(git(top, ['remote'])).sort((a, b) => Number(b === 'origin') - Number(a === 'origin'));
  const heads = remotes.map(remote => {
    const head = lines(git(top, ['symbolic-ref', '-q', `refs/remotes/${remote}/HEAD`]))[0]?.replace(/^refs\/remotes\//, '');
    const guessed = head === undefined ? [...usual, ...ALSO_USUAL].map(name => `${remote}/${name}`).filter(has) : [];
    return { head, usual: guessed.filter(name => usual.includes(name.slice(remote.length + 1))), guessed };
  });
  const missing = heads.map(h => h.head).find(head => head !== undefined && !has(head)) ?? null;
  const seen =
    heads.some(h => h.head !== undefined && has(h.head)) ||
    (missing === null && (heads.some(h => h.usual.length > 0) || usual.some(has))) ||
    (bare && ofRepository.some(has)) ||
    (remotes.length === 0 && (refs.length < 2 || (linked && ofRepository.some(has))));
  return {
    commits: ['HEAD', ...local, ...heads.flatMap(h => (h.head !== undefined && has(h.head) ? [h.head] : h.guessed))],
    seen,
    missing,
    remote: remotes[0] ?? null,
  };
}

/** What to say, in one line, where git here has no copy of the default branch, or doesn't know which it is; null where it does. */
export function unseenDefaultBranch(top: string): string | null {
  const { seen, missing, remote } = sharedBranches(top);
  if (seen) return null;
  const at = `git -C ${shellQuote(top)}`;
  const cant = `so up can't tell whether the project already has ${CONFIG_FILE} there`;
  if (remote === null)
    return `git here doesn't say which branch is the project's default, ${cant}. To check: ${at} log --all --oneline -- ${CONFIG_NAMES.map(name => `':(glob)**/${name}'`).join(' ')}   (prints nothing when no branch has it)`;
  const shallow = lines(git(top, ['rev-parse', '--is-shallow-repository']))[0] === 'true' ? ' --depth 1' : '';
  const names = CONFIG_NAMES.map(name => `-e ${name}`).join(' ');
  return `git here has no copy of the project's default branch${missing === null ? '' : `, ${missing}`}, ${cant}. To check: ${at} fetch${shallow} ${shellQuote(remote)} HEAD && ${at} ls-tree -r --name-only --full-tree FETCH_HEAD | grep ${names}   (if it prints a file, bring it here with: ${at} checkout FETCH_HEAD -- <that file>)`;
}

function configIn(top: string, commit: string): string | undefined {
  return lines(git(top, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', commit]), '\0').find(file =>
    CONFIG_NAMES.includes(path.posix.basename(file)),
  );
}

/**
 * A config of this project that isn't at or above the folder `up` runs in: elsewhere in this worktree, in its commit or
 * the default branch, or on disk in another worktree, where one `up` wrote and nobody changed doesn't count.
 * `folders` are the project's folders with a package.json, relative to `top`.
 */
export function configElsewhere(
  top: string,
  files: readonly string[],
  folders: readonly string[],
  stateDir: string,
): OtherConfig | null {
  const here = files.find(file => CONFIG_NAMES.includes(path.posix.basename(file)));
  if (here !== undefined) {
    const folder = path.posix.dirname(here);
    return {
      found: `this worktree has ${here}`,
      fix: `${CLI} up --worktree ${shellQuote(path.join(top, folder))}   (a worktree has one lane; to run another app in it too, add that app's service to ${here})`,
    };
  }
  const others = otherWorktrees(top);
  for (const commit of sharedBranches(top).commits) {
    const file = configIn(top, commit);
    if (file === undefined) continue;
    const at = `git -C ${shellQuote(top)} checkout ${shellQuote(commit)} -- ${shellQuote(file)}`;
    return commit === 'HEAD'
      ? {
          found: `this branch's last commit has ${file}, which is gone from the folder`,
          fix: `${at}   (then run ${upAgain()} again)`,
        }
      : {
          found: `the ${commit} branch has ${file}`,
          fix: `${at}   (then run ${upAgain()} again; if it runs scripts this branch lacks, merge ${commit} into it)`,
        };
  }
  const places = [...new Set(['', ...folders])];
  for (const other of others) {
    for (const folder of places) {
      for (const name of CONFIG_NAMES) {
        const file = path.join(other, folder, name);
        if (!fs.existsSync(file) || asWorkedOut(stateDir, fs.realpathSync(file))) continue;
        return {
          found: `another worktree of this repository has ${file}, which isn't in its default branch yet`,
          fix: `cp ${shellQuote(file)} ${shellQuote(path.join(top, folder, name))}   (then run ${upAgain()} again)`,
        };
      }
    }
  }
  return null;
}
