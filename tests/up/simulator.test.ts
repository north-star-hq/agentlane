import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { identityOf, systemProcesses } from '../../src/processes.ts';
import { tcpProbe } from '../../src/registry/ports.ts';
import { readRegistryStatus } from '../../src/registry/registry.ts';
import { runRegistryCommand } from '../../src/registry-cli.ts';
import { realServiceSystem } from '../../src/services/system.ts';
import type { DoctorCheck } from '../../src/up/doctor.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import { up } from '../../src/up/up.ts';
import { FAKE_BUNDLE_ID_FILE, type FakeSim } from '../devices/fake.ts';
import { FakeDevices } from '../support/fakes.ts';
import { LinkedSim } from '../support/linked-sim.ts';
import { machO, writeBundle } from '../support/mach-o.ts';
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

async function claim(w: World, sim: FakeSim, dir: string, ...args: string[]): Promise<{ code: number; out: string }> {
  fs.mkdirSync(dir, { recursive: true });
  const out: string[] = [];
  const deps = w.deps();
  const code = await runRegistryCommand('claim', ['--timeout', '0', '--worktree', dir, ...args], {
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
