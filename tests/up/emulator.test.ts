import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ownIdentity, systemProcesses } from '../../src/processes.ts';
import { STOCK_EMULATOR_MB } from '../../src/registry/config.ts';
import { readRegistryStatus } from '../../src/registry/registry.ts';
import type { DoctorCheck } from '../../src/up/doctor.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import { up } from '../../src/up/up.ts';
import type { FakeAdb } from '../devices/fake-adb.ts';
import { FakeDevices } from '../support/fakes.ts';
import { BUNDLE, CONFIG, OPTIONS, parkIdle, registry, world, type World } from '../support/up-world.ts';

const SPEECH = 'com.google.android.tts';
const MESSAGES = 'com.google.android.apps.messaging';
const CALLS = 'com.google.android.dialer';
const ANDROID = { ...OPTIONS, platform: 'android' } as const;

const PROJECT = {
  ...CONFIG,
  app: { ...CONFIG.app, launch: 'hook', android: { output: 'build/app.apk' } },
  services: {},
  hooks: { build: `mkdir -p build && printf ${BUNDLE} > build/app.apk`, launch: 'true' },
  preconditions: [],
};

function emulatorOf(w: World, serial: string | null | undefined): FakeAdb {
  const adb = w.emulators.get(serial ?? '');
  assert.ok(adb, 'no such emulator');
  return adb;
}

function avds(w: World): FakeDevices {
  const { android } = w.deps().devices;
  assert.ok(android instanceof FakeDevices);
  return android;
}

function servicesCheck(checks: readonly DoctorCheck[]): DoctorCheck {
  const check = checks.find(c => c.name === 'background services');
  assert.ok(check, 'doctor has no background services check');
  return check;
}

async function doctorOf(w: World): Promise<DoctorCheck> {
  const out: string[] = [];
  await runUpCommand('doctor', ['--platform', 'android', '--json'], w.deps(), text => out.push(text));
  return servicesCheck((JSON.parse(out.join('')) as { checks: DoctorCheck[] }).checks);
}

/** Which of speech, messages and calls the emulator goes without. */
const without = (adb: FakeAdb) => [SPEECH, MESSAGES, CALLS].filter(pkg => adb.switchedOff.has(pkg));

const boots = (w: World) => avds(w).calls.filter(call => call.startsWith('boot ')).length;

test("a lane's emulator goes without the apps this one doesn't use; one it starts to need fails doctor until up turns it on, with no restart", async t => {
  const w = world(t);
  w.write(PROJECT);
  const first = await up(w.deps(), ANDROID);
  const adb = emulatorOf(w, first.lane.device?.serial);
  assert.deepEqual(without(adb), [SPEECH, MESSAGES, CALLS]);
  assert.equal(adb.switchedOff.has('com.google.android.gms'), false);
  assert.match(servicesCheck(first.doctor.checks).detail, /off: speech, .*to turn one on, add it to simulator\.keep/);

  adb.declared.set(BUNDLE, new Set(['android.permission.RECORD_AUDIO']));
  const lacking = await doctorOf(w);
  assert.equal(lacking.ok, false);
  assert.match(lacking.detail, /^speech is off in this emulator .*the app uses it \(RECORD_AUDIO\)$/);
  await up(w.deps(), ANDROID);
  assert.deepEqual(without(adb), [MESSAGES, CALLS]);
  assert.equal(
    avds(w).calls.some(call => call.startsWith('shutdown ')),
    false,
  );
  assert.match((await doctorOf(w)).detail, /on for the app: speech \(RECORD_AUDIO\)/);
});

test('up and doctor say when emulators on this Mac start without a setting that failed here', async t => {
  const w = world(t);
  w.write(PROJECT);
  const note = 'emulators on this Mac start with their own memory until FILE is deleted, because one exited';
  avds(w).startsWithout = () => note;
  const { steps } = await up(w.deps(), ANDROID);
  const said = steps.find(s => s.step === 'background services')?.detail ?? '';
  assert.ok(said.endsWith(`; ${note}`), said);
  const { ok, detail } = await doctorOf(w);
  assert.deepEqual([ok, detail.endsWith(`; ${note}`)], [true, true], detail);
});

test('a project that keeps all gets its emulators as they come, also one exec --devices borrows: their own memory, every app on, and the full figure in the budget', async t => {
  const w = world(t);
  w.write({ ...PROJECT, simulator: { keep: 'all' } });
  avds(w).measure = () => ({ memoryMb: STOCK_EMULATOR_MB, process: ownIdentity(systemProcesses) });
  const { lane, doctor } = await up(w.deps(), ANDROID);
  assert.deepEqual([...avds(w).stock], [lane.device?.id]);
  assert.equal(emulatorOf(w, lane.device?.serial).switchedOff.size, 0);
  assert.match(servicesCheck(doctor.checks).detail, /^every preinstalled app is on, as simulator\.keep/);
  const { pool } = readRegistryStatus({ dir: w.state, processes: systemProcesses });
  assert.deepEqual(
    pool.map(d => d.memoryMb),
    [STOCK_EMULATOR_MB],
  );
  assert.equal(await runUpCommand('exec', ['--devices', '2', '--', 'true'], w.deps(), () => undefined), 0, w.lines.join('\n'));
  assert.equal(avds(w).stock.size, 2);
  assert.deepEqual(
    [...w.emulators.values()].map(adb => adb.switchedOff.size),
    [0, 0],
  );
});

test('claim --keep all gives a lane without agentlane.json an emulator with its own memory and every app on', async t => {
  const w = world(t);
  fs.rmSync(path.join(w.project, 'agentlane.json'));
  const claimed = await registry(w, 'claim', ['--platform', 'android', '--services', 'none', '--keep', 'all']);
  assert.equal(claimed.code, 0, claimed.said);
  assert.equal(avds(w).stock.size, 1);
  assert.deepEqual(
    [...w.emulators.values()].map(adb => adb.switchedOff.size),
    [0],
  );
});

test('claim turns off what the lane has no need of, says what, and leaves on what --keep names, also once the lane has parked and woken', async t => {
  const w = world(t);
  fs.rmSync(path.join(w.project, 'agentlane.json'));
  const wrong = await registry(w, 'claim', ['--platform', 'android', '--services', 'none', '--keep', 'push']);
  assert.notEqual(wrong.code, 0);
  assert.match(wrong.said, /no Android feature 'push'.*\n.*speech, assistant, messages, calls/);
  const claimed = await registry(w, 'claim', ['--platform', 'android', '--services', 'none', '--keep', 'calls']);
  assert.equal(claimed.code, 0, claimed.said);
  assert.match(claimed.said, /runs without speech, .*messages, .*claim with --keep/);
  const [adb, ...more] = w.emulators.values();
  assert.ok(adb && more.length === 0);
  assert.deepEqual(without(adb), [SPEECH, MESSAGES]);

  const [lane] = readRegistryStatus({ dir: w.state, processes: systemProcesses }).lanes;
  await parkIdle(w, lane?.id ?? '');
  adb.switchedOff.clear();
  const before = boots(w);
  assert.equal(await runUpCommand('exec', ['--', 'true'], w.deps(), () => undefined), 0, w.lines.join('\n'));
  assert.equal(boots(w), before + 1, 'the emulator did not come back');
  assert.deepEqual(without(adb), [SPEECH, MESSAGES]);
});

test("an emulator exec --devices borrows has on what the lane's own has on, and goes without the rest", async t => {
  const w = world(t);
  w.write(PROJECT);
  const { lane } = await up(w.deps(), ANDROID);
  const own = emulatorOf(w, lane.device?.serial);
  own.declared.set(BUNDLE, new Set(['android.permission.RECORD_AUDIO']));
  await up(w.deps(), ANDROID);
  assert.equal(await runUpCommand('exec', ['--devices', '2', '--', 'true'], w.deps(), () => undefined), 0, w.lines.join('\n'));
  const borrowed = [...w.emulators.values()].find(adb => adb !== own);
  assert.ok(borrowed);
  assert.deepEqual(without(borrowed), [MESSAGES, CALLS]);
});
