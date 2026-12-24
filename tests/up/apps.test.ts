import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import type { Clock } from '../../src/clock.ts';
import { runDriverCommand } from '../../src/driver-cli.ts';
import { identityOf, systemProcesses } from '../../src/processes.ts';
import { parseProjectConfig } from '../../src/project/config.ts';
import type { UsageError } from '../../src/registry/refusal.ts';
import type { LaneScreen } from '../../src/registry/screens.ts';
import { aimUp } from '../../src/up/aim.ts';
import { serversTurnFile } from '../../src/up/idle-bundlers.ts';
import { call, laneIds, lines, LOGIN, phones, screenStates, servers, SITE } from '../support/two-phones.ts';
import { alive, API, CONFIG, METRO, parkIdle, registry, until, world, type World } from '../support/up-world.ts';

const { api, metro } = CONFIG.services;

/** A bundler of its own for one app, on the port that is the service's. */
const bundler = (port: string) => ({ ...metro, start: `AGENTLANE_METRO_PORT="$${port}" exec node metro.mjs` });

const phoneApp = (name: string) => ({
  platform: 'ios',
  bundleId: `com.example.${name}`,
  launch: 'bundler-pin',
  bundler: `${name}-metro`,
  output: `build/${name}/App.app`,
});

const DELIVERY = {
  apps: { shop: { path: '/shop' }, admin: { path: '/admin' }, kitchen: phoneApp('kitchen'), courier: phoneApp('courier') },
  services: {
    api,
    site: SITE,
    'kitchen-metro': bundler('AGENTLANE_KITCHEN_METRO_PORT'),
    'courier-metro': bundler('AGENTLANE_COURIER_METRO_PORT'),
  },
  hooks: {
    setup: 'mkdir -p node_modules',
    build:
      'app=$AGENTLANE_APP_NAME; mkdir -p "build/$app/App.app" && printf "com.example.$app" > "build/$app/App.app/bundle-id"; echo "build $app $AGENTLANE_ON $AGENTLANE_METRO_PORT" >> hooks.log',
    signin: `echo "signin $AGENTLANE_APP_NAME $AGENTLANE_ON \${AGENTLANE_METRO_PORT:-none}" >> hooks.log; echo '${LOGIN}' > "\${AGENTLANE_STORAGE_STATE:-/dev/null}"`,
  },
};

async function ok(w: World, command: string, ...args: string[]): Promise<string> {
  const { code, said } = await call(w, command, args);
  assert.equal(code, 0, said);
  return said;
}

const running = (w: World) => servers(w).map(s => s.split(' ')[0]);

test("one hook serves every app by the app's name and its own bundler's port, and a bundler runs while a phone needs it", async t => {
  const w = world(t);
  phones(w, DELIVERY);
  await ok(w, 'up');
  assert.deepEqual(running(w), ['api', 'site']);
  await ok(w, 'up', '--on', 'kitchen');
  assert.deepEqual(running(w), ['api', 'kitchen-metro', 'site']);
  await ok(w, 'up', '--on', 'courier');
  const [lane = ''] = laneIds(w);
  await ok(w, 'exec', '--on', 'shop', '--', 'sh', '-c', 'env > ports.log');
  await ok(w, 'exec', '--', 'sh', '-c', 'echo "${AGENTLANE_APP_NAME:-none} ${AGENTLANE_METRO_PORT:-none}" > unnamed.log');
  assert.deepEqual(lines(w, 'unnamed.log'), ['none none'], 'a command for no one app got the values of one');
  const port = (name: string) => new RegExp(`^AGENTLANE_${name}_METRO_PORT=(\\d+)$`, 'm').exec(w.read('ports.log'))?.[1] ?? '';
  assert.notEqual(port('KITCHEN'), port('COURIER'));
  assert.deepEqual(lines(w, 'hooks.log'), [
    'signin shop shop none',
    `build kitchen kitchen ${port('KITCHEN')}`,
    `signin kitchen kitchen ${port('KITCHEN')}`,
    `build courier courier ${port('COURIER')}`,
    `signin courier courier ${port('COURIER')}`,
  ]);

  const before = servers(w);
  const given = await registry(w, 'release', ['--on', 'kitchen']);
  assert.equal(given.code, 0, given.said);
  assert.match(given.said, /stopped kitchen-metro .*, which only kitchen loads from\n/);
  assert.deepEqual(
    servers(w),
    before.filter(s => !s.startsWith('kitchen-metro ')),
  );
  const restarted = await call(w, 'restart', ['kitchen-metro']);
  assert.equal(restarted.code, 2, restarted.said);
  assert.match(restarted.said, /has no phone up for it\n.* up --on kitchen /);
  await parkIdle(w, lane);
  assert.equal((await registry(w, 'release', ['--on', 'courier'])).code, 0);
  assert.match(await ok(w, 'exec', '--', 'true'), /bringing back services api, site\n/);
  assert.deepEqual(running(w), ['api', 'site']);
  assert.doesNotMatch(await ok(w, 'doctor'), /kitchen-metro/);
});

test('up --app opens a second browser on the app it names, as the refusal of a platform that several apps fit says to', async t => {
  const w = world(t);
  phones(w, { apps: { shop: { path: '/shop' }, admin: { path: '/admin' } }, services: { site: SITE } });
  await ok(w, 'up');
  const unsaid = await call(w, 'up', ['--on', 'seller', '--platform', 'web']);
  assert.equal(unsaid.code, 2, unsaid.said);
  assert.match(unsaid.said, /to fix: run \S+ up --on seller --app shop, or \S+ up --on seller --app admin\n/);
  await ok(w, 'up', '--on', 'seller', '--app', 'admin');
  const script = 'echo "$AGENTLANE_ON $AGENTLANE_APP_NAME ${AGENTLANE_WEB_URL##*/}" > seen.log';
  await ok(w, 'exec', '--on', 'seller', '--', 'sh', '-c', script);
  assert.deepEqual(lines(w, 'seen.log'), ['seller admin admin']);
  const [lane = ''] = laneIds(w);
  assert.deepEqual(screenStates(w, lane), ['shop running', 'seller running']);
});

test('once the app of a phone that is up has left the config, exec, up and reset-app each say so with the commands that go on', async t => {
  const w = world(t);
  const { kitchen, courier, ...sites } = DELIVERY.apps;
  phones(w, { ...DELIVERY, apps: { ...sites, kitchen } });
  await ok(w, 'up', '--on', 'kitchen');
  w.write({ ...DELIVERY, apps: { ...sites, courier } });
  const gone =
    /lists no app kitchen; its apps are shop, admin, and courier.*\n.*to fix: run \S+ release --on kitchen, .* keeps the lane; then run \S+ up --platform ios, which brings up courier\n/;
  assert.match(await ok(w, 'exec', '--', 'true'), gone);
  const up = await call(w, 'up', ['--on', 'kitchen']);
  assert.equal(up.code, 2, up.said);
  assert.match(up.said, gone);
  const said: string[] = [];
  const say = (text: string) => said.push(text);
  const { env, cwd, devices } = w.deps();
  const streams = { stdin: new PassThrough(), output: new PassThrough(), stdout: say, stderr: say };
  const deps = { env, cwd, devices, processes: systemProcesses, sim: w.sim, ...streams };
  assert.equal(await runDriverCommand('device', ['reset-app', '--on', 'kitchen'], deps), 1, said.join(''));
  assert.match(said.join(''), gone);

  const released = await registry(w, 'release', ['--on', 'kitchen']);
  assert.equal(released.code, 0, released.said);
  await ok(w, 'up', '--platform', 'ios');
  assert.doesNotMatch(await ok(w, 'exec', '--', 'true'), /lists no app/);
});

/** A project whose one app is `bundleId`, launched with the api's address under `dial` in its defaults. */
const oneApp = (bundleId: string, dial = 'apiBaseUrl') => ({
  ...CONFIG,
  app: { ...CONFIG.app, bundleId, launch: 'bundler-pin' },
  services: { ...CONFIG.services, api: { ...api, dial: { argument: `-${dial}` } } },
  hooks: {
    setup: 'mkdir -p node_modules && test ! -e no-setup',
    build: `mkdir -p build/Fake.app && printf ${bundleId} > build/Fake.app/bundle-id`,
  },
  buildCache: undefined,
});

const FIRST = 'com.example.first';
const defaultsOf = (w: World, bundleId: string) => {
  const phone = [...w.sim.devices.values()].find(d => d.apps.has(bundleId));
  return Object.fromEntries(phone?.apps.get(bundleId)?.defaults ?? []);
};

test("an app that takes over another's phone clears what the first was launched with, also after an up that failed, and nothing else", async t => {
  const w = world(t);
  w.write(oneApp(FIRST));
  await ok(w, 'up');
  const pinned = { RCT_jsLocation: `localhost:${String(METRO)}`, apiBaseUrl: `http://localhost:${String(API)}` };
  assert.deepEqual(defaultsOf(w, FIRST), pinned);
  for (const phone of w.sim.devices.values()) phone.apps.get(FIRST)?.defaults.set('theme', 'dark');
  w.write(oneApp('com.example.second', 'theme'));
  fs.writeFileSync(path.join(w.project, 'no-setup'), '');
  assert.equal((await call(w, 'up')).code, 1);
  fs.rmSync(path.join(w.project, 'no-setup'));
  await ok(w, 'up');
  assert.deepEqual(defaultsOf(w, FIRST), { theme: 'dark' });
  assert.deepEqual(defaultsOf(w, 'com.example.second'), {
    RCT_jsLocation: pinned.RCT_jsLocation,
    theme: pinned.apiBaseUrl,
  });
});

test('a phone given back while another app takes it over is left alone from then on', async t => {
  const w = world(t);
  w.write(oneApp(FIRST));
  await ok(w, 'up');
  w.write(oneApp('com.example.second'));
  const read = w.sim.readAppDefault.bind(w.sim);
  let since = -1;
  w.sim.readAppDefault = async (udid, bundleId, key) => {
    const value = await read(udid, bundleId, key);
    if (since === -1 && bundleId === FIRST) {
      since = 0;
      assert.equal((await registry(w, 'release', ['--on', 'ios'])).code, 0);
      since = w.sim.calls.length;
    }
    return value;
  };
  const up = await call(w, 'up');
  assert.equal(up.code, 2, up.said);
  assert.match(up.said, /since it was given back, so nothing more is done on it/);
  assert.deepEqual(w.sim.calls.slice(since), []);
});

test('a bundler runs as long as a phone was opened on it, whatever the config says since, and doctor says so', async t => {
  const w = world(t);
  const { kitchen, courier, ...sites } = DELIVERY.apps;
  phones(w, { ...DELIVERY, apps: { ...sites, kitchen: { ...kitchen, bundler: 'courier-metro' }, courier } });
  await ok(w, 'up', '--on', 'kitchen,courier');
  w.write(DELIVERY);
  assert.equal((await registry(w, 'release', ['--on', 'courier'])).code, 0);
  assert.ok(running(w).includes('courier-metro'), 'the bundler that kitchen loads from was stopped');
  const { said } = await call(w, 'doctor');
  assert.match(
    said,
    /^warn {2}service courier-metro: still runs, since kitchen was opened on it, .*\n +fix: \S+ up --on kitchen /m,
  );
  const moved = await ok(w, 'up', '--on', 'kitchen');
  assert.match(moved, /stopped courier-metro .*, which only courier loads from/);

  w.write({ ...DELIVERY, apps: { ...sites, cook: { ...kitchen, bundleId: 'com.example.cook' }, courier } });
  await ok(w, 'up', '--on', 'shop');
  assert.ok(running(w).includes('kitchen-metro'), 'the bundler of a renamed app was stopped under its phone');
  assert.equal((await registry(w, 'release', ['--on', 'kitchen'])).code, 0);
  assert.deepEqual(running(w), ['api', 'site']);
});

test('a bundler that a release had to leave running is said to be, and any up of the lane stops it, one that fails too', async t => {
  const w = world(t);
  phones(w, { ...DELIVERY, hooks: { ...DELIVERY.hooks, setup: 'mkdir -p node_modules && test ! -e no-setup' } });
  await ok(w, 'up', '--on', 'shop,kitchen');
  const [id = ''] = laneIds(w);
  const turn = serversTurnFile(w.state, id);
  fs.writeFileSync(turn, JSON.stringify(identityOf(systemProcesses, process.ppid)));
  let now = Date.now();
  const clock: Clock = {
    now: () => now,
    sleep: ms => {
      now += ms;
      return Promise.resolve();
    },
  };
  const given = await registry(w, 'release', ['--on', 'kitchen'], { clock });
  assert.equal(given.code, 0, given.said);
  assert.match(given.said, /kitchen-metro, which only kitchen loads from, still runs, since another call \(pid \d+\)/);
  assert.match(await ok(w, 'doctor'), /^warn {2}service kitchen-metro: still runs, and no phone or browser/m);
  fs.rmSync(turn);
  fs.writeFileSync(path.join(w.project, 'no-setup'), '');
  assert.equal((await call(w, 'up', ['--on', 'shop'])).code, 1);
  assert.deepEqual(running(w), ['api', 'site']);
});

test("a phone goes by its own folder's config: up by its name from another folder says where to run it, and opens no other app on it", async t => {
  const w = world(t);
  const up = (service: object) => ({ ...service, cwd: '..' });
  const of = (name: 'kitchen' | 'courier') => ({
    services: { api: up(api), [`${name}-metro`]: up(DELIVERY.services[`${name}-metro`]) },
    hooks: { build: `mkdir -p build/${name}/App.app && printf com.example.${name} > build/${name}/App.app/bundle-id` },
  });
  const configs = {
    kitchens: { apps: { kitchen: phoneApp('kitchen') }, ...of('kitchen') },
    couriers: { app: phoneApp('courier'), ...of('courier') },
  };
  fs.rmSync(path.join(w.project, 'agentlane.json'));
  for (const [folder, config] of Object.entries(configs)) {
    fs.mkdirSync(path.join(w.project, folder));
    fs.writeFileSync(path.join(w.project, folder, 'agentlane.json'), JSON.stringify(config));
  }
  const at = (folder: string) => ({ cwd: path.join(w.project, folder) });
  const first = await call(w, 'up', ['--on', 'kitchen'], at('kitchens'));
  assert.equal(first.code, 0, first.said);
  const named = await call(w, 'up', ['--on', 'kitchen'], at('couriers'));
  assert.equal(named.code, 2, named.said);
  assert.match(named.said, /\nto fix: run cd \S+\/kitchens && \S.* up --on kitchen\n/);
  assert.doesNotMatch(named.said, /release/);
  const plain = await call(w, 'up', [], at('couriers'));
  assert.equal(plain.code, 0, plain.said);
  const apps = [...w.sim.devices.values()].map(d => [...d.apps.keys()].join()).sort();
  assert.deepEqual(apps, ['com.example.courier', 'com.example.kitchen']);
});

test('doctor names the up of the website that a dead server is for, and exec without a lane the one up for all it is for', async t => {
  const w = world(t);
  const { kitchen, courier } = DELIVERY.apps;
  phones(w, { ...DELIVERY, apps: { kitchen, courier, admin: { service: 'courier-metro' } } });
  const without = await call(w, 'exec', ['--on', 'kitchen,admin', '--', 'true']);
  assert.match(without.said, / up --on kitchen,admin /);
  await ok(w, 'up', '--on', 'kitchen,admin');
  const pid = w.processes().find(p => p.service === 'courier-metro')?.pid ?? 0;
  process.kill(-pid, 'SIGKILL');
  await until(() => !alive(pid));
  const { said } = await call(w, 'doctor');
  assert.match(said, /^ {2}service courier-metro: \S+ up --on admin /m);
});

test('the commands a refusal prints for a platform that several apps fit each open that app there, whatever the lane has', () => {
  const both = (name: string) => ({ ...phoneApp(name), android: {} });
  const { 'kitchen-metro': one, 'courier-metro': two } = DELIVERY.services;
  const raw = {
    apps: { kitchen: both('kitchen'), courier: both('courier') },
    services: { 'kitchen-metro': one, 'courier-metro': two },
  };
  const config = parseProjectConfig(raw, '/repo/agentlane.json');
  const has = (name: string, platform: 'ios' | 'android', app: string) =>
    ({ name, platform, app, own: false, row: { id: '1a2b3c4d' }, state: 'running', park: null }) as unknown as LaneScreen;
  const cases = [
    { platform: 'ios', lane: [has('kitchen', 'android', 'kitchen')] },
    {
      platform: 'android',
      lane: [has('kitchen', 'ios', 'kitchen'), has('one', 'android', 'courier'), has('two', 'android', 'courier')],
    },
  ] as const;
  for (const { platform, lane } of cases) {
    let fix = '';
    try {
      aimUp(config, { platform }, lane);
    } catch (error) {
      fix = (error as UsageError).fix;
    }
    const opened = [...fix.matchAll(/ up ((?:--\w+ \w+ ?)+)/g)].map(([, options = '']) => {
      const asked: Record<string, string> = {};
      for (const [, option = '', value = ''] of options.matchAll(/--(\w+) (\w+)/g)) asked[option] = value;
      const { config: view } = aimUp(config, asked, lane);
      return [view.platform, view.appName];
    });
    const couriers = platform === 'ios' ? 1 : 2;
    assert.deepEqual(opened, [[platform, 'kitchen'], ...Array<string[]>(couriers).fill([platform, 'courier'])], fix);
  }
});

test("exec says nothing of a phone that was only claimed, and gives an app that isn't up its own up", async t => {
  const w = world(t);
  phones(w, DELIVERY);
  assert.equal((await registry(w, 'claim', [])).code, 0);
  assert.doesNotMatch(await ok(w, 'exec', '--', 'true'), /to fix/);
  await ok(w, 'up', '--on', 'kitchen');
  const unknown = await call(w, 'exec', ['--on', 'courier', '--', 'true']);
  assert.equal(unknown.code, 2, unknown.said);
  assert.match(unknown.said, /to fix: .* up --on courier /);
});

test('one of two phones of an app that fails to come up is named as the lane has it', async t => {
  const w = world(t);
  const { kitchen } = DELIVERY.apps;
  const build = `test "$AGENTLANE_PLATFORM" = ios && ${DELIVERY.hooks.build}`;
  phones(w, {
    ...DELIVERY,
    apps: { kitchen: { ...kitchen, android: { output: 'build/kitchen.apk' } }, courier: DELIVERY.apps.courier },
    hooks: { ...DELIVERY.hooks, build },
  });
  const { said } = await call(w, 'up', ['--platform', 'ios,android', '--app', 'kitchen']);
  assert.match(said, /kitchen is ready, and kitchen-android is NOT ready/);
});
