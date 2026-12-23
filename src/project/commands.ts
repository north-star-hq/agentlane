import path from 'node:path';
import { shellSteps, withoutCredentials } from './shell.ts';

export type Manifest = Readonly<Record<string, unknown>>;

/** A package whose scripts `up` reads. */
export interface Package {
  manifest: Manifest;
  /** The text of a file beside its package.json, '' when there is none. */
  read: (file: string) => string;
}

/** Why `up` doesn't run a command, as a clause about it. */
export interface Problem {
  kind: 'production' | 'https' | 'unknown';
  found: string;
}

const MAX_NESTING = 5;
const MANAGERS = ['npm', 'pnpm', 'yarn', 'bun'];
export const ENV_LOADERS = ['dotenv', 'dotenvx', 'doppler', 'infisical', 'op', 'varlock', 'env-cmd'];
export const SCRIPT_FILE = /\.[cm]?[jt]sx?$/;

export const unknown = (found: string): Problem => ({ kind: 'unknown', found });
const production = (what: string): Problem => ({ kind: 'production', found: `which ${what}, and up never starts production` });
export const https = (what: string): Problem => ({
  kind: 'https',
  found: `which serves HTTPS with ${what}, and a lane opens its web app over http`,
});

/** Words as a shell takes them back: quoted where they need it, a variable's value by itself. */
export function shellLine(words: readonly string[]): string {
  return words
    .map(word => {
      const [, name = '', value = word] = /^([\w.-]+=)(.*)$/s.exec(word) ?? [];
      return /^[\w@%+=:,./$*{}[\]-]*$/.test(value) ? word : `${name}'${value.replaceAll("'", `'\\''`)}'`;
    })
    .join(' ');
}

export function shown(command: readonly string[] | string): string {
  return `\`${withoutCredentials(typeof command === 'string' ? command : shellLine(command)).shown}\``;
}

function parts(text: string): string[] {
  return text
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z\d]+/)
    .filter(part => part !== '');
}

const PRODUCTION = ['prod', 'production', 'prd'];
const DEVELOPMENT = ['dev', 'devel', 'develop', 'development', 'local', 'localhost'];
const SHARED_ENVIRONMENT = ['staging', 'stage', 'stg', 'preview', 'live', 'qa', 'uat', 'sandbox', 'demo', 'ci', 'test'];
const ENV_FILE_PARTS =
  /^(?:env|envs|envrc|vars|rc|cmdrc|environment|environments|config|example|sample|defaults?|shared|common|base|json|[cm]?js|ts|ya?ml|toml)$/;

export function saysProduction(text: string): boolean {
  return parts(text).some(part => PRODUCTION.includes(part));
}

/** Whether every environment a mode, an environment's name or an env file's path names is a development one, or it names none. */
function forDevelopment(value: string): boolean {
  return value.split(',').every(one => {
    const folders = parts(path.posix.dirname(one));
    const own = parts(path.posix.basename(one)).filter(part => !ENV_FILE_PARTS.test(part));
    return (
      !folders.some(part => PRODUCTION.includes(part) || SHARED_ENVIRONMENT.includes(part)) &&
      (own.length === 0 || own.some(part => DEVELOPMENT.includes(part)))
    );
  });
}

/** The one variable whose value `up` has looked at: it starts nothing from a shell whose NODE_ENV says production. */
const LOOKED_AT = /\$(?:NODE_ENV\b|\{NODE_ENV(?::?-[^${}]*)?\})/g;

/** Whether a value holds a variable that the shell fills in with something `up` hasn't looked at. */
export function isFilledIn(value: string): boolean {
  return value.replace(LOOKED_AT, '').includes('$');
}

/** Why `up` doesn't use a dev server's mode, which picks the env files it adds and the name its code sees; null for any known not to be production. */
export function modeProblem(value: string): Problem | null {
  if (saysProduction(value) || parts(value).includes('live')) return production(`uses the ${value} mode`);
  return isFilledIn(value)
    ? unknown(`which takes its mode from ${shown(value)}, and up can't tell that it isn't production`)
    : null;
}

/** Why `up` doesn't use an environment or an env file; null for a development one. */
export function environmentProblem(flag: string, value: string): Problem | null {
  const named = withoutCredentials(value).shown;
  if (saysProduction(value)) return production(`uses ${named}`);
  return forDevelopment(value) && !isFilledIn(value)
    ? null
    : unknown(`which takes its environment from ${flag} ${named}, and up can't tell that that's for development`);
}

/** Flags of Node, Bun and the programs that run a file with Node, which change how they run it and nothing else. */
const NODE_FLAG =
  /^(?:--pretty|--watch(?:-path|-preserve-output)?|--inspect|--env-file(?:-if-exists)?|-r|--require|--import|--loader|--preload|--experimental-[\w-]+|--no-[\w-]+|--trace-[\w-]+|--enable-source-maps|--max[-_]old[-_]space[-_]size|--max-http-header-size|--openssl-legacy-provider|--preserve-symlinks(?:-main)?|--conditions|-C|--dns-result-order|--expose[-_]gc|--stack-trace-limit|--unhandled-rejections|--use-(?:system|openssl)-ca|--title|--hot|--smol|--bun|--transpile-only|--transpileOnly|-T|--files|--esm|--swc|--project|-P|--compilerOptions|-O|--ignore|-I|--respawn|--cls|--clear(?:-screen)?|--exit-child|--ignore-watch|--deps|--tree-kill|--rs|--poll|--interval|--debounce|--quiet|--tsconfig|--include|--exclude|--presets|--plugins|--extensions)$/;
/** Those of them that take the next word when they have no `=`. */
export const NODE_VALUES =
  /^(?:--watch-path|--env-file(?:-if-exists)?|-r|--require|--import|--loader|--experimental-loader|--preload|--conditions|-C|--dns-result-order|--title|--project|-P|--compilerOptions|-O|--ignore|-I|--ignore-watch|--interval|--debounce|--tsconfig|--include|--exclude|--presets|--plugins|--extensions)$/;
const PRELOADS = /^(?:-r|--require|--import|--loader|--experimental-loader|--preload)$/;
/** What names a file of the project in a preload, as it stands: with nothing in it that a shell fills in. */
const OWN_FILE = /^(?:[./#]|file:)[^$`~*?{}]*$/;
/** What names a package, or a file in one. */
const PACKAGE = /^(?!.*(?:^|\/)\.\.(?:\/|$))(?:node:)?(?:@[\w.-]+\/)?\w[\w.-]*(?:\/[\w.-]+)*$/;

export interface Flag {
  name: string;
  /** What follows its `=`, or the next word when it takes one; null when it has neither. */
  value: string | null;
}

/** A command's flags up to its first word that isn't one, and the words from there. */
export function flagsOf(words: readonly string[], valued: RegExp): { flags: Flag[]; rest: string[] } {
  const flags: Flag[] = [];
  let at = 0;
  for (; at < words.length; at++) {
    const word = words[at] ?? '';
    if (!word.startsWith('-') || word === '--') break;
    const [, name = word, value] = /^(--?[^=]+)=(.*)$/s.exec(word) ?? [];
    if (value === undefined && valued.test(name)) flags.push({ name, value: words[++at] ?? null });
    else flags.push({ name, value: value ?? null });
  }
  return { flags, rest: words.slice(at) };
}

/** What Node and the programs that run a file with it do with their flags: a problem, or the project's files they load first. */
export function nodeFlags(flags: readonly Flag[]): { problem: Problem } | { problem: null; loads: string[] } {
  const loads: string[] = [];
  for (const { name, value } of flags) {
    if (!NODE_FLAG.test(name)) return { problem: unknown(`with ${name}, which up doesn't know`) };
    if (name.startsWith('--env-file') && value !== null) {
      const problem = environmentProblem(name, value);
      if (problem) return { problem };
    }
    if (!PRELOADS.test(name) || (value !== null && PACKAGE.test(value))) continue;
    if (value === null || !OWN_FILE.test(value))
      return {
        problem: unknown(`with ${name} ${value === null ? 'and no file' : shown(value)}, and up can't tell what that runs first`),
      };
    loads.push(value);
  }
  return { problem: null, loads };
}

/** The options the caller's own shell has set, which any command run there gets. */
const INHERITED = /^\$(?:NODE_OPTIONS|\{NODE_OPTIONS(?::?-)?\})$/;

/** Why `up` doesn't run a program with these options in NODE_OPTIONS; null when it knows them all. */
function nodeOptionsProblem(value: string): Problem | null {
  const flags: Flag[] = [];
  const words = (value.match(/(?:"[^"]*"|[^\s"])+/g) ?? []).map(word => word.replaceAll('"', ''));
  for (let left = words; left.length > 0;) {
    const read = flagsOf(left, NODE_VALUES);
    const [other = ''] = read.rest;
    if (other.includes('$') && !INHERITED.test(other))
      return unknown(`which sets NODE_OPTIONS to ${shown(other)}, and up can't tell what that runs first`);
    flags.push(...read.flags);
    left = read.rest.slice(1);
  }
  const read = nodeFlags(flags);
  if (read.problem) return read.problem;
  const [first] = read.loads;
  return first === undefined
    ? null
    : unknown(`which sets NODE_OPTIONS to run ${first} first, and up can't tell what that changes`);
}

const ENVIRONMENT_NAME = /(?:^|_)(?:ENV|ENVIRONMENT|STAGE)$/;
const ENV_FILE_NAME = /(?:^|_)ENV_(?:FILE|PATH)$|^dotenv_config_path$/i;
const CHANGES_PROGRAMS = /^(?:PATH|NODE_PATH|BASH_ENV|LD_\w+|DYLD_\w+|npm_config_\w+)$/i;

/** Why `up` doesn't run a command with this variable set; null for an ordinary one. */
export function assignmentProblem(name: string, value: string): Problem | null {
  const set = withoutCredentials(`${name}=${value}`).shown;
  if (saysProduction(name) || saysProduction(value)) return production(`sets ${set}`);
  if ((ENVIRONMENT_NAME.test(name) || ENV_FILE_NAME.test(name)) && (!forDevelopment(value) || isFilledIn(value)))
    return unknown(`which sets ${set}, and up can't tell that that's for development`);
  if (name === 'HTTPS' && !/^(?:|0|false)$/i.test(value)) return https(set);
  if (CHANGES_PROGRAMS.test(name)) return unknown(`which sets ${set}, and that can change which programs run`);
  return name === 'NODE_OPTIONS' ? nodeOptionsProblem(value) : null;
}

const LOADER_ENVIRONMENT =
  /^(?:-e|--env|-c|--config|--configuration|-f|--file|--env-file|--environment|--environments|-r|--rc-file)$/;
const LOADER_SETS = /^(?:-v|--var)$/;
const LOADER_VALUED =
  /^(?:-p|--project|--projectId|--project-config-dir|--path|--account|--domain|--token|--log-level|--convention)$/;
const LOADER_FLAG =
  /^(?:-o|--overload|--override|--no-override|--silent|--quiet|-q|--verbose|--fallback|--no-fallback|--preserve-env|--no-masking|--strict|--recursive|--expand|--expand-envs|-x|--use-shell|--watch)$/;

/** Where the loaders that fetch secrets from a service take the environment from when the command doesn't name one. */
const DEFAULT_ENVIRONMENT: Record<string, { files: readonly string[]; named: RegExp; otherwise: string | null }> = {
  doppler: { files: ['doppler.yaml', 'doppler.yml'], named: /^[\s-]*config:\s*["']?([\w-]+)/gm, otherwise: null },
  infisical: { files: ['.infisical.json'], named: /"defaultEnvironment"\s*:\s*"([\w-]+)"/g, otherwise: 'dev' },
};

function defaultEnvironmentProblem(bin: string, pkg: Package): Problem | null {
  const known = DEFAULT_ENVIRONMENT[bin];
  if (!known) return null;
  const named = known.files.flatMap(file => [...pkg.read(file).matchAll(known.named)].flatMap(m => m[1] ?? []));
  const all = named.length === 0 && known.otherwise !== null ? [known.otherwise] : named;
  if (all.length === 0) return unknown(`whose ${bin} takes its secrets from an environment nothing here names`);
  return all.map(one => environmentProblem(`${bin}'s config`, one)).find(problem => problem !== null) ?? null;
}

/** What an env-file loader is told to load, up to the command it runs. */
function readLoader(
  bin: string,
  words: readonly string[],
  pkg: Package,
): { problem: Problem } | { problem: null; command: string[]; shell: boolean } {
  const at = words.indexOf('--');
  const options = at === -1 ? words : words.slice(0, at);
  let i = options[0] === 'run' ? 1 : 0;
  let named = false;
  for (; i < options.length; i++) {
    const word = options[i] ?? '';
    if (!word.startsWith('-')) break;
    const [, name = word, joined] = /^(--?[^=]+)=(.*)$/s.exec(word) ?? [];
    const takes = LOADER_ENVIRONMENT.test(name) || LOADER_SETS.test(name) || LOADER_VALUED.test(name);
    const value = joined ?? (takes ? (options[++i] ?? null) : null);
    const assigned = /^([A-Za-z_]\w*)=(.*)$/s.exec(value ?? '');
    named ||= LOADER_ENVIRONMENT.test(name);
    const problem = assigned
      ? assignmentProblem(assigned[1] ?? '', assigned[2] ?? '')
      : LOADER_ENVIRONMENT.test(name) && value !== null
        ? environmentProblem(name, value)
        : takes || LOADER_FLAG.test(name)
          ? null
          : unknown(`which gives ${bin} ${name}, and up doesn't know what that does`);
    if (problem) return { problem };
  }
  const shell = options.slice(0, i).includes('--use-shell');
  if (at === -1 && bin === 'env-cmd') return { problem: null, command: words.slice(i), shell };
  if (at === -1 || i < options.length) return { problem: unknown(`whose ${bin} up can't read`) };
  const problem = named ? null : defaultEnvironmentProblem(bin, pkg);
  if (problem) return { problem };
  return { problem: null, command: words.slice(at + 1), shell };
}

export type Unwrapped = {
  /** Whether it has no variables and no env-file loader of its own. */
  plain: boolean;
} & (
  | { kind: 'command'; words: string[]; port: string | null }
  | { kind: 'script'; name: string; port: string | null }
  /** A command line that a shell of the wrapper's reads. */
  | { kind: 'line'; text: string; port: string | null }
  | { kind: 'elsewhere' }
  | { kind: 'refused'; problem: Problem }
  | { kind: 'unknown' }
);

const OTHER_FOLDER_FLAG = /^(?:-w|--workspaces?|-ws|--prefix|-C|--dir|--cwd|-r|--recursive|--filter|-F|--parallel)(?:=|$)/;
const MANAGER_FLAG =
  /^(?:-s|--silent|--if-present|-y|--yes|--no-install|--no|-q|--quiet|--bun|--stream|--color|--no-color|--loglevel|--offline|--prefer-offline)$/;
const OWN_COMMAND =
  /^(?:install|i|ci|add|remove|rm|update|up|upgrade|link|publish|create|init|import|patch|prune|rebuild|deploy)$/;
const NPM_SHORT = /^(?:start|stop|test|restart)$/;
const INSTALLED_PROGRAM = /(?:^|\/)node_modules\/\.bin\/([^/]+)$/;

/** Whether a package manager is told to run in other folders than its own: npm takes that flag anywhere, the others first. */
function inOtherFolders(bin: string, words: readonly string[]): boolean {
  const others = words.findIndex(word => (bin === 'npm' ? word === '--' : !word.startsWith('-') && word !== 'run'));
  const own = others === -1 ? words : words.slice(0, others);
  return own.some(word => OTHER_FOLDER_FLAG.test(word)) || /^workspaces?$/.test(words[0] ?? '');
}

/** What a step runs once its variables, env-file loaders and package runner are taken off. */
export function unwrap(given: readonly string[], pkg: Package): Unwrapped {
  const scripts = scriptsOf(pkg.manifest);
  let words = [...given];
  let port: string | null = null;
  let plain = true;
  let shell = false;
  for (;;) {
    const [first] = words;
    if (first === undefined) return { kind: 'unknown', plain };
    const [, name, value = ''] = /^([A-Za-z_]\w*)=(.*)$/s.exec(first) ?? [];
    if (name !== undefined) {
      const problem = assignmentProblem(name, value);
      if (problem) return { kind: 'refused', problem, plain };
      if (name === 'PORT' && /^\d+$/.test(value)) port = value;
      words = words.slice(1);
      plain = false;
      continue;
    }
    if (shell || /[\s&|;]/.test(first)) return { kind: 'line', text: words.join(' '), port, plain };
    const bin = INSTALLED_PROGRAM.exec(first)?.[1] ?? first;
    if (['cross-env', 'cross-env-shell', 'env'].includes(bin)) {
      words = words.slice(1);
      shell = bin === 'cross-env-shell';
    } else if (ENV_LOADERS.includes(bin)) {
      const loader = readLoader(bin, words.slice(1), pkg);
      if (loader.problem) return { kind: 'refused', problem: loader.problem, plain };
      words = loader.command;
      shell = loader.shell;
      plain = false;
    } else if (['npx', 'bunx', 'pnpx'].includes(bin)) {
      const at = words.findIndex((word, i) => i > 0 && !MANAGER_FLAG.test(word));
      if (at === -1 || words[at]?.startsWith('-')) return { kind: 'unknown', plain };
      words = words.slice(at);
    } else if (MANAGERS.includes(bin)) {
      if (inOtherFolders(bin, words.slice(1))) return { kind: 'elsewhere', plain };
      const { flags, rest } = flagsOf(words.slice(1), NODE_VALUES);
      const [sub, ...after] = rest;
      if (sub === undefined || OWN_COMMAND.test(sub)) return { kind: 'unknown', plain };
      const running = sub === 'run' || sub === 'run-script';
      const inner = running ? flagsOf(after, NODE_VALUES) : { flags: [], rest };
      const [target = '', ...given] = inner.rest;
      const extra = bin === 'npm' ? given.filter(word => !MANAGER_FLAG.test(word)) : given;
      if (bin === 'bun' && !scripts.has(target) && (SCRIPT_FILE.test(target) || target.includes('/')))
        return { kind: 'command', words: ['bun', ...words.slice(1).filter(word => word !== 'run')], port, plain };
      if ([...flags, ...inner.flags].some(flag => !MANAGER_FLAG.test(flag.name))) return { kind: 'unknown', plain };
      if (['exec', 'x', 'dlx'].includes(sub)) words = after[0] === '--' ? after.slice(1) : after;
      else if (scripts.has(target) && (running || bin !== 'npm' || NPM_SHORT.test(target)))
        return extra.length === 0 ? { kind: 'script', name: target, port, plain } : { kind: 'unknown', plain };
      else if (bin === 'npm' || (running && bin !== 'bun')) return { kind: 'unknown', plain };
      else words = inner.rest;
    } else return { kind: 'command', words: [bin, ...words.slice(1)], port, plain };
  }
}

export function scriptsOf(manifest: Manifest): Map<string, string> {
  const { scripts } = manifest;
  if (typeof scripts !== 'object' || scripts === null) return new Map();
  return new Map(Object.entries(scripts).filter((e): e is [string, string] => typeof e[1] === 'string' && e[1].trim() !== ''));
}

/** Commands that only write files a build or the code's types are generated into, or that wire up the checkout they run in. */
const HARMLESS =
  /^(?:prisma generate|next typegen|react-router typegen|svelte-kit sync|nux[ti] prepare|astro sync|contentlayer2? build|graphql-codegen|fumadocs-mdx|panda codegen|tsr generate|paraglide-js compile|wrangler types|lingui compile|tsc|mkdir|echo|patch-package|only-allow|is-ci|test|\[)(?: |$)/;
const HARMLESS_ALONE =
  /^(?:velite(?: build)?|true|:|exit 0|lefthook install|simple-git-hooks|husky(?: install)?(?: \.[\w./-]+)?)(?: -.*)?$/;
const WATCHES = /(?:^|\s)(?:-w|--watch)(?:\s|=|$)/;
const REMOVES = /^(?:rm|rimraf)$/;
const GENERATED =
  /^(?:\.\/)?(?:dist|build|out|coverage|generated|storybook-static|\.next|\.nuxt|\.output|\.svelte-kit|\.astro|\.turbo|\.cache|\.vite|\.parcel-cache|\.react-router|\.contentlayer|\.velite|\.docusaurus|\.vinxi|\.wrangler\/tmp|node_modules\/\.(?:cache|vite)|[\w.-]+\.tsbuildinfo)(?:\/|$)/;
/** What names a database, or other data that no build makes again. */
const DATA_PART =
  /^(?:data|databases?|datastore|\w*dbs?\d*|sqlite\d*|postgres(?:ql)?|pg|pgdata|mysql|mongo|redis|dumps?|backups?|storage|uploads?)$/;

/** Whether a removed path is known to be a build's output, and to stay inside it. */
function isGenerated(file: string): boolean {
  return GENERATED.test(file) && !/\.\.|\$/.test(file) && !parts(file).some(part => DATA_PART.test(part));
}

function harmless(words: readonly string[]): boolean {
  const [bin = '', ...rest] = words;
  const text = words.join(' ');
  if (bin !== 'echo' && saysProduction(text)) return false;
  if (REMOVES.test(bin)) {
    const paths = rest.filter(word => !/^-[rRfv]+$|^--(?:recursive|force|glob|verbose)$/.test(word));
    return paths.every(isGenerated);
  }
  if (WATCHES.test(text) || rest.some(word => word === '--remote')) return false;
  return HARMLESS.test(text) || HARMLESS_ALONE.test(text);
}

/** The first command in `text` that `up` doesn't know to be harmless, as it prints it; null when it knows them all. */
export function unknownIn(text: string, pkg: Package, nesting = 0): string | null {
  const parsed = shellSteps(text);
  if (!parsed || parsed.joins.some(join => !['&&', '||', ';'].includes(join))) return shown(text);
  for (const step of parsed.steps) {
    const found = unknownStep(step, pkg, nesting);
    if (found !== null) return found;
  }
  return null;
}

/** `unknownIn` for one command of a line. */
export function unknownStep(step: readonly string[], pkg: Package, nesting = 0): string | null {
  const run = unwrap(step, pkg);
  if (run.kind === 'command' && harmless(run.words)) return null;
  if (run.kind === 'script' && nesting < MAX_NESTING) return unknownInScript(run.name, pkg, nesting + 1);
  if (run.kind === 'line' && nesting < MAX_NESTING) return unknownIn(run.text, pkg, nesting + 1);
  return shown(step);
}

/** `unknownIn` for all a package manager runs when it runs a script: its pre script, itself and its post script. */
export function unknownInScript(name: string, pkg: Package, nesting = 0): string | null {
  const scripts = scriptsOf(pkg.manifest);
  for (const part of [`pre${name}`, name, `post${name}`]) {
    const text = scripts.get(part);
    const found = text === undefined ? null : unknownIn(text, pkg, nesting);
    if (found !== null) return found.endsWith(' script)') ? found : `${found} (the ${part} script)`;
  }
  return null;
}
