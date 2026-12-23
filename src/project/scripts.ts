import path from 'node:path';
import { portVariable } from '../hooks/env.ts';
import {
  assignmentProblem,
  ENV_LOADERS,
  environmentProblem,
  flagsOf,
  https,
  isFilledIn,
  modeProblem,
  NODE_VALUES,
  type Flag,
  nodeFlags,
  saysProduction,
  SCRIPT_FILE,
  scriptsOf,
  shellLine,
  shown,
  unknown,
  unknownIn,
  unknownInScript,
  unknownStep,
  unwrap,
  type Manifest,
  type Package,
  type Problem,
} from './commands.ts';
import { shellSteps, withoutCredentials } from './shell.ts';
import { QUOTED_TEXT, withoutConfigComments } from './worktree.ts';

export type { Manifest, Package } from './commands.ts';

/** The scripts that start an app, the first one a package has being the one `up` reads. */
const START_SCRIPTS = ['dev', 'develop', 'start:dev', 'start', 'serve'] as const;

/** The name of the service a worked-out config declares, which its port variable comes from. */
export const WEB_SERVICE = 'web';
/** Its name in the config of an Expo app for iOS, where one server serves the app's code and the web app. */
export const METRO_SERVICE = 'metro';

const portOf = (service: string) => `"$${portVariable(service)}"`;
const PORT = portOf(WEB_SERVICE);
/** The flag that puts most dev servers on the lane's port for `service`. */
export const portFlag = (service: string) => `--port ${portOf(service)}`;

interface Named {
  script: string;
  /** The script's command, as `up` prints it. */
  command: string;
}

/** A command that starts a server, and how to put it on the lane's port. */
interface Server {
  kind: 'server';
  /** What `up` adds after the script's own command to put the server on the lane's port. */
  args: string;
  /** The variables that put it there instead, for a server that takes its port from the environment. */
  env: string;
  /** The file it runs, for a server that is the project's own code and may ignore the port it's given. */
  entry: string | null;
  /** The project's own files it loads before `entry`. */
  loads: string[];
  /** Whether it may serve only the scripts and styles of another server's pages. */
  assets: boolean;
  /** For Expo's dev server, what its script sets for it; null for any other server. */
  expo: { sets: string[]; loader: string | null } | null;
  /** Whether it may start again when a file appears in its folder, as the config `up` writes there does. */
  restarts: boolean;
}

/** A script `up` doesn't start a server from. */
interface NotServer {
  kind: 'fixed-port' | 'https' | 'several' | 'elsewhere' | 'mobile' | 'expo' | 'production' | 'unknown';
  /** What was found, as a clause about the script. */
  found: string;
  /** The one script of another package it runs, when that is all it does. */
  delegate?: Delegate;
}

export interface Delegate {
  runner: string;
  task: string;
  /** The package or folder it names; null when it runs the task wherever there is one. */
  target: string | null;
}

export type ServerScript = Server & Named;
export type OtherScript = NotServer & Named;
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
  /** Its own flag that names an environment, beside those every tool may have. */
  environment?: string;
  assets?: boolean;
  restarts?: boolean;
}

const PORT_FLAG = portFlag(WEB_SERVICE);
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
    assets: true,
  },
  { bins: ['react-router'], subs: ['dev'], port: PORT_FLAG, host: HOST_FLAG, lastPortWins: true },
  { bins: ['nuxt', 'nuxi'], subs: ['dev'], port: PORT_FLAG, host: HOST_FLAG, lastPortWins: true },
  { bins: ['astro'], subs: ['dev'], port: PORT_FLAG, host: HOST_FLAG },
  { bins: ['remix'], subs: ['vite:dev'], port: PORT_FLAG, host: HOST_FLAG },
  { bins: ['vinxi'], subs: ['dev'], port: PORT_FLAG, host: HOST_FLAG },
  { bins: ['vitepress'], subs: ['dev', ''], port: PORT_FLAG, host: HOST_FLAG },
  { bins: ['fastify'], subs: ['start'], port: PORT_FLAG, host: '--address 127.0.0.1', restarts: true },
  { bins: ['medusa'], subs: ['develop'], port: PORT_FLAG, host: HOST_FLAG, restarts: true },
  { bins: ['ace'], subs: ['serve'], env: `PORT=${PORT} HOST=127.0.0.1` },
  { bins: ['rsbuild'], subs: ['dev'], port: PORT_FLAG, host: HOST_FLAG, assets: true },
  { bins: ['ng'], subs: ['serve', 's'], port: PORT_FLAG, host: HOST_FLAG, environment: '-c' },
  { bins: ['vue-cli-service', 'webpack'], subs: ['serve'], port: PORT_FLAG, host: HOST_FLAG, assets: true },
  { bins: ['webpack-dev-server'], subs: null, port: PORT_FLAG, host: HOST_FLAG, assets: true },
  { bins: ['parcel'], subs: null, not: ['build', 'watch', 'help'], port: PORT_FLAG, host: HOST_FLAG, assets: true },
  { bins: ['gatsby'], subs: ['develop'], port: `-p ${PORT}`, host: '-H 127.0.0.1' },
  { bins: ['docusaurus'], subs: ['start'], port: `${PORT_FLAG} --no-open`, host: HOST_FLAG },
  { bins: ['wrangler'], subs: ['dev'], port: PORT_FLAG, host: '--ip 127.0.0.1', environment: '-e' },
  { bins: ['react-scripts', 'craco', 'react-app-rewired'], subs: ['start'], env: `PORT=${PORT} HOST=127.0.0.1 BROWSER=none` },
];

/** Flags of the dev servers above that change how they build, log or listen, and nothing outside the folder they run in. */
const TOOL_FLAG =
  /^(?:-[apHocdflowP]|--(?:port|host|hostname|address|ip|open|http|public(?:-host|-url)?|allowed-hosts|disable-host-check|experimental-(?!upload|https)[\w-]+|turbo|turbopack|webpack|strictPort|cors|force|clearScreen|clear|logLevel|log-level|debug|filter|config|configLoader|base|site|root|outDir|out-dir|dist-dir|cache-dir|profile|profiling|inspect|inspector-port|verbose|silent|quiet|hot|hot-only|hmr|hmr-port|live-reload|watch|poll|progress|color|stats|devtool|compress|history-api-fallback|static(?:-[\w-]+)?|client-[\w-]+|watch-files|ignore-watch|pretty-logs|inline|ui-only|server-type|proxy-config|serve-path|build-target|prebundle|copy|skip-plugins|target|lazy|local|local-protocol|upstream-protocol|persist|persist-to|test-scheduled|show-interactive-dev-session|compatibility-(?:date|flags?)|assets|tsconfig|minify|node-compat|name|locale|graphql-tracing|fork|qr|no-[\w-]+))$/;
const HTTPS_FLAG = /^--(?:(?:experimental-)?https|ssl|(?:cert|key|ca|cacert|pfx)(?:-file)?)(?:[-.][\w-]+)?$/;
const PROTOCOL_FLAG = /^--(?:server-type|local-protocol)$/;
const MODE_FLAG = /^(?:-m|--mode)$/;
const TOOL_ENVIRONMENT =
  /^(?:--(?:env|environment|env-mode|configuration|node-env|define-process-env-node-env|dotenv|env-file|stage))$/;

const NODE_RUNNERS = ['node', 'tsx', 'ts-node', 'ts-node-esm', 'ts-node-dev', 'tsnd', 'babel-node', 'bun'];
const MOBILE = ['react-native', 'eas'];
const EXPO_FLAG =
  /^(?:-c|--clear|-d|--dev-client|-g|--go|--max-workers|-m|--host|--lan|--localhost|--offline|--scheme|-p|--port)$/;
const EXPO_VALUED = /^(?:--max-workers|-m|--host|--scheme|-p|--port)$/;
const EXPO_OPENS = /^(?:-i|--ios|-a|--android|-w|--web)$/;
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
const RUNS_ELSEWHERE = ['turbo', 'nx', 'lerna', 'moon', 'wsrun'];
const DELEGATES = ['turbo', 'nx', 'lerna', 'npm', 'pnpm', 'yarn', 'bun'];

const MAX_NESTING = 5;

function portGiven(words: readonly string[]): string | null {
  for (const [i, word] of words.entries()) {
    const joined = /^(?:--port|-p)=(.+)$/.exec(word);
    if (joined) return joined[1] ?? null;
    if (word === '--port' || word === '-p') return words[i + 1] ?? null;
  }
  return null;
}

const fixedPort = (port: string): NotServer => ({ kind: 'fixed-port', found: `which sets port ${port} itself` });

function toolOf(words: readonly string[]): Tool | null {
  const [bin = '', next = ''] = words;
  const sub = next.startsWith('-') ? '' : next;
  const known = TOOLS.find(t => t.bins.includes(bin) && (t.subs === null ? !t.not?.includes(sub) : t.subs.includes(sub)));
  return known ?? null;
}

/** What a dev server's flags, or the config of Cloudflare's, make it do beside serving this folder's code for development. */
function toolProblem(tool: Tool, words: readonly string[], pkg: Package): Problem | null {
  const configs: string[] = [];
  for (const [i, word] of words.entries()) {
    if (word.startsWith('$') && !words[i - 1]?.startsWith('-'))
      return unknown(`which gives it ${shown(word)}, and up can't tell what that does`);
    if (!word.startsWith('-') || word === '--') continue;
    const [, name = word, joined] = /^(--?[^=]+)=(.*)$/s.exec(word) ?? [];
    const value = joined ?? words[i + 1] ?? '';
    if (/^(?:-c|--config)$/.test(name)) {
      if (isFilledIn(value)) return unknown(`which takes its config from ${shown(value)}, and up can't read that`);
      configs.push(value);
    }
    if (HTTPS_FLAG.test(name)) {
      if (value !== 'false') return https(name);
    } else if (PROTOCOL_FLAG.test(name) && value !== 'http') return https(`${name} ${value}`);
    else if (MODE_FLAG.test(name)) {
      const problem = modeProblem(value);
      if (problem) return problem;
    } else if (name === tool.environment || TOOL_ENVIRONMENT.test(name)) {
      const assigned = /^([A-Za-z_]\w*)=(.*)$/s.exec(value);
      const problem = assigned
        ? assignmentProblem(assigned[1] ?? '', assigned[2] ?? '')
        : environmentProblem(name, value.startsWith('-') ? '' : value);
      if (problem) return problem;
    } else if (!TOOL_FLAG.test(name)) return unknown(`with ${name}, which up doesn't know`);
  }
  return tool.bins.includes('wrangler') ? wranglerProblem(configs, words, pkg) : null;
}

const WRANGLER_CONFIGS = ['wrangler.json', 'wrangler.jsonc', 'wrangler.toml'];
const FOLDERS_ABOVE = 16;
const BUILD_COMMAND = new RegExp(String.raw`(?:^|[\s{,.])["']?command["']?\s*[=:]\s*${QUOTED_TEXT}`, 'g');
const IN_THE_CLOUD = /(?:^|[\s{,.])["']?(?:experimental_)?remote["']?\s*[=:]\s*true/;

/**
 * The files `wrangler dev` may take its config from when it is given none: by each name the nearest, from its script's
 * folder up. https://github.com/cloudflare/workers-sdk/blob/main/packages/workers-utils/src/config/config-helpers.ts
 */
function wranglerConfigs(words: readonly string[], pkg: Package): string[] {
  const scripts = words.filter(word => !word.startsWith('-') && SCRIPT_FILE.test(word));
  const folders = new Set(['.', ...scripts.map(script => path.posix.dirname(script))]);
  return [...folders].flatMap(folder =>
    WRANGLER_CONFIGS.flatMap(name => {
      const upwards = Array.from({ length: FOLDERS_ABOVE }, (_, up) => path.posix.join(folder, '../'.repeat(up), name));
      return upwards.find(file => pkg.read(file) !== '') ?? [];
    }),
  );
}

/** What the config of `wrangler dev` makes it do beside serving this folder's code for development. */
function wranglerProblem(given: readonly string[], words: readonly string[], pkg: Package): Problem | null {
  for (const file of given.length > 0 ? given : wranglerConfigs(words, pkg)) {
    const text = withoutConfigComments(pkg.read(file));
    if (text.trim() === '') return unknown(`which takes its config from ${shown(file)}, and up can't read that`);
    for (const [, quoted = ''] of text.matchAll(BUILD_COMMAND)) {
      const bare = quoted.replace(/^("""|'''|["'])([\s\S]*)\1$/, '$2');
      const ran = unknownIn(quoted.startsWith('"') ? bare.replace(/\\(.)/g, '$1') : bare, pkg);
      if (ran !== null) return unknown(`whose ${file} runs ${ran} first, and up can't tell what that changes`);
    }
    if (IN_THE_CLOUD.test(text)) return unknown(`whose ${file} connects it to resources in the cloud`);
  }
  return null;
}

const RUNNER_ARGUMENT =
  /^(?:dev|development|serve|server|start|web|--(?:dev|watch|hot|inspect|colors?|no-colors?|trace|verbose|debug|silent|quiet))$/;
const RUNNER_LISTENS = /^(?:--port|-p|--host|--hostname|-H)$/;

/** Why `up` doesn't pass on what a script gives the project's own server; null when it knows each word. */
function argumentProblem(args: readonly string[]): Problem | null {
  for (let i = 0; i < args.length; i++) {
    const word = args[i] ?? '';
    const [, name = word, value] = /^([^=]+)=(.*)$/s.exec(word) ?? [];
    if (RUNNER_LISTENS.test(name)) {
      if (value === undefined) i++;
    } else if (value !== undefined && !name.startsWith('-')) {
      const problem = assignmentProblem(name, value);
      if (problem) return problem;
    } else if (!RUNNER_ARGUMENT.test(name)) return unknown(`which gives it ${shown(word)}, and up doesn't know what that does`);
  }
  return null;
}

/** A program that runs a file of the project's with Node, or Bun in its place. */
function readRunner(words: readonly string[], port: string | null, pkg: Package): Server | NotServer {
  const [bin = '', ...given] = words;
  const valued = bin === 'ts-node-dev' || bin === 'tsnd' ? new RegExp(`${NODE_VALUES.source}|^--watch$`) : NODE_VALUES;
  const first = flagsOf(given, valued);
  const { flags, rest } =
    bin === 'tsx' && first.rest[0] === 'watch'
      ? flagsOf([...given.slice(0, given.indexOf('watch')), ...first.rest.slice(1)], valued)
      : first;
  const read = nodeFlags(flags);
  if (read.problem) return read.problem;
  const [file, ...args] = rest;
  if (file === undefined || file === '-') return unknown("which doesn't say what file it runs");
  const installed = /(?:(?:^|\/)node_modules\/(?:.*\/)?([\w-]+?)|^(?:\.\/)?(ace))(?:\.[cm]?js)?$/
    .exec(file)
    ?.slice(1)
    .find(Boolean);
  if (installed !== undefined) {
    const program = readProgram([installed, ...args], port, pkg);
    return program.kind === 'server' ? { ...program, loads: [...program.loads, ...read.loads] } : program;
  }
  const main = typeof pkg.manifest.main === 'string' ? pkg.manifest.main : 'index.js';
  const fixed = port ?? /^\d+$/.exec(portGiven(args) ?? '')?.[0];
  if (fixed !== undefined) return fixedPort(fixed);
  const problem = argumentProblem(args);
  if (problem) return problem;
  return {
    kind: 'server',
    args: '',
    env: `PORT=${PORT}`,
    entry: file === '.' ? main : file,
    loads: read.loads,
    assets: false,
    expo: null,
    restarts: false,
  };
}

const NEST_FLAG =
  /^(?:-w|--watch|--watchAssets|-d|--debug|-p|--path|-c|--config|-b|--builder|--webpack|--tsc|--type-check|--preserveWatchOutput|--sourceRoot)$/;

const NEST_VALUED = /^(?:-p|--path|-c|--config|-b|--builder|--sourceRoot|--env-file)$/;

/** Nest's CLI, which takes its flags on either side of the app's name and hands the app what follows `--`. */
function readNest(words: readonly string[], port: string | null): Server | NotServer {
  const end = words.includes('--') ? words.indexOf('--') : words.length;
  const forApp = words.slice(end + 1);
  const own = words.slice(2, end).filter((word, i, all) => word.startsWith('-') || !/^(?:-d|--debug)$/.test(all[i - 1] ?? ''));
  const before = flagsOf(own, NEST_VALUED);
  const [app, ...others] = before.rest;
  const after = flagsOf(others, NEST_VALUED);
  for (const { name, value } of [...before.flags, ...after.flags]) {
    const problem = name === '--env-file' && value !== null ? environmentProblem(name, value) : null;
    if (problem) return problem;
    if (name !== '--env-file' && !NEST_FLAG.test(name)) return unknown(`with ${name}, which up doesn't know`);
  }
  if (after.rest.length > 0) return unknown(`which gives it ${shown(after.rest)}, and up doesn't know what that does`);
  const fixed = port ?? portGiven(forApp);
  if (fixed !== null) return fixedPort(fixed);
  const problem = argumentProblem(forApp);
  if (problem) return problem;
  const entry = app === undefined ? 'src/main.ts' : `apps/${app}/src/main.ts`;
  return { kind: 'server', args: '', env: `PORT=${PORT}`, entry, loads: [], assets: false, restarts: false, expo: null };
}

interface NodemonConfig {
  exec?: unknown;
  script?: unknown;
  env?: unknown;
  events?: unknown;
  execMap?: unknown;
}

/** A nodemon config's fields; null when the text isn't one. */
function nodemonConfig(text: string): NodemonConfig | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

function textsIn(value: unknown): [string, string][] {
  return typeof value === 'object' && value !== null ? Object.entries(value).map(([k, v]) => [k, String(v)]) : [];
}

const NODEMON_FLAG =
  /^(?:-V|--verbose|-q|--quiet|-L|--legacy-watch|-I|--no-stdin|-u|--no-update-notifier|--no-colors|--colors|--exitcrash|-w|--watch|-i|--ignore|-e|--ext|-d|--delay|-s|--signal|-P|--polling-interval|-x|--exec|--config)$/;
const NODEMON_VALUED = /^(?:-w|--watch|-i|--ignore|-e|--ext|-d|--delay|-s|--signal|-P|--polling-interval|-x|--exec|--config)$/;

/** nodemon's own flags, which it takes on either side of the file it runs, and what it hands to the program that runs it. */
function nodemonWords(words: readonly string[]): { own: Flag[]; forNode: Flag[]; rest: string[] } {
  const own: Flag[] = [];
  const forNode: Flag[] = [];
  const rest: string[] = [];
  for (let left = [...words]; left.length > 0;) {
    const { flags, rest: after } = flagsOf(left, new RegExp(`${NODEMON_VALUED.source}|${NODE_VALUES.source}`));
    for (const flag of flags) {
      if (NODEMON_FLAG.test(flag.name)) own.push(flag);
      else if (rest.length === 0) forNode.push(flag);
      else rest.push(flag.name, ...(flag.value === null ? [] : [flag.value]));
    }
    const [word, ...further] = after;
    if (word === '--') {
      rest.push(...further);
      break;
    }
    if (word !== undefined) rest.push(word);
    left = further;
  }
  return { own, forNode, rest };
}

/** nodemon, by what it runs: its own file or `--exec`, and the commands its config runs on its events. */
function readNodemon(words: readonly string[], port: string | null, pkg: Package, nesting: number): Server | NotServer {
  const { own, forNode, rest } = nodemonWords(words.slice(1));
  const read = nodeFlags(forNode);
  if (read.problem) return read.problem;

  const named = own.filter(flag => flag.name === '--config').map(flag => flag.value ?? '');
  if (named.length > 1) return unknown('with two --config flags, and up reads one');
  const [file = 'nodemon.json'] = named;
  const found = pkg.read(file);
  const beside = found === '' && named.length === 0 ? {} : nodemonConfig(found);
  if (beside === null) return unknown(`which takes its config from ${shown(file)}, and up can't read that`);
  const inside = (pkg.manifest.nodemonConfig ?? {}) as NodemonConfig;
  for (const config of [beside, inside]) {
    for (const [name, value] of textsIn(config.env)) {
      const problem = assignmentProblem(name, value);
      if (problem) return problem;
    }
    for (const [event, command] of textsIn(config.events)) {
      const ran = unknownIn(command, pkg, nesting);
      if (ran !== null) return unknown(`whose nodemon config runs ${ran} on ${event}, and up can't tell what that changes`);
    }
  }
  const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : undefined);
  const configured = text(beside.exec) ?? text(inside.exec);
  const exec = own.find(flag => flag.name === '-x' || flag.name === '--exec')?.value ?? configured;
  const given = rest[0] ?? text(beside.script) ?? text(inside.script);
  const main = text(pkg.manifest.main) ?? (pkg.read('index.js') === '' ? undefined : 'index.js');
  const script = given ?? (exec === undefined ? main : undefined);
  const start = scriptsOf(pkg.manifest).get('start');
  if (exec === undefined && script === undefined && start === undefined) return unknown("which doesn't say what it runs");

  if (exec === configured && exec !== undefined && rest.length === 1 && SCRIPT_FILE.test(rest[0] ?? '')) {
    const alone = readCommand(exec, pkg, nesting + 1, port);
    if (alone.kind === 'server' && alone.args === '') return { ...alone, loads: [...alone.loads, ...read.loads], restarts: true };
  }

  const byExtension = [...textsIn(beside.execMap), ...textsIn(inside.execMap), ['ts', 'ts-node'] as const];
  const program = exec ?? byExtension.find(([ext]) => ext === path.extname(script ?? '').slice(1))?.[1] ?? 'node';
  const nodeWords = forNode.flatMap(({ name, value }) => (value === null ? [name] : [`${name}=${value}`]));
  const runs =
    exec === undefined && script === undefined
      ? (start ?? '')
      : `${program} ${shellLine([...nodeWords, ...(script === undefined ? [] : [script]), ...rest.slice(1)])}`;
  const ran = readCommand(runs, pkg, nesting + 1, port);
  if (ran.kind !== 'server') return ran;
  if (ran.args !== '') return unknown(`which runs ${shown(runs)}, and up can't give that the lane's port`);
  return { ...ran, loads: [...ran.loads, ...read.loads], restarts: true };
}

const FAN_OUT_FLAG =
  /^(?:-r|--recursive|--parallel|-ws|--workspaces|--include-workspace-root|--if-present|--stream|--silent|-s|--no-daemon|--no-bail|--no-cache|--continue|--ui|--concurrency|--log-order|--output-logs|--log-prefix|--output-style|--aggregate-output|--only|--env-mode)$/;
const FAN_OUT_VALUED = /^(?:--ui|--concurrency|--log-order|--output-logs|--log-prefix|--output-style|--env-mode)$/;
const TARGET_FLAG = /^(?:--filter|-F|-w|--workspace|--prefix|-C|--dir|--cwd|--scope|-p|--projects)$/;

/** The one script of other packages these words run and where; null when they do more than that or can't be read. */
function delegateOf(words: readonly string[]): Delegate | null {
  const [runner = '', ...rest] = words;
  if (!DELEGATES.includes(runner) || (runner === 'pnpm' && rest.includes('-w'))) return null;
  const targets: string[] = [];
  const tasks: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i] ?? '';
    const [, name = word, joined] = /^(--?[^=]+)=(.*)$/s.exec(word) ?? [];
    if (!word.startsWith('-')) tasks.push(word);
    else if (TARGET_FLAG.test(name)) targets.push(joined ?? rest[++i] ?? '');
    else if (runner === 'nx' && /^(?:-t|--targets?)$/.test(name)) tasks.push(joined ?? rest[++i] ?? '');
    else if (!FAN_OUT_FLAG.test(name)) return null;
    else if (joined === undefined && FAN_OUT_VALUED.test(name)) i++;
  }
  if (runner === 'yarn' && tasks[0] === 'workspace') targets.push(...tasks.splice(0, 2).slice(1));
  if (runner === 'yarn' && tasks[0] === 'workspaces') tasks.splice(0, tasks[1] === 'foreach' ? 2 : 1);
  if (/^(?:run|run-script|run-many|watch)$/.test(tasks[0] ?? '') && tasks.length > 1) tasks.shift();
  if (runner === 'nx') {
    const [, project, target] = /^([^:]+):([^:]+)$/.exec(tasks[0] ?? '') ?? [];
    if (project !== undefined && target !== undefined) tasks.splice(0, 1, target, project);
    if (tasks.length === 2) targets.push(...tasks.splice(1, 1));
  }
  const [task] = tasks;
  return task === undefined || tasks.length > 1 || targets.length > 1 ? null : { runner, task, target: targets[0] ?? null };
}

/** `expo start`. Of two port flags it takes the last. */
function readExpo(words: readonly string[]): Server | NotServer {
  const [, sub = ''] = words;
  const expo = (found: string): NotServer => ({ kind: 'expo', found });
  if (sub !== 'start' && sub !== '' && !sub.startsWith('-'))
    return expo(`which runs expo ${sub}, and up starts only Expo's dev server`);
  const { flags, rest } = flagsOf(words.slice(sub === 'start' ? 2 : 1), EXPO_VALUED);
  for (const { name, value } of flags) {
    if (EXPO_OPENS.test(name)) return expo(`whose ${name} opens the app on a device or in a browser that no lane owns`);
    if (name === '--no-dev')
      return { kind: 'production', found: 'which serves a production bundle, and up never starts production' };
    if (!EXPO_FLAG.test(name) || value === 'tunnel')
      return expo(`with ${name}${value === null ? '' : ` ${value}`}, which up doesn't start by itself`);
  }
  if (rest.length > 0) return expo(`which gives it ${shown(rest)}, and up doesn't know what that does`);
  return {
    kind: 'server',
    args: PORT_FLAG,
    env: 'EXPO_NO_TYPESCRIPT_SETUP=1',
    entry: null,
    loads: [],
    assets: false,
    expo: { sets: [], loader: null },
    restarts: false,
  };
}

const elsewhere = (delegate: Delegate | null): NotServer => ({
  kind: 'elsewhere',
  found: delegate
    ? "which runs other packages' scripts"
    : "which runs other packages' scripts and more, and starting one app by itself would leave the rest out",
  ...(delegate ? { delegate } : {}),
});

function readProgram(words: readonly string[], port: string | null, pkg: Package, nesting = 0): Server | NotServer {
  const [bin = ''] = words;
  if (RUNS_SEVERAL.includes(bin)) return { kind: 'several', found: 'which starts several things' };
  if (MOBILE.includes(bin))
    return { kind: 'mobile', found: "which starts a mobile app, and up works one out only from Expo's dev server" };
  if (words.some(saysProduction)) {
    const what = words.find(saysProduction) ?? '';
    return { kind: 'production', found: `which runs with ${shown(what)}, and up never starts production` };
  }
  if (bin === 'expo') return readExpo(words);
  if (bin === 'nodemon') return readNodemon(words, port, pkg, nesting);
  if (NODE_RUNNERS.includes(bin)) return readRunner(words, port, pkg);
  if (bin === 'nest' && words[1] === 'start') return readNest(words, port);
  const tool = toolOf(words);
  if (!tool) return unknown("which isn't a dev server up knows");
  const problem = toolProblem(tool, words.slice(1), pkg);
  if (problem) return problem;
  const given = portGiven(words);
  const taken = tool.port === undefined ? port : tool.lastPortWins ? null : given;
  if (taken !== null) return fixedPort(taken);
  const hostGiven = words.some(w => /^(?:--host|--hostname|-H|--ip|--address|-a)(?:=|$)/.test(w));
  const opens = words.some(w => /^--open(?:=|$)/.test(w)) ? 'BROWSER=none' : '';
  return {
    kind: 'server',
    args: [tool.port, hostGiven ? undefined : tool.host].filter(a => a !== undefined).join(' '),
    env: tool.env ?? opens,
    entry: null,
    loads: [],
    assets: tool.assets ?? false,
    expo: null,
    restarts: tool.restarts ?? false,
  };
}

/** What a command line runs, with every command it runs before its server accounted for. */
function readCommand(text: string, pkg: Package, nesting: number, port: string | null = null): Server | NotServer {
  const parsed = shellSteps(text);
  const last = parsed?.steps.at(-1);
  if (!parsed || !last || nesting > MAX_NESTING) return unknown("which up can't read");
  if (parsed.joins.some(j => j !== '&&' && j !== ';')) return { kind: 'several', found: 'which runs several commands' };
  const scripts = scriptsOf(pkg.manifest);
  const early = parsed.steps.slice(0, -1);
  const [into] = early;
  if (into?.[0] === 'cd') {
    const there = early.length === 1 && into.length === 2 ? delegateOf(last) : null;
    return elsewhere(there?.target === null && unwrap(last, pkg).plain ? { ...there, target: into[1] ?? null } : null);
  }
  for (const step of early) {
    const ran = unknownStep(step, pkg, nesting);
    if (ran !== null)
      return { kind: 'several', found: `which runs ${ran} before the server, and up can't tell what that changes` };
  }
  const run = unwrap(last, pkg);
  const isAll = run.plain && early.length === 0;
  if (run.kind === 'refused') return run.problem;
  if (run.kind === 'elsewhere' || (run.kind === 'command' && RUNS_ELSEWHERE.includes(run.words[0] ?? '')))
    return elsewhere(isAll ? delegateOf(run.kind === 'command' ? run.words : last) : null);
  if (run.kind === 'unknown') return unknown("which isn't a dev server up knows");
  if (run.kind === 'command') {
    const read = readProgram(run.words, run.port ?? port, pkg, nesting);
    if (read.kind !== 'server' || !read.expo) return read;
    const around = last.slice(0, last.length - run.words.length);
    const loader = around.find(word => ENV_LOADERS.includes(word)) ?? null;
    return { ...read, expo: { sets: around.filter(word => /^[A-Za-z_]\w*=/.test(word)), loader } };
  }
  const within = (inner: Server | NotServer) => (inner.kind === 'elsewhere' && !isAll ? elsewhere(null) : inner);
  if (run.kind === 'line') return within(readCommand(run.text, pkg, nesting + 1, run.port ?? port));
  if (saysProduction(run.name))
    return { kind: 'production', found: `which runs the ${run.name} script, and up never starts production` };
  const around = readAround(run.name, pkg);
  if (around) return around;
  const inner = readCommand(scripts.get(run.name) ?? '', pkg, nesting + 1, run.port ?? port);
  return inner.kind === 'server' && inner.args !== ''
    ? { kind: 'several', found: `which runs the ${run.name} script, and up can't give that the lane's port` }
    : within(inner);
}

/** What a script's own pre and post scripts run, when `up` doesn't know it to be harmless. */
function readAround(name: string, pkg: Package): NotServer | null {
  const scripts = scriptsOf(pkg.manifest);
  for (const part of [`pre${name}`, `post${name}`]) {
    const ran = scripts.has(part) ? unknownInScript(part, pkg) : null;
    if (ran !== null) return { kind: 'several', found: `which comes with ${ran}, and up can't tell what that changes` };
  }
  return null;
}

/** What a package.json script runs; null when the package has no such script. */
export function readScript(pkg: Package, script: string, nesting = 0): StartScript | null {
  const scripts = scriptsOf(pkg.manifest);
  const text = scripts.get(script);
  if (text === undefined) return null;
  const named = { script, command: withoutCredentials(text).shown };
  const around = readAround(script, pkg);
  if (around) return { ...around, ...named };
  const alone = !scripts.has(`pre${script}`) && !scripts.has(`post${script}`);
  const only = alone ? (shellSteps(text)?.steps ?? []) : [];
  const run = only.length === 1 ? unwrap(only[0] ?? [], pkg) : null;
  if (run?.kind === 'script' && run.plain && nesting < MAX_NESTING && !saysProduction(run.name))
    return readScript(pkg, run.name, nesting + 1);
  if (saysProduction(script))
    return { kind: 'production', found: 'whose name says production, and up never starts that', ...named };
  const read = readCommand(text, pkg, nesting);
  if (read.kind === 'elsewhere' && !alone) return { ...elsewhere(null), ...named };
  return { ...read, ...named };
}

/** What starts the app a package.json describes; null when it has none of the scripts that would. */
export function startScript(manifest: Manifest, read: Package['read'] = () => ''): StartScript | null {
  const scripts = scriptsOf(manifest);
  const names = START_SCRIPTS.filter(n => scripts.has(n));
  const reads = (name: string) => readScript({ manifest, read }, name);
  const first = names[0] === undefined ? null : reads(names[0]);
  if (first?.kind !== 'expo') return first;
  return names.map(reads).find(other => other?.kind === 'server' && other.expo !== null) ?? first;
}

/** Another script of the package that starts a server of its own, such as the API beside the web app `dev` starts. */
export function otherServerScript(manifest: Manifest, chosen: string): ServerScript | null {
  for (const name of scriptsOf(manifest).keys()) {
    if (name === chosen || !/(?:^|[:_-])(?:api|server|backend)(?:$|[:_-])/.test(name) || /build|test|lint|type/.test(name))
      continue;
    const read = readScript({ manifest, read: () => '' }, name);
    if (read?.kind === 'server') return read;
  }
  return null;
}
