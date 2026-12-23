import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { CLI, CONFIG_FILE, FORMER } from '../name.ts';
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

/** The commits a worktree's project would take its config from: its own, and its repository's default branch. */
function sharedCommits(top: string, main: string | undefined): string[] {
  const configured = lines(git(top, ['config', 'init.defaultBranch']))[0];
  const checkedOut = main === undefined ? undefined : lines(git(main, ['symbolic-ref', '--short', '-q', 'HEAD']))[0];
  const local = [...new Set(['main', 'master', configured, checkedOut].filter(b => b !== undefined))];
  const remotes = lines(git(top, ['remote']));
  const known = new Map(
    lines(git(top, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'])).map(ref => [
      ref.replace(/^refs\/(?:heads|remotes)\//, ''),
      ref,
    ]),
  );
  const remoteDefaults = remotes.flatMap(remote => {
    const head = lines(git(top, ['symbolic-ref', '-q', `refs/remotes/${remote}/HEAD`]))[0]?.replace(/^refs\/remotes\//, '');
    return head === undefined ? [`${remote}/main`, `${remote}/master`] : [head];
  });
  return ['HEAD', ...[...local, ...remoteDefaults].filter(name => known.has(name))];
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
  for (const commit of sharedCommits(top, others[0])) {
    const file = configIn(top, commit);
    if (file === undefined) continue;
    const at = `git -C ${shellQuote(top)} checkout ${shellQuote(commit)} -- ${shellQuote(file)}`;
    return commit === 'HEAD'
      ? { found: `this branch's last commit has ${file}, which is gone from the folder`, fix: `${at}   (then run up again)` }
      : {
          found: `the ${commit} branch has ${file}`,
          fix: `${at}   (then run up again; if it runs scripts this branch lacks, merge ${commit} into it)`,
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
          fix: `cp ${shellQuote(file)} ${shellQuote(path.join(top, folder, name))}   (then run up again)`,
        };
      }
    }
  }
  return null;
}
