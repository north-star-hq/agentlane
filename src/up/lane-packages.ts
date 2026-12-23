import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { jsonObjectAt } from '../agents/claude-plugin.ts';
import { splitCommands } from '../plugin/shell.ts';
import type { ProjectConfig } from '../project/config.ts';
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
  return dir === top || dir.startsWith(`${top}${path.sep}`);
}

/** Each folder from `dir` up to `top`; none when it is outside `top`. */
function upTo(dir: string, top: string): string[] {
  const dirs: string[] = [];
  for (let at = dir; inside(at, top); at = path.dirname(at)) dirs.push(at);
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

/** The folder of the workspace package a package manager's filter names, by its name or its path. */
function workspacePackage(filter: string, from: string, top: string): string | null {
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

function readPackage(dir: string): LanePackage | null {
  const file = path.join(dir, 'package.json');
  const { scripts } = jsonObjectAt(file) ?? {};
  if (typeof scripts !== 'object' || scripts === null) return null;
  const text = fs.readFileSync(file, 'utf8');
  const from = /"scripts"\s*:\s*\{/.exec(text)?.index ?? 0;
  const keys = [...text.slice(from).matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?/g)].filter(m => m[2] !== undefined);
  const lineOf = (name: string) => {
    const key = keys.find(m => JSON.parse(m[1] ?? '""') === name);
    return text.slice(0, from + (key?.index ?? 0)).split('\n').length;
  };
  const found = Object.entries(scripts).flatMap(([name, body]) =>
    typeof body === 'string' ? [{ name, text: body, line: lineOf(name) }] : [],
  );
  return { dir, file, scripts: found };
}

/** Reads what the lane's services run in `top`, and nothing outside it, where another project's code may be. */
class StartReading {
  readonly found: StartCommand[] = [];
  private readonly top: string;
  private readonly open = new Set<string>();

  constructor(top: string) {
    this.top = top;
  }

  text(text: string, dir: string, depth = 0): void {
    let at = dir;
    for (const { words } of splitCommands(text)) {
      const texts = words.map(w => w.text);
      if (texts[0] === 'cd') at = path.resolve(at, texts[1] ?? '.');
      else this.command(texts, at, null, depth);
    }
  }

  private command(all: readonly string[], dir: string, port: number | null, depth: number): void {
    if (depth > MAX_DEPTH || !inside(dir, this.top)) return;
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
    this.found.push({ dir, words: [program, ...args], port: given });
    if (SHELLS.has(program) || /\.(sh|bash|zsh)$/.test(first)) {
      const file = SHELLS.has(program) ? args.find(arg => !arg.startsWith('-')) : first;
      const inline = optionValue(args, ['-c', '-lc']);
      const text = inline ?? (file === undefined ? null : shellScript(path.resolve(dir, file), true));
      if (text !== null) this.text(text, dir, depth + 1);
    } else if (PACKAGE_MANAGERS.has(program) || program === 'turbo') this.packageRun(program, args, dir, given, depth);
  }

  private packageRun(program: string, args: readonly string[], dir: string, port: number | null, depth: number): void {
    const { folder, workspace, at, verb } = packageCall(args);
    let runs = folder === null ? dir : path.resolve(dir, folder);
    if (workspace !== null) runs = workspacePackage(workspace, runs, this.top) ?? runs;
    if (!inside(runs, this.top)) return;
    this.found.push({ dir: runs, words: [], port: null });
    const name = args[at] ?? '';
    const home = upTo(runs, this.top).find(d => fs.existsSync(path.join(d, 'package.json')));
    const text = verb === 'exec' || home === undefined ? undefined : readPackage(home)?.scripts.find(s => s.name === name)?.text;
    if (text === undefined) {
      if (verb === 'exec' || (verb === null && (program === 'pnpm' || program === 'yarn')))
        this.command(args.slice(at), runs, port, depth + 1);
      return;
    }
    const key = `${home ?? runs} ${name}`;
    if (this.open.has(key)) return;
    this.open.add(key);
    const passed = args.slice(at + 1).filter(arg => arg !== '--');
    this.text(port === null ? text : `PORT=${String(port)} ${text}`, home ?? runs, depth + 1);
    this.open.delete(key);
    const last = this.found.at(-1);
    if (last && passed.length > 0) last.words = [...last.words, ...passed];
  }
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
  const written = [...(text ?? '').matchAll(/\bport\b[^\n]{0,60}?(?<![\w.])(\d{4,5})\b/gi)].map(m => Number(m[1]));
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
  for (const pkg of packages) for (const script of pkg.scripts) scripts.text(script.text, pkg.dir, MAX_DEPTH - 1);
  const usualPorts = new Map<number, string>();
  for (const { service, commands } of started)
    for (const command of commands)
      for (const port of portsOf(command, scripts.found)) if (!usualPorts.has(port)) usualPorts.set(port, service);
  return { packages, usualPorts };
}
