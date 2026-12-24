import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { callEngine, engineFlows, stopEngine } from '../../src/driver/client.ts';
import { runDriverCommand, type DriverCliDeps } from '../../src/driver-cli.ts';
import { enginePaths } from '../../src/driver/paths.ts';
import { escapeRegex } from '../../src/driver/selector.ts';
import { systemProcesses } from '../../src/processes.ts';
import { resolveOwner } from '../../src/registry/owner.ts';
import { tcpProbe } from '../../src/registry/ports.ts';
import { Registry } from '../../src/registry/registry.ts';
import type { Lane } from '../../src/registry/types.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import { laneDir, readUpRecord, writeUpRecord, type UpRecord } from '../../src/up/lane-files.ts';
import { relaunchApp, signInApp, up } from '../../src/up/up.ts';
import { until } from '../support/driver-world.ts';
import { fakeDriver, olderEngine } from '../support/lane-engine.ts';
import { API, BUNDLE, CONFIG, METRO, OPTIONS, world, type World } from '../support/up-world.ts';

/** A hook's environment as `up` gave it, less the mark `up` sets on what it runs. */
function outsideUp(environment: string): string {
  return environment.replace(/^AGENTLANE_BRINGING_UP=.*\n/m, '');
}

const DEBUG_BUILD =
  "mkdir -p build/Fake.app && printf com.example.fake > build/Fake.app/bundle-id && printf '<plist><dict><key>CFBundleExecutable</key><string>Fake</string></dict></plist>' > build/Fake.app/Info.plist && echo debug > build/Fake.app/Fake && touch build/Fake.app/Fake.debug.dylib";

const RESET_STEPS = ['terminate', 'uninstallApp', 'installApp', 'resetKeychain', 'restartSpringBoard', 'setLocation'];

interface Lanes {
  w: World;
  lane: Lane;
  udid: string;
}

const { signin: SIGNIN, ...HOOKS } = { ...CONFIG.hooks, build: DEBUG_BUILD };

async function upLane(t: TestContext, config: Record<string, unknown> = {}): Promise<Lanes> {
  const w = world(t);
  w.sim.installsInto = path.join(w.root, 'simulator-apps');
  w.write({ ...CONFIG, hooks: HOOKS, ...config });
  const result = await up(w.deps(), OPTIONS);
  return { w, lane: result.lane, udid: result.lane.device?.id ?? '' };
}

interface Cli {
  out: string[];
  err: string[];
  /** The simulator calls made before each sign-in began. */
  signIns: number[];
  device(...args: string[]): Promise<number>;
  driver(...args: string[]): Promise<number>;
}

function cli(w: World): Cli {
  const out: string[] = [];
  const err: string[] = [];
  const signIns: number[] = [];
  const deps: DriverCliDeps = {
    env: w.deps().env,
    cwd: w.project,
    stdout: text => out.push(text),
    stderr: text => err.push(text),
    stdin: new PassThrough(),
    output: new PassThrough(),
    processes: systemProcesses,
    devices: w.deps().devices,
    sim: w.sim,
    relaunch: (lane, config) => relaunchApp(w.deps(), lane, config),
    signIn: (lane, config) => {
      signIns.push(w.sim.calls.length);
      return signInApp(w.deps(), lane, config);
    },
  };
  return {
    out,
    err,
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
const detail = (checks: Check[], name: string) => checks.find(c => c.name === name)?.detail ?? `no ${name} check`;
const names = (calls: string[]) => calls.map(call => call.split(' ')[0]);
function editRecord(w: World, lane: Lane, edit: (record: UpRecord) => UpRecord): void {
  const dir = laneDir(w.state, lane.id);
  const record = readUpRecord(dir);
  assert.ok(record, 'up wrote no record');
  writeUpRecord(dir, edit(record));
}

function forgetApp(record: UpRecord): UpRecord {
  const next = { ...record };
  delete next.app;
  delete next.appStamp;
  return next;
}
const scratchLeft = (w: World, lane: Lane) =>
  fs.readdirSync(laneDir(w.state, lane.id)).filter(name => name.startsWith('reset-app-'));

test("reset-app gives the app a clean start on the lane's own simulator, in order, and leaves doctor as it found it", async t => {
  const { w, lane, udid } = await upLane(t);
  const before = await doctor(w);
  assert.deepEqual(failing(before), []);
  assert.match(detail(before, 'app variant'), /^Debug: the build up installed \(Fake sha256 [0-9a-f]{12}\)$/);
  const device = w.sim.get(udid);
  const installedBefore = device.apps.get(BUNDLE)?.container;
  device.apps.get(BUNDLE)?.defaults.set('onboarded', 'yes');
  device.keychain.add('com.example.fake: session');
  const from = w.sim.calls.length;
  const mutationsFrom = w.sim.mutations().length;

  const c = cli(w);
  assert.equal(await c.device('reset-app'), 0, c.err.join(''));

  const calls = w.sim.calls.slice(from).filter(call => !call.startsWith('sleep '));
  for (const call of calls) assert.equal(call.split(' ')[1], udid, `${call} is not aimed at the lane's simulator`);
  assert.ok(!calls.some(call => / booted\b/.test(call)));
  assert.deepEqual(names(w.sim.mutations().slice(mutationsFrom)), [...RESET_STEPS, 'terminate', 'launch']);
  assert.deepEqual(device.restarts, [[]], 'an app ran when SpringBoard restarted');
  const restartAt = calls.findIndex(call => call.startsWith('restartSpringBoard'));
  const readyRead = calls.findIndex((call, i) => i > restartAt && call.startsWith('readSpringBoardEvents'));
  assert.ok(restartAt >= 0 && readyRead > restartAt);
  assert.ok(calls.slice(0, restartAt).some(call => call === `appRunning ${udid} ${BUNDLE}`));

  const app = device.apps.get(BUNDLE);
  assert.equal(app?.running, true);
  assert.equal(app.defaults.has('onboarded'), false, "the app's data outlived the reset");
  assert.notEqual(app.container, installedBefore);
  assert.deepEqual([...device.keychain], []);
  assert.deepEqual(app.launchArgs, [
    '--initialUrl',
    `http://localhost:${String(METRO)}`,
    '-apiBaseUrl',
    `http://localhost:${String(API)}`,
  ]);
  assert.deepEqual(scratchLeft(w, lane), []);
  assert.deepEqual(c.signIns, [], 'a project without a signin hook signed in');

  const after = await doctor(w);
  assert.deepEqual(failing(after), []);
  assert.deepEqual(warned(after), warned(before));
  assert.equal(detail(after, 'app variant'), detail(before, 'app variant'));
  assert.equal(detail(after, 'hygiene'), detail(before, 'hygiene'));

  assert.match(
    c.out.join(''),
    new RegExp(
      `^Reset com\\.example\\.fake on ${lane.device?.name ?? ''} in \\d+\\.\\d s:\\n` +
        `  stopped it, removed it and installed its build \\(Fake\\.app\\) again; reset the simulator's keychain\\n` +
        '  restarted SpringBoard, which could launch apps 3\\.0 s later\\n' +
        '  set the location to 37\\.3349,-122\\.009 again\\n' +
        `  dev client launched with --initialUrl http://localhost:${String(METRO)} -apiBaseUrl http://localhost:${String(API)}\\n$`,
    ),
  );
});

test("reset-app on a bundler-pin lane writes back the pin and the dials removing the app wiped, and sets the lane's own location", async t => {
  const london = { latitude: 51.5072, longitude: -0.1276 };
  const { w, udid } = await upLane(t, { app: { ...CONFIG.app, launch: 'bundler-pin' }, hygiene: { location: london } });
  const before = await doctor(w);
  assert.deepEqual(failing(before), []);
  const mutationsFrom = w.sim.mutations().length;

  const c = cli(w);
  assert.equal(await c.device('reset-app'), 0, c.err.join(''));

  const mutations = w.sim.mutations().slice(mutationsFrom);
  assert.deepEqual(names(mutations).slice(0, RESET_STEPS.length), RESET_STEPS);
  assert.equal(mutations[RESET_STEPS.length - 1], `setLocation ${udid} ${JSON.stringify(london)}`);
  assert.deepEqual(names(mutations).slice(RESET_STEPS.length), ['writeAppDefault', 'writeAppDefault', 'terminate', 'launch']);
  const app = w.sim.get(udid).apps.get(BUNDLE);
  assert.equal(app?.defaults.get('RCT_jsLocation'), `localhost:${String(METRO)}`);
  assert.equal(app.defaults.get('apiBaseUrl'), `http://localhost:${String(API)}`);
  assert.equal(app.running, true);

  const after = await doctor(w);
  assert.deepEqual(failing(after), []);
  assert.deepEqual(warned(after), warned(before));
  assert.match(detail(after, 'hygiene'), /^location 51\.5072,-0\.1276; /);
  assert.match(
    c.out.join(''),
    /\n {2}set the location to 51\.5072,-0\.1276 again\n {2}bundler pinned to localhost:\d+; launched with /,
  );
});

test('reset-app on a lane whose launch hook starts the app runs the hook again, with the dial arguments, after the restart', async t => {
  const { w } = await upLane(t, {
    app: { ...CONFIG.app, launch: 'hook' },
    hooks: { ...HOOKS, launch: 'printf "%s" "$AGENTLANE_LAUNCH_ARGS" > launch-args.txt' },
  });
  fs.rmSync(path.join(w.project, 'launch-args.txt'));
  const mutationsFrom = w.sim.mutations().length;

  const c = cli(w);
  assert.equal(await c.device('reset-app'), 0, c.err.join(''));

  assert.deepEqual(names(w.sim.mutations().slice(mutationsFrom)), RESET_STEPS);
  assert.equal(w.read('launch-args.txt'), `-apiBaseUrl http://localhost:${String(API)}`);
  assert.match(c.out.join(''), /\n {2}the launch hook ran\n$/);
});

test("reset-app runs the project's signin hook after the launch, with the lane's environment, as up does", async t => {
  const { w, lane, udid } = await upLane(t, { hooks: { ...HOOKS, signin: SIGNIN } });
  const upEnvironment = w.read('signin.env');
  assert.match(upEnvironment, new RegExp(`^AGENTLANE_DEVICE=${udid}$`, 'm'));
  assert.match(upEnvironment, new RegExp(`^AGENTLANE_OWNER_PROCESS=${String(process.pid)}:.+$`, 'm'));
  fs.rmSync(path.join(w.project, 'signin.env'));
  const from = w.sim.calls.length;
  const mutationsFrom = w.sim.mutations().length;
  w.lines.length = 0;

  const c = cli(w);
  assert.equal(await c.device('reset-app'), 0, c.err.join(''));

  assert.deepEqual(
    w.lines.filter(line => line.includes(': signin: ')),
    [`agentlane device reset-app: signin: ${SIGNIN}   (log: ${path.join(laneDir(w.state, lane.id), 'hooks', 'signin.log')})`],
  );
  assert.deepEqual(names(w.sim.mutations().slice(mutationsFrom)), [...RESET_STEPS, 'terminate', 'launch']);
  const launchedAt = w.sim.calls.findLastIndex(call => call.startsWith(`launch ${udid} `));
  assert.equal(c.signIns.length, 1);
  assert.ok(launchedAt >= from && launchedAt < (c.signIns[0] ?? -1), 'the signin hook ran before the launch');
  assert.equal(w.read('signin.env'), outsideUp(upEnvironment));
  assert.match(
    c.out.join(''),
    new RegExp(
      `\\n {2}dev client launched with [^\\n]+\\n {2}ran the signin hook \\(log: ${escapeRegex(path.join(laneDir(w.state, lane.id), 'hooks', 'signin.log'))}\\)\\n$`,
    ),
  );
});

test('device types lists the names --device-type takes, by platform, also in a folder with no lane', async t => {
  const w = world(t);
  const c = cli(w);
  assert.equal(await c.device('types'), 0, c.err.join(''));
  assert.match(
    c.out.join(''),
    /^ios:\n(?: {2}.+\n)* {2}iPhone SE \(3rd generation\)\n(?: {2}.+\n)*android:\n(?: {2}.+\n)* {2}small_phone\n/,
  );
  c.out.length = 0;
  assert.equal(await c.device('types', '--platform', 'android'), 0, c.err.join(''));
  assert.doesNotMatch(c.out.join(''), /iPhone/);
});

test('reset-app leaves a second phone for the same app signed out, and says how to run the hook there', async t => {
  const { w } = await upLane(t, { hooks: { ...HOOKS, signin: SIGNIN } });
  const second = await up(w.deps(), { ...OPTIONS, platform: 'ios', on: 'small' });
  assert.match(second.signedOut ?? '', /^small is signed out/);
  const small = w.sim.get(second.lane.device?.id ?? '');
  small.defaultsOutside.set(BUNDLE, new Map([['token', 'seller']]));
  const c = cli(w);
  assert.equal(await c.device('reset-app', '--on', 'small'), 0, c.err.join(''));
  assert.deepEqual(c.signIns, []);
  assert.equal(small.defaultsOutside.has(BUNDLE), false, 'a sign-in in the defaults outlasts the app, which finds it again');
  assert.match(c.out.join(''), /left it signed out, .*up --on small --signin/);
});

test('a signin hook that fails after the reset fails reset-app with what up says of it, the app launched from a clean start', async t => {
  const { w, udid } = await upLane(t, { hooks: { ...HOOKS, signin: SIGNIN } });
  const failing = 'echo the test account is locked >&2; exit 1';
  w.write({ ...CONFIG, hooks: { ...HOOKS, signin: failing } });
  w.sim.get(udid).keychain.add('com.example.fake: session');

  const c = cli(w);
  assert.equal(await c.device('reset-app'), 1);

  assert.match(
    c.err.join(''),
    new RegExp(
      `^agentlane: the signin hook exited 1: ${escapeRegex(failing)}\\n(?: {2}\\| .*\\n)* {2}\\| the test account is locked\\nfull log: \\S+/hooks/signin\\.log\\n` +
        'reset-app had given com\\.example\\.fake a clean start and launched it, but it is not signed in: fix this, then run node_modules/\\.bin/agentlane device reset-app again\\n$',
    ),
  );
  assert.deepEqual(c.out, []);
  assert.equal(w.sim.get(udid).apps.get(BUNDLE)?.running, true);
  assert.deepEqual([...w.sim.get(udid).keychain], []);
});

test('an app that will not stop fails reset-app before anything is removed or restarted, saying why', async t => {
  const { w, lane, udid } = await upLane(t);
  w.sim.stubborn.add(BUNDLE);
  const mutationsFrom = w.sim.mutations().length;

  const c = cli(w);
  assert.equal(await c.device('reset-app'), 1);

  assert.match(
    c.err.join(''),
    new RegExp(
      `com\\.example\\.fake was still running on ${udid} 10\\.0 s after it was told to stop, so reset-app did not restart SpringBoard: a restart with the app running keeps the app's old scene\\. A debugger attached to the app keeps it running`,
    ),
  );
  assert.deepEqual(names(w.sim.mutations().slice(mutationsFrom)), ['terminate']);
  assert.deepEqual(w.sim.get(udid).restarts, []);
  assert.equal(w.sim.get(udid).apps.get(BUNDLE)?.running, true);
  assert.deepEqual(c.out, []);
  assert.deepEqual(scratchLeft(w, lane), []);
});

test('a SpringBoard that never says it can launch apps fails reset-app at the bound, naming what it waited for, and nothing after the wait runs', async t => {
  const { w, udid } = await upLane(t);
  w.sim.springBoardReadyMs = null;
  const from = w.sim.calls.length;
  const mutationsFrom = w.sim.mutations().length;

  const c = cli(w);
  assert.equal(await c.device('reset-app'), 1);

  assert.match(
    c.err.join(''),
    new RegExp(
      `SpringBoard on ${udid} did not log "Startup transition completed" within 20\\.0 s of its restart, so reset-app left the location as it was and did not launch the app\\. node_modules/\\.bin/agentlane up launches the app`,
    ),
  );
  assert.deepEqual(names(w.sim.mutations().slice(mutationsFrom)), RESET_STEPS.slice(0, -1));
  const calls = w.sim.calls.slice(from);
  const restartAt = calls.findIndex(call => call.startsWith('restartSpringBoard'));
  const waited = calls
    .slice(restartAt)
    .filter(call => call.startsWith('sleep '))
    .reduce((ms, call) => ms + Number(call.slice(6)), 0);
  assert.equal(waited, 20_000);
  assert.ok(calls.slice(restartAt + 1).every(call => /^(sleep|readSpringBoardEvents) /.test(call)));
  assert.equal(w.sim.get(udid).apps.get(BUNDLE)?.running, false);
});

test('a build that cannot be copied fails reset-app before it touches the simulator', async t => {
  const { w, lane, udid } = await upLane(t);
  fs.rmSync(w.sim.get(udid).apps.get(BUNDLE)?.container ?? '', { recursive: true, force: true });
  const mutationsFrom = w.sim.mutations().length;
  const c = cli(w);
  assert.equal(await c.device('reset-app'), 1);
  assert.match(
    c.err.join(''),
    /^agentlane: reset-app failed copying the installed build: .*ENOENT.*\. nothing on the simulator changed; make room in /,
  );
  assert.deepEqual(w.sim.mutations().slice(mutationsFrom), []);
  assert.deepEqual(scratchLeft(w, lane), []);
});

test('when the build fails to go back in, reset-app keeps the copy it took and says how to put it back', async t => {
  const { w, lane, udid } = await upLane(t);
  w.sim.failing.set('installApp', new Error('simctl install exited 1: no space'));
  const c = cli(w);
  assert.equal(await c.device('reset-app'), 1);
  const said =
    /reset-app failed installing its build again: simctl install exited 1: no space\. the build is kept in (\S+\/Fake\.app): 'xcrun simctl install (\S+) \1' puts it back, then node_modules\/\.bin\/agentlane up launches it/.exec(
      c.err.join(''),
    );
  assert.ok(said, c.err.join(''));
  assert.equal(said[2], udid);
  assert.equal(w.sim.get(udid).apps.has(BUNDLE), false);
  assert.equal(scratchLeft(w, lane).length, 1);
  w.sim.failing.delete('installApp');
  await w.sim.installApp(udid, said[1] ?? '');
  assert.equal(w.sim.get(udid).apps.has(BUNDLE), true);
});

test('reset-app says so when launchd killed SpringBoard instead of letting it exit on SIGTERM', async t => {
  const { w } = await upLane(t);
  w.sim.springBoardExitSignal = 'SIGKILL';
  const c = cli(w);
  assert.equal(await c.device('reset-app'), 0, c.err.join(''));
  assert.match(
    c.out.join(''),
    /\n {2}restarted SpringBoard, which could launch apps 3\.0 s later\n {2}SpringBoard ended by SIGKILL, not SIGTERM, which ends every app on the simulator: the driver's next call starts Maestro's runner again\n/,
  );
});

for (const [project, hooks, fix] of [
  ['', HOOKS, 'node_modules/.bin/agentlane up installs com.example.other'],
  [
    ' with no build hook',
    { ...HOOKS, build: undefined },
    'up has no build hook to install com.example.other with, so install it the way the project does, then run node_modules/.bin/agentlane up',
  ],
] as const) {
  test(`reset-app refuses when the config of a project${project} now names another app than the one up installed, before touching the simulator, with a fix that works`, async t => {
    const { w, lane, udid } = await upLane(t);
    const other = 'com.example.other';
    const otherApp = path.join(w.root, 'Other.app');
    fs.mkdirSync(otherApp);
    fs.writeFileSync(path.join(otherApp, 'bundle-id'), other);
    await w.sim.installApp(udid, otherApp);
    w.write({ ...CONFIG, hooks, app: { ...CONFIG.app, bundleId: other } });
    const mutationsFrom = w.sim.mutations().length;
    const c = cli(w);
    assert.equal(await c.device('reset-app'), 1, c.out.join(''));
    assert.equal(
      c.err.join(''),
      `agentlane: ${path.join(w.project, 'agentlane.json')} now names the app ${other}, and up brought lane ${lane.id} up with ${BUNDLE}, so reset-app would reset an app the lane didn't install\n` +
        `to fix: ${fix}; reset-app starts it clean after that\n`,
    );
    assert.deepEqual(w.sim.mutations().slice(mutationsFrom), []);
    assert.ok(w.sim.get(udid).apps.has(other));

    await up(w.deps(), OPTIONS);
    const again = cli(w);
    assert.equal(await again.device('reset-app'), 0, again.err.join(''));
    assert.equal(w.sim.get(udid).apps.get(other)?.running, true);
  });
}

test('with the app missing, reset-app installs the build up installed, gives it the rest of a clean start, and leaves doctor as up did', async t => {
  const { w, lane, udid } = await upLane(t);
  const before = await doctor(w);
  assert.deepEqual(failing(before), []);
  await w.sim.uninstallApp(udid, BUNDLE);
  const device = w.sim.get(udid);
  device.keychain.add('com.example.fake: session');
  const mutationsFrom = w.sim.mutations().length;

  const c = cli(w);
  assert.equal(await c.device('reset-app'), 0, c.err.join(''));

  const output = path.join(w.project, 'build', 'Fake.app');
  const mutations = w.sim.mutations().slice(mutationsFrom);
  assert.equal(mutations[0], `installApp ${udid} ${output}`);
  assert.deepEqual(names(mutations), [...RESET_STEPS.slice(2), 'terminate', 'launch']);
  assert.equal(device.apps.get(BUNDLE)?.running, true);
  assert.deepEqual([...device.keychain], []);
  assert.deepEqual(scratchLeft(w, lane), []);

  const after = await doctor(w);
  assert.deepEqual(failing(after), []);
  assert.deepEqual(warned(after), warned(before));
  assert.equal(detail(after, 'app variant'), detail(before, 'app variant'));
  assert.equal(detail(after, 'hygiene'), detail(before, 'hygiene'));
  assert.match(
    c.out.join(''),
    new RegExp(
      `^Reset com\\.example\\.fake on ${lane.device?.name ?? ''} in \\d+\\.\\d s:\\n` +
        `  it was not installed, so installed the build up had installed, ${escapeRegex(output)}; reset the simulator's keychain\\n` +
        '  restarted SpringBoard, which could launch apps 3\\.0 s later\\n' +
        '  set the location to 37\\.3349,-122\\.009 again\\n' +
        '  dev client launched with [^\\n]+\\n$',
    ),
  );
});

test('with the app missing and a build that will not install, reset-app says the app was missing, and runs again once it can', async t => {
  const { w, udid } = await upLane(t);
  await w.sim.uninstallApp(udid, BUNDLE);
  w.sim.failing.set('installApp', new Error('simctl install exited 1: no space'));
  const c = cli(w);
  assert.equal(await c.device('reset-app'), 1);
  assert.equal(
    c.err.join(''),
    "agentlane: reset-app failed installing the lane's build: simctl install exited 1: no space. com.example.fake was missing before reset-app ran; run node_modules/.bin/agentlane device reset-app again\n",
  );
  assert.equal(w.sim.get(udid).apps.has(BUNDLE), false);
  w.sim.failing.delete('installApp');
  const again = cli(w);
  assert.equal(await again.device('reset-app'), 0, again.err.join(''));
  assert.equal(w.sim.get(udid).apps.get(BUNDLE)?.running, true);
});

for (const [missing, spoil, said] of [
  [
    'no file up recorded, as from an older version',
    (w: World, lane: Lane) => {
      editRecord(w, lane, forgetApp);
    },
    "no record names the file up installed the lane's app from, as when up ran from an older agentlane. node_modules/.bin/agentlane up with this version records it",
  ],
  [
    'no file up installed it from',
    (w: World, lane: Lane) => {
      w.write({ ...CONFIG, hooks: HOOKS, app: { ...CONFIG.app, output: undefined } });
      editRecord(w, lane, forgetApp);
    },
    "up didn't install the lane's app from a file, as it does from a build hook's app.ios.output. node_modules/.bin/agentlane up installs it",
  ],
  [
    'the file gone',
    (w: World) => {
      fs.rmSync(path.join(w.project, 'build', 'Fake.app'), { recursive: true });
    },
    `${path.join('<project>', 'build', 'Fake.app')}, the build up installed, is gone. node_modules/.bin/agentlane up builds it again`,
  ],
  [
    'the file changed since',
    (w: World) => {
      fs.appendFileSync(path.join(w.project, 'build', 'Fake.app', 'Fake'), 'rebuilt\n');
    },
    `${path.join('<project>', 'build', 'Fake.app')} has changed since up installed it on the lane's simulator. node_modules/.bin/agentlane up installs the new build there`,
  ],
  [
    'the file touched since',
    (w: World) => {
      const later = new Date(Date.now() + 60_000);
      fs.utimesSync(path.join(w.project, 'build', 'Fake.app', 'Fake'), later, later);
    },
    `${path.join('<project>', 'build', 'Fake.app')} has changed since up installed it on the lane's simulator. node_modules/.bin/agentlane up installs the new build there`,
  ],
  [
    'a stamp from an older version, which names no app',
    (w: World, lane: Lane) => {
      editRecord(w, lane, record => {
        const appStamp = record.appStamp && { ...record.appStamp };
        delete appStamp?.bundleId;
        return { ...record, ...(appStamp ? { appStamp } : {}) };
      });
    },
    `nothing records which app ${path.join('<project>', 'build', 'Fake.app')} is a build of, as when up ran from an older agentlane. node_modules/.bin/agentlane up with this version records it`,
  ],
  [
    'the file recorded for another device',
    (w: World, lane: Lane) => {
      editRecord(w, lane, record => ({
        ...record,
        ...(record.appStamp ? { appStamp: { ...record.appStamp, device: 'another' } } : {}),
      }));
    },
    `nothing records which build of ${path.join('<project>', 'build', 'Fake.app')} up installed on the lane's simulator. node_modules/.bin/agentlane up installs it again`,
  ],
] as const) {
  test(`with the app missing and ${missing}, reset-app refuses before touching the simulator, saying why and that up fixes it`, async t => {
    const { w, lane, udid } = await upLane(t);
    await w.sim.uninstallApp(udid, BUNDLE);
    spoil(w, lane);
    const mutationsFrom = w.sim.mutations().length;
    const c = cli(w);
    assert.equal(await c.device('reset-app'), 1, c.out.join(''));
    assert.equal(
      c.err.join(''),
      `agentlane: com.example.fake is not installed on ${udid}, and there is no build reset-app can trust to install: ${said.replaceAll('<project>', w.project)}\n`,
    );
    assert.deepEqual(w.sim.mutations().slice(mutationsFrom), []);
  });
}

test('with the app missing, reset-app still refuses first when the config names another app than up installed', async t => {
  const { w, lane, udid } = await upLane(t);
  await w.sim.uninstallApp(udid, BUNDLE);
  const other = 'com.example.other';
  w.write({ ...CONFIG, hooks: HOOKS, app: { ...CONFIG.app, bundleId: other } });
  const mutationsFrom = w.sim.mutations().length;
  const c = cli(w);
  assert.equal(await c.device('reset-app'), 1, c.out.join(''));
  assert.match(
    c.err.join(''),
    new RegExp(
      `now names the app ${escapeRegex(other)}, and up brought lane ${lane.id} up with ${escapeRegex(BUNDLE)}, so reset-app`,
    ),
  );
  assert.deepEqual(w.sim.mutations().slice(mutationsFrom), []);
});

for (const [how, cacheMode, failed] of [
  ['whose build failed', 'no-cache', /the build hook exited 1/],
  ["that installed the build cache's build of the app before", 'use', /com\.example\.other is not installed/],
] as const) {
  test(`after the config names another app and an up ${how}, reset-app refuses to install the build of the app before, before touching the simulator`, async t => {
    const { w, lane, udid } = await upLane(t);
    const other = 'com.example.other';
    w.write({ ...CONFIG, hooks: { ...HOOKS, build: 'exit 1' }, app: { ...CONFIG.app, bundleId: other } });
    await assert.rejects(up(w.deps(), { ...OPTIONS, cacheMode }), failed);
    const record = readUpRecord(laneDir(w.state, lane.id));
    assert.equal(record?.bundleId, other);
    let why: string;
    if (cacheMode === 'use') {
      const installed = record.appNotFound?.file ?? '';
      assert.deepEqual([record.app, record.appNotFound?.bundleId], [undefined, other]);
      assert.ok(fs.existsSync(installed), 'up installed no file of the app before');
      why = `up installed ${installed} on the lane's simulator last, and then didn't find ${other} there`;
    } else {
      assert.equal(record.appStamp?.bundleId, BUNDLE);
      const stale = record.app ?? '';
      assert.ok(fs.existsSync(stale), 'up left no file of the app before to trust');
      why = `${stale} is the build of ${BUNDLE} up installed, and the lane's app is ${other} now`;
    }
    const mutationsFrom = w.sim.mutations().length;

    const c = cli(w);
    assert.equal(await c.device('reset-app'), 1, c.out.join(''));
    assert.equal(
      c.err.join(''),
      `agentlane: ${other} is not installed on ${udid}, and there is no build reset-app can trust to install: ${why}. node_modules/.bin/agentlane up installs ${other}\n`,
    );
    assert.deepEqual(w.sim.mutations().slice(mutationsFrom), []);
    assert.equal(w.sim.get(udid).apps.has(other), false);
  });
}

test('with the app missing on a lane whose project has no build hook, reset-app refuses with a fix that works: install the app the way the project does, then up', async t => {
  const { w, lane, udid } = await upLane(t);
  w.write({ ...CONFIG, hooks: { ...HOOKS, build: undefined } });
  await up(w.deps(), OPTIONS);
  assert.equal(readUpRecord(laneDir(w.state, lane.id))?.app, undefined);
  await w.sim.uninstallApp(udid, BUNDLE);
  const mutationsFrom = w.sim.mutations().length;

  const c = cli(w);
  assert.equal(await c.device('reset-app'), 1, c.out.join(''));
  assert.equal(
    c.err.join(''),
    `agentlane: ${BUNDLE} is not installed on ${udid}, and there is no build reset-app can trust to install: up didn't install the lane's app from a file, as it does from a build hook's app.ios.output. up has no build hook to install it with, so install it the way the project does, then run node_modules/.bin/agentlane up\n`,
  );
  assert.deepEqual(w.sim.mutations().slice(mutationsFrom), []);
  await assert.rejects(up(w.deps(), OPTIONS), new RegExp(`${escapeRegex(BUNDLE)} is not installed`));

  await w.sim.installApp(udid, path.join(w.project, 'build', 'Fake.app'));
  await up(w.deps(), OPTIONS);
  const again = cli(w);
  assert.equal(await again.device('reset-app'), 0, again.err.join(''));
  assert.equal(w.sim.get(udid).apps.get(BUNDLE)?.running, true);
});

for (const [what, spoil] of [
  [
    'gone',
    (w: World) => {
      fs.rmSync(path.join(w.project, 'build', 'Fake.app'), { recursive: true });
    },
  ],
  [
    'rebuilt',
    (w: World) => {
      fs.appendFileSync(path.join(w.project, 'build', 'Fake.app', 'Fake'), 'rebuilt\n');
    },
  ],
] as const) {
  test(`with the app installed and the build up installed ${what}, reset-app starts the app clean from the build on the simulator, as it did before`, async t => {
    const { w, udid } = await upLane(t);
    spoil(w);
    const mutationsFrom = w.sim.mutations().length;
    const c = cli(w);
    assert.equal(await c.device('reset-app'), 0, c.err.join(''));
    assert.deepEqual(names(w.sim.mutations().slice(mutationsFrom)), [...RESET_STEPS, 'terminate', 'launch']);
    assert.match(
      c.out.join(''),
      /\n {2}stopped it, removed it and installed its build \(Fake\.app\) again; reset the simulator's keychain\n/,
    );
    assert.equal(w.sim.get(udid).apps.get(BUNDLE)?.running, true);
  });
}

test('reset-app refuses a lane up never brought up for iOS, before touching its simulator', async t => {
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
        device: { platform: 'ios' },
        waitMs: 0,
      })
    ).lane;
  } finally {
    registry.close();
  }
  const udid = lane.device?.id ?? '';
  w.sim.addDevice(udid, 'Booted');
  w.sim.install(BUNDLE, udid);
  const c = cli(w);
  assert.equal(await c.device('reset-app'), 1);
  assert.match(
    c.err.join(''),
    new RegExp(
      `^agentlane: up has not brought lane ${lane.id} up for iOS, so it has no app that reset-app could put back\\nto fix: node_modules/\\.bin/agentlane up `,
    ),
  );
  assert.deepEqual(w.sim.mutations(), []);
});

test(
  'reset-app refuses while the driver runs a flow, naming it, without touching the simulator, and runs with the driver idle or stopped',
  { timeout: 60_000 },
  async t => {
    const { w, lane } = await upLane(t);
    const driver = fakeDriver(w.root, w.state, lane, w.deps().env);
    t.after(() => stopEngine(w.state, lane, 15_000).catch(() => false));
    const look = await callEngine(driver, { op: 'look', args: {} });
    assert.equal(look.ok, true, look.error);

    const idle = cli(w);
    assert.equal(await idle.device('reset-app'), 0, `with the driver idle: ${idle.err.join('')}`);

    const flow = path.join(w.project, 'checkout.yaml');
    fs.writeFileSync(flow, 'appId: com.example.fake\n---\n- tapOn: Checkout\n');
    const run = callEngine(driver, { op: 'run', args: { file: flow } });
    await until(async () => (await engineFlows(w.state, lane)).length === 1, 10_000, 'the run to start');
    const mutationsFrom = w.sim.mutations().length;
    const busy = cli(w);
    assert.equal(await busy.device('reset-app'), 3);
    assert.match(
      busy.err.join(''),
      new RegExp(
        `^agentlane: lane ${lane.id}'s driver is running a flow, and reset-app would stop the app and restart SpringBoard under it\\n` +
          `  held by the lane's driver, running ${escapeRegex(flow)} in ${escapeRegex(lane.worktree)}, since \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}\\n` +
          'to recover:\\n' +
          '  node_modules/\\.bin/agentlane device reset-app {3}\\(again, once the flow has ended\\)\\n' +
          '  node_modules/\\.bin/agentlane driver stop {3}\\(ends the flow now; the next look or run starts the driver again\\)\\n$',
      ),
    );
    assert.deepEqual(w.sim.mutations().slice(mutationsFrom), []);

    assert.equal(await stopEngine(w.state, lane, 15_000), true);
    assert.equal((await run).interrupted, 'asked to stop');
    const stopped = cli(w);
    assert.equal(await stopped.device('reset-app'), 0, `with the driver stopped: ${stopped.err.join('')}`);
  },
);

for (const busy of [false, true]) {
  test(`reset-app against ${busy ? 'a busy' : 'an idle'} driver from before reset-app says so at once and gives the fix, touching nothing on the simulator`, async t => {
    const { w, lane, udid } = await upLane(t);
    await olderEngine(t, w.state, lane, busy);
    const from = w.sim.calls.length;

    const c = cli(w);
    const started = Date.now();
    assert.equal(await c.device('reset-app'), 1);
    const took = Date.now() - started;

    assert.equal(
      c.err.join(''),
      `agentlane: lane ${lane.id}'s driver predates reset-app: an older agentlane started it, and it can't say whether it is running a flow\n` +
        'to fix: node_modules/.bin/agentlane driver stop   (it ends any flow the driver is running; the next look or run starts a current driver), then call again\n',
    );
    assert.ok(took < 3000, `reset-app took ${String(took)} ms to refuse`);
    assert.deepEqual(w.sim.calls.slice(from), [`device ${udid}`], 'reset-app went past reading whether the simulator is booted');
  });
}

test('the fix for a driver from before reset-app works: driver stop, then reset-app runs', { timeout: 60_000 }, async t => {
  const { w, lane } = await upLane(t);
  const driver = fakeDriver(w.root, w.state, lane, w.deps().env);
  t.after(() => stopEngine(w.state, lane, 15_000).catch(() => false));
  const flow = path.join(w.project, 'checkout.yaml');
  fs.writeFileSync(flow, 'appId: com.example.fake\n---\n- tapOn: Checkout\n');
  const run = callEngine(driver, { op: 'run', args: { file: flow } });
  await until(async () => (await engineFlows(w.state, lane)).length === 1, 10_000, 'the run to start');
  const lock = enginePaths(w.state, lane.id).lock;
  const { pid, start } = JSON.parse(fs.readFileSync(lock, 'utf8')) as { pid: number; start: string };
  fs.writeFileSync(lock, JSON.stringify({ pid, start }));
  const mutationsFrom = w.sim.mutations().length;

  const c = cli(w);
  assert.equal(await c.device('reset-app'), 1);
  assert.match(c.err.join(''), /driver predates reset-app.*\nto fix: node_modules\/\.bin\/agentlane driver stop /);
  assert.deepEqual(w.sim.mutations().slice(mutationsFrom), []);

  assert.equal(await c.driver('stop'), 0, c.err.join(''));
  assert.equal((await run).interrupted, 'asked to stop');
  assert.equal(await c.device('reset-app'), 0, c.err.join(''));
});

test('on a lane with no device, reset-app refuses as the other device controls do', async t => {
  const w = world(t);
  const env = w.deps().env;
  const registry = Registry.open({ dir: w.state, processes: systemProcesses, ports: tcpProbe, devices: {} });
  try {
    await registry.claim({
      owner: resolveOwner(env, systemProcesses),
      worktree: w.project,
      projectRoot: w.project,
      services: [],
      device: null,
      waitMs: 0,
    });
  } finally {
    registry.close();
  }
  const c = cli(w);
  assert.equal(await c.device('location', '51.5,-0.12'), 3);
  const refused = c.err.splice(0);
  assert.match(refused.join(''), /holds ports but no simulator/);
  assert.equal(await c.device('reset-app'), 3);
  assert.deepEqual(c.err, refused);
  assert.deepEqual(w.sim.calls, []);
});
