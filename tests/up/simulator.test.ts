import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { identityOf, systemProcesses } from '../../src/processes.ts';
import { tcpProbe } from '../../src/registry/ports.ts';
import { NOTHING_TO_RESTART } from '../../src/registry/parks.ts';
import { readRegistryStatus, Registry } from '../../src/registry/registry.ts';
import type { Lane } from '../../src/registry/types.ts';
import { runRegistryCommand } from '../../src/registry-cli.ts';
import { realServiceSystem } from '../../src/services/system.ts';
import type { DoctorCheck } from '../../src/up/doctor.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import { tearDownLane } from '../../src/up/release.ts';
import { up } from '../../src/up/up.ts';
import { upWaker } from '../../src/up/waker.ts';
import { FAKE_BUNDLE_ID_FILE, type FakeSim } from '../devices/fake.ts';
import { FakeDevices, untilGate } from '../support/fakes.ts';
import { LinkedSim, untilFile } from '../support/linked-sim.ts';
import { machO, writeBundle } from '../support/mach-o.ts';
import { parkNow } from '../support/world.ts';
import { BUNDLE, CONFIG, OPTIONS, sleeper, world, type World } from '../support/up-world.ts';

const PUSH = 'com.apple.apsd';
const HEALTH = 'com.apple.healthd';

const APP_ONLY = {
  ...CONFIG,
  app: { ...CONFIG.app, launch: 'hook' },
  services: {},
  hooks: { build: `${CONFIG.hooks.build} && cp app-code build/Fake.app/Fake`, launch: 'true' },
  preconditions: [],
};

/** A project whose built app has the push entitlement. */
function pushApp(w: World, config: object = APP_ONLY): void {
  w.write(config);
  fs.writeFileSync(path.join(w.project, 'app-code'), machO(['UIKit'], ['aps-environment']));
}

function servicesCheck(checks: readonly DoctorCheck[]): DoctorCheck {
  const check = checks.find(c => c.name === 'background services');
  assert.ok(check, 'doctor has no background services check');
  return check;
}

function countedMb(w: World): number[] {
  return readRegistryStatus({ dir: w.state, processes: systemProcesses })
    .pool.filter(d => d.laneId !== null)
    .map(d => d.memoryMb);
}

const callsTo = (sim: FakeSim, name: string) => sim.calls.filter(c => c.startsWith(`${name} `)).length;

/** The world's pool with a simulator tool over the same devices, where a boot by the registry starts what the tool says to. */
function linked(w: World): LinkedSim {
  const { ios } = w.deps().devices;
  assert.ok(ios instanceof FakeDevices);
  const sim = new LinkedSim(ios);
  ios.onBoot = async id => {
    if ((await sim.device(id))?.state === 'Shutdown') await sim.boot(id);
  };
  return sim;
}

function claim(w: World, sim: FakeSim, dir: string, ...args: string[]): Promise<{ code: number; out: string }> {
  fs.mkdirSync(dir, { recursive: true });
  return registryCommand(w, sim, dir, 'claim', '--timeout', '0', ...args);
}

async function registryCommand(
  w: World,
  sim: FakeSim,
  dir: string,
  command: 'claim' | 'release',
  ...args: string[]
): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const deps = w.deps();
  const code = await runRegistryCommand(command, ['--worktree', dir, ...args], {
    env: deps.env,
    cwd: dir,
    stdout: text => out.push(text),
    stderr: text => out.push(text),
    processes: systemProcesses,
    ports: tcpProbe,
    devices: deps.devices,
    sim,
    system: realServiceSystem,
    browser: w.browser,
  });
  return { code, out: out.join('') };
}

test("a lane's simulator goes without what the app doesn't use, keeps push for an app built for it, and says both", async t => {
  const w = world(t);
  pushApp(w);
  const first = await up(w.deps(), OPTIONS);
  const { services, apps } = w.sim.get(first.lane.device?.id ?? '');
  assert.equal(services.off.has(HEALTH), true, 'health is on');
  assert.equal(services.off.has(PUSH), false, 'the app asks for push, and it is off');
  assert.equal(apps.has(BUNDLE), true, 'the restart lost the app');
  const { detail } = servicesCheck(first.doctor.checks);
  assert.match(detail, /on for the app: push \(aps-environment\)/);
  assert.match(detail, /off: .*health.*to turn one on, add it to simulator\.keep in agentlane\.json/);
  assert.deepEqual(countedMb(w), [2060]);

  const shutdowns = callsTo(w.sim, 'shutdown');
  await up(w.deps(), OPTIONS);
  assert.equal(callsTo(w.sim, 'shutdown'), shutdowns, 'a second up restarted a simulator that has what the app needs');

  const other = path.join(w.root, 'other');
  fs.cpSync(w.project, other, { recursive: true });
  const boots = callsTo(w.sim, 'boot');
  const next = await up(w.deps({ cwd: other }), OPTIONS);
  assert.notEqual(next.lane.device?.id, first.lane.device?.id);
  assert.equal(
    callsTo(w.sim, 'boot'),
    boots + 1,
    "the next lane's simulator restarted for a feature the last build was seen to use",
  );
});

test('doctor fails when the app needs a service that is off, and up turns it on', async t => {
  const w = world(t);
  pushApp(w);
  const { lane } = await up(w.deps(), OPTIONS);
  const { services } = w.sim.get(lane.device?.id ?? '');
  services.off.add(PUSH);
  services.recorded.add(PUSH);
  const out: string[] = [];
  await runUpCommand('doctor', ['--json'], w.deps(), text => out.push(text));
  const check = servicesCheck((JSON.parse(out.join('')) as { checks: DoctorCheck[] }).checks);
  assert.equal(check.ok, false);
  assert.match(check.detail, /^push is off in this simulator/);
  assert.match(check.fix, /agentlane up/);
  await up(w.deps(), OPTIONS);
  assert.equal(services.off.has(PUSH), false);
});

test('a project that keeps all, and a runtime that forgets what is off, get every service and count the full figure', async t => {
  const kept = world(t);
  pushApp(kept, { ...APP_ONLY, simulator: { keep: 'all' } });
  const all = await up(kept.deps(), OPTIONS);
  assert.equal(kept.sim.get(all.lane.device?.id ?? '').services.off.size, 0);
  assert.match(servicesCheck(all.doctor.checks).detail, /^every one is on, as simulator\.keep/);
  assert.deepEqual(countedMb(kept), [4000]);

  const forgetful = world(t);
  forgetful.sim.forgetsServices = true;
  pushApp(forgetful);
  const stock = await up(forgetful.deps(), OPTIONS);
  assert.match(servicesCheck(stock.doctor.checks).detail, /^every one is on/);
  assert.deepEqual(countedMb(forgetful), [4000]);
});

test("a lane's simulators have what its own app uses, whatever another worktree of the same app built since", async t => {
  const w = world(t);
  pushApp(w);
  const sim = linked(w);
  const other = path.join(w.root, 'other');
  fs.cpSync(w.project, other, { recursive: true });
  fs.writeFileSync(path.join(other, 'app-code'), machO(['UIKit']));
  const plain = await up(w.deps({ sim, cwd: other }), OPTIONS);
  await up(w.deps({ sim }), OPTIONS);

  const running = plain.lane.device?.id ?? '';
  const restarts = () => sim.calls.filter(c => c === `shutdown ${running}`).length;
  const before = restarts();
  await up(w.deps({ sim, cwd: other }), OPTIONS);
  assert.equal(restarts(), before, 'up restarted a simulator for a feature only the other worktree builds');

  await runUpCommand(
    'exec',
    ['--devices', '2', '--', 'sh', '-c', 'printf %s "$AGENTLANE_DEVICES" > devices.out'],
    w.deps({ sim }),
    () => undefined,
  );
  const ids = w.read('devices.out').split(',');
  assert.equal(ids.length, 2);
  for (const id of ids) assert.equal(sim.get(id).services.off.has(PUSH), false, 'push is off, and the app here is built for it');
});

test('a lane that has built nothing keeps its simulator running, and the ones it borrows have what it has on, whatever other worktrees build', async t => {
  const w = world(t);
  pushApp(w);
  const sim = linked(w);
  const worktree = (name: string, frameworks: string[], entitlements: string[]) => {
    const dir = path.join(w.root, name);
    fs.cpSync(w.project, dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'app-code'), machO(frameworks, entitlements));
    return w.deps({ sim, cwd: dir });
  };
  const deviceAt = async (dir: string) => {
    const claimed = await claim(w, sim, dir, '--boot', '--json');
    assert.equal(claimed.code, 0, claimed.out);
    return (JSON.parse(claimed.out) as { lane: { device: { id: string } } }).lane.device.id;
  };
  const pushOff = (id: string) => sim.get(id).services.off.has(PUSH);
  const early = path.join(w.root, 'early');
  fs.cpSync(w.project, early, { recursive: true });
  const without = await deviceAt(early);
  assert.equal(pushOff(without), true);

  await up(worktree('uses-push', ['UIKit'], ['aps-environment']), OPTIONS);
  const shutdowns = callsTo(sim, 'shutdown');
  assert.equal(await deviceAt(early), without);
  assert.equal(callsTo(sim, 'shutdown'), shutdowns, 'a claim restarted a simulator for a feature only another worktree builds');

  const own = await deviceAt(w.project);
  assert.equal(pushOff(own), false, 'the last build on the Mac used push');
  await up(worktree('uses-none', ['UIKit'], []), OPTIONS);
  await runUpCommand(
    'exec',
    ['--devices', '2', '--', 'sh', '-c', 'printf %s "$AGENTLANE_DEVICES" > devices.out'],
    w.deps({ sim }),
    () => undefined,
  );
  const [first, lent = ''] = w.read('devices.out').split(',');
  assert.equal(first, own);
  assert.equal(pushOff(lent), false, "the borrowed simulator goes without push, and the lane's own has it on");
});

test('an up whose lane lost its simulator while it built leaves it to the lane that has it now, whether it would restart it or install on it', async t => {
  const release = (w: World, sim: FakeSim) => registryCommand(w, sim, w.project, 'release');
  const park = (w: World) => {
    const deps = w.deps();
    const registry = Registry.open({ dir: w.state, processes: deps.processes, ports: deps.ports, devices: deps.devices });
    const [lane] = registry.status().lanes;
    const held = lane && registry.find(lane.owner, lane.worktree);
    assert.ok(held);
    assert.equal(parkNow(registry, held), true);
    registry.close();
    return Promise.resolve();
  };
  for (const { why, entitlements, lose } of [
    { why: 'released, before a restart', entitlements: ['aps-environment'], lose: release },
    { why: 'parked, before an install', entitlements: [], lose: park },
  ]) {
    const w = world(t);
    const sim = linked(w);
    const [building, gate] = [path.join(w.root, 'building'), path.join(w.root, 'gate')];
    pushApp(w, {
      ...APP_ONLY,
      hooks: { ...APP_ONLY.hooks, build: `${APP_ONLY.hooks.build} && touch ${building} && ${untilGate(gate)}` },
    });
    fs.writeFileSync(path.join(w.project, 'app-code'), machO(['UIKit'], entitlements));
    const lost = assert.rejects(up(w.deps({ sim }), OPTIONS), /agentlane (up|claim)/, why);
    await untilFile(building);
    await lose(w, sim);
    const next = await claim(w, sim, path.join(w.root, 'next'), '--boot', '--json');
    assert.equal(next.code, 0, next.out);
    const { id } = (JSON.parse(next.out) as { lane: { device: { id: string } } }).lane.device;
    assert.equal(sim.devices.size, 1, `${why}: the next lane has another simulator`);
    const before = sim.calls.length;
    fs.writeFileSync(gate, '');
    await lost;
    assert.deepEqual(
      sim.calls.slice(before).filter(c => /^(shutdown|boot|installApp) /.test(c)),
      [],
      why,
    );
    assert.equal((await sim.device(id))?.state, 'Booted', why);
  }
});

/**
 * Has the call that `read` is part of go on only once its lane is released and another lane has booted its simulator and
 * done `then` there, and returns what the call changes on that simulator after.
 */
async function losesSimulator(
  w: World,
  sim: LinkedSim,
  read: 'readServicesOff' | 'device',
  work: () => Promise<unknown>,
  then: () => Promise<void> = () => Promise.resolve(),
): Promise<string[]> {
  const plain = sim[read].bind(sim) as (udid: string) => Promise<never>;
  let after = 0;
  let lost: Promise<void> | null = null;
  const lose = async () => {
    assert.equal((await registryCommand(w, sim, w.project, 'release')).code, 0);
    const next = await claim(w, sim, path.join(w.root, 'next'), '--boot');
    assert.equal(next.code, 0, next.out);
    assert.equal(sim.devices.size, 1, 'the next lane has another simulator');
    await then();
    after = sim.calls.length;
  };
  sim[read] = async (udid: string) => {
    const seen = await plain(udid);
    if (lost === null) await (lost = lose());
    return seen;
  };
  await work();
  assert.ok(after > 0, `${read} was not asked`);
  return sim.calls.slice(after).filter(call => /^(shutdown|boot|write\w*|delete\w*) /.test(call));
}

const RESTARTS: [string, (w: World, sim: LinkedSim) => Promise<unknown>][] = [
  ['up', (w, sim) => assert.rejects(up(w.deps({ sim }), OPTIONS), /lane \w+ has ended/)],
  [
    'claim --boot',
    async (w, sim) => {
      const { code, out } = await claim(w, sim, w.project, '--boot');
      assert.equal(code, 3, out);
      assert.match(out, /lost agentlane-pool\S* while it was being claimed/);
    },
  ],
];

for (const [command, work] of RESTARTS) {
  test(`${command} that would restart its simulator leaves it alone once another lane has it`, async t => {
    const w = world(t);
    const sim = linked(w);
    const config = { ...APP_ONLY, app: { ...APP_ONLY.app, scheme: undefined } };
    w.write(config);
    assert.equal((await claim(w, sim, w.project, '--boot')).code, 0);
    w.write({ ...config, simulator: { keep: ['push'] } });
    assert.deepEqual(await losesSimulator(w, sim, 'readServicesOff', () => work(w, sim)), []);
  });
}

test("a lane that is ending leaves the app's settings on its simulator alone once another lane has it", async t => {
  const w = world(t);
  const sim = linked(w);
  w.write({ ...CONFIG, app: { ...CONFIG.app, launch: 'bundler-pin', scheme: undefined } });
  const { lane } = await up(w.deps({ sim }), OPTIONS);
  const pin = () => sim.writeAppDefault(lane.device?.id ?? '', BUNDLE, 'RCT_jsLocation', 'localhost:1');
  const ending = () => tearDownLane(w.deps({ sim }), w.state, lane);
  assert.deepEqual(await losesSimulator(w, sim, 'device', ending, pin), []);
});

test("claim --boot in an app's folder of a monorepo keeps what that folder's config names, as up does, and so does the lane when it wakes", async t => {
  const w = world(t);
  const sim = linked(w);
  const app = path.join(w.project, 'apps', 'mobile');
  fs.rmSync(path.join(w.project, 'agentlane.json'));
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(app, 'agentlane.json'), JSON.stringify({ ...APP_ONLY, simulator: { keep: ['health'] } }));
  const claimed = await claim(w, sim, app, '--boot', '--json');
  assert.equal(claimed.code, 0, claimed.out);
  const { lane } = JSON.parse(claimed.out) as { lane: Lane };
  assert.ok(lane.device);
  const { services } = sim.get(lane.device.id);
  assert.deepEqual([services.off.has(HEALTH), services.off.has(PUSH)], [false, true]);

  const deps = w.deps({ sim });
  const registry = Registry.open({ dir: w.state, processes: deps.processes, ports: deps.ports, devices: deps.devices });
  t.after(() => {
    registry.close();
  });
  const held = registry.find(lane.owner, lane.worktree);
  assert.ok(held);
  assert.equal(parkNow(registry, held), true);
  assert.equal((await sim.device(lane.device.id))?.state, 'Shutdown');
  const park = registry.parkOf(held.id);
  assert.ok(park);
  await upWaker(deps)(held, {
    ...park,
    restarts: { ...NOTHING_TO_RESTART, device: { ...lane.device, booted: true } },
  });
  assert.equal((await sim.device(lane.device.id))?.state, 'Booted');
  assert.deepEqual([services.off.has(HEALTH), services.off.has(PUSH)], [false, true]);
});

test('up and doctor name a feature that is off in a simulator that counts as one that runs every service', async t => {
  const w = world(t);
  w.write({ ...APP_ONLY, hooks: { ...APP_ONLY.hooks, build: CONFIG.hooks.build } });
  const { lane } = await up(w.deps(), OPTIONS);
  const { services } = w.sim.get(lane.device?.id ?? '');
  services.off = new Set([PUSH]);
  const again = await up(w.deps(), OPTIONS);
  const { ok, detail } = servicesCheck(again.doctor.checks);
  for (const said of [detail, again.steps.find(s => s.step === 'background services')?.detail ?? '']) {
    assert.match(said, /^1 is off, .*4 GB.*; off: push; to turn one on, add it to simulator\.keep/);
  }
  assert.equal(ok, true);
  assert.deepEqual(countedMb(w), [4000]);
});

test('a simulator counts as one that runs every service until agentlane has started it without them, and again once something else restarts it', async t => {
  const w = world(t);
  const sim = linked(w);
  w.write({ ...APP_ONLY, app: { ...APP_ONLY.app, scheme: undefined }, hooks: { build: 'exit 1', launch: 'true' } });
  await claim(w, sim, w.project);
  const [id = ''] = [...(w.deps().devices.ios?.list() ?? [])].map(d => d.id);
  await sim.device(id);
  assert.equal(sim.get(id).services.recorded.size, 0, 'a claim that boots nothing left a list for whatever boots it next');
  assert.deepEqual(countedMb(w), [4000], 'not booted yet');

  await sim.boot(id);
  assert.equal((await claim(w, sim, w.project, '--boot')).code, 0);
  assert.deepEqual(countedMb(w), [4000], 'claimed while it ran every service');
  await assert.rejects(up(w.deps({ sim }), OPTIONS), /build/);
  assert.deepEqual(countedMb(w), [4000], 'brought up while it ran every service');

  const launchd = sleeper();
  t.after(() => launchd.kill());
  sim.launchdOf = () => identityOf(systemProcesses, launchd.pid ?? 0);
  await sim.shutdown(id);
  await assert.rejects(up(w.deps({ sim }), OPTIONS), /build/);
  assert.deepEqual(countedMb(w), [2000], 'started without them, though the build failed');
  launchd.kill();
  await once(launchd, 'exit');
  assert.deepEqual(countedMb(w), [4000], 'its launchd is gone, so something else started it since');
});

test('an app installed by hand is still there after up restarts the simulator for it', async t => {
  const w = world(t);
  const sim = linked(w);
  sim.installsInto = path.join(w.root, 'installed');
  sim.losesNewApps = true;
  w.write({ ...APP_ONLY, app: { ...APP_ONLY.app, output: undefined, scheme: undefined }, hooks: { launch: 'true' } });
  assert.equal((await claim(w, sim, w.project, '--boot')).code, 0);
  const app = writeBundle(path.join(w.root, 'Fake.app'), 'Fake', machO(['UIKit'], ['aps-environment']));
  fs.writeFileSync(path.join(app, FAKE_BUNDLE_ID_FILE), BUNDLE);
  const [id = ''] = [...sim.devices.keys()];
  assert.equal(sim.get(id).services.off.has(PUSH), true);
  await sim.installApp(id, app);

  await up(w.deps({ sim }), OPTIONS);
  assert.equal(sim.get(id).services.off.has(PUSH), false);
  assert.equal(sim.get(id).apps.has(BUNDLE), true, 'the restart lost the app');
});

test('claim --boot starts a simulator slim, --keep leaves a feature on, and the memory budget takes a second slim simulator where it takes no second full one', async t => {
  const w = world(t);
  const sim = linked(w);
  const file = path.join(w.state, 'config.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8')) as object;
  fs.writeFileSync(file, JSON.stringify({ ...config, memoryBudgetGB: 7 }));
  const folder = (name: string) => path.join(w.root, name);
  const first = await claim(w, sim, folder('one'), '--keep', 'push', '--boot');
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, /starts without icloud, .*--keep/);
  const [device] = sim.devices.values();
  assert.equal(device?.services.off.has(HEALTH), true);
  assert.equal(device.services.off.has(PUSH), false);
  const second = await claim(w, sim, folder('two'), '--keep', 'all', '--boot');
  assert.equal(second.code, 0, second.out);
  assert.deepEqual(countedMb(w), [2060, 4000]);
  const third = await claim(w, sim, folder('three'), '--boot');
  assert.notEqual(third.code, 0, 'a third simulator was let in with 1 GB left');
});
