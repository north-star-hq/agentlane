import fs from 'node:fs';
import path from 'node:path';
import { envName } from '../name.ts';
import { shellQuote } from '../registry/format.ts';
import type { Manifest } from './commands.ts';
import type { PlacedPackage } from './install.ts';
import { METRO_SERVICE, type ServerScript } from './scripts.ts';
import { git } from './worktree.ts';

/** The script the hooks below run, whose path `up` gives them in this variable. */
export const EXPO_IOS_ENV = envName('EXPO_IOS');
export const EXPO_IOS_SCRIPT = path.join(import.meta.dirname, '..', '..', 'scripts', 'expo-ios.sh');
const SCRIPT = `sh "$${EXPO_IOS_ENV}"`;
const BUILD = `${SCRIPT} build "$${envName('LOGS')}"`;
const NATIVE_KEY = `${SCRIPT} key`;
const BUILT_APP = '.expo/agentlane/App.app';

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
    fix: `add .expo/ to ${path.posix.join(folder, '.gitignore')}, and run up again`,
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

export function iosLack(pkg: PlacedPackage, start: ServerScript, files: readonly string[], byHand: string): Lack | null {
  const native = path.posix.join(pkg.folder, 'ios');
  if (files.some(file => file.startsWith(`${native}/`))) {
    return {
      found: `${native} is the project's own native code, and up builds only an iOS app that Expo generates, since it can't tell which scheme to build or what its build steps do`,
      fix: byHand,
    };
  }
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
  options: { bundleId: string; start: string; sets: string; cwd: string; readySeconds: number },
): IosParts {
  const { bundleId, start, sets, cwd, readySeconds } = options;
  const run = (command: string) => `${cwd === '' ? '' : `cd ${shellQuote(cwd)} && `}${sets === '' ? '' : `${sets} `}${command}`;
  return {
    app: {
      platform: 'ios',
      bundleId,
      ...(app.scheme === null ? {} : { scheme: app.scheme }),
      launch: app.devClient ? 'dev-client' : 'bundler-pin',
      output: path.posix.join(cwd, BUILT_APP),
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
