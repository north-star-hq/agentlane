import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { SimTools } from '../devices/tools.ts';
import { CLI } from '../name.ts';
import type { WorkedOutIos } from '../project/detect.ts';
import { readText } from '../project/worktree.ts';
import type { EnvDeps } from './deps.ts';
import { FirstUpFailed, iosConfig, writeFirst, type FirstUp } from './first-up.ts';

/** How long an app may take to bundle its JavaScript for the first time. */
const BUNDLE_MS = 300_000;
/** How long the app must keep running after its launch: one that lacks something native ends within a moment of it. */
const STEADY_MS = 5000;
const SHOWN_LINES = 12;

/** What to say as Expo's iOS app starts to build for a lane whose files are in `dir`, which holds what a build that was cut off left. */
export function expoBuildNote(dir: string): string {
  return fs.existsSync(path.join(dir, 'expo-ios'))
    ? 'an earlier up was cut off in this iOS build, so this one goes on from where that stopped'
    : 'building the iOS app, which takes minutes. Later lanes reuse the build until the native code changes';
}

/** The bundle id a built iOS app says it has; null when it can't be read. */
function bundleIdOf(app: string): string | null {
  const plist = path.join(app, 'Info.plist');
  const text = readText(plist);
  if (!text.startsWith('bplist'))
    return /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/.exec(text)?.[1]?.trim() ?? null;
  const read = spawnSync('plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plist], { encoding: 'utf8' });
  return read.status === 0 && read.stdout.trim() !== '' ? read.stdout.trim() : null;
}

/** Takes the app's bundle id from the build, which plugins and the project's app config have a say in. */
export function takeBundleId(first: FirstUp<WorkedOutIos>, app: string): void {
  const id = bundleIdOf(app);
  if (id === null) throw new FirstUpFailed(`the build ${app} has no bundle id in its Info.plist`, `run ${CLI} up again`);
  first.config = iosConfig(first.plan, id);
}

async function answerOf(url: string, headers: Record<string, string> = {}): Promise<{ ok: boolean; text: string }> {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(BUNDLE_MS) });
  return { ok: response.ok, text: await response.text() };
}

function errorIn(text: string): string {
  try {
    const { message, error } = JSON.parse(text) as { message?: unknown; error?: unknown };
    return [message, error].find(one => typeof one === 'string') ?? text;
  } catch {
    return text;
  }
}

const shownLines = (text: string) =>
  stripVTControlCharacters(text)
    .trim()
    .split('\n')
    .slice(0, SHOWN_LINES)
    .map(line => `  | ${line}`)
    .join('\n');

/** Has the lane's Metro bundle the app's JavaScript, as the app will ask it to; throws with Metro's error when it can't. */
export async function bundleCode(first: FirstUp<WorkedOutIos>, port: number): Promise<string> {
  const server = `http://localhost:${String(port)}`;
  const refuse = (text: string): never => {
    throw new FirstUpFailed(
      first.plan.scrub(`the app's JavaScript doesn't bundle for iOS:\n${shownLines(errorIn(text))}`),
      `fix what Metro names, and run ${CLI} up again; the native build is kept`,
    );
  };
  const headers = { 'expo-platform': 'ios', accept: 'application/expo+json,application/json' };
  const manifest = await answerOf(`${server}/`, headers);
  if (!manifest.ok) return refuse(manifest.text);
  const { launchAsset } = JSON.parse(manifest.text) as { launchAsset: { url: string } };
  const { pathname, search } = new URL(launchAsset.url);
  const bundle = await answerOf(`${server}${pathname}${search}`);
  if (!bundle.ok) return refuse(bundle.text);
  return `Metro bundled this worktree's ${pathname.slice(1).replace(/\.bundle$/, '')}`;
}

/** Writes the config once the app still runs a moment after its launch. */
export async function proveApp(deps: EnvDeps, first: FirstUp<WorkedOutIos>, sim: SimTools, udid: string): Promise<string> {
  const { bundleId } = first.config.app ?? {};
  if (bundleId === undefined) throw new Error('a first up for iOS has an app');
  await deps.clock.sleep(STEADY_MS);
  if (!(await sim.appRunning(udid, bundleId))) {
    throw new FirstUpFailed(
      `${bundleId} was built and launched, and ended within ${String(STEADY_MS / 1000)} s`,
      `read its newest report in ~/Library/Logs/DiagnosticReports, fix what it names and run ${CLI} up again`,
    );
  }
  return `${bundleId} keeps running, ${writeFirst(deps, first, first.plan.config(bundleId))}`;
}
