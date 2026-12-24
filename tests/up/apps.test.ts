import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { runDriverCommand } from '../../src/driver-cli.ts';
import { systemProcesses } from '../../src/processes.ts';
import { call, laneIds, lines, LOGIN, phones, screenStates, servers, SITE } from '../support/two-phones.ts';
import { API, CONFIG, METRO, parkIdle, registry, world, type World } from '../support/up-world.ts';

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
  await ok(w, 'exec', '--', 'true');
  assert.deepEqual(running(w), ['api', 'courier-metro', 'site']);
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

test('an app that takes over the phone of another leaves neither the bundler pin nor the server address of the first there', async t => {
  const w = world(t);
  const config = (bundleId: string) => {
    const build = `mkdir -p build/Fake.app && printf ${bundleId} > build/Fake.app/bundle-id`;
    const app = { ...CONFIG.app, bundleId, launch: 'bundler-pin' };
    return { ...CONFIG, app, hooks: { ...CONFIG.hooks, build }, buildCache: undefined };
  };
  w.write(config('com.example.first'));
  await ok(w, 'up');
  const phone = [...w.sim.devices.values()].find(d => d.apps.has('com.example.first'));
  const held = (bundleId: string) => Object.fromEntries(phone?.apps.get(bundleId)?.defaults ?? []);
  const pinned = { RCT_jsLocation: `localhost:${String(METRO)}`, apiBaseUrl: `http://localhost:${String(API)}` };
  assert.deepEqual(held('com.example.first'), pinned);
  w.write(config('com.example.second'));
  await ok(w, 'up');
  assert.deepEqual([held('com.example.first'), held('com.example.second')], [{}, pinned]);
});
