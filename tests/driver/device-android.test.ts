import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { callEngine, engineFlows, stopEngine } from '../../src/driver/client.ts';
import { runDriverCommand, type DriverCliDeps } from '../../src/driver-cli.ts';
import { escapeRegex } from '../../src/driver/selector.ts';
import { systemProcesses } from '../../src/processes.ts';
import { resolveOwner } from '../../src/registry/owner.ts';
import { tcpProbe } from '../../src/registry/ports.ts';
import { Registry } from '../../src/registry/registry.ts';
import type { Lane } from '../../src/registry/types.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import type { EnvDeps } from '../../src/up/deps.ts';
import { laneDir, readUpRecord } from '../../src/up/lane-files.ts';
import { relaunchApp, signInApp, up } from '../../src/up/up.ts';
import { FakeAdb } from '../devices/fake-adb.ts';
import { driverWorld, until, type DriverWorld } from '../support/driver-world.ts';
import { fakeDriver, olderEngine } from '../support/lane-engine.ts';
import { API, BUNDLE, CONFIG, METRO, OPTIONS, world, type World } from '../support/up-world.ts';

const PKG = 'com.example.expoapp';
const EXIT_FAILED = 1;
const EXIT_USAGE = 2;

interface Cli {
  adb: FakeAdb;
  serials: string[];
  out: string[];
  err: string[];
  device(...args: string[]): Promise<number>;
}

function cli(w: DriverWorld): Cli {
  const serial = w.lane.device?.serial ?? '';
  const adb = new FakeAdb(serial);
  adb.installed.set(PKG, ['/data/app/base.apk']);
  adb.declared.set(
    PKG,
    new Set([
      'android.permission.CAMERA',
      'android.permission.ACCESS_FINE_LOCATION',
      'android.permission.ACCESS_COARSE_LOCATION',
    ]),
  );
  const serials: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const deps: DriverCliDeps = {
    env: { ...w.env, AGENTLANE_STATE_DIR: w.stateDir, AGENTLANE_OWNER_PID: String(w.owner.pid) },
    cwd: w.worktree,
    stdout: text => out.push(text),
    stderr: text => err.push(text),
    stdin: new PassThrough(),
    output: new PassThrough(),
    processes: systemProcesses,
    adb: asked => {
      serials.push(asked);
      return adb;
    },
  };
  return { adb, serials, out, err, device: (...args) => runDriverCommand('device', args, deps) };
}

test('device controls on an emulator lane run adb against the claimed serial only, and say what they did', async t => {
  const w = await driverWorld({ platform: 'android' });
  t.after(() => w.close());
  const c = cli(w);
  assert.match(w.lane.device?.serial ?? '', /^emulator-\d+$/);

  assert.equal(await c.device('location', '32.07,34.78'), 0, c.err.join(''));
  assert.deepEqual(c.adb.location, { latitude: 32.07, longitude: 34.78 });
  assert.equal(await c.device('appearance', 'dark'), 0, c.err.join(''));
  assert.equal(c.adb.night, 'dark');
  assert.equal(await c.device('open', 'expoexample://settings'), 0, c.err.join(''));
  assert.deepEqual(c.adb.starts.at(-1), ['-a', 'android.intent.action.VIEW', '-d', 'expoexample://settings']);

  assert.equal(await c.device('permission', 'grant', 'location', PKG), 0, c.err.join(''));
  assert.deepEqual(
    [...(c.adb.granted.get(PKG) ?? [])],
    ['android.permission.ACCESS_FINE_LOCATION', 'android.permission.ACCESS_COARSE_LOCATION'],
  );
  assert.equal(await c.device('permission', 'reset', 'location', PKG), 0, c.err.join(''));
  assert.equal(c.adb.granted.get(PKG)?.size, 0);
  assert.ok(c.adb.calls.includes(`pm clear-permission-flags ${PKG} android.permission.ACCESS_FINE_LOCATION`));
  assert.equal(await c.device('permission', 'grant', 'all', PKG), 0, c.err.join(''));
  assert.match(c.out.at(-1) ?? '', /doesn't request READ_CALENDAR/);

  assert.deepEqual(new Set(c.serials), new Set([w.lane.device?.serial]));
  assert.deepEqual(c.out.slice(0, 3), [
    'Location set to 32.07,34.78.\n',
    'Appearance is dark.\n',
    'Opened expoexample://settings.\n',
  ]);
});

test('an emulator control that has no adb equivalent refuses, saying why and what to do instead', async t => {
  const w = await driverWorld({ platform: 'android' });
  t.after(() => w.close());
  const c = cli(w);
  const cases: [string[], RegExp][] = [
    [['location', 'clear'], /GPS always has a fix/],
    [['push', PKG, '-'], /no local push/],
    [['clipboard', 'get'], /no shell command for the clipboard/],
    [['permission', 'grant', 'bluetooth', PKG], /services on Android: all, calendar, camera/],
  ];
  for (const [args, message] of cases) {
    c.err.length = 0;
    assert.equal(await c.device(...args), EXIT_USAGE, args.join(' '));
    assert.match(c.err.join(''), message, args.join(' '));
  }
  c.err.length = 0;
  assert.equal(await c.device('permission', 'grant', 'contacts', PKG), EXIT_FAILED);
  assert.match(c.err.join(''), /com\.example\.expoapp requests none of android\.permission\.READ_CONTACTS/);
  assert.deepEqual(
    c.adb.calls.filter(call => !call.startsWith('pm grant')),
    [],
    'a refused control changed the emulator',
  );
});

/** A hook's environment as `up` gave it, less the mark `up` sets on what it runs. */
function outsideUp(environment: string): string {
  return environment.replace(/^AGENTLANE_BRINGING_UP=.*\n/m, '');
}

const { signin: SIGNIN, ...HOOKS } = {
  ...CONFIG.hooks,
  build: 'mkdir -p build && printf com.example.fake > build/app.apk',
};
const ANDROID = { ...CONFIG, app: { ...CONFIG.app, android: { output: 'build/app.apk' } }, hooks: HOOKS };
const DEV_CLIENT_LINK = `fakeapp://expo-development-client/?url=${encodeURIComponent(`http://localhost:${String(METRO)}`)}`;
const DEV_CLIENT_START = `am start -a android.intent.action.VIEW -d ${DEV_CLIENT_LINK} --es apiBaseUrl http://localhost:${String(API)} ${BUNDLE}`;
const RESET_CALLS = [`force-stop ${BUNDLE}`, `pm clear ${BUNDLE}`];

interface Emulator {
  w: World;
  lane: Lane;
  serial: string;
  adb: FakeAdb;
}

async function upEmulator(t: TestContext, config: Record<string, unknown> = {}): Promise<Emulator> {
  const w = world(t);
  w.write({ ...ANDROID, ...config });
  const result = await up(w.deps(), { ...OPTIONS, platform: 'android' });
  const serial = result.lane.device?.serial ?? '';
  const adb = w.emulators.get(serial);
  assert.ok(adb, `up ran no adb against ${serial}`);
  return { w, lane: result.lane, serial, adb };
}

interface ResetCli {
  out: string[];
  err: string[];
  serials: string[];
  /** How many adb calls had run when each sign-in began. */
  signIns: number[];
  device(...args: string[]): Promise<number>;
  driver(...args: string[]): Promise<number>;
}

function resetCli(e: Emulator, upDeps: EnvDeps = e.w.deps()): ResetCli {
  const out: string[] = [];
  const err: string[] = [];
  const serials: string[] = [];
  const signIns: number[] = [];
  const deps: DriverCliDeps = {
    env: upDeps.env,
    cwd: e.w.project,
    stdout: text => out.push(text),
    stderr: text => err.push(text),
    stdin: new PassThrough(),
    output: new PassThrough(),
    processes: systemProcesses,
    sim: e.w.sim,
    adb: serial => {
      serials.push(serial);
      return upDeps.adb?.(serial) ?? new FakeAdb(serial);
    },
    relaunch: (lane, config) => relaunchApp(upDeps, lane, config),
    signIn: (lane, config) => {
      signIns.push(e.adb.calls.length);
      return signInApp(upDeps, lane, config);
    },
  };
  return {
    out,
    err,
    serials,
    signIns,
    device: (...args) => runDriverCommand('device', args, deps),
    driver: (...args) => runDriverCommand('driver', args, deps),
  };
}

interface Check {
  name: string;
  ok: boolean;
  detail: string;
  warning?: boolean;
}

async function doctor(w: World): Promise<Check[]> {
  const out: string[] = [];
  await runUpCommand('doctor', ['--json'], w.deps(), text => out.push(text));
  return (JSON.parse(out.join('')) as { checks: Check[] }).checks;
}

const failing = (checks: Check[]) => checks.filter(c => !c.ok).map(c => `${c.name}: ${c.detail}`);
const warned = (checks: Check[]) => checks.filter(c => c.warning).map(c => `${c.name}: ${c.detail}`);
const details = (checks: Check[]) => checks.map(c => `${c.name}: ${c.detail}`);

test("reset-app on an emulator clears the app's data on the lane's own emulator, in order, launches it as up does, and leaves doctor as up left it", async t => {
  const e = await upEmulator(t);
  const { adb, serial } = e;
  const before = await doctor(e.w);
  assert.deepEqual(failing(before), []);
  adb.data.set(BUNDLE, new Map([['onboarded', 'yes']]));
  adb.declared.set(BUNDLE, new Set(['android.permission.CAMERA']));
  adb.granted.set(BUNDLE, new Set(['android.permission.CAMERA']));
  const from = adb.calls.length;

  const c = resetCli(e);
  assert.equal(await c.device('reset-app'), 0, c.err.join(''));

  assert.deepEqual(new Set(c.serials), new Set([serial]));
  assert.deepEqual([...e.w.emulators.keys()], [serial], 'adb ran against an emulator the lane does not hold');
  assert.deepEqual(adb.calls.slice(from), [...RESET_CALLS, `force-stop ${BUNDLE}`, DEV_CLIENT_START]);
  assert.equal(adb.running.has(BUNDLE), true);
  assert.equal(adb.data.has(BUNDLE), false, "the app's data outlived the reset");
  assert.equal(adb.granted.has(BUNDLE), false, 'a permission granted after up outlived the reset');
  assert.deepEqual(c.signIns, [], 'a project without a signin hook signed in');

  const after = await doctor(e.w);
  assert.deepEqual(failing(after), []);
  assert.deepEqual(warned(after), warned(before));
  assert.deepEqual(details(after), details(before));

  assert.match(
    c.out.join(''),
    new RegExp(
      `^Reset com\\.example\\.fake on ${escapeRegex(e.lane.device?.name ?? '')} in \\d+\\.\\d s:\\n` +
        '  stopped it and cleared its data with pm clear, which also took back its runtime permissions \\(up grants none\\)\\n' +
        `  dev client opened with ${escapeRegex(DEV_CLIENT_START)}\\n$`,
    ),
  );
});

test('reset-app on an emulator launches a bundler-pin app at its launcher activity with the dials, over the pin up put in place', async t => {
  const e = await upEmulator(t, { app: { ...ANDROID.app, launch: 'bundler-pin' } });
  const { adb } = e;
  const before = await doctor(e.w);
  assert.deepEqual(failing(before), []);
  const from = adb.calls.length;

  const c = resetCli(e);
  assert.equal(await c.device('reset-app'), 0, c.err.join(''));

  const start = `am start -n ${BUNDLE}/.MainActivity --es apiBaseUrl http://localhost:${String(API)}`;
  assert.deepEqual(adb.calls.slice(from), [...RESET_CALLS, `force-stop ${BUNDLE}`, start]);
  assert.equal(adb.reverseRules.get(8081), METRO);
  const after = await doctor(e.w);
  assert.deepEqual(failing(after), []);
  assert.deepEqual(details(after), details(before));
  assert.match(
    c.out.join(''),
    new RegExp(
      `\\n {2}bundler pinned by adb reverse \\(localhost:8081 on the emulator is Metro\\); launched with ${escapeRegex(start)}\\n$`,
    ),
  );
});

test('reset-app on an emulator whose launch hook starts the app runs the hook again with the dials as intent extras', async t => {
  const e = await upEmulator(t, {
    app: { ...ANDROID.app, launch: 'hook' },
    hooks: { ...HOOKS, launch: 'printf "%s" "$AGENTLANE_LAUNCH_ARGS" > launch-args.txt' },
  });
  fs.rmSync(path.join(e.w.project, 'launch-args.txt'));
  const from = e.adb.calls.length;

  const c = resetCli(e);
  assert.equal(await c.device('reset-app'), 0, c.err.join(''));

  assert.deepEqual(e.adb.calls.slice(from), RESET_CALLS);
  assert.equal(e.w.read('launch-args.txt'), `--es apiBaseUrl http://localhost:${String(API)}`);
  assert.match(c.out.join(''), /\n {2}the launch hook ran\n$/);
});

test("on an emulator lane, up's setup, build and launch hooks and reset-app's launch hook get the lane's emulator in ANDROID_SERIAL, whatever the caller's names", async t => {
  const w = world(t);
  const record = (name: string) => `printf '%s\\n' "\${ANDROID_SERIAL-unset}" >> ${name}.serial`;
  w.write({
    ...ANDROID,
    app: { ...ANDROID.app, launch: 'hook' },
    hooks: {
      ...HOOKS,
      setup: `${record('setup')} && ${HOOKS.setup}`,
      build: `${record('build')} && ${HOOKS.build}`,
      launch: record('launch'),
    },
  });
  const base = w.deps();
  const caller: EnvDeps = { ...base, env: { ...base.env, ANDROID_SERIAL: 'emulator-9998' } };
  const result = await up(caller, { ...OPTIONS, platform: 'android' });
  const serial = result.lane.device?.serial ?? '';
  const adb = w.emulators.get(serial);
  assert.ok(adb, w.lines.join('\n'));
  assert.deepEqual(
    ['setup', 'build', 'launch'].map(hook => w.read(`${hook}.serial`)),
    [`${serial}\n`, `${serial}\n`, `${serial}\n`],
  );

  const c = resetCli({ w, lane: result.lane, serial, adb }, caller);
  assert.equal(await c.device('reset-app'), 0, c.err.join(''));
  assert.equal(w.read('launch.serial'), `${serial}\n${serial}\n`);
});

test("reset-app on an emulator runs the project's signin hook after the launch, with the lane's environment, as up does", async t => {
  const e = await upEmulator(t, { hooks: { ...HOOKS, signin: SIGNIN } });
  const upEnvironment = e.w.read('signin.env');
  assert.match(upEnvironment, new RegExp(`^AGENTLANE_DEVICE=${e.serial}$`, 'm'));
  fs.rmSync(path.join(e.w.project, 'signin.env'));
  const from = e.adb.calls.length;

  const c = resetCli(e);
  assert.equal(await c.device('reset-app'), 0, c.err.join(''));

  assert.deepEqual(e.adb.calls.slice(from), [...RESET_CALLS, `force-stop ${BUNDLE}`, DEV_CLIENT_START]);
  assert.deepEqual(c.signIns, [e.adb.calls.length], 'the signin hook ran before the launch, or more than once');
  assert.equal(e.w.read('signin.env'), outsideUp(upEnvironment));
  assert.match(
    c.out.join(''),
    new RegExp(
      `\\n {2}dev client opened with [^\\n]+\\n {2}ran the signin hook \\(log: ${escapeRegex(path.join(laneDir(e.w.state, e.lane.id), 'hooks', 'signin.log'))}\\)\\n$`,
    ),
  );
});

test('a signin hook that fails after the reset fails reset-app on an emulator with what up says of it, the app launched from a clean start', async t => {
  const e = await upEmulator(t, { hooks: { ...HOOKS, signin: SIGNIN } });
  const refusing = 'echo the test account is locked >&2; exit 1';
  e.w.write({ ...ANDROID, hooks: { ...HOOKS, signin: refusing } });
  e.adb.data.set(BUNDLE, new Map([['session', 'token']]));

  const c = resetCli(e);
  assert.equal(await c.device('reset-app'), 1);

  assert.match(
    c.err.join(''),
    new RegExp(
      `^agentlane: the signin hook exited 1: ${escapeRegex(refusing)}\\n(?: {2}\\| .*\\n)* {2}\\| the test account is locked\\nfull log: \\S+/hooks/signin\\.log\\n` +
        'reset-app had given com\\.example\\.fake a clean start and launched it, but it is not signed in: fix this, then run node_modules/\\.bin/agentlane device reset-app again\\n$',
    ),
  );
  assert.deepEqual(c.out, []);
  assert.equal(e.adb.running.has(BUNDLE), true);
  assert.equal(e.adb.data.has(BUNDLE), false);
});

test('a step of reset-app that fails on an emulator says what failed, what state the app is in, and the command that recovers', async t => {
  const e = await upEmulator(t);
  const { adb } = e;
  const cases: { step: 'forceStop' | 'clearData' | 'start'; said: RegExp; calls: string[]; running: boolean; data: boolean }[] = [
    {
      step: 'forceStop',
      said: /^agentlane: reset-app failed stopping the app: adb broke\. its data is as it was; run node_modules\/\.bin\/agentlane device reset-app again\n$/,
      calls: [`force-stop ${BUNDLE}`],
      running: true,
      data: true,
    },
    {
      step: 'clearData',
      said: /^agentlane: reset-app failed clearing the app's data: adb broke\. com\.example\.fake is stopped, with its data as far as pm clear got; run node_modules\/\.bin\/agentlane device reset-app again\n$/,
      calls: RESET_CALLS,
      running: false,
      data: true,
    },
    {
      step: 'start',
      said: /^agentlane: reset-app failed launching the app: adb broke\. com\.example\.fake's data is cleared, and it may not be running; node_modules\/\.bin\/agentlane up --platform android launches it\n$/,
      calls: [...RESET_CALLS, `force-stop ${BUNDLE}`, DEV_CLIENT_START],
      running: false,
      data: false,
    },
  ];
  for (const { step, said, calls, running, data } of cases) {
    adb.running.add(BUNDLE);
    adb.data.set(BUNDLE, new Map([['onboarded', 'yes']]));
    adb.failing.set(step, new Error('adb broke'));
    const from = adb.calls.length;
    const c = resetCli(e);
    assert.equal(await c.device('reset-app'), 1, step);
    assert.match(c.err.join(''), said, step);
    assert.deepEqual(adb.calls.slice(from), calls, step);
    assert.equal(adb.running.has(BUNDLE), running, step);
    assert.equal(adb.data.has(BUNDLE), data, step);
    assert.deepEqual(c.out, [], step);
    adb.failing.delete(step);
  }
  const recovered = resetCli(e);
  assert.equal(await recovered.device('reset-app'), 0, recovered.err.join(''));
  assert.equal(adb.running.has(BUNDLE), true);
});

test('reset-app on an emulator without the app installs the APK up installed, launches it as up does, and leaves doctor as up did', async t => {
  const e = await upEmulator(t);
  const before = await doctor(e.w);
  assert.deepEqual(failing(before), []);
  e.adb.installed.delete(BUNDLE);
  const from = e.adb.calls.length;

  const c = resetCli(e);
  assert.equal(await c.device('reset-app'), 0, c.err.join(''));

  const apk = path.join(e.w.project, 'build', 'app.apk');
  assert.deepEqual(e.adb.calls.slice(from), [`install ${apk}`, `force-stop ${BUNDLE}`, DEV_CLIENT_START]);
  assert.equal(e.adb.running.has(BUNDLE), true);
  const after = await doctor(e.w);
  assert.deepEqual(failing(after), []);
  assert.deepEqual(details(after), details(before));
  assert.match(
    c.out.join(''),
    new RegExp(
      `^Reset com\\.example\\.fake on ${escapeRegex(e.lane.device?.name ?? '')} in \\d+\\.\\d s:\\n` +
        `  it was not installed, so installed the build up had installed, ${escapeRegex(apk)}\\n` +
        `  dev client opened with ${escapeRegex(DEV_CLIENT_START)}\\n$`,
    ),
  );
});

for (const [missing, spoil, said] of [
  [
    'its APK gone',
    (e: Emulator) => {
      fs.rmSync(path.join(e.w.project, 'build', 'app.apk'));
    },
    '<apk>, the build up installed, is gone. node_modules/.bin/agentlane up --platform android builds it again',
  ],
  [
    'its APK changed since',
    (e: Emulator) => {
      fs.appendFileSync(path.join(e.w.project, 'build', 'app.apk'), '\n');
    },
    "<apk> has changed since up installed it on the lane's emulator. node_modules/.bin/agentlane up --platform android installs the new build there",
  ],
] as const) {
  test(`reset-app on an emulator without the app and with ${missing} refuses before touching the emulator, saying why and that up fixes it`, async t => {
    const e = await upEmulator(t);
    e.adb.installed.delete(BUNDLE);
    spoil(e);
    const from = e.adb.calls.length;
    const c = resetCli(e);
    assert.equal(await c.device('reset-app'), 1);
    assert.equal(
      c.err.join(''),
      `agentlane: com.example.fake is not installed on ${e.serial}, and there is no build reset-app can trust to install: ${said.replace('<apk>', path.join(e.w.project, 'build', 'app.apk'))}\n`,
    );
    assert.deepEqual(e.adb.calls.slice(from), []);
  });
}

test('when the APK fails to install on an emulator without the app, reset-app says the app was missing, and runs again once it can', async t => {
  const e = await upEmulator(t);
  e.adb.installed.delete(BUNDLE);
  e.adb.failing.set('install', new Error('adb broke'));
  const c = resetCli(e);
  assert.equal(await c.device('reset-app'), 1);
  assert.equal(
    c.err.join(''),
    "agentlane: reset-app failed installing the lane's build: adb broke. com.example.fake was missing before reset-app ran; run node_modules/.bin/agentlane device reset-app again\n",
  );
  e.adb.failing.delete('install');
  const again = resetCli(e);
  assert.equal(await again.device('reset-app'), 0, again.err.join(''));
  assert.equal(e.adb.running.has(BUNDLE), true);
});

test('reset-app on an emulator refuses when the config now names another package than the one up installed, before touching the emulator', async t => {
  const e = await upEmulator(t);
  const other = 'com.example.other';
  e.adb.installed.set(other, [`/data/app/${other}/base.apk`]);
  e.w.write({ ...ANDROID, app: { ...ANDROID.app, bundleId: other } });
  const from = e.adb.calls.length;
  const c = resetCli(e);
  assert.equal(await c.device('reset-app'), 1, c.out.join(''));
  assert.match(
    c.err.join(''),
    new RegExp(
      `^agentlane: .*agentlane\\.json now names the app ${other.replaceAll('.', '\\.')}, and up brought lane ${e.lane.id} up with ${BUNDLE.replaceAll('.', '\\.')}, so reset-app would reset an app the lane didn't install\\n`,
    ),
  );
  assert.deepEqual(e.adb.calls.slice(from), []);
});

for (const [how, cacheMode, failed] of [
  ['whose build failed', 'no-cache', /the build hook exited 1/],
  ["that installed the build cache's build of the package before", 'use', /com\.example\.other is not installed/],
] as const) {
  test(`after the config names another package and an up ${how}, reset-app on an emulator refuses to install the APK of the package before, before touching the emulator`, async t => {
    const e = await upEmulator(t);
    const other = 'com.example.other';
    e.w.write({ ...ANDROID, hooks: { ...HOOKS, build: 'exit 1' }, app: { ...ANDROID.app, bundleId: other } });
    await assert.rejects(up(e.w.deps(), { ...OPTIONS, platform: 'android', cacheMode }), failed);
    const record = readUpRecord(laneDir(e.w.state, e.lane.id));
    assert.equal(record?.bundleId, other);
    let why: string;
    if (cacheMode === 'use') {
      const installed = record.appNotFound?.file ?? '';
      assert.deepEqual([record.app, record.appNotFound?.bundleId], [undefined, other]);
      assert.ok(fs.existsSync(installed), 'up installed no file of the package before');
      why = `up installed ${installed} on the lane's emulator last, and then didn't find ${other} there`;
    } else {
      assert.equal(record.appStamp?.bundleId, BUNDLE);
      const stale = record.app ?? '';
      assert.ok(fs.existsSync(stale), 'up left no file of the package before to trust');
      why = `${stale} is the build of ${BUNDLE} up installed, and the lane's app is ${other} now`;
    }
    const from = e.adb.calls.length;

    const c = resetCli(e);
    assert.equal(await c.device('reset-app'), 1, c.out.join(''));
    assert.equal(
      c.err.join(''),
      `agentlane: ${other} is not installed on ${e.serial}, and there is no build reset-app can trust to install: ${why}. node_modules/.bin/agentlane up --platform android installs ${other}\n`,
    );
    assert.deepEqual(e.adb.calls.slice(from), []);
  });
}

test('reset-app on an emulator with the app installed and the APK up installed gone clears its data as it did before', async t => {
  const e = await upEmulator(t);
  fs.rmSync(path.join(e.w.project, 'build', 'app.apk'));
  const from = e.adb.calls.length;
  const c = resetCli(e);
  assert.equal(await c.device('reset-app'), 0, c.err.join(''));
  assert.deepEqual(e.adb.calls.slice(from), [...RESET_CALLS, `force-stop ${BUNDLE}`, DEV_CLIENT_START]);
});

test('reset-app refuses an emulator lane up never brought up for Android, before touching the emulator', async t => {
  const w = world(t);
  const deps = w.deps();
  const registry = Registry.open({ dir: w.state, processes: systemProcesses, ports: tcpProbe, devices: deps.devices });
  let lane: Lane;
  try {
    lane = (
      await registry.claim({
        owner: resolveOwner(deps.env, systemProcesses),
        worktree: w.project,
        projectRoot: w.project,
        services: [],
        device: { platform: 'android' },
        waitMs: 0,
      })
    ).lane;
  } finally {
    registry.close();
  }
  const serial = lane.device?.serial ?? '';
  assert.match(serial, /^emulator-\d+$/);
  const adb = deps.adb?.(serial);
  assert.ok(adb instanceof FakeAdb);
  adb.installed.set(BUNDLE, [`/data/app/${BUNDLE}/base.apk`]);
  const c = resetCli({ w, lane, serial, adb });
  assert.equal(await c.device('reset-app'), 1);
  assert.match(
    c.err.join(''),
    new RegExp(
      `^agentlane: up has not brought lane ${lane.id} up for Android, so it has no app that reset-app could put back\\nto fix: node_modules/\\.bin/agentlane up `,
    ),
  );
  assert.deepEqual(adb.calls, []);
});

test(
  'reset-app on an emulator refuses while the driver runs a flow, naming it, without touching the emulator, and runs with the driver idle or stopped',
  { timeout: 60_000 },
  async t => {
    const e = await upEmulator(t);
    const { w, lane, adb } = e;
    const driver = fakeDriver(w.root, w.state, lane, w.deps().env);
    t.after(() => stopEngine(w.state, lane, 15_000).catch(() => false));
    const look = await callEngine(driver, { op: 'look', args: {} });
    assert.equal(look.ok, true, look.error);

    const idle = resetCli(e);
    assert.equal(await idle.device('reset-app'), 0, `with the driver idle: ${idle.err.join('')}`);

    const flow = path.join(w.project, 'checkout.yaml');
    fs.writeFileSync(flow, `appId: ${BUNDLE}\n---\n- tapOn: Checkout\n`);
    const run = callEngine(driver, { op: 'run', args: { file: flow } });
    await until(async () => (await engineFlows(w.state, lane)).length === 1, 10_000, 'the run to start');
    const from = adb.calls.length;
    const busy = resetCli(e);
    assert.equal(await busy.device('reset-app'), 3);
    assert.match(
      busy.err.join(''),
      new RegExp(
        `^agentlane: lane ${lane.id}'s driver is running a flow, and reset-app would stop the app and clear its data under it\\n` +
          `  held by the lane's driver, running ${escapeRegex(flow)} in ${escapeRegex(lane.worktree)}, since \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}\\n` +
          'to recover:\\n' +
          '  node_modules/\\.bin/agentlane device reset-app {3}\\(again, once the flow has ended\\)\\n' +
          '  node_modules/\\.bin/agentlane driver stop {3}\\(ends the flow now; the next look or run starts the driver again\\)\\n$',
      ),
    );
    assert.deepEqual(adb.calls.slice(from), []);
    assert.equal(adb.running.has(BUNDLE), true);

    assert.equal(await stopEngine(w.state, lane, 15_000), true);
    assert.equal((await run).interrupted, 'asked to stop');
    const stopped = resetCli(e);
    assert.equal(await stopped.device('reset-app'), 0, `with the driver stopped: ${stopped.err.join('')}`);
  },
);

for (const busy of [false, true]) {
  test(`reset-app on an emulator against ${busy ? 'a busy' : 'an idle'} driver from before reset-app gives the driver stop fix, touching nothing`, async t => {
    const e = await upEmulator(t);
    await olderEngine(t, e.w.state, e.lane, busy);
    const from = e.adb.calls.length;
    const c = resetCli(e);
    assert.equal(await c.device('reset-app'), 1);
    assert.equal(
      c.err.join(''),
      `agentlane: lane ${e.lane.id}'s driver predates reset-app: an older agentlane started it, and it can't say whether it is running a flow\n` +
        'to fix: node_modules/.bin/agentlane driver stop   (it ends any flow the driver is running; the next look or run starts a current driver), then call again\n',
    );
    assert.deepEqual(e.adb.calls.slice(from), []);
  });
}

test('an adb transport reset during reset-app on an emulator gets the reverse rules back as up does: a relaunch after the launch, none after signin', async t => {
  for (const during of ['launch', 'signin'] as const) {
    const e = await upEmulator(t, { hooks: { ...HOOKS, signin: SIGNIN } });
    const { adb, serial } = e;
    const deps = e.w.deps();
    let resets = 0;
    const start = adb.start.bind(adb);
    adb.start = async args => {
      await start(args);
      if (during === 'launch' && resets++ === 0) adb.reverseRules.clear();
    };
    const upDeps: EnvDeps = {
      ...deps,
      log: line => {
        deps.log(line);
        if (during === 'signin' && line.startsWith('agentlane device reset-app: signin: ')) adb.reverseRules.clear();
      },
    };
    const rules = [...adb.reverseRules];
    assert.equal(rules.length, 2);
    const from = adb.calls.length;
    const c = resetCli(e, upDeps);
    assert.equal(await c.device('reset-app'), 0, `${during}: ${c.err.join('')}`);

    assert.deepEqual([...adb.reverseRules], rules, during);
    const starts = adb.calls.slice(from).filter(call => call.startsWith('am start'));
    assert.equal(starts.length, during === 'launch' ? 2 : 1, during);
    assert.deepEqual(
      e.w.lines.filter(line => line.includes('put back adb reverse')),
      [
        `agentlane device reset-app: put back adb reverse ${rules.map(([port]) => `localhost:${String(port)}`).join(', ')} on ${serial} after ${during}, which an adb transport reset had dropped`,
      ],
      during,
    );
    if (during === 'launch') {
      assert.match(
        c.out.join(''),
        /\n {2}dev client opened with [^\n]+, a second time, so the app loads its bundle over the reverse rules put back after the first\n/,
      );
    }
    assert.deepEqual(failing(await doctor(e.w)), [], during);
  }
});
