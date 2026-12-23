import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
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
import { BORROW_WAIT_MS } from '../../src/up/exec-devices.ts';
import { systemClock } from '../../src/clock.ts';
import { realServiceSystem } from '../../src/services/system.ts';
import { lastCallFile, laneDir, readUpRecord } from '../../src/up/lane-files.ts';
import { loansDir, writeLoan } from '../../src/up/loans.ts';
import { maestroShim } from '../../src/up/maestro-env.ts';
import { runSweep } from '../../src/up/sweep.ts';
import { up } from '../../src/up/up.ts';
import type { ExecRunPlan } from '../support/exec-runner.ts';
import {
  BUILD_ENV,
  FAKE_MAESTRO,
  FAKE_XCRUN,
  READY_ENV,
  STATE_ENV,
  toolsRecord,
  writeFlows,
  writePageScripts,
} from '../support/page-scripts.ts';
import { FakeDevices, tempDir, untilGate } from '../support/fakes.ts';
import { LinkedSim } from '../support/linked-sim.ts';
import { pidsIn, signalGroupOf, signalProcess } from '../support/signals.ts';
import { alive, BUNDLE, CONFIG, OPTIONS, until, world, type World } from '../support/up-world.ts';

const LIMIT = { timeout: 60_000 };
const RUNNER = path.join(import.meta.dirname, '..', 'support', 'exec-runner.ts');
const SUMMARY = 'agentlane exec: the command has ';

const NO_SERVICES_APP_NEVER_RUNNING = {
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
async function laneUp(t: TestContext, config: unknown = NO_SERVICES_APP_NEVER_RUNNING): Promise<Setup> {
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
      assert.ok(device.services.off.has('com.apple.healthd'), 'it runs the services the app has no use for');
    }
    assert.equal(w.driverStarts.length, startsBefore, 'no driver was started');
    const hygieneTurns = sim.calls
      .filter(c => !/^(device|writeServicesOff|boot|launchd|readServicesOff) /.test(c))
      .map(c => c.split(' ')[1] ?? '')
      .filter(id => lent.includes(id))
      .filter((id, i, all) => i === 0 || all[i - 1] !== id);
    assert.equal(hygieneTurns.length, 2, `one simulator's hygiene at a time: ${hygieneTurns.join(' ')}`);
    assert.deepEqual(summaries(w), [
      `${SUMMARY}3 simulators in AGENTLANE_DEVICES: the lane's own and 2 borrowed from the pool until it ends (${lent.map(id => nameOf(w, id)).join(', ')})`,
    ]);
    allBack(w, lent);
    assert.equal(lanes(w)[0]?.device?.id, own, 'the lane still holds its own simulator');
    assert.deepEqual(
      w.lines.filter(line => LEFT_RUNNING.test(line)),
      [],
      'a command that left nothing running has nothing stopped',
    );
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

test(
  "when the registry stays locked, the borrow waits for it no longer than BORROW_WAIT_MS, and the command runs on the lane's simulator while it is still locked",
  LIMIT,
  async t => {
    const { w, deps, lane } = await laneUp(t);
    const backend = backendOf(w);
    const list = backend.list.bind(backend);
    const locker = new DatabaseSync(databasePath(w.state));
    backend.list = () => {
      if (!locker.isTransaction) locker.exec('BEGIN IMMEDIATE');
      return list();
    };
    const unlock = () => {
      backend.list = list;
      if (locker.isTransaction) locker.exec('ROLLBACK');
    };
    t.after(() => {
      unlock();
      locker.close();
    });
    const started = Date.now();
    const ran = await exec(deps(), ['--devices', '2', '--', ...record(0)]);
    const took = Date.now() - started;
    assert.ok(locker.isTransaction, 'the registry was unlocked before exec ended');
    unlock();
    assert.equal(ran.code, 0, w.lines.join('\n'));
    assert.ok(took < BORROW_WAIT_MS + 10_000, `exec took ${String(took)} ms`);
    assert.deepEqual(deviceIds(w), [lane.device?.id]);
    assert.match(
      summaries(w)[0] ?? '',
      new RegExp(
        `^${SUMMARY}1 of the 2 simulators it asked for in AGENTLANE_DEVICES: the lane's own, because the registry in \\S+ stayed locked for ${String(BORROW_WAIT_MS / 1000)}s$`,
      ),
    );
  },
);

test('giving the borrowed simulators back waits out a registry locked for longer than the borrow would wait', LIMIT, async t => {
  const { w, deps } = await laneUp(t);
  const ready = path.join(w.root, 'ready');
  const locked = path.join(w.root, 'locked');
  const holdMs = BORROW_WAIT_MS + 1500;
  const ran = exec(deps(), [
    '--devices',
    '2',
    '--',
    'sh',
    '-c',
    `printf %s "$AGENTLANE_DEVICES" > devices.out; touch '${ready}'; while [ ! -f '${locked}' ]; do sleep 0.05; done`,
  ]);
  await until(() => fs.existsSync(ready), 30_000);
  const holder = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(${JSON.stringify(databasePath(w.state))}, { timeout: 10000 });
db.exec('BEGIN IMMEDIATE');
fs.writeFileSync(${JSON.stringify(locked)}, '');
setTimeout(() => { db.exec('ROLLBACK'); db.close(); }, ${String(holdMs)});`,
    ],
    { stdio: 'ignore' },
  );
  t.after(() => holder.kill('SIGKILL'));
  assert.equal((await ran).code, 0, w.lines.join('\n'));
  const lent = deviceIds(w).slice(1);
  assert.equal(lent.length, 1, w.lines.join('\n'));
  assert.deepEqual(
    w.lines.filter(l => l.includes('could not give back')),
    [],
  );
  allBack(w, lent);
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
  'a command file that is not executable exits 126, and one not there 127, saying which, before anything is borrowed; an empty or relative PATH folder is read from the working directory',
  LIMIT,
  async t => {
    const { w, sim, deps } = await laneUp(t);
    const callsBefore = sim.calls.length;
    const journalBefore = fs.readFileSync(backendOf(w).journal, 'utf8');
    const writes = '#!/bin/sh\nprintf %s "$AGENTLANE_DEVICES" > devices.out\n';
    fs.mkdirSync(path.join(w.project, 'scripts'));
    const script = path.join(w.project, 'scripts', 'ui-tests.sh');
    fs.writeFileSync(script, writes, { mode: 0o644 });
    const tool = path.join(w.project, 'tools', 'ui-tests');
    fs.mkdirSync(path.dirname(tool));
    fs.writeFileSync(tool, writes, { mode: 0o644 });
    const base = w.deps().env.PATH ?? '';
    const withPath = (PATH: string) => deps({ env: { ...w.deps().env, PATH } });

    for (const [command, over, code, why] of [
      ['./scripts/ui-tests.sh', deps(), 126, `./scripts/ui-tests.sh: permission denied, because ${script} is not executable`],
      ['ui-tests', withPath(`tools:${base}`), 126, `ui-tests: permission denied, because ${tool} is not executable`],
      ['scripts/', deps(), 126, `scripts/: permission denied, because ${path.join(w.project, 'scripts')} is not a file`],
      ['no-such-tool', deps(), 127, 'no-such-tool: command not found'],
    ] as const) {
      for (const devices of [['--devices', '3'], []]) {
        w.lines.length = 0;
        const ran = await exec(over, [...devices, '--', command]);
        assert.equal(ran.code, code, `${command} ${devices.join(' ')}`);
        assert.deepEqual(w.lines, [`agentlane exec: ${why}`], `${command} ${devices.join(' ')}`);
      }
    }
    assert.equal(fs.existsSync(path.join(w.project, 'devices.out')), false, 'a command ran');
    assert.deepEqual(sim.calls.slice(callsBefore), [], 'a simulator was touched');
    assert.equal(fs.readFileSync(backendOf(w).journal, 'utf8'), journalBefore, 'a simulator was created or shut down');
    assert.deepEqual(borrowed(w), []);

    fs.chmodSync(tool, 0o755);
    fs.writeFileSync(path.join(w.project, 'here-tests'), writes, { mode: 0o755 });
    for (const [command, PATH] of [
      ['ui-tests', `tools:${base}`],
      ['here-tests', `:${base}`],
    ] as const) {
      fs.rmSync(path.join(w.project, 'devices.out'), { force: true });
      const ran = await exec(withPath(PATH), ['--devices', '2', '--', command]);
      assert.equal(ran.code, 0, w.lines.join('\n'));
      const [, lent] = deviceIds(w);
      assert.ok(lent, `${command} ran on the lane's own alone`);
      allBack(w, [lent]);
    }
  },
);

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
        .map(d => [d.id, d.borrow?.lane, d.borrow?.pid, d.borrow?.holder, d.state, d.memoryMb])
        .sort(),
      lent.map(id => [id, lane.id, process.pid, 'running', 'booted', 2000]).sort(),
      'status shows both lent to this exec for the lane, booted, and counted as the slim simulators they are',
    );
    const said = w.lines.length;
    gone = true;
    assert.equal((await running).code, 129);
    assert.equal(alive(Number(w.read('command.pid'))), false);
    assert.deepEqual(w.lines.slice(said), [], 'exec writes nothing, since its stderr may have no reader left');
    allBack(w, lent);
  },
);

for (const [ending, quiet] of [
  ['the command exits', false],
  ['the caller goes', true],
] as const) {
  test(
    `when ${ending}, exec ${quiet ? 'says nothing' : 'says so'} when it can't end the loan or shut down the simulators it gives back`,
    LIMIT,
    async t => {
      const { w, deps, lane } = await laneUp(t);
      let gone = false;
      const running = exec(deps({ parentPid: () => (gone ? 1 : process.ppid), callerPollMs: 20 }), [
        '--devices',
        '2',
        '--',
        'sh',
        '-c',
        `printf %s "$AGENTLANE_LOAN" > loan.out; : > started; ${untilGate('go')}`,
      ]);
      await until(() => fs.existsSync(path.join(w.project, 'started')), 20_000);
      const loan = path.join(loansDir(laneDir(w.state, lane.id)), w.read('loan.out'));
      fs.rmSync(loan);
      fs.mkdirSync(loan);
      fs.writeFileSync(path.join(loan, 'kept'), '');
      backendOf(w).failShutdown = true;
      const said = w.lines.length;
      if (quiet) gone = true;
      else fs.writeFileSync(path.join(w.project, 'go'), '');
      assert.equal((await running).code, quiet ? 129 : 0);
      const notes = w.lines.slice(said).filter(l => !l.startsWith(SUMMARY));
      if (quiet) {
        assert.deepEqual(notes, [], 'exec writes nothing, since its stderr may have no reader left');
      } else {
        assert.ok(
          notes.some(l => l.includes(`could not end the loan ${w.read('loan.out')}`)),
          notes.join('\n'),
        );
        assert.ok(
          notes.some(l => l.includes('shutdown failed (fake)')),
          notes.join('\n'),
        );
      }
    },
  );
}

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
  const planFile = path.join(w.root, `plan-${String(Date.now())}-${String(Math.random()).slice(2)}.json`);
  fs.writeFileSync(planFile, JSON.stringify(plan));
  const child = spawn(process.execPath, [RUNNER, planFile], {
    env: process.env,
    detached: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const started = new Map<number, string>();
  const note = () => {
    const pids = [...pidsIn(path.join(w.project, 'command.pid')), ...pidsIn(path.join(w.project, 'worker.pids'))];
    for (const [pid, start] of systemProcesses.startTimes(pids.filter(pid => !started.has(pid))) ?? []) started.set(pid, start);
  };
  const noting = setInterval(note, 200);
  noting.unref();
  t.after(() => {
    clearInterval(noting);
    note();
    signalGroupOf(child.pid, 'SIGKILL');
    const now = systemProcesses.startTimes([...started.keys()]);
    for (const [pid, start] of started) {
      if (now?.get(pid) !== start) continue;
      signalGroupOf(pid, 'SIGKILL');
      signalProcess(pid, 'SIGKILL');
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
      assert.ok(group ? signalGroupOf(run.child.pid, signal) : signalProcess(run.child.pid, signal), 'exec is running');
      assert.deepEqual(await run.ended, { code, signal: null }, run.stderr());
      allBack(w, lent);
    },
  );
}

test(
  'a lane released while exec --devices boots the borrowed simulators gets no command: exec gives them all back, says why, and exits 3',
  LIMIT,
  async t => {
    const { w, sim, deps, lane } = await laneUp(t);
    const started = path.join(w.root, 'boot-started');
    sim.bootGate = path.join(w.root, 'boot-gate');
    sim.booting = () => {
      fs.writeFileSync(started, '');
    };
    const ran = exec(deps(), ['--devices', '3', '--', ...record(0)]);
    await until(() => fs.existsSync(started), 30_000);
    const lent = borrowed(w).map(d => d.id ?? '');
    assert.equal(lent.length, 2, w.lines.join('\n'));
    const owner = identityOf(systemProcesses, process.pid);
    assert.ok(owner);
    const registry = Registry.open({ dir: w.state, processes: systemProcesses, ports: tcpProbe, devices: deps().devices });
    try {
      registry.release({ id: lane.id, token: lane.token }, { kind: 'process', process: owner, sessionId: null, threadId: null });
    } finally {
      registry.close();
    }
    fs.writeFileSync(sim.bootGate, '');
    assert.equal((await ran).code, 3, w.lines.join('\n'));
    assert.ok(
      w.lines.includes(
        `agentlane: lane ${lane.id} no longer holds its simulator ${lane.device?.name ?? ''}, which it gave back while exec prepared the borrowed simulators, so exec gave those back too and the command did not run\n` +
          'to recover: run the command under node_modules/.bin/agentlane exec again, which brings the lane up first',
      ),
      w.lines.join('\n'),
    );
    assert.equal(fs.existsSync(path.join(w.project, 'devices.out')), false, 'the command ran');
    allBack(w, lent);
  },
);

test(
  'with the registry locked while exec --devices boots the borrowed simulators, the command runs on all of them while it is still locked',
  LIMIT,
  async t => {
    const { w, sim, deps, lane } = await laneUp(t);
    const locker = new DatabaseSync(databasePath(w.state));
    sim.booting = () => {
      if (!locker.isTransaction) locker.exec('BEGIN IMMEDIATE');
    };
    const unlock = () => {
      if (locker.isTransaction) locker.exec('ROLLBACK');
    };
    t.after(() => {
      unlock();
      locker.close();
    });
    const go = path.join(w.root, 'go');
    const out = path.join(w.project, 'devices.out');
    const ran = exec(deps(), [
      '--devices',
      '3',
      '--',
      'sh',
      '-c',
      `printf %s "$AGENTLANE_DEVICES" > devices.out; ${untilGate(go)}`,
    ]);
    await until(() => fs.existsSync(out), BORROW_WAIT_MS + 10_000).catch(() =>
      assert.fail(`the command did not start while the registry was locked:\n${w.lines.join('\n')}`),
    );
    assert.ok(locker.isTransaction, 'the registry was unlocked before the command started');
    unlock();
    fs.writeFileSync(go, '');
    assert.equal((await ran).code, 0, w.lines.join('\n'));
    const ids = deviceIds(w);
    assert.equal(ids.length, 3, w.lines.join('\n'));
    assert.equal(ids[0], lane.device?.id);
    allBack(w, ids.slice(1));
  },
);

test(
  'exec stopped by SIGTERM while it boots the borrowed simulators gives them back and never runs the command',
  LIMIT,
  async t => {
    const { w } = await laneUp(t);
    const started = path.join(w.root, 'boot-started');
    const gate = path.join(w.root, 'boot-gate');
    const run = execApart(t, w, ['--devices', '3', '--', ...RECORD_AND_SLEEP], { bootGate: gate, bootStarted: started });
    await until(() => fs.existsSync(started), 30_000).catch(() => assert.fail(`no boot started:\n${run.stderr()}`));
    const lent = borrowed(w).map(d => d.id ?? '');
    assert.equal(lent.length, 2, run.stderr());
    run.child.kill('SIGTERM');
    fs.writeFileSync(gate, '');
    assert.deepEqual(await run.ended, { code: 143, signal: null }, run.stderr());
    assert.match(
      run.stderr(),
      /^agentlane exec: stopped by SIGTERM while it booted the borrowed simulators, so it gave them back and the command did not run$/m,
    );
    assert.equal(fs.existsSync(path.join(w.project, 'devices.out')), false, 'the command ran');
    allBack(w, lent);
  },
);

test(
  'when exec is killed by SIGKILL, its command stops, and the next claim takes back the simulators it borrowed, shut down',
  LIMIT,
  async t => {
    const { w, lane } = await laneUp(t);
    const run = execApart(t, w, ['--devices', '3', '--', ...RECORD_AND_SLEEP]);
    const lent = await commandRunning(w, run);
    assert.equal(lent.length, 2, run.stderr());
    const execPid = run.child.pid ?? 0;
    run.child.kill('SIGKILL');
    await run.ended;
    const [command] = pidsIn(path.join(w.project, 'command.pid'));
    await until(() => command !== undefined && !alive(command), 10_000).catch(() => assert.fail('the command outlived exec'));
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
  },
);

/** A shard as a test script runs one: it keeps running the lane's maestro on its simulator until it is stopped. */
const SHARD = `#!/bin/sh
echo $$ >> worker.pids
if [ "$2" = stubborn ]; then trap '' TERM; fi
printf '%s\n%s\n' "$AGENTLANE_DEVICES" "$AGENTLANE_LOAN" > "worker-$1.env"
while :; do
  maestro --udid "$1" test flow.yaml || echo "refused $1" >> refused.log
  sleep 0.1
done
`;

/** Starts one shard per simulator in AGENTLANE_DEVICES, the first with `first` as its second argument, as the devices page's script does. */
function shards(first = ''): string {
  return [
    'echo $$ > command.pid',
    'printf %s "$AGENTLANE_DEVICES" > devices.out',
    'n=0',
    'for udid in $(printf %s "$AGENTLANE_DEVICES" | tr , " "); do',
    `  if [ "$n" = 0 ]; then ./scripts/shard.sh "$udid" '${first}' & else ./scripts/shard.sh "$udid" & fi`,
    '  n=$((n + 1))',
    'done',
  ].join('\n');
}

interface Sharded {
  w: World;
  lane: Lane;
  log: string;
  env: NodeJS.ProcessEnv;
}

/** A lane up with a driver block, a maestro that logs each run, and the shard script. */
async function shardedLane(t: TestContext): Promise<Sharded> {
  const { w, lane } = await laneUp(t, { ...NO_SERVICES_APP_NEVER_RUNNING, driver: {} });
  const log = path.join(w.root, 'maestro.log');
  const fake = path.join(w.root, 'fake-maestro');
  fs.writeFileSync(fake, `#!/bin/sh\nprintf 'maestro %s\\n' "$*" >> '${log}'\n`, { mode: 0o755 });
  fs.mkdirSync(path.join(w.project, 'scripts'));
  fs.writeFileSync(path.join(w.project, 'scripts', 'shard.sh'), SHARD, { mode: 0o755 });
  return { w, lane, log, env: { ...w.deps().env, AGENTLANE_MAESTRO: fake } };
}

function linesOf(file: string): string[] {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
}

/**
 * After exec has ended: every shard had ended by then, no maestro ran since, and the lane's maestro, run with the
 * environment a shard had, refuses each simulator exec gave back.
 */
async function nothingLeft(sharded: Sharded, lent: readonly string[]): Promise<void> {
  const { w, lane, log } = sharded;
  const workers = pidsIn(path.join(w.project, 'worker.pids'));
  assert.equal(workers.length, lent.length + 1, 'one shard per simulator');
  assert.deepEqual(
    workers.filter(pid => alive(pid)),
    [],
    'every shard had ended when exec did',
  );
  const runs = linesOf(log).length;
  await new Promise(resolve => setTimeout(resolve, 1000));
  assert.equal(linesOf(log).length, runs, 'maestro ran after exec gave the simulators back');
  const shim = path.join(laneDir(w.state, lane.id), 'bin', 'maestro');
  for (const id of lent) {
    const [devices = '', loan = ''] = fs.readFileSync(path.join(w.project, `worker-${id}.env`), 'utf8').split('\n');
    assert.equal(devices.split(',').includes(id), true);
    assert.match(loan, /^[0-9a-f]{16}$/);
    const ran = spawnSync(shim, ['--udid', id, 'test', 'flow.yaml'], {
      env: { PATH: process.env.PATH, AGENTLANE_DEVICES: devices, AGENTLANE_LOAN: loan },
      encoding: 'utf8',
    });
    assert.equal(ran.status, 2, ran.stderr);
    assert.match(
      ran.stderr,
      new RegExp(
        `^agentlane: ${id} was lent to the run on lane ${lane.id} that started this command, and that run has given it back\\.`,
      ),
    );
  }
  assert.equal(linesOf(log).length, runs, "the lane's maestro ran Maestro on a simulator given back");
}

const LEFT_RUNNING =
  /^agentlane exec: stopped \d+ process(es)? the command left running \(pid [\d, ]+\) before giving back the borrowed simulators$/m;

for (const [name, command, stop, code, extra] of [
  [
    'Ctrl-C to exec, whose shards ignore SIGINT as background jobs of sh do',
    `trap 'exit 7' INT\n${shards()}\nwait`,
    (run: Running) => signalGroupOf(run.child.pid, 'SIGINT'),
    7,
    {},
  ],
  [
    'SIGTERM to exec alone, with a shard that ignores SIGTERM',
    `${shards('stubborn')}\nwait`,
    (run: Running) => signalProcess(run.child.pid, 'SIGTERM'),
    143,
    { stopGraceMs: 1000 },
  ],
  [
    'the command exiting with its shards still running',
    `${shards()}\nuntil [ "$(wc -l < worker.pids)" -ge "$n" ]; do sleep 0.05; done\nexit 4`,
    null,
    4,
    {},
  ],
] as const) {
  test(
    `after ${name}, exec stops every shard before it gives the simulators back, and their maestro refuses them`,
    LIMIT,
    async t => {
      const sharded = await shardedLane(t);
      const { w, log } = sharded;
      const run = execApart(t, w, ['--devices', '3', '--', 'sh', '-c', command], { env: sharded.env, ...extra });
      const lent = await commandRunning(w, run);
      assert.equal(lent.length, 2, run.stderr());
      if (stop) {
        await until(() => new Set(linesOf(log).map(l => l.split(' ')[2])).size === 3, 20_000).catch(() =>
          assert.fail(`the shards never ran maestro on all three:\n${run.stderr()}`),
        );
        assert.ok(stop(run), 'exec is running');
      }
      assert.deepEqual(await run.ended, { code, signal: null }, run.stderr());
      allBack(w, lent);
      assert.match(run.stderr(), LEFT_RUNNING);
      await nothingLeft(sharded, lent);
    },
  );
}

test(
  'SIGHUP to exec, as when its terminal closes, gives back every borrowed simulator, shut down, before any sweep, and says nothing',
  LIMIT,
  async t => {
    const { w } = await laneUp(t);
    const run = execApart(t, w, ['--devices', '3', '--', ...RECORD_AND_SLEEP]);
    const lent = await commandRunning(w, run);
    assert.equal(lent.length, 2, run.stderr());
    const said = run.stderr();
    assert.ok(signalProcess(run.child.pid, 'SIGHUP'), 'exec is running');
    assert.deepEqual(await run.ended, { code: 129, signal: null }, run.stderr());
    allBack(w, lent);
    assert.equal(run.stderr(), said, 'exec wrote nothing once its terminal was gone');
  },
);

test(
  'a second signal while exec gives the simulators back, or gives back one that did not boot, leaves it to finish',
  LIMIT,
  async t => {
    const { w } = await laneUp(t);
    const shuttingDown = path.join(w.root, 'shutting-down');
    const again = (run: Running) => {
      for (const signal of ['SIGINT', 'SIGHUP', 'SIGTERM'] as const) assert.ok(signalProcess(run.child.pid, signal), signal);
    };

    const run = execApart(t, w, ['--devices', '3', '--', ...RECORD_AND_SLEEP], { shutdownMs: 1500, shuttingDown });
    const lent = await commandRunning(w, run);
    assert.equal(lent.length, 2, run.stderr());
    assert.ok(signalProcess(run.child.pid, 'SIGTERM'));
    await until(() => fs.existsSync(shuttingDown), 20_000).catch(() => assert.fail(`no give-back:\n${run.stderr()}`));
    again(run);
    assert.deepEqual(await run.ended, { code: 143, signal: null }, run.stderr());
    allBack(w, lent);

    fs.rmSync(shuttingDown);
    fs.rmSync(path.join(w.project, 'devices.out'));
    const failing = execApart(t, w, ['--devices', '3', '--', ...RECORD_AND_SLEEP], {
      failBoots: 1,
      shutdownMs: 1500,
      shuttingDown,
    });
    await until(() => fs.existsSync(shuttingDown), 20_000).catch(() =>
      assert.fail(`no give-back of the one that did not boot:\n${failing.stderr()}`),
    );
    assert.ok(signalProcess(failing.child.pid, 'SIGTERM'));
    assert.deepEqual(await failing.ended, { code: 143, signal: null }, failing.stderr());
    assert.match(
      failing.stderr(),
      /^agentlane exec: stopped by SIGTERM while it booted the borrowed simulators, so it gave them back and the command did not run$/m,
    );
    assert.equal(fs.existsSync(path.join(w.project, 'devices.out')), false, 'the command ran');
    allBack(w, lent);
  },
);

test("a failed spawn's missing pid, or an empty pid file, signals nothing, so a teardown can't reach the test runner's own group", t => {
  let reached = false;
  const note = () => {
    reached = true;
  };
  process.on('SIGCONT', note);
  t.after(() => process.off('SIGCONT', note));
  const never = spawn(path.join(tempDir('no-such'), 'no-such-command'), [], { detached: true, stdio: 'ignore' });
  never.on('error', () => undefined);
  assert.equal(never.pid, undefined);
  const empty = path.join(tempDir('pids'), 'command.pid');
  fs.writeFileSync(empty, '');
  for (const pid of [never.pid, Number(''), 0, -1, 1, ...pidsIn(empty)]) {
    assert.equal(signalGroupOf(pid, 'SIGCONT'), false, String(pid));
    assert.equal(signalProcess(pid, 'SIGCONT'), false, String(pid));
  }
  assert.equal(reached, false, "a signal reached the test runner's group");
});

test(
  'a sweep while exec prepares slow borrowed simulators finds the lane in use, and leaves it and its simulator up',
  LIMIT,
  async t => {
    const { w, sim, deps, lane } = await laneUp(t);
    const file = path.join(w.state, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ ...(JSON.parse(fs.readFileSync(file, 'utf8')) as object), parkMinutes: 0.02 }));
    sim.bootMs = 3000;
    let booting = false;
    sim.booting = () => {
      booting = true;
    };
    const running = exec(deps({ heartbeatMs: 100 }), ['--devices', '2', '--', ...record(0)]);
    await until(() => booting, 20_000);
    await new Promise(resolve => setTimeout(resolve, 1800));
    const report = await runSweep({
      dir: w.state,
      env: w.deps().env,
      processes: systemProcesses,
      system: realServiceSystem,
      clock: systemClock,
      devices: w.deps().devices,
      ports: tcpProbe,
      sim,
    });
    assert.deepEqual(report.outcomes, [], JSON.stringify(report));
    assert.equal(lanes(w).find(l => l.id === lane.id)?.park ?? null, null, 'the lane was parked');
    const ran = await running;
    assert.equal(ran.code, 0, w.lines.join('\n'));
    const [own, lent] = deviceIds(w);
    assert.equal(own, lane.device?.id);
    assert.equal(lanes(w)[0]?.device?.id, own, 'the lane still holds its own simulator');
    assert.ok(lent);
    allBack(w, [lent]);
  },
);

test(
  'inside exec --devices, a plain exec on the same lane gives its command the outer loan, whose simulators its maestro drives while the loan lives, and borrows and gives back nothing',
  LIMIT,
  async t => {
    const sharded = await shardedLane(t);
    const { w, lane, log } = sharded;
    const inner = [
      `printf '%s\\n%s\\n' "$AGENTLANE_DEVICES" "$AGENTLANE_LOAN" > inner.env`,
      'set -- $(printf %s "$AGENTLANE_DEVICES" | tr , " ")',
      'maestro --udid "$2" test a.yaml; echo "lent $?" >> codes',
      'maestro --udid "$3" test b.yaml; echo "other lent $?" >> codes',
    ].join('\n');
    const plan: ExecRunPlan = {
      cwd: w.project,
      devices: backendOf(w).dir,
      avds: path.join(w.root, 'avds'),
      args: ['--', 'sh', '-c', inner],
      envAdded: { AGENTLANE_MAESTRO: sharded.env.AGENTLANE_MAESTRO ?? '' },
    };
    const planFile = path.join(w.root, 'inner-plan.json');
    fs.writeFileSync(planFile, JSON.stringify(plan));
    const outer = [
      'printf %s "$AGENTLANE_DEVICES" > devices.out',
      `'${process.execPath}' '${RUNNER}' '${planFile}' 2> inner.err; echo "inner $?" >> codes`,
    ].join('\n');
    const journal = () => fs.readFileSync(backendOf(w).journal, 'utf8').split('\n');
    const before = journal().length;
    const ran = await exec({ ...w.deps({ sim: new LinkedSim(backendOf(w)) }), env: sharded.env }, [
      '--devices',
      '3',
      '--',
      'sh',
      '-c',
      outer,
    ]);
    assert.equal(ran.code, 0, w.lines.join('\n'));
    const ids = deviceIds(w);
    const [, first, second] = ids;
    assert.ok(first && second);
    const [devices = '', loan = ''] = w.read('inner.env').split('\n');
    assert.equal(devices, ids.join(','), "the inner command's AGENTLANE_DEVICES");
    assert.match(loan, /^[0-9a-f]{16}$/);
    assert.deepEqual(w.read('codes').trim().split('\n'), ['lent 0', 'other lent 0', 'inner 0'], w.read('inner.err'));
    assert.deepEqual(
      linesOf(log).map(l => l.split(' ')[2]),
      [first, second],
    );
    assert.ok(!w.read('inner.err').includes(SUMMARY), `the inner exec lent:\n${w.read('inner.err')}`);
    const made = journal().slice(before);
    for (const id of [first, second]) {
      assert.equal(made.filter(line => line === `shutdown ${id}`).length, 1, `${id} given back once:\n${made.join('\n')}`);
    }
    allBack(w, [first, second]);

    const shim = path.join(laneDir(w.state, lane.id), 'bin', 'maestro');
    const after = spawnSync(shim, ['--udid', first, 'test', 'a.yaml'], {
      env: { PATH: process.env.PATH, AGENTLANE_DEVICES: devices, AGENTLANE_LOAN: loan },
      encoding: 'utf8',
    });
    assert.equal(after.status, 2, 'the outer loan has ended');
    assert.equal(linesOf(log).length, 2);

    const late = path.join(w.project, 'late.env');
    const ended = { ...sharded.env, AGENTLANE_DEVICES: devices, AGENTLANE_LOAN: loan };
    assert.equal(
      (
        await exec({ ...w.deps(), env: ended }, [
          '--',
          'sh',
          '-c',
          `printf '%s|%s' "\${AGENTLANE_DEVICES-}" "\${AGENTLANE_LOAN-}" > '${late}'`,
        ])
      ).code,
      0,
    );
    assert.equal(
      fs.readFileSync(late, 'utf8'),
      `${ids[0] ?? ''}|`,
      "an exec under a loan that has ended passes on the lane's own UDID alone",
    );
  },
);

test(
  "inside exec --devices with the pool full, or --devices 1, a plain exec on the same lane gives its command the lane's own UDID in AGENTLANE_DEVICES",
  LIMIT,
  async t => {
    const { w, deps, lane } = await laneUp(t);
    setPoolSize(w, 1);
    const plan: ExecRunPlan = {
      cwd: w.project,
      devices: backendOf(w).dir,
      avds: path.join(w.root, 'avds'),
      args: ['--', 'sh', '-c', `printf '%s|%s' "\${AGENTLANE_DEVICES-}" "\${AGENTLANE_LOAN-}" > inner.env`],
    };
    const planFile = path.join(w.root, 'inner-plan.json');
    fs.writeFileSync(planFile, JSON.stringify(plan));
    const outer = [
      `printf '%s|%s' "\${AGENTLANE_DEVICES-}" "\${AGENTLANE_LOAN-}" > outer.env`,
      `'${process.execPath}' '${RUNNER}' '${planFile}' 2> inner.err`,
    ].join('\n');
    const own = lane.device?.id ?? '';
    for (const asked of ['3', '1']) {
      for (const file of ['outer.env', 'inner.env']) fs.rmSync(path.join(w.project, file), { force: true });
      const ran = await exec(deps(), ['--devices', asked, '--', 'sh', '-c', outer]);
      assert.equal(ran.code, 0, `${w.lines.join('\n')}\n${w.read('inner.err')}`);
      assert.equal(w.read('outer.env'), `${own}|`, `--devices ${asked}: the outer command`);
      assert.equal(w.read('inner.env'), `${own}|`, `--devices ${asked}: the inner command`);
    }
    assert.deepEqual(borrowed(w), []);
  },
);

test(
  "each borrowed simulator gets the app's scheme approved before it boots, as the lane's own does, and none without a scheme",
  LIMIT,
  async t => {
    const { w, sim, deps } = await laneUp(t);
    const ran = await exec(deps(), ['--devices', '2', '--', ...record(0)]);
    assert.equal(ran.code, 0, w.lines.join('\n'));
    const [own, lent = ''] = deviceIds(w);
    const on = (id: string) => sim.calls.filter(c => c.includes(`/Devices/${id}/`) || c.split(' ')[1] === id);
    const approval = (id: string) =>
      on(id).findIndex(c => c.startsWith('writePlistString ') && c.includes('fakeapp com.example.fake'));
    for (const id of [own ?? '', lent]) assert.ok(approval(id) >= 0, `no approval on ${id}: ${on(id).join('\n')}`);
    assert.ok(approval(lent) < on(lent).findIndex(c => c.startsWith('boot ')), 'approved after it booted');
    allBack(w, [lent]);

    const bare = await laneUp(t, {
      ...NO_SERVICES_APP_NEVER_RUNNING,
      app: { ...NO_SERVICES_APP_NEVER_RUNNING.app, scheme: undefined },
    });
    const again = await exec(bare.deps(), ['--devices', '2', '--', ...record(0)]);
    assert.equal(again.code, 0, bare.w.lines.join('\n'));
    const [, other = ''] = deviceIds(bare.w);
    assert.ok(other);
    assert.deepEqual(
      bare.sim.calls.filter(c => c.includes('Plist')),
      [],
      'a config with no scheme approves none',
    );
  },
);

const DEVICES_PAGE = path.join(import.meta.dirname, '..', '..', 'site', 'docs', 'devices.md');

/** The devices page's script for several simulators, as the page prints it. */
function pageScript(): string {
  const found = /```sh title="scripts\/ui-tests\.sh"\n([\s\S]*?)```/.exec(fs.readFileSync(DEVICES_PAGE, 'utf8'))?.[1];
  assert.ok(found, 'the devices page has no scripts/ui-tests.sh');
  return found;
}

/** A shard as a test script runs one: a tool under a wrapper, and Maestro through the lane's maestro, each recording its pids. */
const PAGE_SHARD = [
  '#!/bin/sh',
  'echo $$ >> shards.pids',
  'echo "$1 $2 $3" >> shards.log',
  `sh -c 'sleep "$(cat seconds)" & echo $! >> shards.pids; wait' &`,
  'echo $! >> shards.pids',
  'maestro --udid "$1" test flow.yaml',
  'wait',
  'exit "$(cat code)"',
  '',
].join('\n');

/** Our Maestro, as the lane's maestro runs it: it records the shim's pid and its own, and runs for the given seconds. */
const PAGE_MAESTRO = '#!/bin/sh\necho "$PPID" >> shards.pids\necho $$ >> shards.pids\nexec sleep "$(cat seconds)"\n';

test(
  "the devices page's script stops every process of its shards when it is stopped, Maestro under the lane's maestro included, and with one UDID runs one shard and exits with its result",
  LIMIT,
  async t => {
    const dir = tempDir('page-script');
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.writeFileSync(path.join(dir, 'scripts', 'ui-tests.sh'), pageScript(), { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'scripts', 'ui-test-shard.sh'), PAGE_SHARD, { mode: 0o755 });
    const fake = path.join(dir, 'fake-maestro');
    fs.writeFileSync(fake, PAGE_MAESTRO, { mode: 0o755 });
    const bin = path.join(dir, 'bin');
    const loans = path.join(dir, 'loans');
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, 'maestro'),
      maestroShim({
        maestro: fake,
        device: 'OWN',
        platform: 'ios',
        laneId: 'abcd1234',
        evidence: path.join(dir, 'evidence'),
        runs: path.join(dir, 'runs'),
        loans,
      }),
      { mode: 0o755 },
    );
    const holder = identityOf(systemProcesses, process.pid);
    assert.ok(holder);
    const loan = '0123456789abcdef';
    writeLoan(loans, { id: loan, holder, devices: ['OWN', 'LENT-1', 'LENT-2'] }, realServiceSystem);
    const start = (devices: string, seconds: number, code: number) => {
      fs.writeFileSync(path.join(dir, 'seconds'), String(seconds));
      fs.writeFileSync(path.join(dir, 'code'), String(code));
      for (const file of ['shards.pids', 'shards.log']) fs.rmSync(path.join(dir, file), { force: true });
      const child = spawn('/bin/sh', ['scripts/ui-tests.sh'], {
        cwd: dir,
        env: { PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`, AGENTLANE_DEVICES: devices, AGENTLANE_LOAN: loan },
        detached: true,
        stdio: 'ignore',
      });
      t.after(() => {
        signalGroupOf(child.pid, 'SIGKILL');
        for (const pid of pidsIn(path.join(dir, 'shards.pids'))) signalProcess(pid, 'SIGKILL');
      });
      const ended = new Promise<number | null>(resolve => {
        child.once('exit', code => {
          resolve(code);
        });
      });
      return { child, ended };
    };

    for (const [signal, code, group] of [
      ['SIGINT', 130, true],
      ['SIGTERM', 143, false],
      ['SIGHUP', 129, false],
    ] as const) {
      const run = start('OWN,LENT-1,LENT-2', 30, 0);
      await until(() => pidsIn(path.join(dir, 'shards.pids')).length === 15, 10_000).catch(() =>
        assert.fail(
          `${signal}: not every shard started its tool and Maestro: ${linesOf(path.join(dir, 'shards.pids')).join(' ')}`,
        ),
      );
      assert.ok(group ? signalGroupOf(run.child.pid, signal) : signalProcess(run.child.pid, signal), signal);
      assert.equal(await run.ended, code, signal);
      const shards = pidsIn(path.join(dir, 'shards.pids'));
      await until(() => shards.every(pid => !alive(pid)), 5000).catch(() =>
        assert.fail(`${signal}: shards and their tools ran on: ${shards.filter(pid => alive(pid)).join(' ')}`),
      );
    }

    for (const result of [0, 3]) {
      const one = start('OWN', 0, result);
      assert.equal(await one.ended, result === 0 ? 0 : 1);
      assert.deepEqual(linesOf(path.join(dir, 'shards.log')), ['OWN 0 1'], "one shard, on the lane's own simulator");
    }
  },
);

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
    w.write(NO_SERVICES_APP_NEVER_RUNNING);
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
      "agentlane: --devices 0 is not a number of simulators or emulators\nto fix: pass a whole number, 1 or more: the simulators or emulators the command gets, the lane's own included, such as --devices 3",
    ]);
  },
);

test('--devices with no lane is refused with exit 2 before anything comes up, for a web app', LIMIT, async t => {
  const w = world(t);
  fs.writeFileSync(path.join(w.project, 'site.mjs'), SITE_SERVER);
  const cases: [unknown, string[], RegExp][] = [
    [
      WEB_ONLY,
      [],
      /^agentlane: --devices gives the command more simulators or emulators, and this folder's config brings up a web app, which has none\nto fix: drop --devices; for a project with an iOS or Android app, node_modules\/\.bin\/agentlane exec --platform ios --devices <n> -- <command>, or --platform android$/,
    ],
    [
      NO_SERVICES_APP_NEVER_RUNNING,
      ['--platform', 'web'],
      /^agentlane: --devices gives the command more simulators or emulators, and --platform web asks for the web app, which has none\n/,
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
});

test('--devices on a web lane or a lane with the data alone exits 2 and lends nothing', LIMIT, async t => {
  const cases: [string, (w: World) => Promise<void>, RegExp][] = [
    [
      'web',
      async w => {
        fs.writeFileSync(path.join(w.project, 'site.mjs'), SITE_SERVER);
        w.write(WEB_ONLY);
        assert.equal((await up(w.deps(), OPTIONS)).doctor.ok, true, w.lines.join('\n'));
      },
      /^agentlane: --devices gives the command more simulators or emulators, and lane [0-9a-f]{8} is up for the web app, with no simulator or emulator\nto fix: drop --devices; for a project with an iOS or Android app, node_modules\/\.bin\/agentlane exec --platform ios --devices <n> -- <command>, or --platform android$/,
    ],
    [
      'data alone',
      async w => {
        w.write({
          ...NO_SERVICES_APP_NEVER_RUNNING,
          resources: {
            appdb: { create: 'echo "DATABASE_URL=file:db" >> "$AGENTLANE_EXPORTS"', exports: ['DATABASE_URL'], teardown: 'true' },
          },
        });
        assert.equal((await up(w.deps(), { ...OPTIONS, app: false })).doctor.ok, true, w.lines.join('\n'));
      },
      /^agentlane: --devices gives the command more simulators or emulators, and lane [0-9a-f]{8} has the project's data alone, with no simulator or emulator\n/,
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
    const { w, deps } = await laneUp(t, { ...NO_SERVICES_APP_NEVER_RUNNING, driver: {} });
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

test(
  "under exec --devices 3, the devices page's scripts install the app bundle up installed, from AGENTLANE_APP, on each borrowed simulator and not on the lane's own, then run each shard's flows through the lane's maestro, and nothing is read from the lane's simulator",
  LIMIT,
  async t => {
    const { w, sim, deps, lane } = await laneUp(t, { ...NO_SERVICES_APP_NEVER_RUNNING, driver: {} });
    writePageScripts(w.project);
    writeFlows(w.project, ['a.yaml', 'b.yaml', 'c.yaml']);
    const bin = path.join(w.root, 'fake-bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'xcrun'), FAKE_XCRUN, { mode: 0o755 });
    const maestro = path.join(w.root, 'fake-maestro');
    fs.writeFileSync(maestro, FAKE_MAESTRO, { mode: 0o755 });
    const state = path.join(w.root, 'tools');
    const base = deps();
    const env = {
      ...base.env,
      PATH: `${bin}${path.delimiter}${base.env.PATH ?? ''}`,
      AGENTLANE_MAESTRO: maestro,
      [STATE_ENV]: state,
      [BUILD_ENV]: BUNDLE,
      [READY_ENV]: lane.device?.id ?? '',
    };
    const callsBefore = sim.calls.length;
    const ran = await exec(deps({ env }), [
      '--devices',
      '3',
      '--',
      'sh',
      '-c',
      'printf %s "$AGENTLANE_APP" > app.out; printf %s "$AGENTLANE_DEVICES" > devices.out; exec ./scripts/ui-tests.sh',
    ]);
    assert.equal(ran.code, 0, w.lines.join('\n'));
    const ids = deviceIds(w);
    const [first = '', second = '', third = ''] = ids;
    assert.equal(first, lane.device?.id);
    assert.equal(ids.length, 3);
    assert.deepEqual(toolsRecord(state), {
      installed: { [second]: BUNDLE, [third]: BUNDLE },
      ran: { [first]: ['.maestro/a.yaml'], [second]: ['.maestro/b.yaml'], [third]: ['.maestro/c.yaml'] },
    });
    assert.equal(w.read('app.out'), path.join(w.project, 'build', 'Fake.app'), 'the build output up installed');
    assert.deepEqual(
      sim.calls.slice(callsBefore).filter(c => c.startsWith('appContainer ')),
      [],
      "exec read the app off the lane's simulator",
    );
    allBack(w, [second, third]);
  },
);

test(
  "AGENTLANE_APP names the app bundle up installed the lane's app from: its build output, then the build cache's copy; a file in the bundle changed since up leaves it unset, and exec says why",
  LIMIT,
  async t => {
    const { w, deps } = await laneUp(t);
    const appOf = async (): Promise<string> => {
      w.lines.length = 0;
      const ran = await exec(deps(), ['--devices', '1', '--', 'sh', '-c', 'printf %s "${AGENTLANE_APP-unset}" > app.out']);
      assert.equal(ran.code, 0, w.lines.join('\n'));
      return w.read('app.out');
    };
    const bundle = path.join(w.project, 'build', 'Fake.app');
    assert.equal(await appOf(), bundle);
    const inner = path.join(bundle, 'bundle-id');
    const later = new Date(fs.statSync(inner).mtimeMs + 10_000);
    fs.utimesSync(inner, later, later);
    assert.equal(await appOf(), 'unset');
    assert.ok(
      w.lines.some(
        l =>
          l.startsWith(
            `agentlane exec: the command gets no AGENTLANE_APP, because ${bundle} has changed since up installed it on the lane's simulator; `,
          ) && l.endsWith(' up installs the new build there'),
      ),
      w.lines.join('\n'),
    );
    const again = await up(deps(), OPTIONS);
    const build = again.build;
    assert.ok(build?.source === 'cache', w.lines.join('\n'));
    assert.equal(await appOf(), build.output);
    assert.equal(path.basename(build.output), 'Fake.app');
  },
);

test(
  "after the config names another app and an up that installed the build cache's build of the app before, exec --devices gives no AGENTLANE_APP, and says why",
  LIMIT,
  async t => {
    const { w, deps, lane } = await laneUp(t);
    const other = 'com.example.other';
    w.write({ ...NO_SERVICES_APP_NEVER_RUNNING, app: { ...NO_SERVICES_APP_NEVER_RUNNING.app, bundleId: other } });
    const again = await up(deps(), OPTIONS);
    const build = again.build;
    assert.ok(build?.source === 'cache', w.lines.join('\n'));
    const record = readUpRecord(laneDir(w.state, lane.id));
    assert.equal(record?.bundleId, other);
    assert.deepEqual([record.app, record.appNotFound], [undefined, { file: build.output, bundleId: other }]);

    w.lines.length = 0;
    const ran = await exec(deps(), ['--devices', '1', '--', 'sh', '-c', 'printf %s "${AGENTLANE_APP-unset}" > app.out']);
    assert.equal(ran.code, 0, w.lines.join('\n'));
    assert.equal(w.read('app.out'), 'unset');
    assert.deepEqual(
      w.lines.filter(l => l.includes('AGENTLANE_APP')),
      [
        `agentlane exec: the command gets no AGENTLANE_APP, because up installed ${build.output} on the lane's simulator last, and then didn't find ${other} there; node_modules/.bin/agentlane up installs ${other}`,
      ],
    );
  },
);

test(
  "after an up that installed a new build and then didn't find the app on the simulator, exec --devices gives no AGENTLANE_APP, not the build cache's build from before, and says why",
  LIMIT,
  async t => {
    const config = {
      ...NO_SERVICES_APP_NEVER_RUNNING,
      hooks: {
        ...NO_SERVICES_APP_NEVER_RUNNING.hooks,
        build:
          'mkdir -p build/Fake.app && printf com.example.fake > build/Fake.app/bundle-id && cp app.json build/Fake.app/version',
      },
    };
    const w = world(t);
    fs.writeFileSync(path.join(w.project, 'app.json'), 'v1\n');
    w.write(config);
    const sim = new LinkedSim(backendOf(w));
    const deps = (over: Partial<EnvDeps> = {}) => w.deps({ sim, ...over });
    const { lane } = await up(deps(), OPTIONS);
    const cached = await up(deps(), OPTIONS);
    assert.equal(cached.build?.source, 'cache', w.lines.join('\n'));
    const before = readUpRecord(laneDir(w.state, lane.id))?.app;
    assert.ok(before?.endsWith('Fake.app') && fs.readFileSync(path.join(before, 'version'), 'utf8') === 'v1\n');

    fs.writeFileSync(path.join(w.project, 'app.json'), 'v2\n');
    const appInstalled = sim.appInstalled.bind(sim);
    let missed = false;
    sim.appInstalled = async (udid, bundleId) => {
      if (missed) return appInstalled(udid, bundleId);
      missed = true;
      return false;
    };
    const fresh = await up(deps(), OPTIONS);
    assert.equal(fresh.build?.source, 'build', w.lines.join('\n'));
    assert.ok(missed, "up didn't check the simulator after the install");
    const bundle = path.join(w.project, 'build', 'Fake.app');
    const record = readUpRecord(laneDir(w.state, lane.id));
    assert.deepEqual(
      [record?.app, record?.appStamp, record?.appNotFound],
      [undefined, undefined, { file: bundle, bundleId: BUNDLE }],
    );

    w.lines.length = 0;
    const ran = await exec(deps(), ['--devices', '1', '--', 'sh', '-c', 'printf %s "${AGENTLANE_APP-unset}" > app.out']);
    assert.equal(ran.code, 0, w.lines.join('\n'));
    assert.equal(w.read('app.out'), 'unset');
    assert.deepEqual(
      w.lines.filter(l => l.includes('AGENTLANE_APP')),
      [
        `agentlane exec: the command gets no AGENTLANE_APP, because up installed ${bundle} on the lane's simulator last, and then didn't find ${BUNDLE} there; node_modules/.bin/agentlane up installs ${BUNDLE}`,
      ],
    );

    await up(deps(), OPTIONS);
    const again = await exec(deps(), ['--devices', '1', '--', 'sh', '-c', 'printf %s "${AGENTLANE_APP-unset}" > app.out']);
    assert.equal(again.code, 0, w.lines.join('\n'));
    const app = w.read('app.out');
    assert.equal(fs.readFileSync(path.join(app, 'version'), 'utf8'), 'v2\n');
    assert.equal(readUpRecord(laneDir(w.state, lane.id))?.appNotFound, undefined);
  },
);

test(
  'a parked lane up for iOS and then the web, woken by exec --devices, keeps the stamp of the build its wake just installed, so the command gets AGENTLANE_APP',
  LIMIT,
  async t => {
    const w = world(t);
    fs.writeFileSync(path.join(w.project, 'site.mjs'), SITE_SERVER);
    w.write({ ...NO_SERVICES_APP_NEVER_RUNNING, ...WEB_ONLY });
    const sim = new LinkedSim(backendOf(w));
    const deps = (over: Partial<EnvDeps> = {}) => w.deps({ sim, ...over });
    for (const platform of ['ios', 'web'] as const) {
      const brought = await up(deps(), { ...OPTIONS, platform });
      assert.equal(brought.platform, platform, w.lines.join('\n'));
    }
    const [lane] = lanes(w);
    assert.ok(lane);
    const db = new DatabaseSync(databasePath(w.state), { timeout: 5000 });
    try {
      db.prepare("UPDATE claims SET last_used_at = ?, last_action = 'aged' WHERE id = ?").run(Date.now() - 31 * 60_000, lane.id);
    } finally {
      db.close();
    }
    fs.rmSync(lastCallFile(laneDir(w.state, lane.id)), { force: true });
    const report = await runSweep({
      dir: w.state,
      env: deps().env,
      processes: systemProcesses,
      system: realServiceSystem,
      clock: systemClock,
      devices: deps().devices,
      ports: tcpProbe,
      browser: w.browser,
      sim,
    });
    assert.deepEqual(
      report.outcomes.map(o => [o.kind, o.lane]),
      [['parked', lane.id]],
    );

    w.lines.length = 0;
    const ran = await exec(deps(), ['--devices', '2', '--', 'sh', '-c', 'printf %s "${AGENTLANE_APP-unset}" > app.out']);
    assert.equal(ran.code, 0, w.lines.join('\n'));
    assert.ok(
      w.lines.some(l => l.startsWith('agentlane up: build: ')),
      `the wake installed no build:\n${w.lines.join('\n')}`,
    );
    assert.equal(path.basename(w.read('app.out')), 'Fake.app', w.lines.join('\n'));
    assert.deepEqual(
      w.lines.filter(l => l.includes('gets no AGENTLANE_APP')),
      [],
    );
    const lent = borrowed(w);
    assert.deepEqual(lent, [], 'a borrowed simulator was not given back');
  },
);

test(
  "on a lane up for iOS and then the web, exec --devices 3 runs the devices page's scripts as on an iOS lane: the app bundle up installed goes on each borrowed simulator and not on the lane's own, and every shard runs its flows",
  LIMIT,
  async t => {
    const w = world(t);
    fs.writeFileSync(path.join(w.project, 'site.mjs'), SITE_SERVER);
    w.write({ ...NO_SERVICES_APP_NEVER_RUNNING, ...WEB_ONLY, driver: {} });
    const sim = new LinkedSim(backendOf(w));
    const deps = (over: Partial<EnvDeps> = {}) => w.deps({ sim, ...over });
    for (const platform of ['ios', 'web'] as const) {
      const brought = await up(deps(), { ...OPTIONS, platform });
      assert.equal(brought.platform, platform, w.lines.join('\n'));
    }
    const own = lanes(w)[0]?.device?.id ?? '';
    assert.notEqual(own, '', w.lines.join('\n'));
    writePageScripts(w.project);
    writeFlows(w.project, ['a.yaml', 'b.yaml', 'c.yml']);
    const bin = path.join(w.root, 'fake-bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'xcrun'), FAKE_XCRUN, { mode: 0o755 });
    const maestro = path.join(w.root, 'fake-maestro');
    fs.writeFileSync(maestro, FAKE_MAESTRO, { mode: 0o755 });
    const state = path.join(w.root, 'tools');
    const base = deps();
    const env = {
      ...base.env,
      PATH: `${bin}${path.delimiter}${base.env.PATH ?? ''}`,
      AGENTLANE_MAESTRO: maestro,
      [STATE_ENV]: state,
      [BUILD_ENV]: BUNDLE,
      [READY_ENV]: own,
    };
    w.lines.length = 0;
    const ran = await exec(deps({ env }), [
      '--devices',
      '3',
      '--',
      'sh',
      '-c',
      'printf %s "$AGENTLANE_PLATFORM" > platform.out; printf %s "$AGENTLANE_DEVICES" > devices.out; exec ./scripts/ui-tests.sh',
    ]);
    assert.equal(ran.code, 0, w.lines.join('\n'));
    assert.equal(w.read('platform.out'), 'web');
    const [first = '', second = '', third = '', ...more] = deviceIds(w);
    assert.equal(first, own);
    assert.deepEqual(more, []);
    assert.deepEqual(toolsRecord(state), {
      installed: { [second]: BUNDLE, [third]: BUNDLE },
      ran: { [first]: ['.maestro/a.yaml'], [second]: ['.maestro/b.yaml'], [third]: ['.maestro/c.yml'] },
    });
    allBack(w, [second, third]);
  },
);
