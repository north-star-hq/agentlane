import fs from 'node:fs';
import path from 'node:path';
import { isMap, LineCounter, parse, parseDocument, type Scalar } from 'yaml';
import { jsonObjectAt } from '../agents/claude-plugin.ts';
import { splitCommands } from '../plugin/shell.ts';
import type { ProjectConfig } from '../project/config.ts';
import { shellQuote } from '../registry/format.ts';
import {
  ASSIGNMENT,
  optionValue,
  PACKAGE_MANAGERS,
  packageCall,
  programName,
  readStart,
  SHELLS,
  shellScript,
  wrappedAt,
} from './script-words.ts';

/** A script of a package.json. */
export interface PackageScript {
  name: string;
  text: string;
  /** The line of package.json it stands on, the first being 1. */
  line: number;
}

export interface LanePackage {
  dir: string;
  file: string;
  scripts: PackageScript[];
}

export interface LanePackages {
  /** The project's package and those the lane's services run in this worktree. */
  packages: LanePackage[];
  /** The service that listens on a port when it is started by hand, by that port. */
  usualPorts: ReadonlyMap<number, string>;
}

/** A command that starting a service runs, through package scripts and shell scripts. */
interface StartCommand {
  dir: string;
  words: string[];
  /** The port the words before it set PORT to. */
  port: number | null;
}

const MAX_DEPTH = 8;
/** The port each development server listens on when it is given none. */
const DEFAULT_PORTS = new Map([
  ...(['next', 'nuxt', 'nuxi', 'react-scripts', 'rails'] as const).map(name => [name, 3000] as const),
  ...(['vite', 'react-router', 'svelte-kit'] as const).map(name => [name, 5173] as const),
  ...(['expo', 'react-native'] as const).map(name => [name, 8081] as const),
  ...(['gatsby', 'uvicorn'] as const).map(name => [name, 8000] as const),
  ...(['vue-cli-service', 'webpack', 'webpack-dev-server'] as const).map(name => [name, 8080] as const),
  ['astro', 4321],
  ['ng', 4200],
  ['wrangler', 8787],
  ['flask', 5000],
]);
const RUNS_A_FILE = new Set(['node', 'nodemon', 'tsx', 'ts-node', 'bun', 'deno', 'python', 'python3', 'ruby']);

export function inside(dir: string, top: string): boolean {
  return dir === top || dir.startsWith(top.endsWith(path.sep) ? top : `${top}${path.sep}`);
}

/** Each folder from `dir` up to `top`; none when it is outside `top`. */
export function upTo(dir: string, top: string): string[] {
  const dirs: string[] = [];
  for (let at = dir; inside(at, top) && at !== dirs.at(-1); at = path.dirname(at)) dirs.push(at);
  return dirs;
}

function workspaceGlobs(dir: string): string[] {
  const { workspaces } = jsonObjectAt(path.join(dir, 'package.json')) ?? {};
  let globs: unknown = Array.isArray(workspaces) ? workspaces : (workspaces as { packages?: unknown } | undefined)?.packages;
  try {
    const file = fs.readFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'utf8');
    globs = (parse(file) as { packages?: unknown } | null)?.packages;
  } catch {
    globs ??= [];
  }
  return Array.isArray(globs) ? globs.filter((g): g is string => typeof g === 'string' && !g.startsWith('!')) : [];
}

/** The root of the pnpm workspace that a folder is in, or the folder itself outside one. */
export function workspaceRoot(from: string, top: string): string {
  return upTo(from, top).find(dir => fs.existsSync(path.join(dir, 'pnpm-workspace.yaml'))) ?? from;
}

/** The folder of the workspace package a package manager's filter names, by its name or its path. */
export function workspacePackage(filter: string, from: string, top: string): string | null {
  const name = filter.replace(/^\.\/|\^?\.\.\.$/g, '');
  for (const root of upTo(from, top)) {
    const globs = workspaceGlobs(root);
    if (globs.length === 0) continue;
    if (fs.existsSync(path.join(root, name, 'package.json'))) return path.join(root, name);
    const patterns = globs.map(glob => path.posix.join(glob, 'package.json'));
    const skip = (entry: string) => path.basename(entry) === 'node_modules';
    const found = fs
      .globSync(patterns, { cwd: root, exclude: skip })
      .find(file => jsonObjectAt(path.join(root, file))?.name === name);
    return found === undefined ? null : path.dirname(path.join(root, found));
  }
  return null;
}

/** The text and scripts of the package.json in a folder; null when it has none that can be read. */
function readScripts(dir: string): { text: string; scripts: Record<string, unknown> } | null {
  try {
    const text = fs.readFileSync(path.join(dir, 'package.json'), 'utf8').replace(/^\uFEFF/, '');
    const { scripts } = JSON.parse(text) as { scripts?: Record<string, unknown> | null };
    return { text, scripts: scripts ?? {} };
  } catch {
    return null;
  }
}

function readPackage(dir: string): LanePackage | null {
  const read = readScripts(dir);
  if (read === null) return null;
  const lineCounter = new LineCounter();
  const block = parseDocument(read.text, { lineCounter, uniqueKeys: false }).get('scripts');
  const lines = new Map((isMap<Scalar>(block) ? block.items : []).map(({ key }) => [key.value, key.range?.[0] ?? 0]));
  const scripts = Object.entries(read.scripts).flatMap(([name, text]) =>
    typeof text === 'string' ? [{ name, text, line: lineCounter.linePos(lines.get(name) ?? 0).line }] : [],
  );
  return { dir, file: path.join(dir, 'package.json'), scripts };
}

/** A command substitution, as `splitCommands` writes it in a word. */
const SUBSTITUTED = '$(…)';

/** `dirname "$0"`, which prints the folder of the shell script it stands in. */
function namesOwnFolder(words: readonly string[]): boolean {
  return words[0] === 'dirname' && /^\$(0|\{0\}|BASH_SOURCE|\{BASH_SOURCE(\[0\])?\})$/.test(words.at(-1) ?? '');
}

/** Reads what commands run in `top`, and nothing outside it, where another project's code may be. */
class StartReading {
  /** The commands run, those of the package and shell scripts it could read in the place of the call to them. */
  readonly found: StartCommand[] = [];
  /** Whether it left out a command that ran in another folder, or too deep in other scripts. */
  partial = false;
  private readonly top: string;
  private readonly preScripts: boolean;
  private readonly read = new Set<string>();

  /** With `preScripts` it also reads the `pre` script a package manager runs before the one it is asked for. */
  constructor(top: string, preScripts = false) {
    this.top = top;
    this.preScripts = preScripts;
  }

  /** `file` is the shell script the text is from, for a `cd` to the script's own folder. */
  text(text: string, dir: string, depth = 0, file: string | null = null): void {
    let at = dir;
    let own: string | null = null;
    const commands = splitCommands(text).map(({ words }) => words.map(w => w.text));
    for (const [i, words] of commands.entries()) {
      const [program, to = '.'] = words;
      if (program === 'cd') {
        at = path.resolve(at, own === null ? to : own + to.slice(SUBSTITUTED.length));
        own = null;
        continue;
      }
      const [next, target] = commands[i + 1] ?? [];
      const entered = next === 'cd' && target?.startsWith(SUBSTITUTED) === true;
      own = file !== null && entered && namesOwnFolder(words) ? path.dirname(file) : null;
      if (own === null) this.command(words, at, null, depth);
    }
  }

  /** Reads a script the first time it is run; false after that. */
  private once(key: string, text: string, dir: string, depth: number, file: string | null = null): boolean {
    if (this.read.has(key)) return false;
    this.read.add(key);
    this.text(text, dir, depth + 1, file);
    return true;
  }

  private command(all: readonly string[], dir: string, port: number | null, depth: number): void {
    if (depth > MAX_DEPTH || !inside(dir, this.top)) {
      this.partial = true;
      return;
    }
    const from = all.findIndex(word => !ASSIGNMENT.test(word));
    if (from < 0) return;
    const [first = '', ...args] = all.slice(from);
    const program = programName(first);
    const wrapped = wrappedAt(program, args);
    const set = all.slice(0, from + (wrapped ?? 0) + 1).flatMap(word => /^PORT=(\d+)$/.exec(word)?.[1] ?? []);
    const given = set.length > 0 ? Number(set.at(-1)) : port;
    if (wrapped !== null) {
      this.command(args.slice(wrapped), dir, given, depth + 1);
      return;
    }
    if (PACKAGE_MANAGERS.has(program) && this.packageRun(program, args, dir, given, depth)) return;
    if (program === 'turbo') this.packageRun(program, args, dir, given, depth);
    if (SHELLS.has(program) || /\.(sh|bash|zsh)$/.test(first)) {
      const file = path.resolve(dir, SHELLS.has(program) ? (args.find(arg => !arg.startsWith('-')) ?? '.') : first);
      const inline = optionValue(args, ['-c', '-lc']);
      const text = inline ?? shellScript(file, true);
      if (text !== null) {
        this.once(`${dir} ${inline ?? file}`, text, dir, depth, inline === null ? file : null);
        return;
      }
    }
    this.found.push({ dir, words: [program, ...args], port: given });
  }

  /** Reads what a package manager runs; false when that is no script or program it can read. */
  private packageRun(program: string, args: readonly string[], dir: string, port: number | null, depth: number): boolean {
    const { folder, workspace, at, verb, atRoot } = packageCall(program, args);
    let runs = atRoot ? workspaceRoot(dir, this.top) : path.resolve(dir, folder ?? '.');
    if (workspace !== null && workspace !== '') runs = workspacePackage(workspace, runs, this.top) ?? runs;
    const home = upTo(runs, this.top).find(d => fs.existsSync(path.join(d, 'package.json')));
    const name = args[at] ?? '';
    const scripts = verb === 'exec' || home === undefined ? {} : (readScripts(home)?.scripts ?? {});
    const text = scripts[name];
    if (home === undefined || typeof text !== 'string') {
      if (at >= args.length || !(verb === 'exec' || (verb === null && (program === 'pnpm' || program === 'yarn')))) return false;
      this.command(args.slice(at), runs, port, depth + 1);
      return true;
    }
    const before = scripts[`pre${name}`];
    if (this.preScripts && typeof before === 'string') this.once(`${home} pre${name}`, before, home, depth);
    this.found.push({ dir: home, words: [], port: null });
    const first = this.once(
      `${home} ${name} ${String(port)}`,
      port === null ? text : `PORT=${String(port)} ${text}`,
      home,
      depth,
    );
    const last = this.found.at(-1);
    if (first && last && last.words.length > 0) last.words = [...last.words, ...args.slice(at + 1).filter(arg => arg !== '--')];
    return true;
  }
}

/** Programs that start no server, or only talk to one. */
const STARTS_NOTHING = new Set([
  ...['echo', 'printf', 'export', 'set', 'unset', 'local', 'sleep', 'exit', 'return', 'true', 'false', ':', 'test', '[', '[['],
  ...['rm', 'rimraf', 'mkdir', 'cp', 'mv', 'cat', 'touch', 'ls', 'grep', 'sed', 'awk', 'jq', 'head', 'tail', 'tr', 'date', 'git'],
  ...['curl', 'wait-on', 'tsc', 'eslint', 'prettier', 'vitest', 'jest', 'playwright', 'cypress', 'wdio', 'maestro', 'xcrun'],
]);

function startsNothing({ dir, words }: StartCommand): boolean {
  const [program, ...args] = words;
  if (program === undefined || args[0] === 'build') return true;
  if (program !== 'playwright') return STARTS_NOTHING.has(program);
  const given = path.resolve(dir, optionValue(args, ['-c', '--config']) ?? '.');
  const configs = [given, ...fs.globSync('playwright*.config.*', { cwd: given }).map(name => path.join(given, name))];
  return !configs.some(file => /^(?!\s*(?:\/\/|\/?\*)).*\bwebServer\b/m.test(readStart(file) ?? ''));
}

/** Whether a package script may start a server, itself or through another script. Only a script read in full may not. */
export function mayStartServer(dir: string, script: string, worktree: string): boolean {
  const reading = new StartReading(worktree, true);
  reading.text(`npm run ${shellQuote(script)}`, dir);
  return reading.partial || !reading.found.every(startsNothing);
}

function portGiven(command: StartCommand): number | null {
  const given = Number(optionValue(command.words, ['-p', '--port']) ?? Number.NaN);
  return given > 0 ? given : command.port;
}

/** The ports a service's command listens on when it is run by hand: those the project writes for it, else its default. */
function portsOf(command: StartCommand, scripts: readonly StartCommand[]): number[] {
  const [program = ''] = command.words;
  const fallback = DEFAULT_PORTS.get(program);
  if (fallback !== undefined) {
    const written = [command, ...scripts.filter(s => s.dir === command.dir && s.words[0] === program)].flatMap(
      c => portGiven(c) ?? [],
    );
    if (written.length > 0) return written;
    const config = ['ts', 'js', 'mts', 'mjs'].flatMap(kind => readStart(path.join(command.dir, `vite.config.${kind}`)) ?? []);
    const set = config.flatMap(text => /\bport:\s*(\d{2,5})\b/.exec(text)?.[1] ?? []);
    return set.length > 0 ? set.map(Number) : [fallback];
  }
  if (!RUNS_A_FILE.has(program)) return [];
  const entry = command.words.slice(1).find(word => /\.\w+$/.test(word) && !word.startsWith('-'));
  const text = entry === undefined ? null : readStart(path.resolve(command.dir, entry));
  const written = [...(text ?? '').matchAll(/\bPORT\b['"\])]*(?:, *10\))?\s*(?:\?\?|\|\||,|or\b)\s*['"]?(\d{4,5})\b/g)].map(m =>
    Number(m[1]),
  );
  const given = portGiven(command);
  return given === null ? written : [given, ...written];
}

/** The project's package, the workspace packages the lane's services run, and the ports those services use outside a lane. */
export function lanePackages(config: ProjectConfig, worktree: string): LanePackages {
  const started = config.services.map(service => {
    const reading = new StartReading(worktree);
    reading.text(service.start, service.cwd);
    return { service: service.name, commands: reading.found };
  });
  const folders = [config.dir, ...config.services.map(s => s.cwd), ...started.flatMap(s => s.commands.map(c => c.dir))];
  const nearest = folders.flatMap(dir => {
    const found = upTo(dir, worktree).find(d => fs.existsSync(path.join(d, 'package.json')));
    return found === undefined ? [] : [found];
  });
  const packages = [...new Set(nearest)].flatMap(dir => readPackage(dir) ?? []);
  const scripts = new StartReading(worktree);
  for (const pkg of packages) for (const script of pkg.scripts) scripts.text(script.text, pkg.dir);
  const usualPorts = new Map<number, string>();
  for (const { service, commands } of started)
    for (const command of commands)
      for (const port of portsOf(command, scripts.found)) if (!usualPorts.has(port)) usualPorts.set(port, service);
  return { packages, usualPorts };
}
