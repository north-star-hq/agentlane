import fs from 'node:fs';
import path from 'node:path';
import { jsonObjectAt } from '../agents/claude-plugin.ts';
import { lockfilesIn, nearestPackage, packageManagerOf, type PackageManager } from '../agents/package.ts';
import { setupFix } from '../agents/skills.ts';
import { CLI, CONFIG_FILE, TOOL } from '../name.ts';
import { shellQuote } from '../registry/format.ts';
import { UsageError } from '../registry/refusal.ts';
import { saysProduction, scriptsOf, shellLine } from './commands.ts';
import { configElsewhere, unseenDefaultBranch } from './other-configs.ts';
import { expoFolderSeen, iosLack, iosParts, readExpoApp, webLack } from './expo.ts';
import { installHook, unknownInInstall, type PlacedPackage } from './install.ts';
import { WEB_PLATFORM } from './schema.ts';
import {
  METRO_SERVICE,
  otherServerScript,
  portFlag,
  readScript,
  startScript,
  WEB_SERVICE,
  type Delegate,
  type ServerScript,
  type StartScript,
} from './scripts.ts';
import { scrubbed } from './shell.ts';
import { missingEnvFiles, projectSigns, type MissingEnvFile } from './signs.ts';
import { git, otherWorktrees, projectFiles, readText } from './worktree.ts';

/** One thing `up` worked out, and the file that says so. */
export interface Guess {
  what: string;
  value: string;
  from: string;
}

/** What the web app's server first answered, for a ready check that fits it. */
export interface Answered {
  /** The page to open, '/' unless that one leads elsewhere. */
  path: string;
  status: number;
  /** The host to check it on; null for the usual one. */
  host: string | null;
  /** Whether its first page answers so again at once; false for a page that fails or is slow, whose port is checked instead. */
  again: boolean;
}

interface Plan {
  file: string;
  guesses: Guess[];
  notes: string[];
  /** The script that starts the server, as a person runs it. */
  runs: string;
  missingEnv: MissingEnvFile[];
  /** What installs the project's packages, and the folder it does that in; the command is null when there are none. */
  installs: { command: string | null; dir: string };
  /** `text` without what the project's scripts have that may be a credential, for output that repeats a script. */
  scrub: (text: string) => string;
}

/** How `up` starts a project's web app. */
export interface WorkedOut extends Plan {
  platform: typeof WEB_PLATFORM;
  /** The config, with a ready check that fits what the server answered. */
  config: (answered: Answered) => Record<string, unknown>;
  /** Whether the server is the project's own code, which may ignore the port in its environment. */
  mayIgnorePort: boolean;
  /** The file such a server runs, relative to `file`'s folder. */
  entry: string | null;
}

/** How `up` builds and starts an Expo project's iOS app. */
export interface WorkedOutIos extends Plan {
  platform: 'ios';
  /** The id the app is built with, where the project's files say. */
  bundleId: string | null;
  config: (bundleId: string) => Record<string, unknown>;
}

/** `up` found no config and can't tell how to start this project. */
export class CantWorkOut extends UsageError {
  readonly found: string;

  constructor(start: string, found: string, fix: string) {
    super(`no ${CONFIG_FILE} in ${start} or the folders above it in this repository, and up can't work one out: ${found}`, fix);
    this.name = 'CantWorkOut';
    this.found = found;
  }
}

const READY_SECONDS = 120;
const SHOWN = 3;
const LISTED = 6;
const LOOKED_IN = 'the dependencies, scripts, env files, compose files and code';

/** The files that start or make up a web app in another language. */
const OTHER_APPS: readonly [RegExp, string][] = [
  [/(?:^|\/)(?:manage|wsgi|asgi)\.py$/, 'Python'],
  [/(?:^|\/)(?:config\.ru|config\/routes\.rb|bin\/rails)$/, 'Ruby'],
  [/(?:^|\/)(?:artisan|bin\/console|index\.php|functions\.php|wp-config(?:-sample)?\.php)$/, 'PHP'],
  [/(?:^|\/)mix\.exs$/, 'Elixir'],
  [/(?:^|\/)[^/]+\.(?:csproj|fsproj|sln|slnx)$/, '.NET'],
  [/(?:^|\/)(?:pom\.xml|build\.gradle(?:\.kts)?|build\.sbt)$/, 'Java'],
];

/** The files another language's packages are listed in, which a Node app may have for a tool or a script. */
const OTHER_PACKAGES: readonly [RegExp, string][] = [
  [/(?:^|\/)(?:pyproject\.toml|requirements\.txt|Pipfile|app\.py|main\.py)$/, 'Python'],
  [/(?:^|\/)Gemfile$/, 'Ruby'],
  [/(?:^|\/)composer\.json$/, 'PHP'],
  [/(?:^|\/)(?:go\.mod|main\.go)$/, 'Go'],
  [/(?:^|\/)Cargo\.toml$/, 'Rust'],
  [/(?:^|\/)(?:deps\.edn|project\.clj)$/, 'Clojure'],
  [/\.(?:xcodeproj|xcworkspace)\//, 'Xcode'],
  [/(?:^|\/)pubspec\.yaml$/, 'Flutter'],
];

/** Names of those that also turn up in folders of tools and examples. */
const COMMON_NAME = /(?:^|\/)(?:(?:app|main)\.py|main\.go|(?:index|functions)\.php)$/;

/** The app in another language that `folder` itself holds: its files, and whether one of them is the app's own and not a list of packages. */
function otherLanguageIn(files: readonly string[], folder: string): { language: string; marker: string; app: boolean } | null {
  const here = files
    .filter(file => folder === '' || file.startsWith(`${folder}/`))
    .map(file => path.posix.relative(folder, file));
  for (const [app, list] of [
    [true, OTHER_APPS],
    [false, OTHER_PACKAGES],
  ] as const) {
    for (const [pattern, language] of list) {
      const marker = here.find(file => pattern.test(`/${file}`) && file.replace(/^(?:config|bin)\//, '').split('/').length === 1);
      if (marker !== undefined) return { language, marker, app };
    }
  }
  return null;
}

const RUNS_PROGRAMS =
  /['"](?:node:)?child_process['"]|['"](?:execa|zx|shelljs|cross-spawn|concurrently|npm-run-all2?)['"]|\bBun\.(?:spawn|\$)/;
const SERVES =
  /\.listen\(|createServer\(|\bserve\(|NestFactory|\b(?:express|fastify|koa|hono|polka|restify|elysia|hapi|h3|feathers|ApolloServer|startStandaloneServer)\b|export default\s*\{[^}]*\bfetch\b/i;
const byHand = (what: string) => setupFix(`${what} ('${CLI} schema' prints its JSON Schema)`);

function label(folder: string): string {
  return folder === '' ? 'the top folder' : folder;
}

function describe(p: PlacedPackage, start: StartScript): string {
  return `${label(p.folder)} (${start.script}: \`${start.command}\`)`;
}

function some(all: readonly string[], shown: number): string {
  const rest = all.length - shown;
  return `${all.slice(0, shown).join(', ')}${rest > 0 ? ` and ${String(rest)} more` : ''}`;
}

function packagesOf(top: string, files: readonly string[]): PlacedPackage[] {
  return files
    .filter(file => path.posix.basename(file) === 'package.json')
    .flatMap(file => {
      const manifest = jsonObjectAt(path.join(top, file));
      const folder = path.posix.dirname(file).replace(/^\.$/, '');
      const read = (beside: string) => readText(path.join(top, folder, beside));
      return manifest === null ? [] : [{ folder, manifest, read }];
    });
}

const startOf = (pkg: PlacedPackage) => startScript(pkg.manifest, pkg.read);

interface Server {
  pkg: PlacedPackage;
  start: ServerScript;
}

type Tasks = Record<string, { dependsOn?: unknown; with?: unknown } | undefined>;

function readTasks(text: string, ...fields: string[]): Tasks | null {
  if (text.trim() === '') return {};
  const bare = text
    .replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_whole, kept?: string) => kept ?? '')
    .replace(/("(?:[^"\\]|\\.)*")|,(?=\s*[}\]])/g, (_whole, kept?: string) => kept ?? '');
  try {
    const config = JSON.parse(bare) as Record<string, Tasks | undefined> | null;
    return Object.assign({}, ...fields.map(field => config?.[field] ?? {})) as Tasks;
  } catch {
    return null;
  }
}

/** What a task runner does around the one script it runs in `pkg`, which starting that script alone would leave out. */
function tasksAround({ runner, task }: Delegate, home: PlacedPackage, pkg: PlacedPackage): string | null {
  const reads: [string, Tasks | null][] =
    runner === 'turbo'
      ? [home, pkg].flatMap(p =>
          ['turbo.json', 'turbo.jsonc'].map((file): [string, Tasks | null] => [
            path.posix.join(p.folder, file),
            readTasks(p.read(file), 'pipeline', 'tasks'),
          ]),
        )
      : runner === 'nx' || runner === 'lerna'
        ? [
            ['nx.json', readTasks(home.read('nx.json'), 'targetDefaults')],
            [path.posix.join(pkg.folder, 'project.json'), readTasks(pkg.read('project.json'), 'targets')],
          ]
        : [];
  const name = typeof pkg.manifest.name === 'string' ? pkg.manifest.name : '';
  for (const [file, tasks] of reads) {
    if (tasks === null) return `${file} can't be read`;
    for (const entry of [tasks[task], tasks[`${name}#${task}`]]) {
      const first = [entry?.dependsOn, entry?.with].flat().filter(one => one !== undefined && one !== null);
      if (first.length > 0)
        return `${file} runs ${first.map(one => (typeof one === 'string' ? one : JSON.stringify(one))).join(', ')} with it`;
      if (entry !== undefined && file.endsWith('project.json')) return `${file} defines it`;
    }
  }
  return null;
}

function isTarget(target: string | null, pkg: PlacedPackage): boolean {
  if (target === null || target.includes('*')) return true;
  const wanted = target.replace(/\.\.\.|\^/g, '').replace(/^[{./]+|[}/]+$/g, '');
  const name = typeof pkg.manifest.name === 'string' ? pkg.manifest.name : '';
  return [name, name.replace(/^@[^/]+\//, ''), pkg.folder, path.posix.basename(pkg.folder)].includes(wanted);
}

/** The script of `pkg` that a script of `home` runs and does nothing else; or, as a clause, why starting it alone isn't the same. */
function delegated(delegate: Delegate, home: PlacedPackage, pkg: PlacedPackage): ServerScript | string {
  const at = path.posix.join(pkg.folder, 'package.json');
  if (!isTarget(delegate.target, pkg)) return `and that names ${delegate.target ?? ''}, which isn't ${label(pkg.folder)}`;
  const script = readScript(pkg, delegate.task);
  if (script === null) return `and ${at} has no ${delegate.task} script`;
  if (script.kind !== 'server') return `and the ${script.script} script in ${at} is \`${script.command}\`, ${script.found}`;
  const around = tasksAround(delegate, home, pkg);
  return around === null ? script : `and ${around}, which starting ${label(pkg.folder)} by itself would leave out`;
}

function chooseServer(
  top: string,
  files: readonly string[],
  packages: readonly PlacedPackage[],
  home: PlacedPackage | null,
  start: string,
): Server {
  const refuse = (found: string, fix: string): never => {
    throw new CantWorkOut(start, found, fix);
  };
  const read = home && startOf(home);
  const own = read?.kind === 'server' ? null : read;
  const says =
    home && read ? `the ${read.script} script in ${path.posix.join(home.folder, 'package.json')} is \`${read.command}\`` : '';

  const others = packages
    .filter(p => p !== home)
    .flatMap(pkg => {
      const script = startOf(pkg);
      return script ? [{ pkg, script }] : [];
    });
  const servers = others.flatMap(({ pkg, script }) => (script.kind === 'server' ? [{ pkg, start: script }] : []));
  const up = servers.slice(0, LISTED).map(s => `${CLI} up --worktree ${shellQuote(path.join(top, s.pkg.folder))}`);
  const alone = up.length > 0 ? `; or start one app alone: ${up.join(', or ')}` : '';

  const beside = home && otherLanguageIn(files, home.folder);
  const mayServeAssets = read ? own?.kind === 'unknown' || (read.kind === 'server' && read.assets) : others.length === 0;
  if (home && beside && (beside.app || mayServeAssets)) {
    return refuse(
      `${path.posix.join(home.folder, beside.marker)} says this folder's app is in ${beside.language}, and up works out only Node web apps and Expo apps${says === '' ? '' : `; ${says}, which may serve only that app's scripts and styles`}`,
      `${byHand(`write ${CONFIG_FILE} with a service that starts the ${beside.language} app, and one for each other server it needs`)}${alone}`,
    );
  }
  if (home && read?.kind === 'server') return { pkg: home, start: read };

  if (own?.kind === 'fixed-port') {
    return refuse(
      `${says}, ${own.found}, and each lane needs its own port`,
      `take the port out of that script, so the server takes the port ${TOOL} gives it, and run up again`,
    );
  }
  if (own && own.kind !== 'elsewhere') {
    const next = {
      several: `write ${CONFIG_FILE} with a service for each server it starts and anything it prepares in the setup hook`,
      mobile: `write ${CONFIG_FILE} with an app block for it`,
      expo: `write ${CONFIG_FILE} with an app block for it, or add a dev or start script that runs \`expo start\` and nothing else, and run up again`,
      production: `add a dev script that starts the app for development, or write ${CONFIG_FILE} with the command that does`,
      unknown: `write ${CONFIG_FILE} with the command that starts the app on the lane's port, or add a dev script that runs its server`,
    }[own.kind];
    return refuse(`${says}, ${own.found}`, `${byHand(next)}${alone}`);
  }

  const languages = [...OTHER_APPS, ...OTHER_PACKAGES].flatMap(([file, language]) => {
    const marker = files.find(f => file.test(f) && f.split('/').length <= 3 && !(f.includes('/') && COMMON_NAME.test(f)));
    return marker === undefined ? [] : [`${marker} (${language})`];
  });
  const [only] = others;
  if (home && own && only && others.length === 1 && languages.length === 0) {
    const alike = own.delegate ? delegated(own.delegate, home, only.pkg) : own.found;
    if (typeof alike !== 'string') return { pkg: only.pkg, start: alike };
    return refuse(
      `${says}, ${alike}`,
      `${byHand(`write ${CONFIG_FILE} at ${top} with the app's service, and what that script does around it in the setup hook or the service's start`)}${alone}`,
    );
  }
  if (!own && only?.script.kind === 'server' && others.length === 1 && languages.length === 0)
    return { pkg: only.pkg, start: only.script };

  const where = own
    ? `${says}, ${own.found}`
    : home
      ? `${path.posix.join(home.folder, 'package.json')} has no dev, develop, start or serve script`
      : null;
  const oneApp = up.length > 0 ? `start the app you're working on: ${up.join(', or ')}; to run several in one lane, ` : '';
  if (others.length > 0) {
    const listed = some([...others.map(o => describe(o.pkg, o.script)), ...languages], LISTED);
    return refuse(
      `${where === null ? '' : `${where}, and `}this repository has ${others.length + languages.length === 1 ? 'one other thing to start' : 'several things to start'}: ${listed}`,
      `${oneApp}${byHand(`write ${CONFIG_FILE} at ${top} with a service for each`)}`,
    );
  }
  if (home) {
    return refuse(
      `${where ?? ''}, so nothing here says how to start it`,
      byHand(`add a dev script that starts the app, or write ${CONFIG_FILE} with the command that does`),
    );
  }
  return refuse(
    `there is no package.json in this folder, above it or below it${languages.length > 0 ? `, only ${languages.join(', ')}` : ''}, and up works out only Node web apps and Expo apps`,
    byHand(`run up in the folder of a web or Expo app; for a project of another kind, write ${CONFIG_FILE} at its root`),
  );
}

function resolveEntry(dir: string, entry: string): string | null {
  const base = path.join(dir, entry);
  const exts = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.tsx', '.jsx'];
  const tries = [base, ...exts.map(e => base + e), ...exts.map(e => path.join(base, `index${e}`))];
  return tries.find(file => fs.statSync(file, { throwIfNoEntry: false })?.isFile()) ?? null;
}

function withoutComments(text: string): string {
  return text.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
}

/** The port a server's file listens on when it's a number in its code and not one from the environment. */
export function portInCode(text: string): string | null {
  const code = withoutComments(text);
  const direct = /(?:\.listen|\bserve)\(\s*(?:\{[^}]*?\bport\s*:\s*)?(\d{2,5})\b/.exec(code)?.[1];
  if (direct !== undefined) return direct;
  const name = /\.listen\(\s*(?:\{[^}]*?\bport\s*:\s*)?([A-Za-z_$][\w$]*)/.exec(code)?.[1];
  const shorthand = /\.listen\(\s*\{[^}]*?\bport\s*[,}]/.test(code) ? 'port' : undefined;
  for (const variable of [shorthand, name]) {
    if (variable === undefined) continue;
    const named = variable.replaceAll('$', '\\$');
    if (new RegExp(`(?:^|[^\\w$.])${named}\\s*=[^=\\n][^\\n]*\\benv\\b`, 'm').test(code)) continue;
    const set = new RegExp(`\\b(?:const|let|var)\\s+${named}\\b[^=\\n]*=\\s*(\\d{2,5})\\s*(?:;|,|$)`, 'm').exec(code);
    if (set?.[1] !== undefined) return set[1];
  }
  return null;
}

/** The one variable a server's file reads the port it listens on from, when that isn't PORT. */
export function portVariableIn(text: string): string | null {
  const listens = /(?:\blisten\(|\bserve\(|\b[Pp][Oo][Rr][Tt]\b[^=\n]*=)[^;\n]*?\benv(?:\.|\[\s*['"])(\w*PORT)\b/g;
  const read = [...text.matchAll(listens)].flatMap(m => (m[1] === undefined ? [] : [m[1]]));
  const names = [...new Set(read)];
  return names.includes('PORT') || names.length !== 1 ? null : (names[0] ?? null);
}

const LOADS = /(?:\bfrom\s*|\brequire\(\s*|\bimport\s*\(?\s*)["'](\.{1,2}\/[^"']*)["']/g;
const FOLLOWED = 200;

/** Whether a file, or one it loads from the project, serves something. */
function serves(file: string): boolean {
  const found = new Set([file]);
  for (const one of found) {
    const code = withoutComments(readText(one));
    if (SERVES.test(code)) return true;
    for (const [, at = ''] of code.matchAll(LOADS)) {
      const next = found.size < FOLLOWED ? resolveEntry(path.dirname(one), at.replace(/\.[cm]?js$/, '')) : null;
      if (next !== null) found.add(next);
    }
  }
  return false;
}

/** Refuses a server of the project's own that can't take the lane's port or does more than serve, and returns the variables that give it a port. */
function ownServerEnv(top: string, server: Server, start: string): string {
  const { pkg } = server;
  const { entry, loads, script, command, env } = server.start;
  if (entry === null) return env;
  const dir = path.join(top, pkg.folder);
  const file = resolveEntry(dir, entry);
  const says = `the ${script} script in ${path.posix.join(pkg.folder, 'package.json')} is \`${command}\``;
  if (file === null) {
    throw new CantWorkOut(
      start,
      `${says}, and ${path.posix.join(pkg.folder, entry)} isn't here, so it may be a build's output`,
      byHand(`add a dev script that runs the source, or write ${CONFIG_FILE} with the build in its setup hook`),
    );
  }
  const text = readText(file);
  const shown = path.relative(top, file);
  const launcher = [file, ...loads.map(load => resolveEntry(dir, load))].find(
    one => one !== null && RUNS_PROGRAMS.test(withoutComments(readText(one))),
  );
  if (typeof launcher === 'string') {
    throw new CantWorkOut(
      start,
      `${says}, and ${path.relative(top, launcher)} can run other programs, which up can't read from its code`,
      byHand(`write ${CONFIG_FILE} with the command that starts the app, once you know what that file runs`),
    );
  }
  const port = portInCode(text);
  if (port !== null) throw fixedPort(start, `${says}, and ${shown} listens on port ${port}, a number in its code`, port);
  if (!serves(file)) {
    throw new CantWorkOut(
      start,
      `${says}, and nothing in ${shown} or the files it loads shows that it serves a web app`,
      byHand(`write ${CONFIG_FILE} with the command that serves the app, if it has one`),
    );
  }
  const variable = portVariableIn(text);
  return variable === null ? env : env.replace(/^PORT=/, `${variable}=`);
}

function fixedPort(start: string, found: string, port: string): CantWorkOut {
  return new CantWorkOut(
    start,
    `${found}, and each lane needs its own port`,
    `make the server take its port from the environment, such as process.env.PORT ?? ${port}, and run up again`,
  );
}

interface Installing {
  manager: PackageManager;
  dir: string;
  source: string;
  /** The install command and the setup hook that runs it, or null when there's nothing to install. */
  hook: { command: string; setup: string } | null;
}

function onPath(program: string, env: NodeJS.ProcessEnv): boolean {
  return (env.PATH ?? '').split(path.delimiter).some(dir => {
    try {
      fs.accessSync(path.join(dir, program), fs.constants.X_OK);
      return dir !== '';
    } catch {
      return false;
    }
  });
}

function installing(
  top: string,
  packages: readonly PlacedPackage[],
  configDir: string,
  appDir: string,
  start: string,
  env: NodeJS.ProcessEnv,
): Installing {
  const choice = packageManagerOf(appDir, top, {});
  let dir = appDir;
  while (dir !== top && lockfilesIn(dir).length === 0) dir = path.dirname(dir);
  const locks = lockfilesIn(dir);
  const root = locks.length > 0 ? dir : appDir;
  const named = choice.source.includes('packageManager');
  if (new Set(locks.map(([, manager]) => manager)).size > 1 && !named) {
    throw new CantWorkOut(
      start,
      `${label(path.relative(top, root))} has ${locks.map(([file]) => file).join(' and ')}, which belong to different package managers`,
      `delete the lockfile the project doesn't use, or set packageManager in package.json, and run up again`,
    );
  }
  if (!onPath(choice.manager, env)) {
    throw new CantWorkOut(
      start,
      `the project uses ${choice.manager} (${choice.source}), and there is no ${choice.manager} on the PATH`,
      `install ${choice.manager}, and run up again`,
    );
  }
  const involved = [appDir, root].flatMap(d => packages.find(p => path.join(top, p.folder) === d) ?? []);
  const lists = ['dependencies', 'devDependencies', 'optionalDependencies', 'workspaces'];
  const needed = involved.some(p => lists.some(field => Object.keys(p.manifest[field] ?? {}).length > 0));
  if (!needed) return { manager: choice.manager, dir: root, source: choice.source, hook: null };

  const at = involved.at(-1);
  const unread = at === undefined ? null : unknownInInstall(at, packages, choice);
  if (unread !== null) {
    throw new CantWorkOut(
      start,
      `installing the packages runs ${unread.ran} in ${unread.file}, and up can't tell what that changes`,
      byHand(`write ${CONFIG_FILE} with an install in its setup hook that you know is safe to run in every lane`),
    );
  }

  const locked = locks.some(([, manager]) => manager === choice.manager);
  const install = {
    npm: locked ? 'npm ci --no-audit --no-fund' : 'npm install --no-package-lock --no-audit --no-fund',
    pnpm: locked ? 'pnpm install --frozen-lockfile' : 'pnpm install --no-lockfile',
    yarn: !locked
      ? 'yarn install --no-lockfile'
      : choice.classicYarn
        ? 'yarn install --frozen-lockfile'
        : 'yarn install --immutable',
    bun: locked ? 'bun install --frozen-lockfile' : 'bun install --no-save',
  }[choice.manager];
  const setup = installHook(install, path.relative(configDir, root), choice.manager === 'yarn' && !choice.classicYarn);
  return { manager: choice.manager, dir: root, source: choice.source, hook: { command: install, setup } };
}

function startCommand(manager: PackageManager, script: string, args: string, env: string): string {
  const extra = args === '' ? '' : `${manager === 'npm' ? ' --' : ''} ${args}`;
  return `${env === '' ? '' : `${env} `}exec ${manager} run ${script}${extra}`;
}

/** What to say about env files the app may read that this worktree lacks. */
export function envNotes(missing: readonly MissingEnvFile[]): string[] {
  return missing.map(({ file, from, example }) => {
    const copy = `cp ${shellQuote(from)} ${shellQuote(file)}`;
    return example
      ? `${file} doesn't exist, and the project ships ${path.basename(from)} as its example. If the app needs it: ${copy}, then fill it in`
      : `${file} is missing here, and git doesn't bring it along: ${from} has it. up doesn't copy secrets. If the app needs it: ${copy}`;
  });
}

function repositoryAbove(start: string): string | null {
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    if (path.dirname(dir) === dir) return null;
  }
}

/** A project that has no config, read from its files. */
export interface Project {
  start: string;
  top: string;
  files: readonly string[];
  packages: readonly PlacedPackage[];
  home: PlacedPackage | null;
  server: Server;
  env: NodeJS.ProcessEnv;
}

/** Whether a project's app is Expo's, which may run on iOS and in the browser. */
export const isExpo = (project: Project) => project.server.start.expo !== null;

/**
 * Reads what starts a project that has no config, from its package.json scripts. Throws CantWorkOut, saying what it found
 * and what to do, when the project has a config elsewhere or more than one reading fits.
 */
export function readProject(from: string, env: NodeJS.ProcessEnv, stateDir: string): Project {
  const start = fs.realpathSync(from);
  const listed = git(start, ['rev-parse', '--show-toplevel'])?.trim();
  const unread = listed === undefined ? repositoryAbove(start) : null;
  if (unread !== null) {
    throw new CantWorkOut(
      start,
      `git can't read the repository at ${unread}, so up can't tell whether the project has a config elsewhere`,
      `make git status work in ${start}, and run up again`,
    );
  }
  const top = listed === undefined ? start : fs.realpathSync(listed);
  const files = projectFiles(top);
  const packages = packagesOf(top, files);
  const elsewhere = configElsewhere(
    top,
    files,
    packages.map(p => p.folder),
    stateDir,
  );
  if (elsewhere)
    throw new CantWorkOut(start, `${elsewhere.found}, and up never guesses when the project has a config`, elsewhere.fix);

  if (saysProduction(env.NODE_ENV ?? '')) {
    throw new CantWorkOut(
      start,
      `this shell sets NODE_ENV=${env.NODE_ENV ?? ''}, which the app would start with, and up never starts production`,
      `unset NODE_ENV, and run ${CLI} up again`,
    );
  }

  const nearest = nearestPackage(start, top);
  const home = nearest === null ? null : (packages.find(p => path.join(top, p.folder) === nearest) ?? null);
  return { start, top, files, packages, home, server: chooseServer(top, files, packages, home, start), env };
}

/** The config of a project that has none, for its web app, from its package.json scripts and lockfile. */
export function workOutConfig(from: string, env: NodeJS.ProcessEnv, stateDir: string): WorkedOut {
  return workOutWeb(readProject(from, env, stateDir));
}

export function workOutWeb(project: Project): WorkedOut {
  const { server, top, start } = project;
  const { plan, command, cwd, hooks, setup } = common(project, WEB_SERVICE, ownServerEnv(top, server, start));
  const lack = isExpo(project) ? webLack(server.pkg) : null;
  if (lack) throw new CantWorkOut(start, lack.found, lack.fix);
  return {
    ...plan,
    platform: WEB_PLATFORM,
    config: ({ path: opens, status, host, again }) => ({
      web: { service: WEB_SERVICE, ...(opens === '/' ? {} : { path: opens }) },
      services: {
        [WEB_SERVICE]: {
          type: 'web',
          start: command,
          ...(cwd === '' ? {} : { cwd }),
          ready: {
            ...(again ? { kind: 'http', path: opens, ...(status === 200 ? {} : { status }) } : { kind: 'tcp' }),
            ...(host === null ? {} : { host }),
          },
          timeoutSeconds: READY_SECONDS,
        },
      },
      ...(hooks === null ? {} : { hooks }),
      setup,
    }),
    mayIgnorePort: server.start.entry !== null,
    entry: server.start.entry,
  };
}

/** The config of an Expo project that has none, for its iOS app. */
export function workOutIos(project: Project): WorkedOutIos {
  const { server, start, files } = project;
  const { pkg } = server;
  if (!isExpo(project)) {
    throw new CantWorkOut(
      start,
      `the ${server.start.script} script in ${path.posix.join(pkg.folder, 'package.json')} is \`${server.start.command}\`, and up works out a mobile app only from Expo's dev server`,
      byHand(`write ${CONFIG_FILE} with an app block for the mobile app`),
    );
  }
  const { plan, command, cwd, hooks, setup } = common(project, METRO_SERVICE, server.start.env);
  const own = byHand(`write ${CONFIG_FILE} with an app block and the project's own build in its build hook`);
  const lack = iosLack(pkg, server.start, files, own);
  if (lack) throw new CantWorkOut(start, lack.found, lack.fix);
  const app = readExpoApp(pkg);
  const web = webLack(pkg) === null;
  const sets = shellLine(server.start.expo?.sets ?? []);
  const parts = (bundleId: string) => iosParts(app, { bundleId, start: command, sets, cwd, readySeconds: READY_SECONDS });
  const appJson = path.posix.join(pkg.folder, 'app.json');
  const [first, ...rest] = plan.guesses;
  return {
    ...plan,
    guesses: [
      {
        what: 'app',
        value: `iOS${app.devClient ? ', with its development client' : ''}`,
        from: 'an Expo project with no ios folder of its own',
      },
      ...(first ? [first] : []),
      {
        what: 'bundle id',
        value: app.bundleId ?? 'read from the build',
        from: app.bundleId === null ? `${appJson} names none` : appJson,
      },
      ...rest,
    ],
    notes: [
      'the first run installs the packages and builds the iOS app, which takes minutes. If this command is cut off, run it again: it goes on from where it stopped',
      'the build runs on a copy in .expo/agentlane, so the project keeps its files as they are',
      ...(web ? [`the project has a web app too: ${CLI} up --platform web opens it once this one runs`] : []),
      ...plan.notes,
    ],
    platform: 'ios',
    bundleId: app.bundleId,
    config: bundleId => {
      const { build, ...rest } = parts(bundleId);
      return {
        app: rest.app,
        ...(web ? { web: { service: METRO_SERVICE } } : {}),
        services: rest.services,
        hooks: { ...hooks, build },
        preconditions: rest.preconditions,
        buildCache: rest.buildCache,
        setup,
      };
    },
  };
}

/**
 * What a config needs whichever app it is for: the server on the port of `service`, the install, and what the project
 * shows of its data. Throws CantWorkOut for what stops any of its apps.
 */
function common(
  { start, top, files, packages, home, server, env }: Project,
  service: string,
  serverEnv: string,
): {
  plan: Plan;
  command: string;
  cwd: string;
  hooks: { setup: string } | null;
  setup: Record<string, string>;
} {
  const { pkg } = server;
  const appDir = path.join(top, pkg.folder);
  const configDir = pkg === home ? appDir : top;
  const lack = server.start.expo && expoFolderSeen(top, pkg.folder);
  if (lack) throw new CantWorkOut(start, lack.found, lack.fix);
  const install = installing(top, packages, configDir, appDir, start, env);
  const others = otherWorktrees(top);
  const envFolders = [...new Set([pkg.folder, ''])];
  const signs = projectSigns({
    top,
    files,
    manifests: new Map(packages.map(p => [path.posix.join(p.folder, 'package.json'), p.manifest])),
    envDirs: [top, ...others].flatMap(root => envFolders.map(folder => path.join(root, folder))),
  });

  const args = server.start.expo === null ? server.start.args : portFlag(service);
  const command = startCommand(install.manager, server.start.script, args, serverEnv);
  const cwd = path.relative(configDir, appDir);
  const manifest = path.posix.join(pkg.folder, 'package.json');
  const setup = {
    database: signs.database.length > 0 ? 'open' : 'none',
    signin: signs.signin.length > 0 ? 'open' : 'none',
    guide: 'open',
  };
  const guesses: Guess[] = [
    { what: 'start', value: command, from: `the ${server.start.script} script in ${manifest}: ${server.start.command}` },
    ...(install.hook === null
      ? []
      : [{ what: 'install', value: `${install.hook.command}, only when node_modules is missing`, from: install.source }]),
    signs.database.length > 0
      ? { what: 'database', value: 'lanes may share one', from: some(signs.database, SHOWN) }
      : { what: 'database', value: 'none', from: `no sign of one in ${LOOKED_IN}` },
    signs.signin.length > 0
      ? { what: 'sign-in', value: 'the app has one', from: some(signs.signin, SHOWN) }
      : { what: 'sign-in', value: 'none', from: 'no sign of one in the dependencies, env files or code' },
  ];
  const beside = otherServerScript(pkg.manifest, server.start.script);
  const besides = [
    ...(beside ? [`the ${beside.script} script in ${manifest} (${beside.command})`] : []),
    ...packages
      .filter(p => p !== pkg)
      .flatMap(p => {
        const script = startOf(p);
        return script?.kind === 'server' ? [describe(p, script)] : [];
      }),
  ];
  const missingEnv = missingEnvFiles(top, envFolders, others);
  const commands = packages.flatMap(p => [...scriptsOf(p.manifest).values()]);
  const above = pkg === home && pkg.folder !== '' ? packages.find(p => p.folder === '') : undefined;
  const around = above && startOf(above);
  const unseen = unseenDefaultBranch(top);
  const plan: Plan = {
    file: path.join(configDir, CONFIG_FILE),
    guesses,
    notes: [
      ...(unseen === null ? [] : [unseen]),
      ...(signs.database.length > 0
        ? []
        : [
            `up looked for a database in ${LOOKED_IN}, and found none. If the project has one, set setup.database to "open" in ${CONFIG_FILE}, so up and doctor say that lanes may share it`,
          ]),
      ...(around && around.kind !== 'server' && !('delegate' in around)
        ? [
            `up starts only this app. The ${around.script} script in the top folder's package.json is \`${around.command}\`, and up doesn't run it`,
          ]
        : []),
      ...(besides.length > 0
        ? [`up starts only this server. The project also has ${some(besides, SHOWN)}, which it doesn't start`]
        : []),
      ...envNotes(missingEnv),
    ],
    runs: `${install.manager} run ${server.start.script}`,
    missingEnv,
    installs: { command: install.hook?.command ?? null, dir: install.dir },
    scrub: text => scrubbed(text, commands),
  };
  return { plan, command, cwd, hooks: install.hook === null ? null : { setup: install.hook.setup }, setup };
}
