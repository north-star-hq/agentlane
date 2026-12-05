import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { callEngine, engineFlows, stopEngine, type EngineTarget } from '../../src/driver/client.ts';
import { runDriverCommand, type DriverCliDeps } from '../../src/driver-cli.ts';
import { enginePaths, ensurePrivateDir } from '../../src/driver/paths.ts';
import { escapeRegex } from '../../src/driver/selector.ts';
import { identityOf, systemProcesses } from '../../src/processes.ts';
import { resolveOwner } from '../../src/registry/owner.ts';
import { tcpProbe } from '../../src/registry/ports.ts';
import { Registry } from '../../src/registry/registry.ts';
import type { Lane } from '../../src/registry/types.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import { laneDir } from '../../src/up/lane-files.ts';
import { relaunchApp, signInApp, up } from '../../src/up/up.ts';
import { until, writeFakeToolchain } from '../support/driver-world.ts';
import { API, BUNDLE, CONFIG, METRO, OPTIONS, world, type World } from '../support/up-world.ts';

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
  fs.rmSync(path.join(w.project, 'signin.env'));
  const from = w.sim.calls.length;
  const mutationsFrom = w.sim.mutations().length;

  const c = cli(w);
  assert.equal(await c.device('reset-app'), 0, c.err.join(''));

  assert.deepEqual(names(w.sim.mutations().slice(mutationsFrom)), [...RESET_STEPS, 'terminate', 'launch']);
  const launchedAt = w.sim.calls.findLastIndex(call => call.startsWith(`launch ${udid} `));
  assert.equal(c.signIns.length, 1);
  assert.ok(launchedAt >= from && launchedAt < (c.signIns[0] ?? -1), 'the signin hook ran before the launch');
  assert.equal(w.read('signin.env'), upEnvironment);
  assert.match(
    c.out.join(''),
    new RegExp(
      `\\n {2}dev client launched with [^\\n]+\\n {2}ran the signin hook \\(log: ${escapeRegex(path.join(laneDir(w.state, lane.id), 'hooks', 'signin.log'))}\\)\\n$`,
    ),
  );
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

function fakeDriver(w: World, lane: Lane): EngineTarget {
  return {
    stateDir: w.state,
    lane,
    env: {
      ...w.deps().env,
      FAKE_LOG: path.join(w.root, 'maestro-events.jsonl'),
      FAKE_STATE: path.join(w.root, 'screen.txt'),
      FAKE_START: 'settings',
      FAKE_TAPS: '{}',
      FAKE_HANG_TOOL: 'run',
    },
    toolchain: writeFakeToolchain(path.join(w.root, 'driver')),
    tuning: { lanePollMs: 100, ownerPollMs: 200, touchEveryMs: 0, runnerWatchMs: 100, idleSampleMs: 3_600_000 },
  };
}

test(
  'reset-app refuses while the driver runs a flow, naming it, without touching the simulator, and runs with the driver idle or stopped',
  { timeout: 60_000 },
  async t => {
    const { w, lane } = await upLane(t);
    const driver = fakeDriver(w, lane);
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

/**
 * Stands in for a driver engine from agentlane 0.6.4: its lock names only its process, and it queues `flows`, which it
 * doesn't know, behind the call it is running, then answers it with `undefined`.
 */
async function olderEngine(t: TestContext, w: World, lane: Lane, busy: boolean): Promise<void> {
  const paths = enginePaths(w.state, lane.id);
  ensurePrivateDir(paths.dir);
  ensurePrivateDir(path.dirname(paths.socket));
  fs.writeFileSync(paths.lock, JSON.stringify(identityOf(systemProcesses, process.pid)));
  const held: net.Socket[] = [];
  const server = net.createServer(socket => {
    createInterface({ input: socket }).once('line', () => {
      if (busy) held.push(socket);
      else socket.end('undefined\n');
    });
  });
  await new Promise<void>(resolve => server.listen(paths.socket, resolve));
  t.after(() => {
    for (const socket of held) socket.destroy();
    server.close();
    fs.rmSync(paths.lock, { force: true });
  });
}

for (const busy of [false, true]) {
  test(`reset-app against ${busy ? 'a busy' : 'an idle'} driver from before reset-app says so at once and gives the fix, touching nothing on the simulator`, async t => {
    const { w, lane, udid } = await upLane(t);
    await olderEngine(t, w, lane, busy);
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
  const driver = fakeDriver(w, lane);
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
