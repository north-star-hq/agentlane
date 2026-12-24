import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { systemProcesses } from '../../src/processes.ts';
import { readRegistryStatus, readScreens } from '../../src/registry/registry.ts';
import type { LaneScreen } from '../../src/registry/screens.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import { BUNDLE, CONFIG, registry, type World } from './up-world.ts';

export const SMALL = 'iPhone SE (3rd generation)';

const says = (step: string) => `echo "${step} $AGENTLANE_ON $AGENTLANE_DEVICE" >> hooks.log`;

/** A project whose hooks write down the phone they run for. */
export const PROJECT = {
  ...CONFIG,
  app: { ...CONFIG.app, android: { output: 'build/app.apk' } },
  hooks: {
    setup: 'mkdir -p node_modules',
    build: `${says('build')}; if [ "$AGENTLANE_PLATFORM" = android ]; then mkdir -p build && printf ${BUNDLE} > build/app.apk; else mkdir -p build/Fake.app && printf ${BUNDLE} > build/Fake.app/bundle-id; fi`,
    signin: says('signin'),
  },
};
export const UNCACHED = { ...PROJECT, buildCache: undefined };

export async function call(
  w: World,
  args: string[],
  over: Parameters<World['deps']>[0] = {},
): Promise<{ code: number; said: string }> {
  const out: string[] = [];
  const deps = { ...w.deps(over), log: (line: string) => out.push(`${line}\n`) };
  const [command = '', ...rest] = args;
  const code = await runUpCommand(command, rest, deps, text => out.push(text));
  return { code, said: out.join('') };
}

export async function ok(w: World, ...args: string[]): Promise<string> {
  const { code, said } = await call(w, args);
  assert.equal(code, 0, said);
  return said;
}

export async function lane(w: World): Promise<string> {
  const { said } = await registry(w, 'status', ['--json']);
  return (JSON.parse(said) as { lanes: { id: string }[] }).lanes[0]?.id ?? '';
}

export async function phones(w: World): Promise<Record<string, LaneScreen>> {
  return Object.fromEntries(readScreens(w.state, await lane(w)).map(s => [s.name, s]));
}

export const hooks = (w: World) =>
  fs.existsSync(path.join(w.project, 'hooks.log')) ? w.read('hooks.log').trim().split('\n') : [];
export const ran = (w: World, step: string) => hooks(w).filter(l => l.startsWith(`${step} `));

export function settings(w: World, change: object): void {
  const file = path.join(w.state, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ ...(JSON.parse(fs.readFileSync(file, 'utf8')) as object), ...change }));
}

/** Signs `who` in to the app on a simulator by hand: a session in the app's own data, and a token in the keychain. */
export function signInByHand(w: World, udid: string, who: string): void {
  const phone = w.sim.get(udid);
  const app = phone.apps.get(BUNDLE);
  assert.ok(app, 'the app is not installed');
  app.defaults.set('session', who);
  phone.defaultsOutside.set(BUNDLE, new Map([['token', who]]));
  phone.keychain.add(who);
}

export function signedIn(w: World, udid: string): (string | undefined)[] {
  const phone = w.sim.get(udid);
  const outside = phone.defaultsOutside.get(BUNDLE)?.values() ?? [];
  return [phone.apps.get(BUNDLE)?.defaults.get('session'), ...outside, ...phone.keychain];
}

/** Has another session's lane take the free phone the pool gives first to an `up` with `options`, and returns that phone's id and what ends the lane. */
export async function elsewhere(w: World, ...options: string[]): Promise<{ udid: string; end: () => Promise<void> }> {
  const mine = await lane(w);
  const { code, said } = await call(w, ['up', ...options], { owner: process.ppid });
  assert.equal(code, 0, said);
  const their = readRegistryStatus({ dir: w.state, processes: systemProcesses }).lanes.find(l => l.id !== mine && l.device);
  assert.ok(their?.device);
  const end = async () => {
    assert.equal((await registry(w, 'release', ['--lane', their.id, '--force'])).code, 0);
  };
  return { udid: their.device.id, end };
}
