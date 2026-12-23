import fs from 'node:fs';
import path from 'node:path';
import { TOOL } from '../name.ts';
import { splitExecArgs } from './exec-args.ts';

type Args = readonly string[];

export const ASSIGNMENT = /^(\w+)=(.*)$/s;
export const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
export const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
/** Programs that run each argument with a space in it as a command. */
export const COMBINERS = new Set(['concurrently', 'conc', 'start-server-and-test', 'start-test', 'server-test']);
/** Programs that run the command after their own options, each with those options that take a value of their own. */
const WRAPPERS = new Map<string, readonly string[]>([
  ['env', ['-u', '-C', '-S']],
  ['cross-env', []],
  ['cross-env-shell', []],
  ['dotenv', ['-e', '-v', '-p', '-c']],
  ['dotenvx', ['-f', '--env-file']],
  ['npx', ['-p', '--package']],
  ['pnpx', ['--package']],
  ['bunx', ['-p', '--package']],
  ['corepack', []],
  ['command', []],
  ['exec', []],
  ['time', []],
  ['nohup', []],
  ['nice', ['-n']],
  ['caffeinate', ['-t', '-w']],
  ['timeout', ['-s', '-k']],
  ['gtimeout', ['-s', '-k']],
  ['sudo', ['-u']],
  ['stdbuf', ['-i', '-o', '-e']],
  ['xvfb-run', ['-n', '-s', '-e']],
  ['nyc', ['-r', '--reporter']],
  ['c8', ['-r', '--reporter']],
]);
const FOLDER_OPTIONS = ['--prefix', '-C', '--dir', '--cwd'];
const WORKSPACE_OPTIONS = { npm: ['-w', '--workspace'], others: ['--filter', '-F'] };
/** The options of package managers that name a folder or a workspace. */
export const MANAGER_OPTIONS: ReadonlySet<string> = new Set([FOLDER_OPTIONS, ...Object.values(WORKSPACE_OPTIONS)].flat());
const ROOT_OPTIONS = ['-w', '--workspace-root'];
const EVERYWHERE_OPTIONS = ['-r', '--recursive', '-ws', '--workspaces'];
const MAX_SCRIPT_BYTES = 64 * 1024;

/** A program by name, from a path to it or a package npx runs, such as `expo@57`. */
export function programName(word: string): string {
  return path.basename(word).replace(/(?<=.)@[\w.^~-]+$/, '');
}

/** Where the command that `env`, `npx`, `agentlane exec` or the like runs starts in its arguments; null for any other program. */
export function wrappedAt(program: string, args: Args): number | null {
  if (program === TOOL && args[0] === 'exec') return args.length - splitExecArgs(args.slice(1)).command.length;
  const options = WRAPPERS.get(program);
  if (options === undefined) return null;
  let at = 0;
  while (at < args.length && (args[at]?.startsWith('-') || ASSIGNMENT.test(args[at] ?? '')))
    at += options.includes(args[at] ?? '') ? 2 : 1;
  if (program.endsWith('timeout') || (program === 'dotenvx' && args[at] === 'run')) at++;
  while (args[at] === '--' || ASSIGNMENT.test(args[at] ?? '')) at++;
  return at;
}

/** The value of an option given as `--name value` or `--name=value`; '' when it has none, null when it isn't there. */
export function optionValue(args: Args, names: readonly string[]): string | null {
  for (const [i, arg] of args.entries()) {
    if (names.includes(arg)) return args[i + 1]?.startsWith('-') === false ? (args[i + 1] ?? '') : '';
    const name = names.find(n => n.startsWith('--') && arg.startsWith(`${n}=`));
    if (name !== undefined) return arg.slice(name.length + 1);
  }
  return null;
}

/** What a package manager was asked to run. */
export interface PackageCall {
  folder: string | null;
  /** The workspace package it was pointed at, by name or path. */
  workspace: string | null;
  /** Where the script's or program's name stands in the arguments. */
  at: number;
  /** `run` names a script, `exec` a program; null when it may be either. */
  verb: 'run' | 'exec' | null;
  /** Whether it runs in the root of the pnpm workspace. */
  atRoot: boolean;
  /** Whether it runs the script of every package that has one by that name. */
  everywhere: boolean;
}

export function packageCall(program: string, args: Args): PackageCall {
  const call: PackageCall = { folder: null, workspace: null, at: 0, verb: null, atRoot: false, everywhere: false };
  const workspaceOptions = program === 'npm' ? WORKSPACE_OPTIONS.npm : WORKSPACE_OPTIONS.others;
  for (; call.at < args.length; call.at++) {
    const [option = '', given] = (args[call.at] ?? '').split(/=(.*)/s);
    if (option.startsWith('-')) {
      call.atRoot ||= program === 'pnpm' && ROOT_OPTIONS.includes(option);
      call.everywhere ||= EVERYWHERE_OPTIONS.includes(option);
      if (workspaceOptions.includes(option) && given === undefined) call.at++;
      if (FOLDER_OPTIONS.includes(option)) call.folder = given ?? args[++call.at] ?? '';
    } else if (option === 'workspace') call.workspace = args[++call.at] ?? '';
    else if (option === 'workspaces' || option === 'foreach') call.everywhere = true;
    else if (option === 'run' || option === 'run-script') call.verb = 'run';
    else if (option === 'exec' || option === 'x' || option === 'dlx') call.verb = 'exec';
    else break;
  }
  const own = call.verb === 'exec' ? args.slice(0, call.at) : args.slice(0, args.includes('--') ? args.indexOf('--') : undefined);
  call.workspace ??= optionValue(own, workspaceOptions);
  call.everywhere ||= program === 'npm' && own.some(arg => EVERYWHERE_OPTIONS.includes(arg));
  return call;
}

/** The first 64 KB of a file, or null when it isn't one that can be read. */
export function readStart(file: string): string | null {
  let fd: number;
  try {
    if (!fs.statSync(file).isFile()) return null;
    fd = fs.openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    const bytes = Buffer.alloc(MAX_SCRIPT_BYTES);
    return bytes.toString('utf8', 0, fs.readSync(fd, bytes));
  } finally {
    fs.closeSync(fd);
  }
}

/** The text of a shell script, by its first line or name, or of any file a shell was told to run; null for another file. */
export function shellScript(file: string, shell: boolean): string | null {
  const text = readStart(file);
  if (text === null) return null;
  return shell || /^#!.*\b(ba|z|da|k)?sh\b/.test(text) || /\.(sh|bash|zsh)$/.test(file) ? text : null;
}
