import fs from 'node:fs';
import path from 'node:path';
import { jsonObjectAt } from '../agents/claude-plugin.ts';
import { lockfilesIn, nearestPackage, packageManagerOf, type PackageManager } from '../agents/package.ts';
import { setupFix } from '../agents/skills.ts';
import { CLI, CONFIG_FILE, TOOL } from '../name.ts';
import { shellQuote } from '../registry/format.ts';
import { UsageError } from '../registry/refusal.ts';
import { configElsewhere } from './other-configs.ts';
import { otherServerScript, startScript, WEB_SERVICE, type Manifest, type ServerScript, type StartScript } from './scripts.ts';
import { missingEnvFiles, projectSigns, type MissingEnvFile, type Signs } from './signs.ts';
import { git, otherWorktrees, projectFiles, readText } from './worktree.ts';

/** One thing `up` worked out, and the file that says so. */
export interface Guess {
  what: string;
  value: string;
  from: string;
}

/** What the web app's server first answered, for a ready check that fits it. */
export interface Answered {
  status: number;
  /** The host to check it on; null for the usual one. */
  host: string | null;
  /** Whether its first page answers so again at once; false for a page that fails or is slow, whose port is checked instead. */
  again: boolean;
}

export interface WorkedOut {
  file: string;
  /** The config, with a ready check that fits what the server answered. */
  config: (answered: Answered) => Record<string, unknown>;
  guesses: Guess[];
  notes: string[];
  /** The script that starts the server, as a person runs it. */
  runs: string;
  /** Whether the server is the project's own code, which may ignore the port in its environment. */
  mayIgnorePort: boolean;
  /** The file such a server runs, relative to `file`'s folder. */
  entry: string | null;
  missingEnv: MissingEnvFile[];
  /** What installs the project's packages, and the folder it does that in. */
  installs: { manager: PackageManager; dir: string };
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

const OTHER_LANGUAGES: readonly [RegExp, string][] = [
  [/(?:^|\/)(?:manage\.py|pyproject\.toml|requirements\.txt)$/, 'Python'],
  [/(?:^|\/)Gemfile$/, 'Ruby'],
  [/(?:^|\/)go\.mod$/, 'Go'],
  [/(?:^|\/)Cargo\.toml$/, 'Rust'],
  [/(?:^|\/)composer\.json$/, 'PHP'],
  [/(?:^|\/)mix\.exs$/, 'Elixir'],
  [/(?:^|\/)(?:pom\.xml|build\.gradle(?:\.kts)?)$/, 'Java'],
  [/\.(?:xcodeproj|xcworkspace)\//, 'Xcode'],
  [/(?:^|\/)pubspec\.yaml$/, 'Flutter'],
];

const SERVES = /\.listen\(|createServer\(|\bserve\(|NestFactory|\b(?:express|fastify|koa|hono|polka|restify|elysia|hapi|h3)\b/i;
const SERVER_PACKAGES =
  /^(?:express|fastify|koa|hono|@hono\/node-server|@nestjs\/core|@hapi\/hapi|polka|h3|connect|restify|elysia|next|socket\.io|@apollo\/server|@feathersjs\/express|@trpc\/server)$/;

const byHand = (what: string) => setupFix(`${what} ('${CLI} schema' prints its JSON Schema)`);

interface Package {
  /** Relative to the top of the worktree, '' for the top itself. */
  folder: string;
  manifest: Manifest;
}

function label(folder: string): string {
  return folder === '' ? 'the top folder' : folder;
}

function describe(p: Package, start: StartScript): string {
  return `${label(p.folder)} (${start.script}: \`${start.command}\`)`;
}

export function some(all: readonly string[], shown: number): string {
  const rest = all.length - shown;
  return `${all.slice(0, shown).join(', ')}${rest > 0 ? ` and ${String(rest)} more` : ''}`;
}

function packagesOf(top: string, files: readonly string[]): Package[] {
  return files
    .filter(file => path.posix.basename(file) === 'package.json')
    .flatMap(file => {
      const manifest = jsonObjectAt(path.join(top, file));
      const folder = path.posix.dirname(file);
      return manifest === null ? [] : [{ folder: folder === '.' ? '' : folder, manifest }];
    });
}

interface Server {
  pkg: Package;
  start: ServerScript;
}

/** A task runner's `dev` that first builds other packages, which starting the one app alone would skip. */
function buildsFirst(top: string): boolean {
  const text = readText(path.join(top, 'turbo.json'));
  return /"dev"\s*:\s*\{[^}]*"dependsOn"\s*:\s*\[\s*"/.test(text);
}

function chooseServer(
  top: string,
  files: readonly string[],
  packages: readonly Package[],
  home: Package | null,
  start: string,
): Server {
  const refuse = (found: string, fix: string): never => {
    throw new CantWorkOut(start, found, fix);
  };
  const read = home && startScript(home.manifest);
  if (home && read?.kind === 'server') return { pkg: home, start: read };
  const own = read?.kind === 'server' ? null : read;

  const others = packages
    .filter(p => p !== home)
    .flatMap(pkg => {
      const script = startScript(pkg.manifest);
      return script ? [{ pkg, script }] : [];
    });
  const servers = others.flatMap(({ pkg, script }) => (script.kind === 'server' ? [{ pkg, start: script }] : []));
  const up = servers.slice(0, LISTED).map(s => `${CLI} up --worktree ${shellQuote(path.join(top, s.pkg.folder))}`);
  const oneApp = up.length > 0 ? `start the app you're working on: ${up.join(', or ')}; to run several in one lane, ` : '';
  const says =
    home && own ? `the ${own.script} script in ${path.posix.join(home.folder, 'package.json')} is \`${own.command}\`` : '';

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
      unknown: `write ${CONFIG_FILE} with the command that starts the app on the lane's port, or add a dev script that runs its server`,
    }[own.kind];
    const alone = up.length > 0 ? `; or start one app alone: ${up.join(', or ')}` : '';
    return refuse(`${says}, ${own.found}`, `${byHand(next)}${alone}`);
  }

  const languages = OTHER_LANGUAGES.flatMap(([file, language]) => {
    const marker = files.find(f => file.test(f) && f.split('/').length <= 3);
    return marker === undefined ? [] : [`${marker} (${language})`];
  });
  const [only] = servers;
  if (only && others.length === 1 && languages.length === 0 && !(own && buildsFirst(top))) return only;

  const where = own
    ? `${says}, ${own.found}`
    : home
      ? `${path.posix.join(home.folder, 'package.json')} has no dev, develop, start or serve script`
      : null;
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
    `there is no package.json in this folder, above it or below it${languages.length > 0 ? `, only ${languages.join(', ')}` : ''}, and up works out only Node web apps`,
    byHand(`run up in the folder of a web app; for a project of another kind, write ${CONFIG_FILE} at its root`),
  );
}

function resolveEntry(dir: string, entry: string): string | null {
  const base = path.join(dir, entry);
  const exts = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.tsx', '.jsx'];
  const tries = [base, ...exts.map(e => base + e), ...exts.map(e => path.join(base, `index${e}`))];
  return tries.find(file => fs.statSync(file, { throwIfNoEntry: false })?.isFile()) ?? null;
}

/** The port a server's file listens on when it's a number in its code and not one from the environment. */
export function portInCode(text: string): string | null {
  const code = text.replace(/^\s*\/\/.*$/gm, '');
  const direct = /(?:\.listen|\bserve)\(\s*(?:\{[^}]*?\bport\s*:\s*)?(\d{2,5})\b/.exec(code)?.[1];
  if (direct !== undefined) return direct;
  const name = /\.listen\(\s*(?:\{[^}]*?\bport\s*:\s*)?([A-Za-z_$][\w$]*)/.exec(code)?.[1];
  const shorthand = /\.listen\(\s*\{[^}]*?\bport\s*[,}]/.test(code) ? 'port' : undefined;
  for (const variable of [shorthand, name]) {
    if (variable === undefined) continue;
    const set = new RegExp(
      `\\b(?:const|let|var)\\s+${variable.replaceAll('$', '\\$')}\\b[^=\\n]*=\\s*(\\d{2,5})\\s*(?:;|,|$)`,
      'm',
    ).exec(code);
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

/** Refuses a server of the project's own that can't take the lane's port, and returns the variables that give it one. */
function ownServerEnv(top: string, server: Server, start: string): string {
  const { pkg } = server;
  const { entry, script, command, env } = server.start;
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
  const port = portInCode(text);
  if (port !== null) throw fixedPort(start, `${says}, and ${shown} listens on port ${port}, a number in its code`, port);
  const depends = ['dependencies', 'devDependencies'].some(field => {
    const listed = pkg.manifest[field];
    return typeof listed === 'object' && listed !== null && Object.keys(listed).some(name => SERVER_PACKAGES.test(name));
  });
  if (!depends && !SERVES.test(text)) {
    throw new CantWorkOut(
      start,
      `${says}, and nothing in ${shown} or its dependencies shows that it serves a web app`,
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

function installing(top: string, configDir: string, appDir: string, start: string, env: NodeJS.ProcessEnv): Installing {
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
  const packages = [appDir, root].map(d => jsonObjectAt(path.join(d, 'package.json')));
  const lists = ['dependencies', 'devDependencies', 'optionalDependencies', 'workspaces'];
  const needed = packages.some(p => lists.some(field => Object.keys(p?.[field] ?? {}).length > 0));
  if (!needed) return { manager: choice.manager, dir: root, source: choice.source, hook: null };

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
  const plugAndPlay = choice.manager === 'yarn' && !choice.classicYarn ? ' || [ -f .pnp.cjs ]' : '';
  const guarded = `[ -d node_modules ]${plugAndPlay} || ${install} || { rm -rf node_modules; exit 1; }`;
  const from = path.relative(configDir, root);
  const setup = from === '' ? guarded : `cd ${shellQuote(from)} && { ${guarded}; }`;
  return { manager: choice.manager, dir: root, source: choice.source, hook: { command: install, setup } };
}

function startCommand(manager: PackageManager, start: ServerScript, env: string): string {
  const extra = start.args === '' ? '' : `${manager === 'npm' ? ' --' : ''} ${start.args}`;
  return `${env === '' ? '' : `${env} `}exec ${manager} run ${start.script}${extra}`;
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

function signsIn(
  top: string,
  files: readonly string[],
  packages: readonly Package[],
  envDirs: readonly string[],
  code: boolean,
): Signs {
  return projectSigns({
    top,
    files,
    manifests: new Map(packages.map(p => [path.posix.join(p.folder, 'package.json'), p.manifest])),
    envDirs,
    code,
  });
}

/** The files that make up the app some services run, in the repository their config is in. */
export interface AppFiles {
  top: string;
  /** The config's folder, relative to `top`. */
  home: string;
  files: readonly string[];
  packages: readonly Package[];
  /** The repository's other apps, relative to `top`, which no lane of this config starts. */
  without: readonly string[];
  /** The folders whose env files the app reads, in this worktree and in the others. */
  envDirs: readonly string[];
}

interface Running {
  cwd: string;
  start: string;
}

/** The folders of apps with a server of their own that `services` don't run; none unless each of `services` is such an app. */
function otherApps(top: string, packages: readonly Package[], services: readonly Running[]): string[] {
  const apps = packages.filter(p => startScript(p.manifest)?.kind === 'server');
  const folders = services.map(service => path.relative(top, service.cwd));
  if (folders.length === 0 || !folders.every(folder => apps.some(p => p.folder === folder))) return [];
  const runs = ({ folder, manifest: { name } }: Package) =>
    folders.includes(folder) ||
    services.some(({ start }) => start.includes(folder) || (typeof name === 'string' && start.includes(name)));
  return apps.filter(p => !runs(p)).map(p => p.folder);
}

export function appFiles(dir: string, services: readonly Running[]): AppFiles {
  const top = repositoryAbove(dir) ?? dir;
  const listed = projectFiles(top);
  const all = packagesOf(top, listed);
  const without = otherApps(top, all, services);
  const isApp = (file: string) => !without.some(folder => file.startsWith(`${folder}/`));
  const envFolders = [...new Set(['', ...[dir, ...services.map(s => s.cwd)].map(folder => path.relative(top, folder))])];
  return {
    top,
    home: path.relative(top, dir),
    files: listed.filter(isApp),
    packages: all.filter(p => isApp(`${p.folder}/`)),
    without,
    envDirs: [top, ...otherWorktrees(top)].flatMap(root => envFolders.map(folder => path.join(root, folder))),
  };
}

/** The signs an app shows outside its code. */
export function signsOf({ top, files, packages, envDirs }: AppFiles): Signs {
  return signsIn(top, files, packages, envDirs, false);
}

/**
 * Works out the config of a web project that has none, from its package.json scripts and lockfile. Throws CantWorkOut,
 * saying what it found and what to do, when the project has a config elsewhere or more than one reading fits.
 */
export function workOutConfig(from: string, env: NodeJS.ProcessEnv, stateDir: string): WorkedOut {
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

  const nearest = nearestPackage(start, top);
  const home = nearest === null ? null : (packages.find(p => path.join(top, p.folder) === nearest) ?? null);
  const server = chooseServer(top, files, packages, home, start);
  const { pkg } = server;
  const appDir = path.join(top, pkg.folder);
  const configDir = pkg === home ? appDir : top;
  const serverEnv = ownServerEnv(top, server, start);
  const install = installing(top, configDir, appDir, start, env);
  const others = otherWorktrees(top);
  const envFolders = [...new Set([pkg.folder, ''])];
  const envDirs = [top, ...others].flatMap(root => envFolders.map(folder => path.join(root, folder)));
  const signs = signsIn(top, files, packages, envDirs, true);

  const command = startCommand(install.manager, server.start, serverEnv);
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
      : { what: 'database', value: 'none', from: 'no sign of one in the dependencies, env files, compose files or code' },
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
        const script = startScript(p.manifest);
        return script?.kind === 'server' ? [describe(p, script)] : [];
      }),
  ];
  const missingEnv = missingEnvFiles(top, envFolders, others);
  return {
    file: path.join(configDir, CONFIG_FILE),
    config: ({ status, host, again }) => ({
      web: { service: WEB_SERVICE },
      services: {
        [WEB_SERVICE]: {
          type: 'web',
          start: command,
          ...(cwd === '' ? {} : { cwd }),
          ready: {
            ...(again ? { kind: 'http', path: '/', ...(status === 200 ? {} : { status }) } : { kind: 'tcp' }),
            ...(host === null ? {} : { host }),
          },
          timeoutSeconds: READY_SECONDS,
        },
      },
      ...(install.hook === null ? {} : { hooks: { setup: install.hook.setup } }),
      setup,
    }),
    guesses,
    notes: [
      ...(besides.length > 0
        ? [`up starts only this server. The project also has ${some(besides, SHOWN)}, which it doesn't start`]
        : []),
      ...envNotes(missingEnv),
    ],
    runs: `${install.manager} run ${server.start.script}`,
    mayIgnorePort: server.start.entry !== null,
    entry: server.start.entry,
    missingEnv,
    installs: { manager: install.manager, dir: install.dir },
  };
}
