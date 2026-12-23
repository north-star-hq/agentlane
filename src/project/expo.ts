import fs from 'node:fs';
import path from 'node:path';
import { jsonObjectAt } from '../agents/claude-plugin.ts';
import { CLI, envName } from '../name.ts';
import { shellQuote } from '../registry/format.ts';
import { shellLine, type Manifest } from './commands.ts';
import type { ProjectConfig } from './config.ts';
import type { PlacedPackage } from './install.ts';
import { METRO_SERVICE, readScript, type ServerScript } from './scripts.ts';
import { git, lines, readText } from './worktree.ts';

/** The script the hooks below run, whose path `up` gives them in this variable. */
export const EXPO_IOS_ENV = envName('EXPO_IOS');
export const EXPO_IOS_SCRIPT = path.join(import.meta.dirname, '..', '..', 'scripts', 'expo-ios.sh');
const SCRIPT = `sh "$${EXPO_IOS_ENV}"`;
const BUILD = `${SCRIPT} build "$${envName('LOGS')}"`;
const NATIVE_KEY = `${SCRIPT} key`;
/** The first Expo with a fingerprint of its native code. */
const FINGERPRINTED = 52;

const DYNAMIC_CONFIG = ['app.config.ts', 'app.config.js', 'app.config.mjs', 'app.config.cjs'];
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*$/;

/** What stops `up` from starting an Expo project by itself, as a clause, and what to do about it. */
export interface Lack {
  found: string;
  fix: string;
}

export interface ExpoApp {
  /** The id its iOS app is built with, where app.json says; Expo decides it during the build otherwise. */
  bundleId: string | null;
  /** The scheme its links open with, where app.json says both that and the id. */
  scheme: string | null;
  /** Whether it has Expo's development client, which loads its code another way than a plain debug build. */
  devClient: boolean;
}

function objectOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function dependencies(manifest: Manifest): Record<string, unknown> {
  return { ...objectOf(manifest.devDependencies), ...objectOf(manifest.dependencies) };
}

function readAppConfig(pkg: PlacedPackage): Record<string, unknown> {
  if (DYNAMIC_CONFIG.some(file => pkg.read(file) !== '')) return {};
  try {
    const read = objectOf(JSON.parse(pkg.read('app.json')));
    return objectOf(read.expo ?? read);
  } catch {
    return {};
  }
}

export function readExpoApp(pkg: PlacedPackage): ExpoApp {
  const config = readAppConfig(pkg);
  const id = objectOf(config.ios).bundleIdentifier;
  const bundleId = typeof id === 'string' ? id : null;
  const scheme: unknown = [config.scheme].flat()[0];
  return {
    bundleId,
    scheme: bundleId !== null && typeof scheme === 'string' && SCHEME.test(scheme) ? scheme : null,
    devClient: 'expo-dev-client' in dependencies(pkg.manifest),
  };
}

/** What stops both of an Expo project's apps: its dev server writes to a folder that git would then show as new. */
export function expoFolderSeen(top: string, folder: string): Lack | null {
  const inside = path.posix.join(folder, '.expo', 'README.md');
  if (!fs.existsSync(path.join(top, '.git')) || git(top, ['check-ignore', '-q', inside]) !== null) return null;
  return {
    found: `Expo keeps its working files in ${path.posix.join(folder, '.expo')}, and git here doesn't ignore that folder`,
    fix: `add .expo/ to ${path.posix.join(folder, '.gitignore')}, and run ${CLI} up again`,
  };
}

export function webLack(pkg: PlacedPackage): Lack | null {
  const has = dependencies(pkg.manifest);
  const missing = ['react-dom', 'react-native-web'].filter(name => !(name in has));
  const { platforms } = readAppConfig(pkg);
  const left = Array.isArray(platforms) && !platforms.includes('web');
  if (missing.length === 0 && !left) return null;
  return {
    found: left ? 'app.json leaves the web out of its platforms' : `it has no ${missing.join(' and ')}, which its web app needs`,
    fix: left ? 'add web to platforms in app.json' : 'npx expo install react-dom react-native-web',
  };
}

/** The major version of the Expo that `dir` has installed, or else asks for; null when neither says. */
function expoMajor(dir: string): number | null {
  let above = dir;
  while (!fs.existsSync(path.join(above, 'node_modules/expo')) && path.dirname(above) !== above) above = path.dirname(above);
  const installed = jsonObjectAt(path.join(above, 'node_modules/expo/package.json'))?.version;
  const asked = dependencies(jsonObjectAt(path.join(dir, 'package.json')) ?? {}).expo;
  const version = [installed, asked].find(one => typeof one === 'string') ?? '';
  const major = /^[~^>=v\s]*(\d+)/.exec(version)?.[1];
  return major === undefined ? null : Number(major);
}

/** What stops `up` from building the iOS app of the Expo project in `dir` from a copy that Expo generates `ios` in. */
function buildLack(dir: string, ownBuild: string): Lack | null {
  const native = git(dir, ['ls-files', '--cached', '--others', '--exclude-standard', '--', 'ios']);
  if (native === null) {
    return {
      found: `${dir} is in no git repository, and up builds an iOS app from the files git lists and keeps the build in the repository`,
      fix: `run git init in ${dir}`,
    };
  }
  if (lines(native).some(file => fs.existsSync(path.join(dir, file)))) {
    return {
      found: `${path.join(dir, 'ios')} is the project's own native code, and up builds only an iOS app that Expo generates, since it can't tell which scheme to build or what its build steps do`,
      fix: `if Expo generated that folder, add /ios to ${path.join(dir, '.gitignore')}. If it is the project's own, ${ownBuild}`,
    };
  }
  const major = expoMajor(dir);
  if (major !== null && major < FINGERPRINTED) {
    return {
      found: `Expo ${String(major)} has no fingerprint of its native code, which up tells one build from another by`,
      fix: `upgrade the project to Expo ${String(FINGERPRINTED)} or later`,
    };
  }
  return null;
}

const bundlerOf = (config: ProjectConfig) => config.services.find(service => service.name === config.app?.bundler);

/** The folder of the Expo project whose iOS app the build `up` wrote in this config makes; null for any other build. */
function expoFolder(config: ProjectConfig): string | null {
  if (config.app?.platform !== 'ios' || !isExpoBuild(config.hooks.build)) return null;
  return bundlerOf(config)?.cwd ?? config.dir;
}

/** What has come to stop the build of an Expo project's iOS app that `up` wrote in this config. */
export function expoBuildLack(config: ProjectConfig): Lack | null {
  const dir = expoFolder(config);
  if (dir === null) return null;
  const own = `put its build in hooks.build in ${config.file}, the .app that makes in app.output, and the files under ios in buildCache.inputs`;
  return buildLack(dir, own);
}

/**
 * The variables that the package script which starts Metro sets, for a shell to read. The app config may read them, so the
 * build gets them too. The config `up` writes leaves them out, since one may be a secret.
 */
export function expoStartVariables(config: ProjectConfig): string {
  const dir = expoFolder(config);
  const script = / run ([\w:.-]+)/.exec(bundlerOf(config)?.start ?? '')?.[1];
  const manifest = dir === null ? null : jsonObjectAt(path.join(dir, 'package.json'));
  if (dir === null || script === undefined || manifest === null) return '';
  const read = readScript({ manifest, read: file => readText(path.join(dir, file)) }, script);
  return read?.kind === 'server' ? shellLine(read.expo?.sets ?? []) : '';
}

export function iosLack(top: string, pkg: PlacedPackage, start: ServerScript, byHand: string): Lack | null {
  const { platforms } = readAppConfig(pkg);
  if (Array.isArray(platforms) && !platforms.includes('ios'))
    return { found: 'app.json leaves iOS out of its platforms', fix: 'add ios to platforms in app.json' };
  const lack = buildLack(path.join(top, pkg.folder), byHand);
  if (lack !== null) return lack;
  const loader = start.expo?.loader ?? null;
  if (loader !== null) {
    return {
      found: `the ${start.script} script gets its variables through ${loader}, and the iOS build may need them too`,
      fix: byHand,
    };
  }
  return null;
}

export interface IosParts {
  app: object;
  services: object;
  build: string;
  preconditions: object[];
  buildCache: object;
}

/** The parts of a config that build, start and launch an Expo project's iOS app; `cwd` is its folder from the config's. */
export function iosParts(
  app: ExpoApp,
  options: { bundleId: string; start: string; cwd: string; readySeconds: number },
): IosParts {
  const { bundleId, start, cwd, readySeconds } = options;
  const run = (command: string) => `${cwd === '' ? '' : `cd ${shellQuote(cwd)} && `}${command}`;
  return {
    app: {
      platform: 'ios',
      bundleId,
      ...(app.scheme === null ? {} : { scheme: app.scheme }),
      launch: app.devClient ? 'dev-client' : 'bundler-pin',
    },
    services: {
      [METRO_SERVICE]: {
        type: METRO_SERVICE,
        start,
        ...(cwd === '' ? {} : { cwd }),
        ready: { kind: 'http', path: '/status', body: 'packager-status:running' },
        timeoutSeconds: readySeconds,
      },
    },
    build: run(BUILD),
    preconditions: [
      {
        name: 'CocoaPods',
        run: 'command -v pod',
        fix: 'install CocoaPods: brew install cocoapods',
        platforms: ['ios'],
      },
    ],
    buildCache: { inputs: [{ kind: 'command', run: run(NATIVE_KEY), platforms: ['ios'] }], cacheableVariants: ['Debug'] },
  };
}

/** Whether a build hook runs the script that builds an Expo project's iOS app, as the one `up` writes does. */
export function isExpoBuild(hook: string | undefined): boolean {
  return hook?.includes(EXPO_IOS_ENV) ?? false;
}
