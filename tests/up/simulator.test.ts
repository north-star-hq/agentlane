import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { systemProcesses } from '../../src/processes.ts';
import { tcpProbe } from '../../src/registry/ports.ts';
import { readRegistryStatus } from '../../src/registry/registry.ts';
import { runRegistryCommand } from '../../src/registry-cli.ts';
import { realServiceSystem } from '../../src/services/system.ts';
import type { DoctorCheck } from '../../src/up/doctor.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import { up } from '../../src/up/up.ts';
import { machO } from '../support/mach-o.ts';
import { BUNDLE, CONFIG, OPTIONS, world, type World } from '../support/up-world.ts';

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

const callsTo = (w: World, name: string) => w.sim.calls.filter(c => c.startsWith(`${name} `)).length;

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
  assert.deepEqual(countedMb(w), [2000]);

  const shutdowns = callsTo(w, 'shutdown');
  await up(w.deps(), OPTIONS);
  assert.equal(callsTo(w, 'shutdown'), shutdowns, 'a second up restarted a simulator that has what the app needs');

  const other = path.join(w.root, 'other');
  fs.cpSync(w.project, other, { recursive: true });
  const boots = callsTo(w, 'boot');
  const next = await up(w.deps({ cwd: other }), OPTIONS);
  assert.notEqual(next.lane.device?.id, first.lane.device?.id);
  assert.equal(callsTo(w, 'boot'), boots + 1, "the next lane's simulator restarted for a feature the last build was seen to use");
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

test('claim starts a simulator slim, --keep leaves a feature on, and the memory budget takes two slim simulators where it took one', async t => {
  const w = world(t);
  const file = path.join(w.state, 'config.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8')) as object;
  fs.writeFileSync(file, JSON.stringify({ ...config, memoryBudgetGB: 4 }));
  const claim = async (folder: string, ...args: string[]) => {
    const dir = path.join(w.root, folder);
    fs.mkdirSync(dir);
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
      sim: w.sim,
      system: realServiceSystem,
      browser: w.browser,
    });
    return { code, out: out.join('') };
  };
  const first = await claim('one', '--keep', 'push');
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, /starts without icloud, .*--keep/);
  const [device] = w.sim.devices.values();
  assert.equal(device?.services.recorded.has(HEALTH), true);
  assert.equal(device.services.recorded.has(PUSH), false);
  const full = await claim('two', '--keep', 'all');
  assert.notEqual(full.code, 0, 'a full simulator was let in beside a slim one within 4 GB');
  const second = await claim('three');
  assert.equal(second.code, 0, second.out);
});
