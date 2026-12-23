import path from 'node:path';
import { portVariable } from '../hooks/env.ts';

export type Manifest = Readonly<Record<string, unknown>>;

/** The scripts that start an app, the first one a package has being the one `up` reads. */
const START_SCRIPTS = ['dev', 'develop', 'start', 'serve'] as const;

/** The name of the service a worked-out config declares, which its port variable comes from. */
export const WEB_SERVICE = 'web';

const PORT = `"$${portVariable(WEB_SERVICE)}"`;

export interface ServerScript {
  kind: 'server';
  script: string;
  command: string;
  /** What `up` adds after the script's own command to put the server on the lane's port. */
  args: string;
  /** The variables that put it there instead, for a server that takes its port from the environment. */
  env: string;
  /** The file it runs, for a server that is the project's own code and may ignore the port it's given. */
  entry: string | null;
}

/** A script `up` doesn't start a server from. */
export interface OtherScript {
  kind: 'fixed-port' | 'several' | 'elsewhere' | 'mobile' | 'unknown';
  script: string;
  command: string;
  /** What was found, as a clause about the script. */
  found: string;
}

export type StartScript = ServerScript | OtherScript;

interface Tool {
  bins: readonly string[];
  /** The subcommands that serve the app, '' for none; null for any but `not`. */
  subs: readonly string[] | null;
  not?: readonly string[];
  port?: string;
  host?: string;
  env?: string;
  /** Of two port flags, the last counts, so the lane's replaces one the script has. */
  lastPortWins?: boolean;
}

const PORT_FLAG = `--port ${PORT}`;
const HOST_FLAG = '--host 127.0.0.1';

const TOOLS: readonly Tool[] = [
  { bins: ['next'], subs: ['dev', ''], port: `-p ${PORT}`, host: '-H 127.0.0.1', lastPortWins: true },
  {
    bins: ['vite'],
    subs: null,
    not: ['build', 'preview', 'optimize'],
    port: `${PORT_FLAG} --strictPort`,
    host: HOST_FLAG,
    lastPortWins: true,
  },
  { bins: ['react-router'], subs: ['dev'], port: PORT_FLAG, host: HOST_FLAG, lastPortWins: true },
  { bins: ['nuxt', 'nuxi'], subs: ['dev'], port: PORT_FLAG, host: HOST_FLAG, lastPortWins: true },
  { bins: ['astro'], subs: ['dev'], port: PORT_FLAG, host: HOST_FLAG },
  { bins: ['remix'], subs: ['vite:dev'], port: PORT_FLAG, host: HOST_FLAG },
  { bins: ['vinxi', 'rsbuild', 'vitepress'], subs: ['dev'], port: PORT_FLAG, host: HOST_FLAG },
  { bins: ['ng'], subs: ['serve', 's'], port: PORT_FLAG, host: HOST_FLAG },
  { bins: ['vue-cli-service', 'webpack'], subs: ['serve'], port: PORT_FLAG, host: HOST_FLAG },
  { bins: ['webpack-dev-server'], subs: null, port: PORT_FLAG, host: HOST_FLAG },
  { bins: ['parcel'], subs: null, not: ['build', 'watch', 'help'], port: PORT_FLAG, host: HOST_FLAG },
  { bins: ['gatsby'], subs: ['develop'], port: `-p ${PORT}`, host: '-H 127.0.0.1' },
  { bins: ['docusaurus'], subs: ['start'], port: `${PORT_FLAG} --no-open`, host: HOST_FLAG },
  { bins: ['wrangler'], subs: ['dev'], port: PORT_FLAG, host: '--ip 127.0.0.1' },
  { bins: ['react-scripts', 'craco', 'react-app-rewired'], subs: ['start'], env: `PORT=${PORT} HOST=127.0.0.1 BROWSER=none` },
];

const NODE_RUNNERS = ['node', 'tsx', 'ts-node', 'ts-node-esm', 'ts-node-dev', 'tsnd', 'nodemon', 'bun'];
const MOBILE = ['expo', 'react-native', 'eas'];
const RUNS_SEVERAL = [
  'concurrently',
  'conc',
  'npm-run-all',
  'npm-run-all2',
  'run-p',
  'run-s',
  'mprocs',
  'overmind',
  'foreman',
  'nf',
];
const RUNS_ELSEWHERE = ['turbo', 'nx', 'lerna', 'moon', 'wsrun', 'cd'];
const ENV_WRAPPERS = ['dotenv', 'dotenvx', 'doppler', 'infisical', 'op', 'varlock'];
const MANAGERS = ['npm', 'pnpm', 'yarn', 'bun'];
const OTHER_FOLDER_FLAG = /^(?:-w|--workspaces?|-ws|--prefix|-C|--dir|--cwd|-r|--recursive|--filter|-F|--parallel)(?:=|$)/;
const PRELOAD_FLAG = /^(?:-r|--require|--import|--loader|--experimental-loader)$/;
const SCRIPT_FILE = /\.[cm]?[jt]sx?$/;

/** Steps before a server that only write generated files, so running them for one lane leaves the others alone. */
const PREPARES =
  /^(?:prisma generate|next typegen|react-router typegen|svelte-kit sync|nux[ti] prepare|astro sync|contentlayer2? build|velite|graphql-codegen|fumadocs-mdx|panda codegen|tsr generate|paraglide-js compile|wrangler types|lingui compile|rimraf|rm|mkdir|echo|tsc)(?: |$)/;
const WATCHES = /(?:^|\s)(?:-w|--watch)(?:\s|=|$)/;

const MAX_NESTING = 5;

/** A command line as its steps' words and what joins them; null for shell syntax it doesn't read. */
export function shellSteps(command: string): { steps: string[][]; joins: string[] } | null {
  const steps: string[][] = [[]];
  const joins: string[] = [];
  let word: string | null = null;
  let quote: string | null = null;
  const endWord = () => {
    if (word !== null) steps.at(-1)?.push(word);
    word = null;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command.charAt(i);
    if (quote !== "'" && (c === '`' || (c === '$' && command[i + 1] === '('))) return null;
    if (quote !== null) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"') word = (word ?? '') + command.charAt(++i);
      else word = (word ?? '') + c;
    } else if (c === '"' || c === "'") {
      quote = c;
      word ??= '';
    } else if (c === '\\') word = (word ?? '') + command.charAt(++i);
    else if (/[()<>]/.test(c)) return null;
    else if (/[&|;\n]/.test(c)) {
      endWord();
      const doubled = command[i + 1] === c && c !== ';';
      joins.push(doubled ? c + c : c);
      if (doubled) i++;
      steps.push([]);
    } else if (/\s/.test(c)) endWord();
    else word = (word ?? '') + c;
  }
  if (quote !== null) return null;
  endWord();
  if (steps.at(-1)?.length === 0) steps.pop();
  return steps.some(step => step.length === 0) ? null : { steps, joins: joins.slice(0, steps.length) };
}

function scriptsOf(manifest: Manifest): Map<string, string> {
  const { scripts } = manifest;
  if (typeof scripts !== 'object' || scripts === null) return new Map();
  return new Map(Object.entries(scripts).filter((e): e is [string, string] => typeof e[1] === 'string' && e[1].trim() !== ''));
}

type Unwrapped =
  | { kind: 'command'; words: string[]; port: string | null }
  | { kind: 'script'; name: string }
  | { kind: 'elsewhere' }
  | { kind: 'unknown' };

/** What a step runs once its variables, env-file loaders and package runner are taken off. */
function unwrap(given: readonly string[], scripts: ReadonlyMap<string, string>): Unwrapped {
  let words = [...given];
  let port: string | null = null;
  const nested = (name: string | undefined, extra: number): Unwrapped =>
    name !== undefined && scripts.has(name) && extra === 0 && MANAGERS.includes(given[0] ?? '')
      ? { kind: 'script', name }
      : { kind: 'unknown' };
  for (;;) {
    const [first] = words;
    if (first === undefined) return { kind: 'unknown' };
    const assigned = /^([A-Za-z_]\w*)=(.*)$/s.exec(first);
    if (assigned) {
      if (assigned[1] === 'PORT' && /^\d+$/.test(assigned[2] ?? '')) port = assigned[2] ?? null;
      words = words.slice(1);
      continue;
    }
    const bin = path.basename(first);
    if (['cross-env', 'cross-env-shell', 'env'].includes(bin)) words = words.slice(1);
    else if (ENV_WRAPPERS.includes(bin) || (bin === 'env-cmd' && words.includes('--'))) {
      const at = words.indexOf('--');
      if (at === -1) return { kind: 'unknown' };
      words = words.slice(at + 1);
    } else if (bin === 'env-cmd') {
      words = words.slice(1);
      while (words[0]?.startsWith('-'))
        words = words.slice(/^(?:-f|--file|-e|--environments|-r|--rc-file)$/.test(words[0]) ? 2 : 1);
    } else if (['npx', 'bunx', 'pnpx'].includes(bin)) {
      words = words.slice(1);
      while (words[0]?.startsWith('-')) words = words.slice(1);
    } else if (MANAGERS.includes(bin)) {
      if (words.some(w => OTHER_FOLDER_FLAG.test(w)) || /^workspaces?$/.test(words[1] ?? '')) return { kind: 'elsewhere' };
      const rest = words.slice(1).filter((w, i, all) => !w.startsWith('-') || all.slice(0, i).some(b => !b.startsWith('-')));
      const [sub, ...after] = rest;
      if (sub === undefined) return { kind: 'unknown' };
      if (['exec', 'x', 'dlx'].includes(sub)) words = after[0] === '--' ? after.slice(1) : after;
      else if (sub === 'run' || sub === 'run-script') {
        const [name, ...extra] = after;
        if (bin !== 'bun' || (name !== undefined && scripts.has(name))) return nested(name, extra.length);
        return { kind: 'command', words: ['bun', ...after], port };
      } else if (scripts.has(sub)) return nested(sub, after.length);
      else if (bin === 'npm') return { kind: 'unknown' };
      else if (bin === 'bun' && SCRIPT_FILE.test(sub)) return { kind: 'command', words: ['bun', ...rest], port };
      else words = rest;
    } else return { kind: 'command', words: [bin, ...words.slice(1)], port };
  }
}

function portGiven(words: readonly string[]): string | null {
  for (const [i, word] of words.entries()) {
    const joined = /^(?:--port|-p)=(.+)$/.exec(word);
    if (joined) return joined[1] ?? null;
    if (word === '--port' || word === '-p') return words[i + 1] ?? null;
  }
  return null;
}

function toolOf(words: readonly string[]): Tool | null {
  const [bin = '', next = ''] = words;
  const sub = next.startsWith('-') ? '' : next;
  const known = TOOLS.find(t => t.bins.includes(bin) && (t.subs === null ? !t.not?.includes(sub) : t.subs.includes(sub)));
  return known ?? null;
}

function entryOf(words: readonly string[], manifest: Manifest): string {
  const files = words.slice(1).filter((word, i) => !word.startsWith('-') && !PRELOAD_FLAG.test(words[i] ?? ''));
  const named = files.map(f => f.split(' ').at(-1) ?? f).find(f => SCRIPT_FILE.test(f));
  const main = typeof manifest.main === 'string' ? manifest.main : 'index.js';
  return named ?? files.find(f => f !== 'watch' && f !== '.') ?? main;
}

function quoted(words: readonly string[]): string {
  return `\`${words.join(' ')}\``;
}

/** What a package.json script runs, following a script that only runs another; null when the package has no such script. */
function readScript(manifest: Manifest, script: string, nesting = 0): StartScript | null {
  const scripts = scriptsOf(manifest);
  const command = scripts.get(script);
  if (command === undefined) return null;
  const but = (kind: OtherScript['kind'], found: string): OtherScript => ({ kind, script, command, found });
  const unknown = () => but('unknown', "which isn't a dev server up knows");
  const parsed = shellSteps(command);
  const last = parsed?.steps.at(-1);
  if (!parsed || !last || nesting > MAX_NESTING) return unknown();
  const early = parsed.steps.slice(0, -1);
  if (early.some(step => RUNS_ELSEWHERE.includes(step[0] ?? ''))) return but('elsewhere', 'which runs in another folder');
  if (parsed.joins.some(j => j !== '&&' && j !== ';')) return but('several', 'which runs several commands');

  const pre = scripts.get(`pre${script}`);
  const before = [...(pre === undefined ? [] : (shellSteps(pre)?.steps ?? [[pre]])), ...early];
  for (const step of before) {
    if (!prepares(step, manifest)) {
      return but('several', `which runs ${quoted(step)} before the server, and up can't tell what that changes`);
    }
  }

  const run = unwrap(last, scripts);
  if (run.kind === 'elsewhere') return but('elsewhere', "which runs another package's script");
  if (run.kind === 'unknown') return unknown();
  if (run.kind === 'script') {
    if (before.length > 0) return but('several', `which runs other steps before the ${run.name} script`);
    return readScript(manifest, run.name, nesting + 1) ?? unknown();
  }
  const { words } = run;
  const [bin = ''] = words;
  if (RUNS_SEVERAL.includes(bin)) return but('several', 'which starts several things');
  if (RUNS_ELSEWHERE.includes(bin)) return but('elsewhere', "which runs other packages' scripts");
  if (MOBILE.includes(bin)) return but('mobile', 'which starts a mobile app');

  const given = portGiven(words);
  const tool = toolOf(words);
  if (tool) {
    if (tool.port === undefined ? run.port !== null : given !== null && !tool.lastPortWins) {
      return but('fixed-port', `which sets port ${(tool.port === undefined ? run.port : given) ?? ''} itself`);
    }
    const hostGiven = words.some(w => /^(?:--host|--hostname|-H|--ip)(?:=|$)/.test(w));
    const opens = words.some(w => /^--open(?:=|$)/.test(w)) ? 'BROWSER=none' : '';
    const args = [tool.port, hostGiven ? undefined : tool.host].filter(a => a !== undefined).join(' ');
    return { kind: 'server', script, command, args, env: tool.env ?? opens, entry: null };
  }
  const nest = bin === 'nest' && words[1] === 'start';
  if (!nest && !NODE_RUNNERS.includes(bin)) return unknown();
  const fixed = run.port ?? (given !== null && /^\d+$/.test(given) ? given : null);
  if (fixed !== null) return but('fixed-port', `which sets port ${fixed} itself`);
  return {
    kind: 'server',
    script,
    command,
    args: '',
    env: `PORT=${PORT}`,
    entry: nest ? 'src/main.ts' : entryOf(words, manifest),
  };
}

function prepares(step: readonly string[], manifest: Manifest, nesting = 0): boolean {
  const scripts = scriptsOf(manifest);
  const run = unwrap(step, scripts);
  if (run.kind === 'command') return PREPARES.test(run.words.join(' ')) && !WATCHES.test(run.words.join(' '));
  if (run.kind !== 'script' || nesting > MAX_NESTING) return false;
  const inner = shellSteps(scripts.get(run.name) ?? '');
  return inner !== null && inner.joins.every(j => j === '&&') && inner.steps.every(s => prepares(s, manifest, nesting + 1));
}

/** What starts the app a package.json describes; null when it has none of the scripts that would. */
export function startScript(manifest: Manifest): StartScript | null {
  const scripts = scriptsOf(manifest);
  const name = START_SCRIPTS.find(n => scripts.has(n));
  return name === undefined ? null : readScript(manifest, name);
}

/** Another script of the package that starts a server of its own, such as the API beside the web app `dev` starts. */
export function otherServerScript(manifest: Manifest, chosen: string): ServerScript | null {
  for (const name of scriptsOf(manifest).keys()) {
    if (name === chosen || !/(?:^|[:_-])(?:api|server|backend)(?:$|[:_-])/.test(name) || /build|test|lint|type/.test(name))
      continue;
    const read = readScript(manifest, name);
    if (read?.kind === 'server') return read;
  }
  return null;
}
