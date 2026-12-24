import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BIN, CLI, printAs, TOOL } from './name.ts';
import { shellQuote } from './registry/format.ts';
import { splitExecArgs } from './up/exec-args.ts';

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

function isFolder(dir: string): boolean {
  return fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;
}

/** The git worktree a folder is in, or the folder itself outside one. */
function worktreeOf(folder: string): string {
  for (let dir = folder; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    if (path.dirname(dir) === dir) return folder;
  }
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
    .filter(dir => dir !== '' && !dir.endsWith(path.dirname(BIN)))
    .some(dir => runs(path.join(dir, TOOL)) && realPath(path.join(dir, TOOL)) === real);
}

const ENTRY = fileURLToPath(new URL(`./cli${path.extname(import.meta.filename)}`, import.meta.url));

/** A checkout of the toolkit, whose file any shell can run. One under node_modules may be in an archive only Yarn reads. */
function isCheckout(script: string): boolean {
  return !script.split(path.sep).includes('node_modules') && realPath(script) === realPath(ENTRY);
}

function fromAnyFolder({ script, env }: Call): string {
  const spec = npxPackage(script);
  if (spec !== null) return `npx -y ${shellQuote(spec)}`;
  if (onPath(script, env)) return TOOL;
  return isCheckout(script) ? `node ${shellQuote(script)}` : `npx -y ${TOOL}`;
}

/** Commands that another program runs, so the agent that reads what they print may be in any folder. */
const RUN_BY_A_HOST: ReadonlySet<string> = new Set(['hook', 'mcp']);

/**
 * Whether the reader's shell may be somewhere else than this process. npm, pnpm and Yarn run a script in the package's
 * folder and name the caller's in INIT_CWD, and a shell's own folder is in PWD. `pnpm exec`, which sets
 * PNPM_PACKAGE_NAME, runs in the folder --dir or --filter picks and doesn't name the caller's.
 */
function mayReadElsewhere(cwd: string, env: NodeJS.ProcessEnv): boolean {
  if (env.PNPM_PACKAGE_NAME !== undefined) return true;
  return [env.INIT_CWD, env.PWD].some(dir => dir !== undefined && dir !== '' && realPath(dir) !== cwd);
}

const FOLDER_OPTION = '--worktree';
const ON_OPTION = '--on';
const PLATFORM_OPTION = '--platform';
const APP_OPTION = '--app';

/** The call's own options, without those of a command it runs. */
function options([, ...rest]: readonly string[]): readonly string[] {
  const end = rest.indexOf('--');
  return end === -1 ? rest : rest.slice(0, end);
}

function givenFolder(args: readonly string[]): string | undefined {
  return options(args)
    .map((arg, at, all) =>
      arg === FOLDER_OPTION ? all[at + 1] : arg.startsWith(`${FOLDER_OPTION}=`) ? arg.slice(FOLDER_OPTION.length + 1) : undefined,
    )
    .findLast(dir => dir !== undefined);
}

/** The folder the call works on. */
function folderOf({ cwd, args }: Call): string | null {
  const given = givenFolder(args);
  const dir = given === undefined ? null : path.resolve(cwd ?? '/', given);
  return dir !== null && isFolder(dir) ? realPath(dir) : cwd;
}

function inFolder(call: Call, folder: string, variables = ''): string {
  return `cd ${shellQuote(folder)} && ${variables}${fromAnyFolder(call)}`;
}

/** What starts a command for the folder the call works on, as typed where its output is read. */
export function commandOf(call: Call, variables = ''): string {
  const { cwd, args, env } = call;
  const folder = folderOf(call);
  if (folder === null || RUN_BY_A_HOST.has(args[0] ?? '')) return variables + fromAnyFolder(call);
  if (folder !== cwd || mayReadElsewhere(cwd, env)) return inFolder(call, folder, variables);
  return variables + (runs(path.join(folder, BIN)) ? BIN : fromAnyFolder(call));
}

let started: Call | null = null;

const UNKNOWN: Call = { cwd: null, script: '', args: [], env: {} };

/** Makes every command this process prints from here on, each written as `CLI <command>`, one that runs as printed. */
export function printCommandsFor(call: Call): void {
  started = { ...call, cwd: call.cwd === null ? null : realPath(call.cwd) };
  printAs(commandOf(started));
}

/** `CLI` for a command meant for `folder`. */
export function commandIn(folder: string): string {
  const call = started ?? UNKNOWN;
  const real = realPath(folder) ?? folder;
  const own = RUN_BY_A_HOST.has(call.args[0] ?? '') ? null : folderOf(call);
  return own !== null && (own === real || worktreeOf(own) === real) ? commandOf(call) : inFolder(call, real);
}

/** `CLI` for a command meant for `folder`, read in whatever folder. */
export function commandFrom(folder: string): string {
  return inFolder(started ?? UNKNOWN, realPath(folder) ?? folder);
}

/** `CLI` for a command that is read later, in whatever folder. */
export function commandAnywhere(): string {
  return fromAnyFolder(started ?? UNKNOWN);
}

/** `CLI` with variables set for the command it starts. */
export function commandWith(variables: string): string {
  return started === null ? `${variables} ${CLI}` : commandOf(started, `${variables} `);
}

/** The options of `run` that hold text of the caller's own, such as a password a flow types. */
const HOLDS_TEXT = /^--(?:env|yaml)(?:=|$)/;

/**
 * Says to make the call again, as it was made: in the folder it ran in, where the paths among its arguments start. A
 * command under exec and a flow's text may hold a secret, so those are named without their arguments.
 */
export function sameCallAgain(command: string, args: readonly string[]): string {
  if (command === 'exec' || args.some(arg => HOLDS_TEXT.test(arg))) {
    const program = command === 'exec' ? path.basename(splitExecArgs(args).command[0] ?? '') : '';
    const which = /^[\w.@+-]+$/.test(program) ? `, the one that runs ${program}` : '';
    return `run the same ${TOOL} ${command} command again${which}, with all its arguments, which may hold a secret and so aren't repeated here`;
  }
  const cli = started === null ? CLI : commandOf({ ...started, args: [command] });
  return `run: ${[cli, command, ...args.map(shellQuote)].join(' ')}`;
}

/**
 * The call to make again, as `sameCallAgain` gives it, for each phone or browser in `names`: `--on` takes the place of
 * the one the call gave, or joins its options.
 */
export function sameCallOn(command: string, args: readonly string[], names: readonly string[]): string {
  const cli = started === null ? CLI : commandOf({ ...started, args: [command] });
  const hidden = args.some(arg => HOLDS_TEXT.test(arg));
  const own = withoutOption(args, ON_OPTION);
  const end = own.indexOf('--');
  const at = end === -1 ? own.length : end;
  const calls = names.map(name =>
    hidden
      ? `${cli} ${command} ${ON_OPTION} ${name} ...`
      : [cli, command, ...[...own.slice(0, at), ON_OPTION, name, ...own.slice(at)].map(shellQuote)].join(' '),
  );
  const rest = hidden ? ', with the other arguments as you gave them, which may hold a secret and so are not repeated here' : '';
  return calls.length === 1 ? `${calls.join('')}${rest}` : `say which one${rest}:\n${calls.map(call => `  ${call}`).join('\n')}`;
}

/** Gives the `up` that brings a phone or browser up again, with `plain` after it where a plain `up` does that. */
export type UpAgain = (plain?: string) => string;

interface OneCall {
  on: string | null;
  up: UpAgain | null;
  /** The options that say which phone or browser this `up` is for, one of several its command brings up. */
  among?: readonly string[];
}

const calls = new AsyncLocalStorage<OneCall>();

/** Runs one call, whose `aimOn` holds for what that call prints and not for another's that runs beside it. */
export function oneCall<T>(work: () => T): T {
  return calls.run({ on: null, up: null }, work);
}

/** Runs a part of this call, whose own `aimOn` holds for that part alone. */
export function partOfCall<T>(work: () => T): T {
  return calls.run({ ...(calls.getStore() ?? { on: null, up: null }) }, work);
}

/** The same for the `up` of one phone or browser among several, whose `upAgain` names that one alone, by `options`. */
export function oneUp<T>(options: readonly string[], work: () => T): T {
  return calls.run({ on: null, up: null, among: options }, work);
}

/**
 * Aims what this call prints from here on at the phone or browser called `name`, in a lane whose calls need a name: its
 * answer, and the commands it says to run next. Null for a lane whose calls need none. `up` gives the `up` for that phone
 * or browser, which can need a name where the calls don't.
 */
export function aimOn(name: string | null, up: UpAgain): void {
  const call = calls.getStore();
  if (call) Object.assign(call, { on: name, up });
}

/** The name this call's answer starts with; null in a lane whose calls need none. */
export function aimedOn(): string | null {
  return calls.getStore()?.on ?? null;
}

/** ` --on <name>`, to follow a command this call prints that its lane would refuse without it; else nothing. */
export function onIt(): string {
  const name = aimedOn();
  return name === null ? '' : ` ${ON_OPTION} ${name}`;
}

/** The `up` that brings this call's phone or browser up again, with `plain` after it where a plain `up` does that. */
export function upIt(plain = ''): string {
  return calls.getStore()?.up?.(plain) ?? `${CLI} up${plain}`;
}

/** What a call answers, starting with the name of the phone or browser it came from where the lane's calls need one. */
export function fromIt(text: string): string {
  const name = aimedOn();
  if (name === null) return text;
  return text.trimEnd().includes('\n') ? `${name}:\n${text}` : `${name}: ${text}`;
}

/** The same for an answer in JSON, whose first key is then `on`. */
export function jsonFromIt(answer: object): object {
  const name = aimedOn();
  return name === null ? answer : { on: name, ...answer };
}

/** The folder of the lane in `worktree` that a command starting with `CLI` runs in. */
export function folderOfNext(worktree: string): string {
  const own = started === null ? null : folderOf(started);
  return own !== null && worktreeOf(own) === worktree ? own : worktree;
}

/** The folder this call is made in; null when it can't be told. */
export function folderOfCall(): string | null {
  return started && folderOf(started);
}

/** Aims the commands printed from here on at the lane in `worktree`, which may be another folder than the call's. */
export function aimAt(worktree: string): void {
  if (started === null) return;
  const own = folderOf(started);
  printAs(own !== null && worktreeOf(own) === worktree ? commandOf(started) : inFolder(started, worktree));
}

/** Looks again at what is installed, which a failed install may have taken away. */
export function lookAgain(): void {
  if (started !== null) printAs(commandOf(started));
}

/** A call's arguments without an option of its own and that option's value. */
function withoutOption(args: readonly string[], option: string): string[] {
  const own = options(['', ...args]).length;
  return args.filter((arg, at) => at >= own || !(arg === option || arg.startsWith(`${option}=`) || args[at - 1] === option));
}

/** The options of an `exec` that the `up` it runs has too. */
function upOptions(args: readonly string[]): string[] {
  return args.filter(
    (arg, at) => arg === '--no-app' || arg === '--platform' || arg.startsWith('--platform=') || args[at - 1] === '--platform',
  );
}

/** The `up` that does what this call's `up` does, `exec`'s own included. */
export function upAgain(): string {
  const [command, ...args] = started?.args ?? [];
  const one = calls.getStore()?.among;
  if (one) {
    const own = [FOLDER_OPTION, PLATFORM_OPTION, ON_OPTION, APP_OPTION];
    const rest = own.reduce<string[]>(withoutOption, command === 'up' ? args : []);
    return [CLI, 'up', ...[...one, ...rest].map(shellQuote)].join(' ');
  }
  const given =
    command === 'up' ? withoutOption(args, FOLDER_OPTION) : command === 'exec' ? upOptions(options(['', ...args])) : [];
  return [CLI, 'up', ...given.map(shellQuote)].join(' ');
}
