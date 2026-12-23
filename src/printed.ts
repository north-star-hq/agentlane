import fs from 'node:fs';
import path from 'node:path';
import { CLI, TOOL } from './name.ts';
import { shellQuote } from './registry/format.ts';

/** How this process was started. */
export interface Call {
  /** Null when the folder is gone, as after a worktree's removal. */
  cwd: string | null;
  /** The script node runs: `process.argv[1]`. */
  script: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
}

function runs(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function realPath(file: string): string | null {
  try {
    return fs.realpathSync(file);
  } catch {
    return null;
  }
}

function installedAbove(cwd: string): string | null {
  for (let dir = cwd; path.dirname(dir) !== dir;) {
    dir = path.dirname(dir);
    if (runs(path.join(dir, CLI))) return path.join(dir, CLI);
  }
  return null;
}

// npx keeps each package it runs in <cache>/_npx/<hash>, whose package.json lists what npx was asked for:
// https://github.com/npm/cli/blob/latest/workspaces/libnpmexec/lib/index.js
const NPX_FOLDER = /^.*[\\/]_npx[\\/][^\\/]+(?=[\\/])/;

function npxPackage(script: string): string | null {
  const folder = NPX_FOLDER.exec(script)?.[0];
  if (folder === undefined) return null;
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8')) as {
      _npx?: { packages?: unknown };
    };
    const packages = manifest._npx?.packages;
    return Array.isArray(packages) && packages.length === 1 && typeof packages[0] === 'string' ? packages[0] : TOOL;
  } catch {
    return TOOL;
  }
}

function onPath(script: string, env: NodeJS.ProcessEnv): boolean {
  const real = realPath(script);
  return (env.PATH ?? '')
    .split(path.delimiter)
    .filter(dir => dir !== '' && !dir.endsWith(path.dirname(CLI)))
    .some(dir => runs(path.join(dir, TOOL)) && realPath(path.join(dir, TOOL)) === real);
}

/** What runs this toolkit from the folder this process was started in. */
export function toolCommand({ cwd, script, env }: Call): string {
  if (cwd !== null && runs(path.join(cwd, CLI))) return CLI;
  const above = cwd === null ? null : installedAbove(cwd);
  if (above !== null) return shellQuote(above);
  const spec = npxPackage(script);
  if (spec !== null) return `npx -y ${shellQuote(spec)}`;
  return onPath(script, env) ? TOOL : `node ${shellQuote(script)}`;
}

/**
 * Turns the commands in a text, which the code writes as `CLI <command>`, into ones that run as printed from the folder
 * this process was started in. An `up` that was given a folder keeps it, and "up again" repeats this call's `up`.
 */
export function printer(commands: readonly string[], call: Call): (text: string) => string {
  const written = new RegExp(
    String.raw`(?<![\w./-])${CLI.replaceAll('.', String.raw`\.`)} (--help|${commands.join('|')})(?![\w-])(?=( again\b)?)`,
    'g',
  );
  const [own, ...rest] = call.args;
  const at = rest.findIndex(arg => arg === '--worktree' || arg.startsWith('--worktree='));
  const folder = own === 'up' && at !== -1 ? rest.slice(at, rest[at] === '--worktree' ? at + 2 : at + 1) : [];
  const given = (text: string, end: number, again: boolean): readonly string[] => {
    if (again) return rest;
    const [after = ''] = text.slice(end).split(new RegExp(String.raw`\n|${CLI}`), 1);
    return after.includes('--worktree') ? [] : folder;
  };
  return text =>
    text.replace(written, (match: string, command: string, again: string | undefined, start: number) => {
      const args = command === 'up' && own === 'up' ? given(text, start + match.length, again !== undefined) : [];
      return [toolCommand(call), command, ...args.map(shellQuote)].join(' ');
    });
}
