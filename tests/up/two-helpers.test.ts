import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { DeviceBackendError } from '../../src/devices/backend.ts';
import { Unmet } from '../../src/up/preflight.ts';
import { asMobile, loadLaneConfig } from '../../src/project/config.ts';
import { resolveOwner } from '../../src/registry/owner.ts';
import { Registry } from '../../src/registry/registry.ts';
import { runnerToken } from '../../src/registry/screens.ts';
import { laneDir, readUpRecord, writeUpRecord } from '../../src/up/lane-files.ts';
import { signInApp, up } from '../../src/up/up.ts';
import type { FakeDevices } from '../support/fakes.ts';
import { call, laneIds, lines, PHONES, phones, screen, screenStates, servers } from '../support/two-phones.ts';
import { CONFIG, failures, OPTIONS, parkIdle, registry, sleeper, until, world, type World } from '../support/up-world.ts';

for (const joined of ['ios', 'web'] as const) {
  test(`an emulator that doesn't boot is given back alone once ${joined} has joined the lane its up made`, async t => {
    const w = world(t);
    phones(w);
    const emulators = w.deps().devices.android as FakeDevices;
    const boot = Promise.withResolvers<undefined>();
    boot.promise.catch(() => undefined);
    let booting = false;
    emulators.onBoot = () => {
      booting = true;
      return boot.promise;
    };
    const android = call(w, 'up', ['--platform', 'android']);
    await until(() => booting, 20_000);
    const other = await up(w.deps(), { ...OPTIONS, platform: joined });
    assert.equal(other.doctor.ok, true, failures(other));
    const running = servers(w);

    emulators.onBoot = null;
    boot.reject(new DeviceBackendError('the emulator did not boot in 300 s'));
    const failed = await android;
    assert.equal(failed.code, 1, failed.said);
    assert.match(failed.said, /stay as they are: fix this and run .* up again\n/);
    assert.deepEqual(laneIds(w), [other.lane.id]);
    assert.deepEqual(screenStates(w, other.lane.id), [`${joined} running`]);
    assert.deepEqual(servers(w), running);
    assert.deepEqual(lines(w, 'data.log'), [`create ${other.lane.id}`]);
    assert.deepEqual(
      emulators.list().map(d => d.booted),
      [false],
    );
    const again = await call(w, 'up', ['--platform', 'android']);
    assert.equal(again.code, 0, again.said);
    assert.deepEqual(laneIds(w), [other.lane.id]);
  });
}

test('an up refused before its build gives back its own phone alone once another has joined the lane it made', async t => {
  const w = world(t);
  const gate = path.join(w.root, 'gate');
  const licence = {
    name: 'licence',
    run: `touch '${gate}-at'; while [ ! -e '${gate}' ] && [ -e '${gate}-at' ]; do sleep 0.05; done; exit 1`,
    fix: 'accept it',
    before: 'build',
    platforms: ['android'],
  };
  phones(w, { ...PHONES, preconditions: [licence] });
  const android = up(w.deps(), { ...OPTIONS, platform: 'android' });
  android.catch(() => undefined);
  await until(() => fs.existsSync(`${gate}-at`), 20_000);
  const ios = up(w.deps(), { ...OPTIONS, platform: 'ios' });
  ios.catch(() => undefined);
  await until(() => w.lines.some(l => l.includes('agentlane-pool-') && l.includes('claim: ')), 20_000);
  fs.writeFileSync(gate, '');
  await assert.rejects(android, Unmet);
  const kept = await ios;
  assert.equal(kept.doctor.ok, true, failures(kept));
  assert.deepEqual(laneIds(w), [kept.lane.id]);
  assert.deepEqual(screenStates(w, kept.lane.id), ['ios running']);
});

/** Has another session claim a simulator for a folder of its own, and gives its id. */
async function claimedElsewhere(t: TestContext, w: World): Promise<string> {
  const session = sleeper();
  t.after(() => session.kill('SIGKILL'));
  const folder = path.join(w.root, 'theirs');
  fs.mkdirSync(folder);
  const { env, processes, ports, devices, clock, selfPid } = w.deps({ owner: session.pid ?? 0 });
  const opened = Registry.open({ dir: w.state, processes, ports, devices, clock });
  try {
    const owner = resolveOwner(env, processes, selfPid);
    const place = { owner, worktree: folder, projectRoot: folder, services: [], waitMs: 0 };
    const { lane } = await opened.claim({ ...place, device: { platform: 'ios' } });
    return lane.device?.id ?? '';
  } finally {
    opened.close();
  }
}

for (const [step, joins] of [
  ['setLocation', true],
  ['launch', false],
] as const) {
  test(`an iPhone given back during ${step} gets no more of that up's commands or hooks, since another session has it by then`, async t => {
    const w = world(t);
    phones(w);
    if (joins) await up(w.deps(), { ...OPTIONS, platform: 'android' });
    let udid = '';
    let from = 0;
    const act = w.sim[step].bind(w.sim) as (...args: unknown[]) => Promise<void>;
    w.sim[step] = async (...args: unknown[]) => {
      await act(...args);
      const given = await registry(w, 'release', ['--on', 'ios']);
      assert.equal(given.code, 0, given.said);
      udid = await claimedElsewhere(t, w);
      from = w.sim.calls.length;
    };
    const ios = await call(w, 'up', ['--platform', 'ios']);
    assert.equal(ios.code, 2, ios.said);
    assert.match(
      ios.said,
      /lost agentlane-pool-\w+ while up was at work, since it was given back, so nothing more is done on it/,
    );
    assert.deepEqual(
      w.sim.calls.slice(from).filter(c => c.includes(udid)),
      [],
    );
    assert.deepEqual(
      lines(w, 'hooks.log').filter(l => l.startsWith('signin ios')),
      [],
    );
  });
}

/** The lane's Android phone alone needs this one, and a file no-push keeps it from starting. */
const PUSH = {
  type: 'api',
  start: 'test ! -e no-push && AGENTLANE_SITE_PORT="$AGENTLANE_PUSH_PORT" exec node site.mjs',
  ready: { kind: 'http', path: '/' },
  timeoutSeconds: 10,
  platforms: ['android'],
};
const PUSHED = { ...PHONES, services: { ...PHONES.services, push: PUSH } };

test("while one phone's up builds, and once it has failed, the other phone and the lane's servers are ready", async t => {
  const w = world(t);
  const gate = path.join(w.root, 'gate');
  const waits = `if [ "$AGENTLANE_PLATFORM" = android ]; then touch '${gate}-at'; while [ ! -e '${gate}' ] && [ -e '${gate}-at' ]; do sleep 0.05; done; exit 1; fi`;
  phones(w, { ...PUSHED, hooks: { ...PHONES.hooks, build: `${waits}; ${PHONES.hooks.build}` } });
  await up(w.deps(), { ...OPTIONS, platform: 'ios' });
  const android = call(w, 'up', ['--platform', 'android']);
  await until(() => fs.existsSync(`${gate}-at`), 20_000);
  const again = await call(w, 'up', ['--platform', 'ios', '--no-setup']);
  assert.equal(again.code, 0, again.said);
  const one = await call(w, 'doctor', ['--on', 'ios']);
  assert.equal(one.code, 0, one.said);
  const all = await call(w, 'doctor');
  assert.equal(all.code, 0, all.said);
  assert.match(all.said, /^warn {2}android: up: its up is still at work \(pid \d+\)/m);

  fs.writeFileSync(gate, '');
  assert.equal((await android).code, 1);
  const after = await call(w, 'doctor', ['--on', 'ios']);
  assert.equal(after.code, 0, after.said);
  const failed = await call(w, 'doctor');
  assert.equal(failed.code, 1, failed.said);
  const failing = failed.said.split('\n').filter(line => line.startsWith('FAIL'));
  assert.ok(
    failing.some(line => line.startsWith('FAIL  android: service push: not started')),
    failed.said,
  );
  assert.deepEqual(
    failing.filter(line => !line.startsWith('FAIL  android: ')),
    [],
  );
});

test("a service that kept a phone from joining doesn't keep the others from coming up or the lane from waking", async t => {
  const w = world(t);
  phones(w, PUSHED);
  const { lane } = await up(w.deps(), { ...OPTIONS, platform: 'ios' });
  fs.writeFileSync(path.join(w.project, 'no-push'), '');
  const android = await call(w, 'up', ['--platform', 'android']);
  assert.match(android.said, /service push exited before it was ready/);
  assert.equal((await registry(w, 'release', ['--on', 'android'])).code, 0);
  const ios = await up(w.deps(), { ...OPTIONS, platform: 'ios' });
  assert.equal(ios.doctor.ok, true, failures(ios));
  await parkIdle(w, lane.id);
  const woken = await call(w, 'exec', ['--', 'true']);
  assert.equal(woken.code, 0, woken.said);
  assert.deepEqual(screenStates(w, lane.id), ['ios running']);
});

test("a phone that an older agentlane's up dropped from up.json keeps its servers, found again from the phone itself", async t => {
  const w = world(t);
  phones(w, PUSHED);
  await up(w.deps(), { ...OPTIONS, platform: 'ios' });
  const { lane } = await up(w.deps(), { ...OPTIONS, platform: 'android' });
  const dir = laneDir(w.state, lane.id);
  const record = readUpRecord(dir);
  assert.ok(record?.beside);
  delete record.beside;
  writeUpRecord(dir, record);
  const restarted = await call(w, 'restart', ['push']);
  assert.equal(restarted.code, 0, restarted.said);
  const all = await call(w, 'doctor');
  assert.equal(all.code, 0, all.said);
  assert.match(all.said, /^ok {4}service push: /m);
});

/** An `agentlane.json` in a folder of its own for each of two apps, each with a bundler of its own and the api shared. */
function twoApps(w: World, own: (name: string) => { app?: object; hooks?: object } = () => ({})): (name: string) => string {
  const at = (name: string) => path.join(w.project, name);
  for (const name of ['rider', 'driver']) {
    fs.mkdirSync(at(name));
    for (const file of ['app.json', 'metro.mjs', 'server.mjs']) fs.copyFileSync(at(file), path.join(at(name), file));
    const metro = {
      ...CONFIG.services.metro,
      start: `AGENTLANE_METRO_PORT="$AGENTLANE_${name.toUpperCase()}_PORT" exec node metro.mjs`,
    };
    const { app, hooks } = own(name);
    const config = {
      app: { ...PHONES.app, bundler: name, ...app },
      services: { [name]: metro, api: CONFIG.services.api },
      hooks: {
        setup: 'mkdir -p node_modules',
        build: `echo "$AGENTLANE_ON by ${name}" >> ../builds.log; ${PHONES.hooks.build}`,
        ...hooks,
      },
    };
    fs.writeFileSync(path.join(at(name), 'agentlane.json'), JSON.stringify(config));
  }
  return at;
}

test('phones of two configs in one worktree share a lane: each is judged, and brought back, by its own', async t => {
  const w = world(t);
  const at = twoApps(w);
  const { lane } = await up(w.deps({ cwd: at('rider') }), { ...OPTIONS, platform: 'ios' });
  const joined = await up(w.deps({ cwd: at('driver') }), { ...OPTIONS, platform: 'android' });
  assert.equal(joined.lane.id, lane.id);
  const check = async () => {
    for (const name of ['rider', 'driver']) {
      const all = await call(w, 'doctor', [], { cwd: at(name) });
      assert.equal(all.code, 0, all.said);
      assert.match(all.said, /^ok {4}service rider: [^]*^ok {4}service driver: /m);
    }
  };
  await check();
  await parkIdle(w, lane.id);
  const built = lines(w, 'builds.log').length;
  const woken = await call(w, 'exec', ['--', 'true'], { cwd: at('rider') });
  assert.equal(woken.code, 0, woken.said);
  assert.deepEqual(lines(w, 'builds.log').slice(built).sort(), ['android by driver', 'ios by rider']);
  await check();
});

test("the first phone of a second config's app is signed in, whatever phones the lane has for another app", async t => {
  const w = world(t);
  const at = twoApps(w, name => ({
    app: { bundleId: `com.example.${name}`, scheme: name },
    hooks: {
      build: `mkdir -p build/Fake.app && printf com.example.${name} > build/Fake.app/bundle-id`,
      signin: `echo ${name} >> ../signins.log`,
    },
  }));
  await up(w.deps({ cwd: at('rider') }), { ...OPTIONS, platform: 'ios' });
  await up(w.deps({ cwd: at('driver') }), { ...OPTIONS, platform: 'ios', on: 'driver' });
  assert.deepEqual(lines(w, 'signins.log'), ['rider', 'driver']);
});

test("a server is told of the one phone that needs it, and never of another's or the caller's", async t => {
  const w = world(t);
  const told = 'echo "$AGENTLANE_PLATFORM $AGENTLANE_DEVICE ${ANDROID_SERIAL:-none}" >> told.log';
  const push = { ...PUSH, start: `${told}; ${PUSH.start}` };
  const api = { ...CONFIG.services.api, start: `${told.replace('told.log', 'api.log')}; ${CONFIG.services.api.start}` };
  phones(w, { ...PUSHED, services: { ...PUSHED.services, push, api } });
  const over = { env: { ...w.deps().env, ANDROID_SERIAL: 'emulator-9999' } };
  await up(w.deps(over), { ...OPTIONS, platform: 'ios' });
  const { lane } = await up(w.deps(over), { ...OPTIONS, platform: 'android' });
  const serial = () => screen(w, lane.id, 'android').row.device?.serial ?? '';
  const first = `android ${serial()} ${serial()}`;
  assert.deepEqual(lines(w, 'told.log'), [first]);
  assert.equal((await call(w, 'restart', ['api'], over)).code, 0);
  assert.match(lines(w, 'api.log').at(-1) ?? '', /^ none - name the phone with .* none - name the Android phone with /);
  await parkIdle(w, lane.id);
  const woken = await call(w, 'exec', ['--', 'true'], over);
  assert.equal(woken.code, 0, woken.said);
  assert.deepEqual(lines(w, 'told.log'), [first, `android ${serial()} ${serial()}`]);
});

test("the setup hook of a second phone waits for the first one's build, which it can take the ground from, and says so", async t => {
  const w = world(t);
  const gate = path.join(w.root, 'gate');
  const waits = `if [ "$AGENTLANE_PLATFORM" = ios ]; then touch '${gate}-at'; while [ ! -e '${gate}' ] && [ -e '${gate}-at' ]; do sleep 0.05; done; fi`;
  phones(w, { ...PHONES, hooks: { ...PHONES.hooks, build: `${waits}; ${PHONES.hooks.build}` } });
  const ios = call(w, 'up', ['--platform', 'ios']);
  await until(() => fs.existsSync(`${gate}-at`), 20_000);
  const over = { log: (line: string) => w.lines.push(line) };
  const android = up({ ...w.deps(), ...over }, { ...OPTIONS, platform: 'android' });
  android.catch(() => undefined);
  await until(
    () => w.lines.some(l => /waiting for another up of this lane \(pid \d+\), which is building; the setup/.test(l)),
    20_000,
  );
  fs.writeFileSync(gate, '');
  assert.equal((await ios).code, 0);
  const second = await android;
  assert.equal(second.doctor.ok, true, failures(second));
  const steps = lines(w, 'hooks.log').map(l => l.split(' ').slice(0, 2).join(' '));
  assert.deepEqual(
    steps.filter(step => !step.startsWith('signin')),
    ['setup ios', 'build ios', 'setup android', 'build android'],
  );
});

test('an up that fails on a parked lane with another phone leaves it parked, and the next call brings back both', async t => {
  const w = world(t);
  phones(w);
  await up(w.deps(), { ...OPTIONS, platform: 'ios' });
  const { lane } = await up(w.deps(), { ...OPTIONS, platform: 'android' });
  await parkIdle(w, lane.id);
  const bar = path.join(w.project, 'no-ios-signin');
  fs.writeFileSync(bar, '');
  const ios = await call(w, 'up', ['--platform', 'ios']);
  assert.equal(ios.code, 1, ios.said);
  fs.renameSync(bar, path.join(w.project, 'no-longer'));
  const next = await call(w, 'exec', ['--', 'true']);
  assert.equal(next.code, 0, next.said);
  assert.deepEqual(screenStates(w, lane.id), ['ios running', 'android running']);
  const all = await call(w, 'doctor');
  assert.equal(all.code, 0, all.said);
});

test("a phone whose up fails doesn't keep a parked lane's other phone and its servers from coming back", async t => {
  const w = world(t);
  phones(w);
  await up(w.deps(), { ...OPTIONS, platform: 'ios' });
  const { lane } = await up(w.deps(), { ...OPTIONS, platform: 'android' });
  await parkIdle(w, lane.id);
  fs.writeFileSync(path.join(w.project, 'no-ios-signin'), '');
  const woken = await call(w, 'exec', ['--', 'true']);
  assert.equal(woken.code, 0, woken.said);
  assert.match(woken.said, /came back without ios: .*\nto fix: .* up --platform ios /);
  const android = await call(w, 'doctor', ['--on', 'android']);
  assert.equal(android.code, 0, android.said);
  await parkIdle(w, lane.id);
  assert.equal((await call(w, 'up', ['--platform', 'ios'])).code, 1);
  const again = await call(w, 'exec', ['--', 'true']);
  assert.equal(again.code, 0, again.said);
});

test('up for the browser of a parked lane waits for no phone when none is free, and says how to get it back', async t => {
  const w = world(t);
  phones(w);
  const settings = path.join(w.state, 'config.json');
  const known = JSON.parse(fs.readFileSync(settings, 'utf8')) as object;
  fs.writeFileSync(settings, JSON.stringify({ ...known, poolSize: 1 }));
  await up(w.deps(), { ...OPTIONS, platform: 'ios' });
  const { lane } = await up(w.deps(), { ...OPTIONS, platform: 'web' });
  await parkIdle(w, lane.id);
  await claimedElsewhere(t, w);
  let ahead = 0;
  const clock = {
    now: () => Date.now() + ahead,
    sleep: async (ms: number) => {
      if (ms >= 500) ahead += ms;
      await new Promise(resolve => setTimeout(resolve, ms >= 500 ? 1 : ms));
    },
  };
  const web = await call(w, 'up', ['--platform', 'web'], { clock });
  assert.equal(web.code, 0, web.said);
  assert.match(web.said, /came back without ios: .*\nto fix: .* up --platform ios /);
  assert.ok(ahead < 60_000, `it waited ${String(ahead / 1000)} s`);
});

test('two ups at the same instant whose phones would both be called rider get a phone each, as one after the other', async t => {
  const w = world(t);
  const { setup, build } = PHONES.hooks;
  phones(w, { apps: { rider: PHONES.app }, services: CONFIG.services, hooks: { setup, build } });
  const both = await Promise.all([call(w, 'up', ['--platform', 'ios']), call(w, 'up', ['--platform', 'android'])]);
  for (const { code, said } of both) assert.equal(code, 0, said);
  const [lane = '', ...others] = laneIds(w);
  assert.deepEqual(others, []);
  const names = screenStates(w, lane);
  assert.equal(names[0], 'rider running');
  assert.match(names[1] ?? '', /^rider-(ios|android) running$/);
  const all = await call(w, 'doctor');
  assert.equal(all.code, 0, all.said);
});

test('two iPhones coming up at once lose none of the settings that every simulator of the Mac shares', async t => {
  const w = world(t);
  phones(w);
  const setLocation = w.sim.setLocation.bind(w.sim);
  const both = Promise.withResolvers<undefined>();
  const arrived = new Set<string>();
  w.sim.setLocation = async (udid, at) => {
    arrived.add(udid);
    if (arrived.size === 2) both.resolve(undefined);
    await both.promise;
    await setLocation(udid, at);
  };
  let shared: string[] = [];
  const writeHardwareKeyboard = w.sim.writeHardwareKeyboard.bind(w.sim);
  w.sim.writeHardwareKeyboard = async (udid, connected) => {
    const read = shared;
    await new Promise(resolve => setTimeout(resolve, 300));
    shared = [...read, udid];
    await writeHardwareKeyboard(udid, connected);
  };
  const ups = [{ ...OPTIONS, platform: 'ios' } as const, { ...OPTIONS, platform: 'ios', on: 'tablet' } as const];
  const [ios, tablet] = await Promise.all(ups.map(options => up(w.deps(), options)));
  assert.ok(ios && tablet);
  assert.deepEqual([failures(ios), failures(tablet)], ['', '']);
  assert.deepEqual([...shared].sort(), [...arrived].sort());
});

test("exec --platform ios in an older agentlane's lane that lost its iPhone to an emulator adds an iPhone, and never runs on Android", async t => {
  const w = world(t);
  phones(w);
  const { lane } = await up(w.deps(), { ...OPTIONS, platform: 'android' });
  const dir = laneDir(w.state, lane.id);
  const record = readUpRecord(dir);
  assert.ok(record);
  writeUpRecord(dir, { ...record, platforms: ['ios', 'android'] });
  await parkIdle(w, lane.id);
  const ran = await call(w, 'exec', ['--platform', 'ios', '--', 'sh', '-c', 'echo "$AGENTLANE_PLATFORM" > ran.log']);
  assert.equal(ran.code, 0, ran.said);
  assert.deepEqual(lines(w, 'ran.log'), ['ios']);
  assert.deepEqual(screenStates(w, lane.id), ['android running', 'ios running']);
});

test("exec inside a hook that reset-app runs acts on the hook's phone, and the hook has that phone's runner token", async t => {
  const w = world(t);
  const cli = path.resolve('src/cli.ts');
  const nested = `${process.execPath} '${cli}' exec -- sh -c 'echo "$AGENTLANE_PLATFORM" >> nested.log'`;
  const signin = `if [ -e reset ]; then ${nested}; fi; echo "$MAESTRO_RUNNER_TOKEN" > token.log`;
  const maestro = path.join(w.root, 'maestro');
  fs.writeFileSync(maestro, '#!/bin/sh\n', { mode: 0o755 });
  phones(w, { ...PHONES, driver: {}, hooks: { ...PHONES.hooks, signin } });
  const deps = w.deps({ env: { ...w.deps().env, AGENTLANE_MAESTRO: maestro } });
  await up(deps, { ...OPTIONS, platform: 'android' });
  const { lane } = await up(deps, { ...OPTIONS, platform: 'ios' });
  const { row } = screen(w, lane.id, 'ios');
  assert.deepEqual(lines(w, 'token.log'), [runnerToken(w.state, row)]);
  fs.writeFileSync(path.join(w.project, 'reset'), '');
  const config = asMobile(loadLaneConfig(path.join(w.project, 'agentlane.json'), 'ios'));
  assert.ok(config);
  await signInApp(deps, row, config);
  assert.deepEqual(lines(w, 'nested.log'), ['ios']);
  assert.deepEqual(lines(w, 'token.log'), [runnerToken(w.state, row)]);
});
