import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import type { Clock } from '../../src/clock.ts';
import { checkHygiene, DEFAULT_FIXTURE_LOCATION } from '../../src/devices/hygiene.ts';
import type { Coordinate, LocationSimulationEvent } from '../../src/devices/tools.ts';
import { runDriverCommand } from '../../src/driver-cli.ts';
import { systemProcesses } from '../../src/processes.ts';
import { tcpProbe } from '../../src/registry/ports.ts';
import { runRegistryCommand } from '../../src/registry-cli.ts';
import { readRegistryStatus } from '../../src/registry/registry.ts';
import type { Lane } from '../../src/registry/types.ts';
import { realServiceSystem } from '../../src/services/system.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import type { EnvDeps } from '../../src/up/deps.ts';
import { up } from '../../src/up/up.ts';
import { FakeDevices, untilGate } from '../support/fakes.ts';
import { LinkedSim } from '../support/linked-sim.ts';
import { CONFIG, OPTIONS, until, world, type World } from '../support/up-world.ts';

const LIMIT = { timeout: 60_000 };
const SESSIONS_ENDED = 'sessions-ended';
/** How long each command that runs a test takes on the fake simulator's clock. */
const TEST_RUN_MS = 30_000;
const WINDOW_MS = 60_000;
const READ_TIMEOUT_MS = 10_000;
const PARIS: Coordinate = { latitude: 48.8566, longitude: 2.3522 };
const LONDON: Coordinate = { latitude: 51.5072, longitude: -0.1276 };

const APP = {
  ...CONFIG,
  app: { ...CONFIG.app, launch: 'hook' },
  services: {},
  hooks: { build: CONFIG.hooks.build, launch: 'echo launched >> launch.log' },
  preconditions: [],
};

/**
 * The linked fake simulator, on which a command runs a test by writing the simulator's UDID to a line of
 * `sessions-ended` in the project: once the command has ended, the test run has taken TEST_RUN_MS and ended its XCTest
 * session on that simulator.
 */
class TestingSim extends LinkedSim {
  marker = '';
  /** Called as each read of the log for the simulated location starts. */
  reading: (() => Promise<void>) | null = null;

  override now(): Date {
    if (this.marker && fs.existsSync(this.marker)) {
      const ended = fs
        .readFileSync(this.marker, 'utf8')
        .split(/[\s,]+/)
        .filter(Boolean);
      fs.rmSync(this.marker);
      void this.sleep(TEST_RUN_MS);
      for (const udid of ended) if (this.devices.get(udid)?.info.state === 'Booted') this.endTestSession(udid);
    }
    return super.now();
  }

  override async readLocationSimulation(udid: string, since: Date, timeoutMs: number): Promise<LocationSimulationEvent[]> {
    await this.reading?.();
    return super.readLocationSimulation(udid, since, timeoutMs);
  }
}

interface Setup {
  w: World;
  sim: TestingSim;
  deps: (over?: Partial<EnvDeps>) => EnvDeps;
  lane: Lane;
  udid: string;
}

async function laneUp(t: TestContext, config: unknown = APP): Promise<Setup> {
  const w = world(t);
  w.write(config);
  const ios = w.deps().devices.ios;
  assert.ok(ios instanceof FakeDevices);
  const sim = new TestingSim(ios);
  sim.marker = path.join(w.project, SESSIONS_ENDED);
  const deps = (over: Partial<EnvDeps> = {}) => w.deps({ sim, ...over });
  const result = await up(deps(), OPTIONS);
  const udid = result.lane.device?.id;
  assert.ok(udid && result.lane.device?.platform === 'ios', w.lines.join('\n'));
  await sim.sleep(1000);
  w.lines.length = 0;
  return { w, sim, deps, lane: result.lane, udid };
}

async function exec(deps: EnvDeps, args: string[]): Promise<number> {
  return runUpCommand('exec', args, deps, () => undefined);
}

/** A command that ends an XCTest session on the lane's simulator, then exits with `code`. */
function testRun(code = 0): string[] {
  return ['sh', '-c', `printf '%s\\n' "$AGENTLANE_DEVICE" >> ${SESSIONS_ENDED}; exit ${String(code)}`];
}

/**
 * Runs a command under exec that waits on a gate; while it waits, `during` runs, after the fake simulator's clock has
 * moved on by `ranMs`.
 */
async function whileRunning(
  setup: Setup,
  during: () => void | Promise<void>,
  { ranMs = TEST_RUN_MS, over = {} }: { ranMs?: number; over?: Partial<EnvDeps> } = {},
): Promise<number> {
  const { w, sim, deps } = setup;
  const tag = String(Math.random()).slice(2);
  const running = exec(deps(over), ['--', 'sh', '-c', `: > started-${tag}; ${untilGate(`go-${tag}`)}; : > ended-${tag}`]);
  await until(() => fs.existsSync(path.join(w.project, `started-${tag}`)), 30_000);
  await sim.sleep(ranMs);
  await during();
  fs.writeFileSync(path.join(w.project, `go-${tag}`), '');
  return running;
}

async function release(w: World, sim: TestingSim): Promise<void> {
  const out: string[] = [];
  const released = await runRegistryCommand('release', [], {
    env: w.deps().env,
    cwd: w.project,
    stdout: text => out.push(text),
    stderr: text => out.push(text),
    processes: systemProcesses,
    ports: tcpProbe,
    devices: w.deps().devices,
    system: realServiceSystem,
    sim,
  });
  assert.equal(released, 0, out.join(''));
  assert.deepEqual(readRegistryStatus({ dir: w.state, processes: systemProcesses }).lanes, []);
}

function locationCalls(sim: TestingSim, from: number): string[] {
  return sim.calls.slice(from).filter(c => /^(device|readLocationSimulation|setLocation) /.test(c));
}

function setsAfter(sim: TestingSim, udid: string, from: number): string[] {
  return sim.calls.slice(from).filter(c => c.startsWith(`setLocation ${udid} `));
}

function located(sim: TestingSim, udid: string): Coordinate | undefined {
  return sim.get(udid).location?.coordinate;
}

function restoredLine(w: World): string[] {
  return w.lines.filter(l => l.includes('simulated location'));
}

test(
  "after a command that ended an XCTest session on the lane's simulator, exec sets the hygiene location again, says so, and returns the command's exit code",
  LIMIT,
  async t => {
    const { w, sim, deps, udid } = await laneUp(t, { ...APP, hygiene: { location: PARIS } });
    assert.deepEqual(located(sim, udid), PARIS);
    const from = sim.calls.length;
    assert.equal(await exec(deps(), ['--', ...testRun(3)]), 3, w.lines.join('\n'));
    assert.deepEqual(setsAfter(sim, udid, from), [`setLocation ${udid} ${JSON.stringify(PARIS)}`]);
    assert.deepEqual(located(sim, udid), PARIS);
    assert.deepEqual(restoredLine(w), [
      `agentlane exec: set the simulated location on ${udid} back to 48.8566,2.3522, which an XCTest session that ended while the command ran had stopped`,
    ]);
    const hygiene = await checkHygiene(sim, udid, { location: PARIS });
    const location = hygiene.steps.find(s => s.step === 'location');
    assert.deepEqual([location?.ok, location?.got, location?.unconfirmed], [true, '48.8566,2.3522', undefined]);
  },
);

test('with no hygiene.location, exec sets the default fixture location again after a test run', LIMIT, async t => {
  const { w, sim, deps, udid } = await laneUp(t);
  const from = sim.calls.length;
  assert.equal(await exec(deps(), ['--', ...testRun()]), 0, w.lines.join('\n'));
  assert.deepEqual(setsAfter(sim, udid, from), [`setLocation ${udid} ${JSON.stringify(DEFAULT_FIXTURE_LOCATION)}`]);
  assert.deepEqual(located(sim, udid), DEFAULT_FIXTURE_LOCATION);
  assert.equal(restoredLine(w).length, 1, w.lines.join('\n'));
});

test('a location set with device location before exec stays after a command that ended no XCTest session', LIMIT, async t => {
  const setup = await laneUp(t);
  const { w, sim, deps, udid } = setup;
  const out: string[] = [];
  const said = await runDriverCommand('device', ['location', '51.5072,-0.1276'], {
    env: w.deps().env,
    cwd: w.project,
    stdout: text => out.push(text),
    stderr: text => out.push(text),
    stdin: new PassThrough(),
    output: new PassThrough(),
    processes: systemProcesses,
    sim,
  });
  assert.equal(said, 0, out.join(''));
  const from = sim.calls.length;
  assert.equal(await exec(deps(), ['--', 'true']), 0, w.lines.join('\n'));
  assert.equal(await whileRunning(setup, () => undefined), 0, w.lines.join('\n'));
  assert.ok(
    sim.calls.slice(from).some(c => c.startsWith('readLocationSimulation ')),
    'the long command was read for',
  );
  assert.deepEqual(setsAfter(sim, udid, from), []);
  assert.deepEqual(located(sim, udid), LONDON);
  assert.deepEqual(restoredLine(w), []);
});

test('a location the command sets or clears after its last test run stays as the command left it', LIMIT, async t => {
  const setup = await laneUp(t);
  const { w, sim, udid } = setup;
  const from = sim.calls.length;
  const set = await whileRunning(setup, async () => {
    sim.endTestSession(udid);
    await sim.setLocation(udid, LONDON);
  });
  assert.equal(set, 0, w.lines.join('\n'));
  assert.deepEqual(setsAfter(sim, udid, from), [`setLocation ${udid} ${JSON.stringify(LONDON)}`], 'only the command set it');
  assert.deepEqual(located(sim, udid), LONDON);

  await sim.sleep(1000);
  const cleared = await whileRunning(setup, async () => {
    sim.endTestSession(udid);
    await sim.sleep(5000);
    sim.clearLocation(udid);
  });
  assert.equal(cleared, 0, w.lines.join('\n'));
  assert.equal(located(sim, udid), undefined, 'the cleared location stays cleared');
  assert.deepEqual(restoredLine(w), []);
});

test(
  'a location the command clears within a second of its test run’s end is taken for the run’s stop, and set again',
  LIMIT,
  async t => {
    const setup = await laneUp(t);
    const { w, sim, udid } = setup;
    const ran = await whileRunning(setup, async () => {
      sim.endTestSession(udid);
      await sim.sleep(1000);
      sim.clearLocation(udid);
    });
    assert.equal(ran, 0, w.lines.join('\n'));
    assert.deepEqual(located(sim, udid), DEFAULT_FIXTURE_LOCATION);
    assert.equal(restoredLine(w).length, 1, w.lines.join('\n'));
  },
);

test(
  'a test run that ended before the command started is not the command’s, and exec leaves the location to up',
  LIMIT,
  async t => {
    const setup = await laneUp(t);
    const { w, sim, udid } = setup;
    sim.endTestSession(udid);
    await sim.sleep(1000);
    const from = sim.calls.length;
    assert.equal(await whileRunning(setup, () => undefined), 0, w.lines.join('\n'));
    assert.ok(
      sim.calls.slice(from).some(c => c.startsWith('readLocationSimulation ')),
      'the long command was read for',
    );
    assert.deepEqual(setsAfter(sim, udid, from), []);
    assert.deepEqual(restoredLine(w), []);
  },
);

test(
  "when the log can't be read, or the location can't be set, exec says so with the fix and returns the command's exit code",
  LIMIT,
  async t => {
    const { w, sim, deps, udid } = await laneUp(t);
    sim.failing.set('readLocationSimulation', new Error('log: Cannot open the system log store'));
    assert.equal(await exec(deps(), ['--', ...testRun(4)]), 4, w.lines.join('\n'));
    assert.deepEqual(restoredLine(w), [
      `agentlane exec: could not read whether the command stopped the simulated location on ${udid} (log: Cannot open the system log store); if node_modules/.bin/agentlane doctor's hygiene line warns, node_modules/.bin/agentlane up sets it again`,
    ]);
    sim.failing.delete('readLocationSimulation');
    fs.rmSync(sim.marker, { force: true });

    w.lines.length = 0;
    await sim.sleep(1000);
    sim.failing.set('setLocation', new Error('simctl location: Unable to set location'));
    assert.equal(await exec(deps(), ['--', ...testRun(5)]), 5, w.lines.join('\n'));
    assert.deepEqual(restoredLine(w), [
      `agentlane exec: could not set the simulated location on ${udid} back after an XCTest session that ended while the command ran stopped it (capture hygiene did not take on ${udid}: location reads back unread, not 37.3349,-122.009 (simctl location: Unable to set location)); node_modules/.bin/agentlane up sets it again`,
    ]);
  },
);

test('exec leaves the location alone when its simulator was shut down while the command ran', LIMIT, async t => {
  const setup = await laneUp(t);
  const { w, sim, udid } = setup;
  const from = sim.calls.length;
  const ran = await whileRunning(setup, async () => {
    sim.endTestSession(udid);
    await sim.shutdown(udid);
  });
  assert.equal(ran, 0, w.lines.join('\n'));
  assert.deepEqual(
    sim.calls.slice(from).filter(c => /^(readLocationSimulation|setLocation) /.test(c)),
    [],
  );
  assert.deepEqual(restoredLine(w), []);
});

test(
  'exec leaves the location alone on a simulator whose lane was released while the command ran, since it can be another lane’s next',
  LIMIT,
  async t => {
    const setup = await laneUp(t);
    const { w, sim, udid } = setup;
    const from = sim.calls.length;
    const ran = await whileRunning(setup, async () => {
      await release(w, sim);
      if ((await sim.device(udid))?.state !== 'Booted') await sim.boot(udid);
      sim.endTestSession(udid);
    });
    assert.equal(ran, 0, w.lines.join('\n'));
    assert.deepEqual(setsAfter(sim, udid, from), []);
    assert.deepEqual(restoredLine(w), []);
  },
);

test(
  'exec leaves the location alone when the lane is released while exec reads the simulator log after the command',
  LIMIT,
  async t => {
    const setup = await laneUp(t);
    const { w, sim, deps, udid } = setup;
    sim.reading = async () => {
      sim.reading = null;
      await release(w, sim);
      if ((await sim.device(udid))?.state !== 'Booted') await sim.boot(udid);
    };
    const from = sim.calls.length;
    assert.equal(await exec(deps(), ['--', ...testRun()]), 0, w.lines.join('\n'));
    assert.equal(sim.reading, null, 'the log was read');
    assert.deepEqual(setsAfter(sim, udid, from), []);
    assert.deepEqual(restoredLine(w), []);
  },
);

test(
  'under exec --devices, exec sets the location again on the lane’s own simulator only, not on the borrowed ones it gives back',
  LIMIT,
  async t => {
    const { w, sim, deps, udid } = await laneUp(t);
    const file = path.join(w.state, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ ...(JSON.parse(fs.readFileSync(file, 'utf8')) as object), poolSize: 3 }));
    const from = sim.calls.length;
    const shards = ['sh', '-c', `printf '%s\\n' "$AGENTLANE_DEVICES" > devices.out; cat devices.out >> ${SESSIONS_ENDED}`];
    assert.equal(await exec(deps(), ['--devices', '2', '--', ...shards]), 0, w.lines.join('\n'));
    const [own, lent] = w.read('devices.out').trim().split(',');
    assert.equal(own, udid);
    assert.ok(lent && lent !== udid, w.read('devices.out'));
    const after = sim.calls.slice(from);
    const read = after.findIndex(c => c.startsWith(`readLocationSimulation ${udid} `));
    assert.ok(read >= 0, after.join('\n'));
    assert.equal(located(sim, lent), undefined, 'the command stopped the borrowed simulator’s location too');
    assert.deepEqual(
      after.slice(read).filter(c => /^(readLocationSimulation|setLocation) /.test(c) && c.split(' ')[1] === lent),
      [],
      'nothing read or set on the borrowed simulator after the command',
    );
    assert.equal(setsAfter(sim, udid, from).length, 1, after.join('\n'));
    assert.deepEqual(restoredLine(w), [
      `agentlane exec: set the simulated location on ${udid} back to 37.3349,-122.009, which an XCTest session that ended while the command ran had stopped`,
    ]);
  },
);

/** A clock that keeps each stack it is read from once `file` exists. */
function clockReadsAfter(file: string): { clock: Clock; reads: string[] } {
  const reads: string[] = [];
  const clock: Clock = {
    now: () => {
      if (fs.existsSync(file)) reads.push(new Error().stack ?? '');
      return Date.now();
    },
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  };
  return { clock, reads };
}

test(
  'a command too short to have run a test costs exec nothing after it, even one that ended an XCTest session',
  LIMIT,
  async t => {
    const setup = await laneUp(t);
    const { w, sim, deps, udid } = setup;
    const ended = path.join(w.project, 'ended');
    const { clock, reads } = clockReadsAfter(ended);
    const from = sim.calls.length;
    assert.equal(await exec(deps({ clock }), ['--', 'sh', '-c', `: > ${ended}`]), 0, w.lines.join('\n'));
    assert.deepEqual(locationCalls(sim, from), []);
    const running = exec(deps({ clock }), ['--', 'sh', '-c', `: > started; ${untilGate('go')}`]);
    await until(() => fs.existsSync(path.join(w.project, 'started')), 30_000);
    sim.endTestSession(udid);
    fs.writeFileSync(path.join(w.project, 'go'), '');
    assert.equal(await running, 0, w.lines.join('\n'));
    assert.deepEqual(locationCalls(sim, from), [], 'no simulator listed, log read or location set');
    assert.deepEqual(
      reads.filter(stack => stack.includes('laneNow')),
      [],
      'no registry opened to check the lane still holds the simulator',
    );
    assert.deepEqual(restoredLine(w), []);

    fs.rmSync(ended);
    await sim.sleep(1000);
    const untested = await whileRunning(
      setup,
      () => {
        fs.writeFileSync(ended, '');
      },
      { over: { clock } },
    );
    assert.equal(untested, 0, w.lines.join('\n'));
    assert.ok(
      sim.calls.slice(from).some(c => c.startsWith('readLocationSimulation ')),
      'the long command was read for',
    );
    assert.deepEqual(
      reads.filter(stack => stack.includes('laneNow')),
      [],
      'a long command that stopped no location opens no registry for it',
    );

    fs.rmSync(ended);
    const ran = await whileRunning(
      setup,
      () => {
        sim.endTestSession(udid);
        fs.writeFileSync(ended, '');
      },
      { over: { clock } },
    );
    assert.equal(ran, 0, w.lines.join('\n'));
    assert.ok(
      reads.some(stack => stack.includes('laneNow')),
      'a long command that ended a session has the registry checked',
    );
    assert.equal(setsAfter(sim, udid, from).length, 1);
  },
);

test(
  "exec reads the simulator log for the command's last minute only, so a test run that ended earlier in a long command is left to up",
  LIMIT,
  async t => {
    const setup = await laneUp(t);
    const { w, sim, udid } = setup;
    const from = sim.calls.length;
    const early = await whileRunning(
      setup,
      async () => {
        sim.endTestSession(udid);
        await sim.sleep(WINDOW_MS + 1000);
      },
      { ranMs: 20 * 60_000 },
    );
    assert.equal(early, 0, w.lines.join('\n'));
    const end = sim.now().getTime();
    assert.deepEqual(
      sim.calls.slice(from).filter(c => c.startsWith('readLocationSimulation ')),
      [`readLocationSimulation ${udid} ${new Date(end - WINDOW_MS).toISOString()} ${String(READ_TIMEOUT_MS)}`],
    );
    assert.deepEqual(setsAfter(sim, udid, from), []);
    assert.equal(located(sim, udid), undefined);

    const late = await whileRunning(
      setup,
      async () => {
        sim.endTestSession(udid);
        await sim.sleep(WINDOW_MS - 1000);
      },
      { ranMs: 20 * 60_000 },
    );
    assert.equal(late, 0, w.lines.join('\n'));
    assert.deepEqual(located(sim, udid), DEFAULT_FIXTURE_LOCATION);
    assert.equal(restoredLine(w).length, 1, w.lines.join('\n'));
  },
);

test(
  "when the simulator log takes longer than its timeout to read, exec says so with the fix and returns the command's exit code",
  LIMIT,
  async t => {
    const { w, sim, deps, udid } = await laneUp(t);
    sim.simulationReadMs = READ_TIMEOUT_MS + 1;
    const from = sim.calls.length;
    assert.equal(await exec(deps(), ['--', ...testRun(6)]), 6, w.lines.join('\n'));
    assert.deepEqual(setsAfter(sim, udid, from), []);
    assert.deepEqual(restoredLine(w), [
      `agentlane exec: could not read whether the command stopped the simulated location on ${udid} (log show did not finish within 10 s); if node_modules/.bin/agentlane doctor's hygiene line warns, node_modules/.bin/agentlane up sets it again`,
    ]);
  },
);

test('once its caller is gone, exec sets the location again after a test run without a word', LIMIT, async t => {
  const { w, sim, deps, udid } = await laneUp(t);
  const from = sim.calls.length;
  let gone = false;
  const running = exec(deps({ parentPid: () => (gone ? 1 : process.ppid), callerPollMs: 20 }), [
    '--',
    'sh',
    '-c',
    ': > started; exec sleep 30',
  ]);
  await until(() => fs.existsSync(path.join(w.project, 'started')), 30_000);
  await sim.sleep(TEST_RUN_MS);
  sim.endTestSession(udid);
  gone = true;
  assert.equal(await running, 129, w.lines.join('\n'));
  assert.equal(setsAfter(sim, udid, from).length, 1);
  assert.deepEqual(located(sim, udid), DEFAULT_FIXTURE_LOCATION);
  assert.deepEqual(restoredLine(w), []);
});

/** A clock that fails each read made while exec checks the registry for the lane, as a registry that can't be read does. */
function registryUnreadable(): { clock: Clock; failed: () => number } {
  let failed = 0;
  const clock: Clock = {
    now: () => {
      if (new Error().stack?.includes('laneNow')) {
        failed += 1;
        throw new Error('database disk image is malformed');
      }
      return Date.now();
    },
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  };
  return { clock, failed: () => failed };
}

test(
  "when whether the lane still holds its simulator can't be read after a test run, exec leaves the location, and says so",
  LIMIT,
  async t => {
    const { w, sim, deps, lane, udid } = await laneUp(t);
    const { clock, failed } = registryUnreadable();
    const from = sim.calls.length;
    assert.equal(await exec(deps({ clock }), ['--', ...testRun(2)]), 2, w.lines.join('\n'));
    assert.ok(failed() > 0, 'the registry was read');
    assert.deepEqual(setsAfter(sim, udid, from), []);
    assert.deepEqual(restoredLine(w), [
      `agentlane exec: left the simulated location on ${udid} as the command left it, because whether lane ${lane.id} still holds it can't be read (database disk image is malformed)`,
    ]);
  },
);

for (const { what, spoil, registry, reached } of [
  {
    what: "can't read the simulator log",
    spoil: (setup: Setup) => {
      setup.sim.failing.set('readLocationSimulation', new Error('log: Cannot open the system log store'));
    },
    registry: false,
    reached: (setup: Setup, from: number) => setup.sim.calls.slice(from).some(c => c.startsWith('readLocationSimulation ')),
  },
  {
    what: "can't read whether the lane still holds the simulator",
    spoil: () => undefined,
    registry: true,
    reached: (_setup: Setup, _from: number, failed: number) => failed > 0,
  },
  {
    what: "can't set the location",
    spoil: (setup: Setup) => {
      setup.sim.failing.set('setLocation', new Error('simctl location: Unable to set location'));
    },
    registry: false,
    reached: (setup: Setup, from: number) => setsAfter(setup.sim, setup.udid, from).length > 0,
  },
]) {
  test(`once its caller is gone, exec says nothing when it ${what} after a test run`, LIMIT, async t => {
    const setup = await laneUp(t);
    const { w, sim, deps, udid } = setup;
    spoil(setup);
    const unreadable = registry ? registryUnreadable() : null;
    const from = sim.calls.length;
    let gone = false;
    const running = exec(
      deps({ parentPid: () => (gone ? 1 : process.ppid), callerPollMs: 20, ...(unreadable ? { clock: unreadable.clock } : {}) }),
      ['--', 'sh', '-c', ': > started; exec sleep 30'],
    );
    await until(() => fs.existsSync(path.join(w.project, 'started')), 30_000);
    await sim.sleep(TEST_RUN_MS);
    sim.endTestSession(udid);
    gone = true;
    assert.equal(await running, 129, w.lines.join('\n'));
    assert.ok(reached(setup, from, unreadable?.failed() ?? 0), `exec got no further than before the step that ${what}`);
    assert.deepEqual(restoredLine(w), []);
  });
}

test('when exec is hung up under --devices, it sets the location again after a test run without a word', LIMIT, async t => {
  const { w, sim, deps, udid } = await laneUp(t);
  const file = path.join(w.state, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ ...(JSON.parse(fs.readFileSync(file, 'utf8')) as object), poolSize: 3 }));
  const from = sim.calls.length;
  const running = exec(deps(), ['--devices', '2', '--', 'sh', '-c', ': > started; exec sleep 30']);
  await until(() => fs.existsSync(path.join(w.project, 'started')), 30_000);
  await sim.sleep(TEST_RUN_MS);
  sim.endTestSession(udid);
  process.emit('SIGHUP', 'SIGHUP');
  assert.equal(await running, 129, w.lines.join('\n'));
  assert.equal(setsAfter(sim, udid, from).length, 1);
  assert.deepEqual(located(sim, udid), DEFAULT_FIXTURE_LOCATION);
  assert.deepEqual(restoredLine(w), []);
});

test("exec leaves the location alone on a lane whose up record doesn't name iOS", LIMIT, async t => {
  const setup = await laneUp(t);
  const { w, sim, lane, udid } = setup;
  const record = path.join(w.state, 'lanes', lane.id, 'up.json');
  const up = JSON.parse(fs.readFileSync(record, 'utf8')) as Record<string, unknown>;
  fs.writeFileSync(record, JSON.stringify({ ...up, platform: null, platforms: [] }));
  const from = sim.calls.length;
  const ran = await whileRunning(setup, () => {
    sim.endTestSession(udid);
  });
  assert.equal(ran, 0, w.lines.join('\n'));
  assert.equal(located(sim, udid), undefined, 'the test run stopped the location');
  assert.deepEqual(locationCalls(sim, from), []);
  assert.deepEqual(restoredLine(w), []);
});
