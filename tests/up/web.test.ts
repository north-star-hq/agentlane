import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { CLI } from '../../src/name.ts';
import { systemProcesses } from '../../src/processes.ts';
import { tcpProbe } from '../../src/registry/ports.ts';
import { readRegistryStatus } from '../../src/registry/registry.ts';
import { UsageError } from '../../src/registry/refusal.ts';
import { runRegistryCommand } from '../../src/registry-cli.ts';
import { realServiceSystem } from '../../src/services/system.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import { laneDir, readUpRecord } from '../../src/up/lane-files.ts';
import { up } from '../../src/up/up.ts';
import { alive, CONFIG, failures, OPTIONS, parkIdle, registry, until, WEB, world, type World } from '../support/up-world.ts';

const SITE_SERVER = `import { createServer } from 'node:http';
createServer((req, res) => res.end(req.url === '/health' ? 'ok' : 'page ' + req.url))
  .listen(Number(process.env.AGENTLANE_SITE_PORT), '127.0.0.1');
`;

const LOGIN = JSON.stringify({
  cookies: [
    { name: 'sid', value: 'x', domain: 'localhost', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' },
  ],
  origins: [],
});

const SITE = { type: 'web', start: 'exec node site.mjs', ready: { kind: 'http', path: '/health' }, timeoutSeconds: 10 };

const WEB_ONLY = {
  web: { path: '/admin' },
  services: { site: SITE },
  hooks: {
    setup: "env | grep -E '^AGENTLANE_(PLATFORM|WEB_URL|DEVICE)=' | sort > setup.env",
    teardown: 'echo "teardown $AGENTLANE_LANE" >> trace.log',
  },
  preconditions: [
    { name: 'a mobile-only check', run: 'false', fix: 'never runs for web', platforms: ['ios', 'android'] },
    { name: 'a web check', run: 'true', fix: 'none', platforms: ['web'] },
  ],
};

function setUp(w: World, config: unknown = WEB_ONLY): void {
  fs.writeFileSync(path.join(w.project, 'site.mjs'), SITE_SERVER);
  w.write(config);
}

test("up on a web-only project claims ports and no device, runs setup, starts its services, and ends on doctor with the web app's URL", async t => {
  const w = world(t);
  setUp(w);
  const result = await up(w.deps(), OPTIONS);
  assert.equal(result.doctor.ok, true, `${failures(result)}\n${w.lines.join('\n')}`);
  const url = `http://localhost:${String(WEB)}/admin`;
  assert.equal(result.platform, 'web');
  assert.equal(result.lane.device, null);
  assert.equal(result.build, null);
  assert.equal(result.url, url);
  assert.equal(await (await fetch(url)).text(), 'page /admin');
  assert.deepEqual(w.read('setup.env').trim().split('\n'), ['AGENTLANE_PLATFORM=web', `AGENTLANE_WEB_URL=${url}`]);
  assert.equal(result.env.AGENTLANE_WEB_URL, url);
  assert.deepEqual(w.sim.calls, [], 'a web up touched the simulator');
  assert.deepEqual(
    result.steps.map(s => s.step),
    ['preflight', 'claim', 'setup', 'build preconditions', 'service site', 'browser', 'doctor'],
  );
  const checks = result.doctor.checks.map(c => c.name);
  assert.ok(checks.includes('web app') && checks.includes('service site'), checks.join(', '));
  for (const mobileOnly of ['device', 'app installed', 'hygiene', 'Xcode', 'iOS simulators']) {
    assert.equal(checks.includes(mobileOnly), false, `doctor checked ${mobileOnly} for a web app`);
  }
  assert.equal(result.doctor.checks.find(c => c.name === 'web app')?.detail, url);

  const lines: string[] = [];
  const exports: string[] = [];
  const deps = { ...w.deps(), log: (line: string) => lines.push(line) };
  assert.equal(await runUpCommand('up', ['--platform', 'web'], deps, text => exports.push(text)), 0, lines.join('\n'));
  assert.ok(lines.includes(`agentlane up: the web app is at ${url}`), lines.join('\n'));
  assert.ok(exports.includes(`export AGENTLANE_WEB_URL=${url}\n`), exports.join(''));
  assert.equal(
    await runUpCommand(
      'exec',
      ['--', 'sh', '-c', 'echo "$AGENTLANE_PLATFORM $AGENTLANE_WEB_URL" > exec.out'],
      w.deps(),
      () => undefined,
    ),
    0,
  );
  assert.equal(w.read('exec.out').trim(), `web ${url}`);
  assert.deepEqual(w.sim.calls, [], 'exec on a web lane touched the simulator');
  const doctor: string[] = [];
  assert.equal(await runUpCommand('doctor', [], w.deps(), text => doctor.push(text)), 0, doctor.join(''));

  const [site] = w.processes();
  const out: string[] = [];
  const cli = {
    env: w.deps().env,
    cwd: w.project,
    stdout: (text: string) => out.push(text),
    stderr: (text: string) => out.push(text),
    processes: systemProcesses,
    ports: tcpProbe,
    devices: w.deps().devices,
    system: realServiceSystem,
    browser: w.browser,
  };
  assert.equal(await runRegistryCommand('release', ['--worktree', w.project], cli), 0, out.join(''));
  await until(() => !alive(site?.pid ?? 0));
  assert.equal(w.read('trace.log').trim(), `teardown ${result.lane.id}`);
});

test('up for a platform the config declares no app for refuses before claiming, naming the platform it has', async t => {
  const w = world(t);
  setUp(w);
  await assert.rejects(
    up(w.deps(), { ...OPTIONS, platform: 'ios' }),
    (error: unknown) => error instanceof UsageError && /declares no mobile app[\s\S]*up --platform web/.test(error.message),
  );
  w.write(CONFIG);
  await assert.rejects(
    up(w.deps(), { ...OPTIONS, platform: 'web' }),
    (error: unknown) => error instanceof UsageError && error.message.includes('declares no web app'),
  );
  assert.deepEqual(readRegistryStatus({ dir: w.state, processes: systemProcesses }).lanes, []);
});

test('a project with both apps brings up the web app without a device, and the same lane takes a simulator for the mobile app', async t => {
  const w = world(t);
  setUp(w, {
    ...CONFIG,
    web: { service: 'site' },
    services: { ...CONFIG.services, site: SITE },
    hooks: {
      ...CONFIG.hooks,
      signin: `if [ "$AGENTLANE_PLATFORM" = web ]; then printf '%s' '${LOGIN}' > "$AGENTLANE_STORAGE_STATE"; else ${CONFIG.hooks.signin}; fi`,
    },
  });
  const web = await up(w.deps(), { ...OPTIONS, platform: 'web' });
  assert.equal(web.doctor.ok, true, failures(web));
  assert.equal(web.lane.device, null);
  assert.equal(fs.existsSync(path.join(w.project, 'build')), false, 'the web up ran the mobile build hook');
  const mobile = await up(w.deps(), OPTIONS);
  assert.equal(mobile.doctor.ok, true, failures(mobile));
  assert.equal(mobile.lane.id, web.lane.id);
  assert.equal(mobile.lane.device?.platform, 'ios');
  assert.equal(mobile.url, `http://localhost:${String(WEB)}/`);
});

test('a lane up for iOS and then the web keeps in its record the build up installed and the file it came from, so doctor --platform ios still tells that build', async t => {
  const w = world(t);
  setUp(w, {
    ...CONFIG,
    web: { service: 'site' },
    services: { ...CONFIG.services, site: SITE },
    hooks: {
      ...CONFIG.hooks,
      build:
        "mkdir -p build/Fake.app && printf com.example.fake > build/Fake.app/bundle-id && printf '<plist><dict><key>CFBundleExecutable</key><string>Fake</string></dict></plist>' > build/Fake.app/Info.plist && echo debug > build/Fake.app/Fake && touch build/Fake.app/Fake.debug.dylib",
      signin: `if [ "$AGENTLANE_PLATFORM" = web ]; then printf '%s' '${LOGIN}' > "$AGENTLANE_STORAGE_STATE"; else ${CONFIG.hooks.signin}; fi`,
    },
  });
  const mobile = await up(w.deps(), OPTIONS);
  assert.equal(mobile.doctor.ok, true, failures(mobile));
  const dir = laneDir(w.state, mobile.lane.id);
  const before = readUpRecord(dir);
  assert.ok(before?.installed, 'up recorded no installed build');
  assert.equal(before.app, path.join(w.project, 'build', 'Fake.app'));
  const web = await up(w.deps(), { ...OPTIONS, platform: 'web' });
  assert.equal(web.doctor.ok, true, failures(web));
  const after = readUpRecord(dir);
  assert.equal(after?.platform, 'web');
  assert.deepEqual([after.installed, after.app], [before.installed, before.app]);
  const out: string[] = [];
  assert.equal(await runUpCommand('doctor', ['--json', '--platform', 'ios'], w.deps(), text => out.push(text)), 0, out.join(''));
  const checks = (JSON.parse(out.join('')) as { checks: { name: string; detail: string }[] }).checks;
  assert.match(
    checks.find(c => c.name === 'app variant')?.detail ?? '',
    /^Debug: the build up installed \(Fake sha256 [0-9a-f]{12}\)$/,
  );
});

test('a service the config marks for the mobile platforms is neither claimed, started, checked nor restartable for the web app, and the mobile up on the same lane starts it', async t => {
  const w = world(t);
  setUp(w, {
    ...CONFIG,
    web: { service: 'site' },
    services: { ...CONFIG.services, metro: { ...CONFIG.services.metro, platforms: ['ios', 'android'] }, site: SITE },
    hooks: {
      ...CONFIG.hooks,
      signin: `if [ "$AGENTLANE_PLATFORM" = web ]; then printf '%s' '${LOGIN}' > "$AGENTLANE_STORAGE_STATE"; else ${CONFIG.hooks.signin}; fi`,
    },
  });
  const web = await up(w.deps(), { ...OPTIONS, platform: 'web' });
  assert.equal(web.doctor.ok, true, failures(web));
  assert.equal(
    web.lane.ports.some(p => p.service === 'metro'),
    false,
    'the web up claimed a port for metro',
  );
  assert.deepEqual(
    w
      .processes()
      .map(p => p.service)
      .sort(),
    ['api', 'site'],
  );
  assert.equal(
    web.doctor.checks.some(c => c.name === 'service metro'),
    false,
  );
  const lines: string[] = [];
  const restart = await runUpCommand('restart', ['metro'], { ...w.deps(), log: line => lines.push(line) }, () => undefined);
  assert.equal(restart, 2, lines.join('\n'));
  assert.ok(
    lines.some(l => l.includes("'metro' runs only for ios, android, and lane")),
    lines.join('\n'),
  );

  const mobile = await up(w.deps(), OPTIONS);
  assert.equal(mobile.doctor.ok, true, failures(mobile));
  assert.equal(mobile.lane.id, web.lane.id);
  assert.deepEqual(
    w
      .processes()
      .map(p => p.service)
      .sort(),
    ['api', 'metro', 'site'],
  );
  assert.equal(await runUpCommand('restart', ['metro'], w.deps(), () => undefined), 0);
});

const SHOP_AND_ADMIN = {
  apps: { shop: { service: 'site' }, admin: { service: 'site', path: '/admin' } },
  services: { site: SITE },
};

test('with two websites a plain up opens the first and doctor agrees, while --platform web names both and makes no lane', async t => {
  const w = world(t);
  setUp(w, SHOP_AND_ADMIN);
  const lines: string[] = [];
  const deps = { ...w.deps(), log: (line: string) => lines.push(line) };
  assert.equal(await runUpCommand('up', ['--platform', 'web'], deps, () => undefined), 2);
  assert.match(
    lines.join('\n'),
    /shop and admin; nothing was changed\nto fix: run \S+ up --platform web --app shop, or \S+ up --platform web --app admin$/,
  );
  assert.deepEqual(readRegistryStatus({ dir: w.state, processes: systemProcesses }).lanes, []);

  const shop = await up(w.deps(), OPTIONS);
  assert.equal(shop.doctor.ok, true, failures(shop));
  assert.equal(shop.url, `http://localhost:${String(WEB)}/`);
  const said: string[] = [];
  assert.equal(await runUpCommand('doctor', [], w.deps(), text => said.push(text)), 0, said.join(''));
  assert.match(said.join(''), /agentlane\.json, for its app shop/);
});

test('a lane up for the second website stays on it in exec and doctor, and after it parked', async t => {
  const w = world(t);
  setUp(w, SHOP_AND_ADMIN);
  const { lane } = await up(w.deps(), { ...OPTIONS, app: 'admin' });
  const admin = `http://localhost:${String(WEB)}/admin`;
  const url = async () => {
    assert.equal(
      await runUpCommand('exec', ['--', 'sh', '-c', 'echo "$AGENTLANE_WEB_URL" > url.out'], w.deps(), () => undefined),
      0,
    );
    return w.read('url.out').trim();
  };
  assert.equal(await url(), admin);
  const said: string[] = [];
  assert.equal(await runUpCommand('doctor', ['--platform', 'web'], w.deps(), text => said.push(text)), 0, said.join(''));
  assert.match(said.join(''), /for its app admin/);
  await parkIdle(w, lane.id);
  assert.equal(await url(), admin);
});

test('a parked lane whose phone app was renamed comes back with the rest, says which app is gone, and the up it names opens the new one', async t => {
  const w = world(t);
  const { setup, build } = CONFIG.hooks;
  const services = { metro: CONFIG.services.metro, api: CONFIG.services.api, site: { ...SITE, platforms: ['web'] } };
  const sites = { shop: { path: '/shop' }, admin: { path: '/admin' } };
  const listing = (phone: string) => ({ apps: { ...sites, [phone]: CONFIG.app }, services, hooks: { setup, build } });
  setUp(w, listing('driver'));
  const { lane } = await up(w.deps(), OPTIONS);
  const phone = await up(w.deps(), { ...OPTIONS, platform: 'ios' });
  assert.equal(phone.doctor.ok, true, failures(phone));
  w.write(listing('courier'));

  const named = (...names: string[]) =>
    `none - name the phone with ${CLI} exec ${names.map(name => `--on ${name}`).join(' or ')}`;
  const wake = async (device: string, on: string[] = []) => {
    await parkIdle(w, lane.id);
    const lines: string[] = [];
    const script = 'echo "$AGENTLANE_WEB_URL $AGENTLANE_DEVICE" > lane.out';
    const deps = { ...w.deps(), log: (line: string) => lines.push(line) };
    assert.equal(await runUpCommand('exec', [...on, '--', 'sh', '-c', script], deps, () => undefined), 0, lines.join('\n'));
    assert.equal(w.read('lane.out').trim(), `http://localhost:${String(WEB)}/shop ${device}`.trim());
    return lines.join('\n');
  };
  const gone =
    /came back without driver: .* lists no app driver; .*\nto fix: run \S+ release --on driver, .* keeps the lane; then run \S+ up --platform ios, which brings up courier/;
  assert.match(await wake(named('driver')), gone);
  const called: string[] = [];
  const onGone = { ...w.deps(), log: (line: string) => called.push(line) };
  assert.deepEqual(
    w
      .processes()
      .map(p => p.service)
      .sort(),
    ['api', 'site'],
  );
  assert.equal(await runUpCommand('exec', ['--on', 'driver', '--', 'true'], onGone, () => undefined), 0, called.join('\n'));
  assert.match(called.join('\n'), / lists no app driver; [^]*release --on driver/);
  assert.equal(called.join('\n').split('release --on driver').length, 2, 'it says one thing to do');
  assert.deepEqual(
    w
      .processes()
      .map(p => p.service)
      .sort(),
    ['api', 'metro', 'site'],
  );
  const plain = await up(w.deps(), OPTIONS);
  assert.equal(plain.doctor.ok, true, failures(plain));
  assert.match(await wake(named('driver')), gone);

  const courier = await up(w.deps(), { ...OPTIONS, platform: 'ios' });
  assert.equal(courier.doctor.ok, true, failures(courier));
  assert.match(await wake(named('driver', 'courier')), gone, 'of two phones a command that named none got one');
  assert.match(await wake(courier.lane.device?.id ?? 'no phone', ['--on', 'courier']), gone);
  const released = await registry(w, 'release', ['--on', 'driver']);
  assert.equal(released.code, 0, released.said);
  assert.doesNotMatch(await wake(courier.lane.device?.id ?? 'no phone'), /came back without/);
});

test('a lane keeps its app when the config moves to apps: doctor and exec agree, and where two sites fit neither guesses', async t => {
  const w = world(t);
  const { setup, build } = CONFIG.hooks;
  const services = { metro: CONFIG.services.metro, api: CONFIG.services.api, site: { ...SITE, platforms: ['web'] } };
  const rest = { services, hooks: { setup, build } };
  setUp(w, { app: CONFIG.app, web: { path: '/shop' }, ...rest });
  const { lane } = await up(w.deps(), { ...OPTIONS, platform: 'web' });
  const doctor = async () => {
    const said: string[] = [];
    const code = await runUpCommand('doctor', [], w.deps(), text => said.push(text));
    return { code, said: said.join('') };
  };
  const url = async () => {
    const script = 'echo "$AGENTLANE_WEB_URL" > url.out';
    assert.equal(await runUpCommand('exec', ['--', 'sh', '-c', script], w.deps(), () => undefined), 0);
    return w.read('url.out').trim();
  };
  w.write({ apps: { rider: CONFIG.app, shop: { path: '/shop' } }, ...rest });
  const one = await doctor();
  assert.equal(one.code, 0, one.said);
  assert.match(one.said, /for its app shop/);
  assert.equal(await url(), `http://localhost:${String(WEB)}/shop`);

  w.write({ apps: { rider: CONFIG.app, shop: { path: '/shop' }, admin: { path: '/admin' } }, ...rest });
  const two = await doctor();
  assert.equal(two.code, 1, two.said);
  assert.match(two.said, /several apps in .*, shop and admin/);
  assert.doesNotMatch(two.said, /release(?! --on web)/);
  assert.equal(await url(), '');

  await parkIdle(w, lane.id);
  assert.equal(await url(), '');
  const rider = await up(w.deps(), OPTIONS);
  assert.equal(rider.doctor.ok, true, failures(rider));
  assert.equal(rider.lane.id, lane.id);

  assert.equal((await registry(w, 'release', ['--on', 'web'])).code, 0);
  const cured = await doctor();
  assert.equal(cured.code, 0, cured.said);
});

test("an app never gets another app's build from the cache, when both use the project's build cache", async t => {
  const w = world(t);
  const build = (name: string) =>
    `mkdir -p build/Fake.app && printf ${name} > build/Fake.app/bundle-id && echo ${name} >> builds.log`;
  const phone = (bundleId: string) => ({ ...CONFIG.app, bundleId, hooks: { build: build(bundleId) } });
  const { setup, signin } = CONFIG.hooks;
  const { services, buildCache } = CONFIG;
  w.write({
    apps: { rider: phone('com.example.rider'), driver: phone('com.example.driver') },
    services,
    buildCache,
    hooks: { setup, signin },
  });
  await up(w.deps(), OPTIONS);
  const driver = await up(w.deps(), { ...OPTIONS, app: 'driver' });
  assert.equal(driver.doctor.ok, true, failures(driver));
  assert.deepEqual(w.read('builds.log').trim().split('\n'), ['com.example.rider', 'com.example.driver']);
});
