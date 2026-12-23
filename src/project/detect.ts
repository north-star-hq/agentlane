import fs from 'node:fs';
import path from 'node:path';
import { jsonObjectAt } from '../agents/claude-plugin.ts';
import { lockfilesIn, nearestPackage, packageManagerOf, type PackageManager } from '../agents/package.ts';
import { setupFix } from '../agents/skills.ts';
import { CLI, CONFIG_FILE, TOOL } from '../name.ts';
import { shellQuote, some } from '../registry/format.ts';
import { UsageError } from '../registry/refusal.ts';
import { saysProduction, scriptsOf, type Manifest } from './commands.ts';
import { configElsewhere, unseenDefaultBranch } from './other-configs.ts';
import { expoFolderSeen, iosLack, iosParts, readExpoApp, webLack, type Lack } from './expo.ts';
import { installHook, NPM_KEEPING_LOCK, unknownInInstalls, type PlacedPackage } from './install.ts';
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
import { type AppFiles, guessData, signsOf } from './lane-data.ts';
import { missingEnvFiles, type MissingEnvFile, type Running } from './signs.ts';
import {
  git,
  nestedRepositoryFiles,
  otherWorktrees,
  readText,
  repositoryFiles,
  WALK_LIMIT,
  walkedFiles,
  withoutComments,
} from './worktree.ts';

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
  /** What to do if the lanes share data that wasn't found; null where some was. */
  advice: string | null;
  notes: string[];
  /** The script that starts the server, as a person runs it. */
  runs: string;
  missingEnv: MissingEnvFile[];
  /** What installs the project's packages, and the folder it does that in; the command is null when there are none. */
  installs: { manager: PackageManager; command: string | null; dir: string };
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
  /** Whether the server may start again when `file` appears. */
  restarts: boolean;
}

/** How `up` builds and starts an Expo project's iOS app. */
export interface WorkedOutIos extends Plan {
  platform: 'ios';
  /** The id the app is built with, where the project's files say. */
  bundleId: string | null;
  /** What to know while the first build runs. */
  building: string[];
  config: (bundleId: string) => Record<string, unknown>;
}

/** `up` found no config and can't tell how to start this project. */
export class CantWorkOut extends UsageError {
  readonly found: string;
  /** What stops `up`, without the script it's about. */
  readonly why: string;

  constructor(start: string, why: string, fix: string, script?: string) {
    const found = script === undefined ? why : `${script}, ${why}`;
    super(`no ${CONFIG_FILE} in ${start} or the folders above it in this repository, and up can't work one out: ${found}`, fix);
    this.name = 'CantWorkOut';
    this.found = found;
    this.why = why;
  }
}

const READY_SECONDS = 120;
const SHOWN = 3;
const LISTED = 6;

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
const SAFE_INSTALL = 'an install in its setup hook that you know is safe to run in every lane';

function label(folder: string): string {
  return folder === '' ? 'the top folder' : folder;
}

function describe(p: PlacedPackage, start: StartScript, why: string | null = null): string {
  return `${label(p.folder)} (${start.script}: \`${start.command}\`${why === null ? '' : `, ${why}`})`;
}

function saysOf(p: PlacedPackage, start: StartScript): string {
  return `the ${start.script} script in ${path.posix.join(p.folder, 'package.json')} is \`${start.command}\``;
}

function packagesOf(top: string, files: readonly string[]): PlacedPackage[] {
  return files
    .filter(file => path.posix.basename(file) === 'package.json')
    .flatMap(file => {
      const manifest = jsonObjectAt(path.join(top, file)) ?? readJsonc(readText(path.join(top, file)));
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

interface Project {
  /** The top folder of the worktree. */
  top: string;
  files: readonly string[];
  packages: readonly PlacedPackage[];
  /** The folder `up` runs in. */
  start: string;
  env: NodeJS.ProcessEnv;
  /** What installing the packages may run that `up` doesn't know to be harmless, as a clause; null for nothing. */
  unsafeInstall: string | null;
}

type Tasks = Record<string, { dependsOn?: unknown; with?: unknown } | undefined>;

/** JSON that may have comments and trailing commas; null when it can't be read. */
function readJsonc(text: string): Record<string, unknown> | null {
  const bare = text
    .replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_whole, kept?: string) => kept ?? '')
    .replace(/("(?:[^"\\]|\\.)*")|,(?=\s*[}\]])/g, (_whole, kept?: string) => kept ?? '');
  try {
    return (JSON.parse(bare) ?? {}) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function readTasks(text: string, ...fields: string[]): Tasks | null {
  const config = text.trim() === '' ? {} : readJsonc(text);
  return config && (Object.assign({}, ...fields.map(field => config[field] ?? {})) as Tasks);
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

/** The app in another language that `pkg`'s folder holds, when its script may serve only that app's styles; `why` is a clause. */
function inOtherLanguage(
  files: readonly string[],
  pkg: PlacedPackage,
  mayServeAssets: boolean,
): { language: string; why: string } | null {
  const beside = otherLanguageIn(files, pkg.folder);
  if (!beside || !(beside.app || mayServeAssets)) return null;
  const marker = path.posix.join(pkg.folder, beside.marker);
  return {
    language: beside.language,
    why: `${marker} says this folder's app is in ${beside.language}, and up works out only Node web apps and Expo apps`,
  };
}

function refusalOf(attempt: () => unknown): CantWorkOut | null {
  try {
    attempt();
    return null;
  } catch (error) {
    if (error instanceof CantWorkOut) return error;
    throw error;
  }
}

/** An app of the repository, and what stops `up` from starting it by itself. */
interface Candidate {
  pkg: PlacedPackage;
  script: StartScript;
  /** What about the app stops it, as a clause about its script; null when nothing does. */
  why: string | null;
  /** The refusal to install its packages. */
  install: CantWorkOut | null;
}

const starts = ({ why, install }: Candidate) => why === null && install === null;

const OWN_IOS_BUILD = `write ${CONFIG_FILE} with an app block and the project's own build in its build hook`;

/** What stops an Expo project from starting on iOS and in the browser both. */
function expoLack(top: string, pkg: PlacedPackage, start: ServerScript): Lack | null {
  return expoFolderSeen(top, pkg.folder) ?? (webLack(pkg) && iosLack(top, pkg, start, byHand(OWN_IOS_BUILD)));
}

function tryStarting(project: Project, pkg: PlacedPackage, script: StartScript): Candidate {
  const install = refusalOf(() => installing(project, pkg));
  if (script.kind !== 'server') return { pkg, script, why: script.found, install };
  const language = inOtherLanguage(project.files, pkg, script.assets);
  const lack = script.expo && expoLack(project.top, pkg, script);
  const why = language?.why ?? lack?.found ?? refusalOf(() => ownServerEnv(project, { pkg, start: script }))?.why ?? null;
  return { pkg, script, why, install };
}

function chooseServer(project: Project, home: PlacedPackage | null): Server {
  const { top, files, packages } = project;
  const read = home && startOf(home);
  const own = read?.kind === 'server' ? null : read;
  const says = home && read ? saysOf(home, read) : undefined;
  const others = packages
    .filter(p => p !== home)
    .flatMap(pkg => {
      const script = startOf(pkg);
      return script ? [{ pkg, script }] : [];
    });
  const tried = (): Candidate[] => {
    const candidates: Candidate[] = [];
    for (const { pkg, script } of others) {
      candidates.push(tryStarting(project, pkg, script));
      if (candidates.filter(starts).length === LISTED) break;
    }
    return candidates;
  };
  const stepsTo = (candidates: readonly Candidate[]): string =>
    candidates
      .filter(starts)
      .map(c => `${CLI} up --worktree ${shellQuote(path.join(top, c.pkg.folder))}`)
      .join(', or ');
  const refuse = (why: string, fix: string, orElse = '', script?: string): never => {
    throw new CantWorkOut(project.start, why, `${fix}${orElse === '' ? '' : `; or start one app alone: ${orElse}`}`, script);
  };

  const mayServeAssets = read ? own?.kind === 'unknown' || (read.kind === 'server' && read.assets) : others.length === 0;
  const beside = home && inOtherLanguage(files, home, mayServeAssets);
  if (beside) {
    return refuse(
      `${beside.why}${says === undefined ? '' : `; ${says}, which may serve only that app's scripts and styles`}`,
      byHand(
        `write ${CONFIG_FILE} with a service that starts the ${beside.language} app, and one for each other server it needs`,
      ),
      stepsTo(tried()),
    );
  }
  if (home && read?.kind === 'server') return { pkg: home, start: read };

  const safely = project.unsafeInstall === null ? '' : `, and with ${SAFE_INSTALL}`;
  const unsafe = home && installs(project, home) ? project.unsafeInstall : null;
  const alsoUnsafe = unsafe === null ? '' : `; and ${unsafe}`;
  const config = (what: string) => byHand(`write ${CONFIG_FILE} with ${what}${unsafe === null ? '' : safely}`);
  const change = (what: string, orElse: string) =>
    unsafe === null ? byHand(`${what}, or write ${CONFIG_FILE} with ${orElse}`) : config(orElse);
  if (own && own.kind !== 'elsewhere') {
    const fixes = {
      'fixed-port':
        unsafe === null
          ? `take the port out of that script, so the server takes the port ${TOOL} gives it, and run ${CLI} up again`
          : config("a start command that puts the server on the lane's port"),
      https: change(`take it out of that script and run ${CLI} up again`, 'a start command that leaves it out'),
      several: config('a service for each server it starts and anything it prepares in the setup hook'),
      mobile: config('an app block for it'),
      expo: change('add a dev or start script that runs `expo start` and nothing else', 'an app block for it'),
      production: change(
        'add a dev script that starts the app for development',
        'the command that starts the app for development',
      ),
      unknown: change('add a dev script that runs its server', "the command that starts the app on the lane's port"),
    };
    const port = own.kind === 'fixed-port' ? ', and each lane needs its own port' : '';
    return refuse(
      `${own.found}${port}${alsoUnsafe}`,
      fixes[own.kind],
      own.kind === 'fixed-port' || own.kind === 'https' ? '' : stepsTo(tried()),
      says,
    );
  }

  const languages = [...OTHER_APPS, ...OTHER_PACKAGES].flatMap(([file, language]) => {
    const marker = files.find(f => file.test(f) && f.split('/').length <= 3 && !(f.includes('/') && COMMON_NAME.test(f)));
    return marker === undefined ? [] : [`${marker} (${language})`];
  });
  const [only] = others;
  if (only && others.length === 1 && languages.length === 0) {
    if (!home || !own) return chooseServer(project, only.pkg);
    const alike = own.delegate ? delegated(own.delegate, home, only.pkg) : own.found;
    if (typeof alike !== 'string') return { pkg: only.pkg, start: alike };
    return refuse(
      alike,
      byHand(
        `write ${CONFIG_FILE} at ${top} with the app's service, and what that script does around it in the setup hook or the service's start${safely}`,
      ),
      stepsTo(tried()),
      says,
    );
  }

  const where = own
    ? `${says ?? ''}, ${own.found}`
    : home
      ? `${path.posix.join(home.folder, 'package.json')} has no dev, develop, start or serve script`
      : null;
  if (others.length > 0) {
    const candidates = tried();
    const steps = stepsTo(candidates);
    const stops = new Set(candidates.flatMap(c => c.install?.why ?? []));
    const untried = others.slice(candidates.length).map(({ pkg, script }) => describe(pkg, script));
    const listed = some([...candidates.map(c => describe(c.pkg, c.script, c.why)), ...untried, ...languages], LISTED);
    const things = others.length + languages.length === 1 ? 'one other thing to start' : 'several things to start';
    const each = byHand(`write ${CONFIG_FILE} at ${top} with a service for each${safely}`);
    const blocked = candidates.find(c => c.why === null)?.install;
    const wayOut = blocked && blocked.why !== project.unsafeInstall ? blocked.fix : each;
    return refuse(
      `${where === null ? '' : `${where}, and `}this repository has ${things}: ${[listed, ...stops].join('; and ')}`,
      steps === '' ? wayOut : `start the app you're working on: ${steps}; to run several in one lane, ${each}`,
    );
  }
  if (home) {
    return refuse(
      `${where ?? ''}, so nothing here says how to start it${alsoUnsafe}`,
      change('add a dev script that starts the app', 'the command that starts the app'),
    );
  }
  return refuse(
    `there is no package.json in this folder, above it or below it${languages.length > 0 ? `, only ${languages.join(', ')}` : ''}, and up works out only Node web apps and Expo apps`,
    byHand(`run ${CLI} up in the folder of a web or Expo app; for a project of another kind, write ${CONFIG_FILE} at its root`),
  );
}

function resolveEntry(base: string): string | null {
  const exts = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.tsx', '.jsx'];
  const tries = [base, ...exts.map(e => base + e), ...exts.map(e => path.join(base, `index${e}`))];
  return tries.find(file => fs.statSync(file, { throwIfNoEntry: false })?.isFile()) ?? null;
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

const LOADS = /(?:\bfrom\s*|\brequire\(\s*|\bimport\s*\(?\s*)["']([^"']+)["']/g;
const FOLLOWED = 200;
const EXTENDED = 5;

/** The files a name in an import may stand for, by the project's path aliases. */
type Aliases = (name: string) => string[];

function aliasesOf(dir: string, manifest: Manifest): Aliases {
  const maps: [string, Record<string, unknown>][] = [[dir, { ...(manifest.imports as object | undefined) }]];
  for (const file of ['tsconfig.json', 'jsconfig.json']) {
    let at = path.join(dir, file);
    for (let hops = 0; hops < EXTENDED; hops++) {
      const config = readJsonc(readText(at));
      const { paths, baseUrl } = { ...(config?.compilerOptions as { paths?: object; baseUrl?: unknown } | undefined) };
      const base = path.resolve(path.dirname(at), typeof baseUrl === 'string' ? baseUrl : '.');
      if (typeof baseUrl === 'string') maps.push([base, { '*': ['*'] }]);
      if (paths) maps.push([base, { ...paths }]);
      const parent = config?.extends;
      if (paths || typeof parent !== 'string' || !parent.startsWith('.')) break;
      at = path.resolve(path.dirname(at), parent);
    }
  }
  return name =>
    maps.flatMap(([base, map]) =>
      Object.entries(map).flatMap(([alias, target]) => {
        const [before = '', after] = alias.split('*');
        if (after === undefined ? name !== alias : !(name.startsWith(before) && name.endsWith(after))) return [];
        const rest = after === undefined ? '' : name.slice(before.length, name.length - after.length);
        const targets = typeof target === 'object' && target !== null ? Object.values(target) : [target];
        return targets.filter(to => typeof to === 'string').map(to => path.resolve(base, to.replace('*', rest)));
      }),
    );
}

/** Whether a file, or one it loads from the project, serves something. */
function serves(file: string, aliases: Aliases): boolean {
  const found = new Set([file]);
  for (const one of found) {
    const code = withoutComments(readText(one));
    if (SERVES.test(code)) return true;
    for (const [, name = ''] of code.matchAll(LOADS)) {
      if (found.size >= FOLLOWED) break;
      const named = name.startsWith('.') ? [path.resolve(path.dirname(one), name)] : aliases(name);
      const next = named.map(at => resolveEntry(at.replace(/\.[cm]?js$/, ''))).find(at => at !== null);
      if (next !== undefined) found.add(next);
    }
  }
  return false;
}

/** Refuses a server of the project's own that can't take the lane's port or does more than serve, and returns the variables that give it a port. */
function ownServerEnv({ top, start }: Project, { pkg, start: script }: Server): string {
  const { entry, loads, env } = script;
  const dir = path.join(top, pkg.folder);
  const file = entry === null ? null : resolveEntry(path.join(dir, entry));
  const refuse = (why: string, fix: string): never => {
    throw new CantWorkOut(start, `and ${why}`, fix, saysOf(pkg, script));
  };
  const aliases = aliasesOf(dir, pkg.manifest);
  const preloads = loads.map(load => {
    const named = load.startsWith('#') ? aliases(load) : [path.resolve(dir, load)];
    return { load, files: named.map(resolveEntry).filter(at => at !== null) };
  });
  const unfound = preloads.find(({ files }) => files.length === 0);
  if (unfound) {
    return refuse(
      `up can't find ${unfound.load}, which it runs before the server`,
      byHand(`write ${CONFIG_FILE} with the command that starts the app, once you know what that file runs`),
    );
  }
  const launcher = [file, ...preloads.flatMap(({ files }) => files)].find(
    one => one !== null && RUNS_PROGRAMS.test(withoutComments(readText(one))),
  );
  if (typeof launcher === 'string') {
    return refuse(
      `${path.relative(top, launcher)} can run other programs, which up can't read from its code`,
      byHand(`write ${CONFIG_FILE} with the command that starts the app, once you know what that file runs`),
    );
  }
  if (entry === null) return env;
  if (file === null) {
    return refuse(
      `${path.posix.join(pkg.folder, entry)} isn't here, so it may be a build's output`,
      byHand(`add a dev script that runs the source, or write ${CONFIG_FILE} with the build in its setup hook`),
    );
  }
  const text = readText(file);
  const shown = path.relative(top, file);
  const port = portInCode(text);
  if (port !== null) {
    return refuse(
      `${shown} listens on port ${port}, a number in its code, and each lane needs its own port`,
      `make the server take its port from the environment, such as process.env.PORT ?? ${port}, and run ${CLI} up again`,
    );
  }
  if (!serves(file, aliases)) {
    return refuse(
      `nothing in ${shown} or the files it loads shows that it serves a web app`,
      byHand(`write ${CONFIG_FILE} with the command that serves the app, if it has one`),
    );
  }
  const variable = portVariableIn(text);
  return variable === null ? env : env.replace(/^PORT=/, `${variable}=`);
}

interface Installing {
  manager: PackageManager;
  /** The folder it installs in: the nearest with a lockfile, or the app's own. */
  dir: string;
  source: string;
  /** Null when there's nothing to install. */
  command: string | null;
  plugAndPlay: boolean;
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

function installFolder({ top }: Project, pkg: PlacedPackage): string {
  const app = path.join(top, pkg.folder);
  let dir = app;
  while (dir !== top && lockfilesIn(dir).length === 0) dir = path.dirname(dir);
  return lockfilesIn(dir).length > 0 ? dir : app;
}

const INSTALLED = ['dependencies', 'devDependencies', 'optionalDependencies', 'workspaces'];

const listsPackages = ({ manifest }: PlacedPackage) => INSTALLED.some(field => Object.keys(manifest[field] ?? {}).length > 0);

/** Whether the app in `pkg` has packages to install. */
function installs(project: Project, pkg: PlacedPackage): boolean {
  if (listsPackages(pkg)) return true;
  const folder = path.relative(project.top, installFolder(project, pkg));
  return project.packages.some(p => p.folder === folder && listsPackages(p));
}

function installing(project: Project, pkg: PlacedPackage): Installing {
  const { top, start, env, unsafeInstall } = project;
  const needed = installs(project, pkg);
  if (needed && unsafeInstall !== null) {
    throw new CantWorkOut(
      start,
      unsafeInstall,
      byHand(`write ${CONFIG_FILE} with the command that starts the app on the lane's port, and with ${SAFE_INSTALL}`),
    );
  }
  const choice = packageManagerOf(path.join(top, pkg.folder), top, {});
  const dir = installFolder(project, pkg);
  const locks = lockfilesIn(dir);
  const named = choice.source.includes('packageManager');
  if (new Set(locks.map(([, manager]) => manager)).size > 1 && !named) {
    throw new CantWorkOut(
      start,
      `${label(path.relative(top, dir))} has ${locks.map(([file]) => file).join(' and ')}, which belong to different package managers`,
      `delete the lockfile the project doesn't use, or set packageManager in package.json, and run ${CLI} up again`,
    );
  }
  if (!onPath(choice.manager, env)) {
    throw new CantWorkOut(
      start,
      `the project uses ${choice.manager} (${choice.source}), and there is no ${choice.manager} on the PATH`,
      `install ${choice.manager}, and run ${CLI} up again`,
    );
  }
  const found = {
    manager: choice.manager,
    dir,
    source: choice.source,
    plugAndPlay: choice.manager === 'yarn' && !choice.classicYarn,
  };
  if (!needed) return { ...found, command: null };

  const locked = locks.some(([, manager]) => manager === choice.manager);
  const hasWorkspaces = jsonObjectAt(path.join(dir, 'package.json'))?.workspaces !== undefined;
  const npm = !locked ? 'npm install --no-package-lock' : hasWorkspaces ? NPM_KEEPING_LOCK : 'npm ci';
  const command = {
    npm: `${npm} --no-audit --no-fund`,
    pnpm: locked ? 'pnpm install --frozen-lockfile' : 'pnpm install --no-lockfile',
    yarn: choice.classicYarn
      ? `yarn install ${locked ? '--frozen-lockfile' : '--no-lockfile'}`
      : `yarn install ${locked ? '--immutable' : '--no-immutable'}`,
    bun: locked ? 'bun install --frozen-lockfile' : 'bun install --no-save',
  }[choice.manager];
  return { ...found, command };
}

function startCommand(manager: PackageManager, script: string, args: string, env: string): string {
  const extra = args === '' ? '' : `${manager === 'npm' ? ' --' : ''} ${args}`;
  return `${env === '' ? '' : `${env} `}exec ${manager} run ${shellQuote(script)}${extra}`;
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

/** A project that has no config, and the app of it to start. */
export interface AppToStart extends Project {
  home: PlacedPackage | null;
  server: Server;
}

/** Whether the app is Expo's, which may run on iOS and in the browser. */
export const isExpo = (app: AppToStart) => app.server.start.expo !== null;

/** The folders of apps with a server of their own that `runs` don't start; none unless each of `runs` is such an app. */
function otherApps(packages: readonly PlacedPackage[], runs: readonly Running[]): string[] {
  const apps = packages.filter(p => startOf(p)?.kind === 'server');
  if (runs.length === 0 || !runs.every(({ folder }) => apps.some(p => p.folder === folder))) return [];
  const isRun = ({ folder, manifest: { name } }: PlacedPackage) =>
    runs.some(
      run => run.folder === folder || run.start.includes(folder) || (typeof name === 'string' && run.start.includes(name)),
    );
  return apps.filter(p => !isRun(p)).map(p => p.folder);
}

/** The app that a config in the folder `home` runs, among the files and packages of its repository. */
function appIn(
  { top, files, packages }: Pick<Project, 'top' | 'files' | 'packages'>,
  home: string,
  runs: readonly Running[],
  whole = true,
): AppFiles {
  const without = otherApps(packages, runs);
  const isApp = (file: string) => !without.some(folder => file.startsWith(`${folder}/`));
  const envFolders = [...new Set(['', home, ...runs.map(({ folder }) => folder)])];
  return {
    top,
    home,
    files: files.filter(isApp),
    whole,
    packages: packages.filter(p => isApp(`${p.folder}/`)),
    runs,
    without,
    envDirs: [top, ...otherWorktrees(top)].flatMap(root => envFolders.map(folder => path.join(root, folder))),
  };
}

/** The app that `services` run from the config in `dir`. */
export function appFiles(dir: string, services: readonly { cwd: string; start: string }[]): AppFiles {
  const top = repositoryAbove(dir) ?? dir;
  const listed = repositoryFiles(top) ?? walkedFiles(top);
  const files = listed ?? [];
  const runs = services.map(({ cwd, start }) => ({ folder: path.relative(top, cwd), start }));
  return appIn({ top, files, packages: packagesOf(top, files) }, path.relative(top, dir), runs, listed !== null);
}

/**
 * Reads what starts a project that has no config, from its package.json scripts. Throws CantWorkOut, saying what it found
 * and what to do, when the project has a config elsewhere or more than one reading fits.
 */
export function readProject(from: string, env: NodeJS.ProcessEnv, stateDir: string): AppToStart {
  const start = fs.realpathSync(from);
  const listed = git(start, ['rev-parse', '--show-toplevel'])?.trim();
  const unread = listed === undefined ? repositoryAbove(start) : null;
  if (unread !== null) {
    throw new CantWorkOut(
      start,
      `git can't read the repository at ${unread}, so up can't tell whether the project has a config elsewhere`,
      `make git status work in ${start}, and run ${CLI} up again`,
    );
  }
  const top = listed === undefined ? start : fs.realpathSync(listed);
  const files = listed === undefined ? walkedFiles(top) : repositoryFiles(top);
  const nested = files && nestedRepositoryFiles(top, files);
  if (files === null || nested === null) {
    throw new CantWorkOut(
      start,
      listed === undefined
        ? `${top} is in no git repository and has more than ${String(WALK_LIMIT)} files, so up can't read them all`
        : `git can't list the files of the repository at ${top}, so up can't read what an install would run`,
      listed === undefined
        ? `run ${CLI} up in the app's own folder, or make ${top} a git repository first`
        : `make git ls-files work in ${top}, and run ${CLI} up again`,
    );
  }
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
  const unsafeInstall = unknownInInstalls([...packages, ...packagesOf(top, nested)], [...files, ...nested]);
  const project: Project = { top, files, packages, start, env, unsafeInstall };
  return { ...project, home, server: chooseServer(project, home) };
}

/** The config of a project that has none, for its web app, from its package.json scripts and lockfile. */
export function workOutConfig(from: string, env: NodeJS.ProcessEnv, stateDir: string): WorkedOut {
  return workOutWeb(readProject(from, env, stateDir));
}

export function workOutWeb(project: AppToStart): WorkedOut {
  const { server, start } = project;
  const { plan, command, cwd, hooks, setup } = common(project, WEB_SERVICE, ownServerEnv(project, server));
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
    restarts: server.start.restarts,
  };
}

/** The config of an Expo project that has none, for its iOS app. */
export function workOutIos(project: AppToStart): WorkedOutIos {
  const { server, start, top } = project;
  const { pkg } = server;
  if (!isExpo(project)) {
    throw new CantWorkOut(
      start,
      `the ${server.start.script} script in ${path.posix.join(pkg.folder, 'package.json')} is \`${server.start.command}\`, and up works out a mobile app only from Expo's dev server`,
      byHand(`write ${CONFIG_FILE} with an app block for the mobile app`),
    );
  }
  const { plan, command, cwd, hooks, setup } = common(project, METRO_SERVICE, server.start.env);
  const lack = iosLack(top, pkg, server.start, byHand(OWN_IOS_BUILD));
  if (lack) throw new CantWorkOut(start, lack.found, lack.fix);
  const app = readExpoApp(pkg);
  const web = webLack(pkg) === null;
  const parts = (bundleId: string) => iosParts(app, { bundleId, start: command, cwd, readySeconds: READY_SECONDS });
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
    building: [
      'the first run installs the packages and builds the iOS app, which takes minutes. If this command is cut off, run it again: it goes on from where it stopped',
      'the build runs on a copy in .expo/agentlane, so the project keeps its files as they are',
    ],
    notes: [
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
  project: AppToStart,
  service: string,
  serverEnv: string,
): {
  plan: Plan;
  command: string;
  cwd: string;
  hooks: { setup: string } | null;
  setup: Record<string, string>;
} {
  const { start, top, packages, home, server } = project;
  const { pkg } = server;
  const appDir = path.join(top, pkg.folder);
  const configDir = pkg === home ? appDir : top;
  const lack = server.start.expo && expoFolderSeen(top, pkg.folder);
  if (lack) throw new CantWorkOut(start, lack.found, lack.fix);
  const install = installing(project, pkg);
  const installFrom = path.relative(configDir, install.dir);
  const others = otherWorktrees(top);
  const envFolders = [...new Set([pkg.folder, ''])];
  const args = server.start.expo === null ? server.start.args : portFlag(service);
  const command = startCommand(install.manager, server.start.script, args, serverEnv);
  const app = appIn(project, path.relative(top, configDir), [{ folder: pkg.folder, start: command }]);
  const signs = signsOf(app, true);
  const data = guessData(app, signs);
  const cwd = path.relative(configDir, appDir);
  const manifest = path.posix.join(pkg.folder, 'package.json');
  const setup = {
    ...(data.mark === undefined ? {} : { database: data.mark }),
    signin: signs.signin.length > 0 ? 'open' : 'none',
    guide: 'open',
  };
  const missing = install.plugAndPlay ? 'node_modules and .pnp.cjs are' : 'node_modules is';
  const guesses: Guess[] = [
    { what: 'start', value: command, from: `the ${server.start.script} script in ${manifest}: ${server.start.command}` },
    ...(install.command === null
      ? []
      : [{ what: 'install', value: `${install.command}, only when ${missing} missing`, from: install.source }]),
    { what: 'database', value: data.value, from: data.from },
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
    advice:
      data.mark === undefined
        ? `if the lanes do share data, set setup.database to "shared" in ${CONFIG_FILE}, so up and doctor say so every time`
        : null,
    notes: [
      ...(unseen === null ? [] : [unseen]),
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
    runs: `${install.manager} run ${shellQuote(server.start.script)}`,
    missingEnv,
    installs: { manager: install.manager, command: install.command, dir: install.dir },
    scrub: text => scrubbed(text, commands),
  };
  const hooks = install.command === null ? null : { setup: installHook(install.command, installFrom, install.plugAndPlay) };
  return { plan, command, cwd, hooks, setup };
}
