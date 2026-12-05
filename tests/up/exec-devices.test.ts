import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { DEFAULT_FIXTURE_LOCATION, statusBarPinned } from '../../src/devices/hygiene.ts';
import { identityOf, systemProcesses, type ProcessIdentity } from '../../src/processes.ts';
import { databasePath } from '../../src/registry/paths.ts';
import { tcpProbe } from '../../src/registry/ports.ts';
import { readRegistryStatus, Registry } from '../../src/registry/registry.ts';
import type { Lane, LaneStatus, PoolDeviceStatus } from '../../src/registry/types.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import type { EnvDeps } from '../../src/up/deps.ts';
import { up } from '../../src/up/up.ts';
import type { ExecRunPlan } from '../support/exec-runner.ts';
import { FakeDevices } from '../support/fakes.ts';
import { LinkedSim } from '../support/linked-sim.ts';
import { alive, CONFIG, OPTIONS, until, world, type World } from '../support/up-world.ts';

const LIMIT = { timeout: 60_000 };
const RUNNER = path.join(import.meta.dirname, '..', 'support', 'exec-runner.ts');
const SUMMARY = 'agentlane exec: the command has ';

/** The app with no services to start, so each up is quick; its launch hook starts nothing, so doctor fails, which exec on a lane already up never runs. */
const LEAN = {
  ...CONFIG,
  app: { ...CONFIG.app, launch: 'hook' },
  services: {},
  hooks: { build: CONFIG.hooks.build, launch: 'echo launched >> launch.log' },
  preconditions: [],
};

/** Writes the devices the command sees, and its own pid, then sleeps until it is stopped. */
const RECORD_AND_SLEEP = [
  'sh',
  '-c',
  'printf %s "$AGENTLANE_DEVICES" > devices.out; printf %s "$AGENTLANE_DEVICE" > device.out; echo $$ > command.pid; exec sleep 30',
];

function record(exit = 0): string[] {
  return [
    'sh',
    '-c',
    `printf %s "$AGENTLANE_DEVICES" > devices.out; printf %s "$AGENTLANE_DEVICE" > device.out; exit ${String(exit)}`,
  ];
}

function backendOf(w: World): FakeDevices {
  const ios = w.deps().devices.ios;
  assert.ok(ios instanceof FakeDevices);
  return ios;
}

interface Setup {
  w: World;
  sim: LinkedSim;
  deps: (over?: Partial<EnvDeps>) => EnvDeps;
  lane: Lane;
}

function setPoolSize(w: World, poolSize: number): void {
  const file = path.join(w.state, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ ...(JSON.parse(fs.readFileSync(file, 'utf8')) as object), poolSize }));
}

/** A world with its iOS lane up on the linked fake simulator. */
async function laneUp(t: TestContext, config: unknown = LEAN): Promise<Setup> {
  const w = world(t);
  w.write(config);
  const sim = new LinkedSim(backendOf(w));
  const deps = (over: Partial<EnvDeps> = {}) => w.deps({ sim, ...over });
  const result = await up(deps(), OPTIONS);
  assert.equal(result.lane.device?.platform, 'ios', w.lines.join('\n'));
  w.lines.length = 0;
  return { w, sim, deps, lane: result.lane };
}

async function exec(deps: EnvDeps, args: string[]): Promise<{ code: number; stdout: string }> {
  const out: string[] = [];
  const code = await runUpCommand('exec', args, deps, text => out.push(text));
  return { code, stdout: out.join('') };
}

function pool(w: World): PoolDeviceStatus[] {
  return readRegistryStatus({ dir: w.state, processes: systemProcesses, devices: w.deps().devices }).pool;
}

function lanes(w: World): LaneStatus[] {
  return readRegistryStatus({ dir: w.state, processes: systemProcesses }).lanes;
}

function borrowed(w: World): PoolDeviceStatus[] {
  return pool(w).filter(d => d.borrow !== null);
}

function summaries(w: World): string[] {
  return w.lines.filter(l => l.startsWith(SUMMARY));
}

function deviceIds(w: World): string[] {
  return w.read('devices.out').split(',');
}

function nameOf(w: World, id: string | undefined): string {
  const found = pool(w).find(d => d.id === id);
  assert.ok(found, `no pool device ${String(id)}`);
  return found.name;
}

/** Each of `ids` is back in the pool: free, lent to no one, and shut down. */
function allBack(w: World, ids: readonly string[]): void {
  assert.deepEqual(borrowed(w), [], 'status shows no borrow');
  const devices = pool(w);
  for (const id of ids) {
    const device = devices.find(d => d.id === id);
    assert.ok(device, id);
    assert.deepEqual([device.laneId, device.borrow, device.state], [null, null, 'shutdown'], id);
  }
  const journal = fs.readFileSync(backendOf(w).journal, 'utf8').split('\n');
  for (const id of ids) assert.ok(journal.includes(`shutdown ${id}`), `${id} was shut down`);
}

function callsOn(sim: LinkedSim, id: string): string[] {
  return sim.calls.filter(c => c.split(' ')[1] === id).map(c => c.split(' ')[0] ?? '');
}

test(
  "exec --devices 3 gives the command the lane's simulator and two borrowed ones, each booted with the lane's hygiene and no app, says so, and gives them back shut down",
  LIMIT,
  async t => {
    const { w, sim, deps, lane } = await laneUp(t);
    const startsBefore = w.driverStarts.length;
    const ran = await exec(deps(), ['--devices', '3', '--', ...record()]);
    assert.equal(ran.code, 0, w.lines.join('\n'));
    assert.equal(ran.stdout, '');

    const ids = deviceIds(w);
    const [own, ...lent] = ids;
    assert.equal(own, lane.device?.id, "the lane's own simulator comes first");
    assert.equal(w.read('device.out'), own, 'AGENTLANE_DEVICE is unchanged');
    assert.equal(lent.length, 2);
    assert.equal(new Set(ids).size, 3);
    for (const id of lent) {
      const calls = callsOn(sim, id);
      for (const step of [
        'boot',
        'setLocation',
        'writeHardwareKeyboard',
        'writeKeyboardIntroShown',
        'overrideStatusBar',
        'readAppearance',
      ])
        assert.ok(calls.includes(step), `${step} on ${id}: ${calls.join(', ')}`);
      for (const step of ['installApp', 'launch', 'openUrl', 'writeAppDefault', 'terminate'])
        assert.ok(!calls.includes(step), `${step} on ${id}`);
      const device = sim.get(id);
      assert.ok(statusBarPinned(device.statusBar), 'the status bar is pinned');
      assert.equal(device.appearance, 'light');
      assert.equal(sim.hostKeyboard.get(id), false, 'the hardware keyboard is disconnected');
      assert.deepEqual(device.location?.coordinate, DEFAULT_FIXTURE_LOCATION);
    }
    assert.equal(w.driverStarts.length, startsBefore, 'no driver was started');
    const hygieneTurns = sim.calls
      .filter(c => !/^(device|boot) /.test(c))
      .map(c => c.split(' ')[1] ?? '')
      .filter(id => lent.includes(id))
      .filter((id, i, all) => i === 0 || all[i - 1] !== id);
    assert.equal(hygieneTurns.length, 2, `one simulator's hygiene at a time: ${hygieneTurns.join(' ')}`);
    assert.deepEqual(summaries(w), [
      `${SUMMARY}3 simulators in AGENTLANE_DEVICES: the lane's own and 2 borrowed from the pool until it ends (${lent.map(id => nameOf(w, id)).join(', ')})`,
    ]);
    allBack(w, lent);
    assert.equal(lanes(w)[0]?.device?.id, own, 'the lane still holds its own simulator');
  },
);

test(
  'with one spare, --devices 3 gives the command two and says why not three; a failing command still gives it back, and exec exits with its code',
  LIMIT,
  async t => {
    const { w, deps, lane } = await laneUp(t);
    setPoolSize(w, 2);
    const ran = await exec(deps(), ['--devices', '3', '--', ...record(5)]);
    assert.equal(ran.code, 5, w.lines.join('\n'));
    const [own, spare, ...more] = deviceIds(w);
    assert.equal(own, lane.device?.id);
    assert.ok(spare);
    assert.deepEqual(more, []);
    const [line = ''] = summaries(w);
    assert.equal(
      line,
      `${SUMMARY}2 of the 3 simulators it asked for in AGENTLANE_DEVICES: the lane's own and 1 borrowed from the pool until it ends (${nameOf(w, spare)}), because no other ${lane.device?.deviceTypeName ?? ''}, ${lane.device?.runtimeName ?? ''} simulator is free, and the pool has no room for another: 2 of at most 2 simulators`,
    );
    allBack(w, [spare]);
  },
);

test("with the pool full, --devices 3 runs the command on the lane's simulator alone and says why", LIMIT, async t => {
  const { w, deps, lane } = await laneUp(t);
  setPoolSize(w, 1);
  const ran = await exec(deps(), ['--devices', '3', '--', ...record(0)]);
  assert.equal(ran.code, 0, w.lines.join('\n'));
  assert.deepEqual(deviceIds(w), [lane.device?.id]);
  assert.deepEqual(summaries(w), [
    `${SUMMARY}1 of the 3 simulators it asked for in AGENTLANE_DEVICES: the lane's own, because no other ${lane.device?.deviceTypeName ?? ''}, ${lane.device?.runtimeName ?? ''} simulator is free, and the pool has no room for another: 1 of at most 1 simulators`,
  ]);
  assert.deepEqual(borrowed(w), []);
});

/** A process that stays up until the test ends, to own a lane. */
async function sleeper(t: TestContext): Promise<ProcessIdentity> {
  const child = spawn('sleep', ['60'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  let identity: ProcessIdentity | undefined;
  await until(() => (identity = identityOf(systemProcesses, child.pid ?? 0)) !== undefined);
  assert.ok(identity);
  return identity;
}

test(
  'while a lane is queued for a simulator, --devices 2 lends nothing, says which lane waits, and runs the command',
  LIMIT,
  async t => {
    const { w, deps, lane } = await laneUp(t);
    setPoolSize(w, 2);
    const registry = Registry.open({ dir: w.state, processes: systemProcesses, ports: tcpProbe, devices: w.deps().devices });
    t.after(() => {
      registry.close();
    });
    const holder = await sleeper(t);
    const owner = { kind: 'process' as const, process: holder, sessionId: null, threadId: null };
    const request = (folder: string, waitMs: number) => ({
      owner,
      worktree: path.join(w.root, folder),
      projectRoot: path.join(w.root, folder),
      services: [],
      device: { platform: 'ios' as const },
      waitMs,
    });
    await registry.claim(request('second', 0));
    const waiting = registry.claim(request('third', 4000)).then(
      () => 'claimed',
      (error: unknown) => (error as { code?: string }).code,
    );
    await until(() => readRegistryStatus({ dir: w.state, processes: systemProcesses }).queue.length === 1);

    const ran = await exec(deps(), ['--devices', '2', '--', ...record(0)]);
    assert.equal(ran.code, 0, w.lines.join('\n'));
    assert.deepEqual(deviceIds(w), [lane.device?.id]);
    const [line = ''] = summaries(w);
    assert.ok(
      line.startsWith(
        `${SUMMARY}1 of the 2 simulators it asked for in AGENTLANE_DEVICES: the lane's own, because a lane is queued for a device: `,
      ) && line.includes(`in ${path.join(w.root, 'third')} (pid ${String(process.pid)})`),
      line,
    );
    assert.equal(await waiting, 'pool-busy');
  },
);

test("when the registry stays locked, --devices 2 runs the command on the lane's simulator and says why", LIMIT, async t => {
  const { w, deps, lane } = await laneUp(t);
  const backend = backendOf(w);
  const list = backend.list.bind(backend);
  const locker = new DatabaseSync(databasePath(w.state));
  let locked = false;
  backend.list = () => {
    if (!locked) {
      locker.exec('BEGIN IMMEDIATE');
      locked = true;
    }
    return list();
  };
  const unlock = () => {
    if (locker.isTransaction) locker.exec('ROLLBACK');
  };
  t.after(() => {
    unlock();
    locker.close();
  });
  const ran = await exec(
    deps({
      lockWaitMs: 150,
      log: line => {
        w.lines.push(line);
        if (line.startsWith(SUMMARY)) unlock();
      },
    }),
    ['--devices', '2', '--', ...record(0)],
  );
  assert.equal(ran.code, 0, w.lines.join('\n'));
  assert.ok(locked, 'the borrow listed the simulators');
  assert.deepEqual(deviceIds(w), [lane.device?.id]);
  const [line = ''] = summaries(w);
  assert.match(
    line,
    new RegExp(
      `^${SUMMARY}1 of the 2 simulators it asked for in AGENTLANE_DEVICES: the lane's own, because the registry in \\S+ stayed locked for \\d+s$`,
    ),
  );
  assert.deepEqual(borrowed(w), []);
});

test("--devices 1 borrows nothing and gives the command the lane's own UDID in AGENTLANE_DEVICES", LIMIT, async t => {
  const { w, sim, deps, lane } = await laneUp(t);
  const callsBefore = sim.calls.length;
  const journalBefore = fs.readFileSync(backendOf(w).journal, 'utf8');
  const ran = await exec(deps(), ['--devices', '1', '--', ...record(0)]);
  assert.equal(ran.code, 0, w.lines.join('\n'));
  assert.deepEqual(deviceIds(w), [lane.device?.id]);
  assert.deepEqual(summaries(w), [`${SUMMARY}1 simulator in AGENTLANE_DEVICES: the lane's own`]);
  assert.deepEqual(sim.calls.slice(callsBefore), [], 'no simulator was touched');
  assert.equal(fs.readFileSync(backendOf(w).journal, 'utf8'), journalBefore, 'no simulator was created or shut down');
});

test(
  'a borrowed simulator that does not boot, or whose hygiene does not take, goes back at once and the command runs on the rest',
  LIMIT,
  async t => {
    const { w, sim, deps, lane } = await laneUp(t);
    sim.failBoots = 1;
    let lentAtSummary: PoolDeviceStatus[] = [];
    const watching = deps({
      log: line => {
        w.lines.push(line);
        if (line.startsWith(SUMMARY)) lentAtSummary = borrowed(w);
      },
    });
    const ran = await exec(watching, ['--devices', '3', '--', ...record(0)]);
    assert.equal(ran.code, 0, w.lines.join('\n'));
    const [own, kept, ...more] = deviceIds(w);
    assert.equal(own, lane.device?.id);
    assert.ok(kept);
    assert.deepEqual(more, []);
    const failed = sim.calls
      .filter(c => c.startsWith('boot '))
      .map(c => c.split(' ')[1])
      .find(id => id !== own && id !== kept);
    assert.ok(failed, sim.calls.join('\n'));
    assert.deepEqual(summaries(w), [
      `${SUMMARY}2 of the 3 simulators it asked for in AGENTLANE_DEVICES: the lane's own and 1 borrowed from the pool until it ends (${nameOf(w, kept)}), because ${nameOf(w, failed)} did not boot (boot failed (fake))`,
    ]);
    assert.deepEqual(
      lentAtSummary.map(d => d.id),
      [kept],
      'the one that did not boot was back in the pool before the command ran',
    );
    allBack(w, [kept, failed]);

    w.lines.length = 0;
    sim.faults.add('status-bar');
    const again = await exec(deps(), ['--devices', '2', '--', ...record(0)]);
    assert.equal(again.code, 0, w.lines.join('\n'));
    assert.deepEqual(deviceIds(w), [own]);
    const [line = ''] = summaries(w);
    assert.match(
      line,
      new RegExp(
        `^${SUMMARY}1 of the 2 simulators it asked for in AGENTLANE_DEVICES: the lane's own, because agentlane-pool-\\S+: capture hygiene did not take on \\S+: status-bar reads back `,
      ),
    );
    assert.deepEqual(borrowed(w), []);
  },
);

test(
  'when the caller goes, exec stops the command, gives back the borrowed simulators without a word, and exits 129',
  LIMIT,
  async t => {
    const { w, deps, lane } = await laneUp(t);
    let gone = false;
    const running = exec(deps({ parentPid: () => (gone ? 1 : process.ppid), callerPollMs: 20 }), [
      '--devices',
      '3',
      '--',
      ...RECORD_AND_SLEEP,
    ]);
    await until(() => fs.existsSync(path.join(w.project, 'command.pid')), 20_000);
    const [, ...lent] = deviceIds(w);
    assert.equal(lent.length, 2);
    assert.deepEqual(
      borrowed(w)
        .map(d => [d.id, d.borrow?.lane, d.borrow?.pid, d.borrow?.holder, d.state])
        .sort(),
      lent.map(id => [id, lane.id, process.pid, 'running', 'booted']).sort(),
      'status shows both lent to this exec for the lane, booted',
    );
    const said = w.lines.length;
    gone = true;
    assert.equal((await running).code, 129);
    assert.equal(alive(Number(w.read('command.pid'))), false);
    assert.deepEqual(w.lines.slice(said), [], 'exec writes nothing, since its stderr may have no reader left');
    allBack(w, lent);
  },
);

interface Running {
  child: ChildProcess;
  ended: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  stderr: () => string;
}

/** Runs `agentlane exec <args>` in a process of its own, in its own process group, on the world's fake devices. */
function execApart(t: TestContext, w: World, args: string[], extra: Partial<ExecRunPlan> = {}): Running {
  const plan: ExecRunPlan = {
    env: w.deps().env,
    cwd: w.project,
    devices: backendOf(w).dir,
    avds: path.join(w.root, 'avds'),
    args,
    ...extra,
  };
  const child = spawn(process.execPath, [RUNNER, JSON.stringify(plan)], {
    env: process.env,
    detached: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const commandPid = path.join(w.project, 'command.pid');
  t.after(() => {
    const command = fs.existsSync(commandPid) ? [Number(fs.readFileSync(commandPid, 'utf8'))] : [];
    for (const pid of [-(child.pid ?? 0), ...command]) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        continue;
      }
    }
  });
  const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once('close', (code, signal) => {
      resolve({ code, signal });
    });
  });
  return { child, ended, stderr: () => stderr };
}

async function commandRunning(w: World, run: Running): Promise<string[]> {
  await until(() => fs.existsSync(path.join(w.project, 'command.pid')) && w.read('command.pid').trim() !== '', 30_000).catch(() =>
    assert.fail(`the command never started:\n${run.stderr()}`),
  );
  const [, ...lent] = deviceIds(w);
  return lent;
}

for (const [signal, code, group] of [
  ['SIGINT', 130, true],
  ['SIGTERM', 143, false],
] as const) {
  test(
    `exec stopped by ${signal} while its command runs gives back every borrowed simulator, shut down, and exits with the command's code`,
    LIMIT,
    async t => {
      const { w, lane } = await laneUp(t);
      const run = execApart(t, w, ['--devices', '3', '--', ...RECORD_AND_SLEEP]);
      const lent = await commandRunning(w, run);
      assert.equal(lent.length, 2, run.stderr());
      assert.deepEqual(
        borrowed(w)
          .map(d => [d.id, d.borrow?.lane, d.borrow?.pid])
          .sort(),
        lent.map(id => [id, lane.id, run.child.pid]).sort(),
        'lent to the exec process, for the lane',
      );
      process.kill(group ? -(run.child.pid ?? 0) : (run.child.pid ?? 0), signal);
      assert.deepEqual(await run.ended, { code, signal: null }, run.stderr());
      allBack(w, lent);
    },
  );
}

test(
  'exec stopped by SIGTERM while it boots the borrowed simulators gives them back and never runs the command',
  LIMIT,
  async t => {
    const { w } = await laneUp(t);
    const started = path.join(w.root, 'boot-started');
    const run = execApart(t, w, ['--devices', '3', '--', ...RECORD_AND_SLEEP], { bootMs: 1500, bootStarted: started });
    await until(() => fs.existsSync(started), 30_000).catch(() => assert.fail(`no boot started:\n${run.stderr()}`));
    const lent = borrowed(w).map(d => d.id ?? '');
    assert.equal(lent.length, 2, run.stderr());
    run.child.kill('SIGTERM');
    assert.deepEqual(await run.ended, { code: 143, signal: null }, run.stderr());
    assert.match(
      run.stderr(),
      /^agentlane exec: stopped by SIGTERM while it booted the borrowed simulators, so it gave them back and the command did not run$/m,
    );
    assert.equal(fs.existsSync(path.join(w.project, 'devices.out')), false, 'the command ran');
    allBack(w, lent);
  },
);

test('when exec is killed by SIGKILL, the next claim takes back the simulators it borrowed, shut down', LIMIT, async t => {
  const { w, lane } = await laneUp(t);
  const run = execApart(t, w, ['--devices', '3', '--', ...RECORD_AND_SLEEP]);
  const lent = await commandRunning(w, run);
  assert.equal(lent.length, 2, run.stderr());
  const execPid = run.child.pid ?? 0;
  run.child.kill('SIGKILL');
  process.kill(Number(w.read('command.pid')), 'SIGKILL');
  await run.ended;
  await until(() => borrowed(w).every(d => d.borrow?.holder === 'gone'));

  const registry = Registry.open({ dir: w.state, processes: systemProcesses, ports: tcpProbe, devices: w.deps().devices });
  t.after(() => {
    registry.close();
  });
  const holder = await sleeper(t);
  const next = await registry.claim({
    owner: { kind: 'process', process: holder, sessionId: null, threadId: null },
    worktree: path.join(w.root, 'next'),
    projectRoot: path.join(w.root, 'next'),
    services: [],
    device: { platform: 'ios' },
    waitMs: 0,
  });
  for (const id of lent) {
    assert.ok(
      next.notes.includes(
        `took back pool simulator ${nameOf(w, id)} to shut it down: the run that borrowed it for lane ${lane.id} (pid ${String(execPid)}) ended without giving it back`,
      ),
      next.notes.join('\n'),
    );
  }
  assert.deepEqual(borrowed(w), []);
  const journal = fs.readFileSync(backendOf(w).journal, 'utf8').split('\n');
  for (const id of lent) assert.ok(journal.includes(`shutdown ${id}`), id);
  const left = lent.filter(id => id !== next.lane.device?.id);
  allBack(w, left);
});

test("with no lane, exec --devices 2 brings the lane up through up, then borrows beside the lane's simulator", LIMIT, async t => {
  const w = world(t);
  const sim = new LinkedSim(backendOf(w));
  const ran = await exec(w.deps({ sim }), ['--devices', '2', '--', ...record(0)]);
  assert.equal(ran.code, 0, w.lines.join('\n'));
  const [lane] = lanes(w);
  const [own, lent, ...more] = deviceIds(w);
  assert.equal(own, lane?.device?.id);
  assert.ok(lent);
  assert.deepEqual(more, []);
  const ready = w.lines.findIndex(l => l.startsWith('agentlane up: ready in '));
  const summary = w.lines.findIndex(l => l.startsWith(SUMMARY));
  assert.ok(ready >= 0 && summary > ready, w.lines.join('\n'));
  allBack(w, [lent]);
});

const SITE_SERVER = `import { createServer } from 'node:http';
createServer((req, res) => res.end(req.url === '/health' ? 'ok' : 'page ' + req.url))
  .listen(Number(process.env.AGENTLANE_SITE_PORT), '127.0.0.1');
`;

const WEB_ONLY = {
  web: { path: '/' },
  services: {
    site: { type: 'web', start: 'exec node site.mjs', ready: { kind: 'http', path: '/health' }, timeoutSeconds: 10 },
  },
};

/** After an exec with no lane that should have done nothing: no lane, no simulator made or lent, no command run. */
function nothingDone(w: World): void {
  assert.deepEqual(lanes(w), [], 'no lane was claimed');
  assert.deepEqual(pool(w), [], 'no simulator was made or lent');
  assert.equal(fs.existsSync(path.join(w.project, 'ran')), false, 'the command ran');
}

test(
  '--devices that is not a whole number of 1 or more, or comes with --no-app, exits 2 and claims and lends nothing',
  LIMIT,
  async t => {
    const w = world(t);
    w.write(LEAN);
    for (const args of [
      ['--devices', '0'],
      ['--devices=-1'],
      ['--devices', '1.5'],
      ['--devices', 'two'],
      ['--devices', ''],
      ['--no-app', '--devices', '2'],
    ]) {
      w.lines.length = 0;
      const ran = await exec(w.deps(), [...args, '--', 'touch', 'ran']);
      assert.equal(ran.code, 2, `${args.join(' ')}: ${w.lines.join('\n')}`);
      nothingDone(w);
    }
    assert.match(w.lines.join('\n'), /--no-app and --devices are exclusive/);
    w.lines.length = 0;
    await exec(w.deps(), ['--devices', '0', '--', 'touch', 'ran']);
    assert.deepEqual(w.lines, [
      "agentlane: --devices 0 is not a number of simulators\nto fix: pass a whole number, 1 or more: the simulators the command gets, the lane's own included, such as --devices 3",
    ]);
  },
);

test(
  '--devices with no lane is refused with exit 2 before anything comes up, for a web app or an Android app',
  LIMIT,
  async t => {
    const w = world(t);
    fs.writeFileSync(path.join(w.project, 'site.mjs'), SITE_SERVER);
    const cases: [unknown, string[], RegExp][] = [
      [
        WEB_ONLY,
        [],
        /^agentlane: --devices gives the command iOS simulators, and this folder's config brings up a web app, which has none\nto fix: /,
      ],
      [
        LEAN,
        ['--platform', 'web'],
        /^agentlane: --devices gives the command iOS simulators, and --platform web asks for the web app, which has none\n/,
      ],
      [
        LEAN,
        ['--platform', 'android'],
        /^agentlane: --devices lends iOS simulators only, and --platform android asks for an Android emulator; Android emulators come in a later version\n/,
      ],
    ];
    for (const [config, flags, said] of cases) {
      w.write(config);
      w.lines.length = 0;
      const ran = await exec(w.deps(), [...flags, '--devices', '2', '--', 'touch', 'ran']);
      assert.equal(ran.code, 2, w.lines.join('\n'));
      assert.match(w.lines.join('\n'), said);
      nothingDone(w);
    }
  },
);

const ANDROID_CONFIG = {
  ...LEAN,
  app: { ...LEAN.app, android: { output: 'build/app.apk' } },
  hooks: {
    ...LEAN.hooks,
    build:
      'if [ "$AGENTLANE_PLATFORM" = android ]; then mkdir -p build && printf com.example.fake > build/app.apk; else mkdir -p build/Fake.app && printf com.example.fake > build/Fake.app/bundle-id; fi',
  },
};

test('--devices on a web lane, a lane with the data alone, or an Android lane exits 2 and lends nothing', LIMIT, async t => {
  const cases: [string, (w: World) => Promise<void>, RegExp][] = [
    [
      'web',
      async w => {
        fs.writeFileSync(path.join(w.project, 'site.mjs'), SITE_SERVER);
        w.write(WEB_ONLY);
        assert.equal((await up(w.deps(), OPTIONS)).doctor.ok, true, w.lines.join('\n'));
      },
      /^agentlane: --devices gives the command iOS simulators, and lane [0-9a-f]{8} is up for the web app, with no simulator\nto fix: drop --devices; for a project with an iOS app, node_modules\/\.bin\/agentlane exec --platform ios --devices <n> -- <command>$/,
    ],
    [
      'data alone',
      async w => {
        w.write({
          ...LEAN,
          resources: {
            appdb: { create: 'echo "DATABASE_URL=file:db" >> "$AGENTLANE_EXPORTS"', exports: ['DATABASE_URL'], teardown: 'true' },
          },
        });
        assert.equal((await up(w.deps(), { ...OPTIONS, app: false })).doctor.ok, true, w.lines.join('\n'));
      },
      /^agentlane: --devices gives the command iOS simulators, and lane [0-9a-f]{8} has the project's data alone, with no simulator\n/,
    ],
    [
      'android',
      async w => {
        w.write(ANDROID_CONFIG);
        assert.equal(
          (await up(w.deps(), { ...OPTIONS, platform: 'android' })).lane.device?.platform,
          'android',
          w.lines.join('\n'),
        );
      },
      /^agentlane: --devices lends iOS simulators only, and lane [0-9a-f]{8} holds an Android emulator; Android emulators come in a later version\nto fix: drop --devices to run the command on the lane's emulator alone$/,
    ],
  ];
  for (const [name, bringUp, said] of cases) {
    const w = world(t);
    await bringUp(w);
    const before = lanes(w).map(l => l.id);
    const journal = fs.existsSync(backendOf(w).journal) ? fs.readFileSync(backendOf(w).journal, 'utf8') : '';
    w.lines.length = 0;
    const ran = await exec(w.deps(), ['--devices', '2', '--', 'touch', 'ran']);
    assert.equal(ran.code, 2, `${name}: ${w.lines.join('\n')}`);
    assert.match(w.lines.join('\n'), said, name);
    assert.deepEqual(
      lanes(w).map(l => l.id),
      before,
      name,
    );
    assert.deepEqual(borrowed(w), [], name);
    assert.equal(fs.existsSync(path.join(w.project, 'ran')), false, `${name}: the command ran`);
    assert.equal(
      fs.existsSync(backendOf(w).journal) ? fs.readFileSync(backendOf(w).journal, 'utf8') : '',
      journal,
      `${name}: a simulator was created or shut down`,
    );
  }
});

test(
  'maestro under exec --devices drives a simulator lent to the command when --udid names it, and still refuses any other',
  LIMIT,
  async t => {
    const { w, deps } = await laneUp(t, { ...LEAN, driver: {} });
    const log = path.join(w.root, 'maestro.log');
    const fake = path.join(w.root, 'fake-maestro');
    fs.writeFileSync(fake, `#!/bin/sh\nprintf 'maestro %s\\n' "$*" >> '${log}'\n`, { mode: 0o755 });
    const base = deps();
    const script = [
      'set -- $(printf %s "$AGENTLANE_DEVICES" | tr , " ")',
      'maestro --udid "$2" test a.yaml; echo "lent $?" >> codes',
      'maestro --device="$3" test b.yaml; echo "other lent $?" >> codes',
      'maestro --udid "$1" test c.yaml; echo "own $?" >> codes',
      'maestro --udid A2B2C3D4-0000-4000-8000-0000000000A2 test d.yaml 2> refused.err; echo "foreign $?" >> codes',
      'maestro test e.yaml; echo "none $?" >> codes',
      'printf %s "$AGENTLANE_DEVICES" > devices.out',
    ].join('\n');
    const ran = await exec({ ...base, env: { ...base.env, AGENTLANE_MAESTRO: fake } }, [
      '--devices',
      '3',
      '--',
      'sh',
      '-c',
      script,
    ]);
    assert.equal(ran.code, 0, w.lines.join('\n'));
    const [own, first, second] = deviceIds(w);
    assert.deepEqual(w.read('codes').trim().split('\n'), ['lent 0', 'other lent 0', 'own 0', 'foreign 2', 'none 0']);
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
    assert.equal(calls.length, 4);
    assert.match(calls[0] ?? '', new RegExp(`^maestro --udid ${first ?? ''} test --debug-output \\S+ a\\.yaml$`));
    assert.match(calls[1] ?? '', new RegExp(`^maestro --device=${second ?? ''} test --debug-output \\S+ b\\.yaml$`));
    assert.match(calls[2] ?? '', new RegExp(`^maestro --udid ${own ?? ''} test --debug-output \\S+ c\\.yaml$`));
    assert.match(calls[3] ?? '', new RegExp(`^maestro --udid ${own ?? ''} test --debug-output \\S+ e\\.yaml$`));
    assert.equal(
      w.read('refused.err').trim(),
      `agentlane: this maestro drives lane ${lanes(w)[0]?.id ?? ''}'s simulators in AGENTLANE_DEVICES, ${[own, first, second].join(',')}, not A2B2C3D4-0000-4000-8000-0000000000A2. Name one of them with --udid, or drop --udid/--device for the lane's own.`,
    );
  },
);
