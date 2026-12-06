import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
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
 * The linked fake simulator, on which a command ends an XCTest session by writing the simulator's UDID to a line of
 * `sessions-ended` in the project, as a test run under exec does on the simulator it tests on.
 */
class TestingSim extends LinkedSim {
  marker = '';

  override readLocationSimulation(udid: string, since: Date): Promise<LocationSimulationEvent[]> {
    if (fs.existsSync(this.marker)) {
      for (const ended of fs
        .readFileSync(this.marker, 'utf8')
        .split(/[\s,]+/)
        .filter(Boolean)) {
        if (this.devices.get(ended)?.info.state === 'Booted') this.endTestSession(ended);
      }
      fs.rmSync(this.marker);
    }
    return super.readLocationSimulation(udid, since);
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
  const { w, sim, deps, udid } = await laneUp(t);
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
  assert.deepEqual(setsAfter(sim, udid, from), []);
  assert.deepEqual(located(sim, udid), LONDON);
  assert.deepEqual(restoredLine(w), []);
});

test('a location the command sets or clears itself stays as the command left it', LIMIT, async t => {
  const { w, sim, deps, udid } = await laneUp(t);
  const from = sim.calls.length;
  const running = exec(deps(), ['--', 'sh', '-c', `: > started; ${untilGate('go')}`]);
  await until(() => fs.existsSync(path.join(w.project, 'started')), 30_000);
  sim.endTestSession(udid);
  await sim.setLocation(udid, LONDON);
  fs.writeFileSync(path.join(w.project, 'go'), '');
  assert.equal(await running, 0, w.lines.join('\n'));
  assert.deepEqual(setsAfter(sim, udid, from), [`setLocation ${udid} ${JSON.stringify(LONDON)}`], 'only the command set it');
  assert.deepEqual(located(sim, udid), LONDON);

  await sim.sleep(1000);
  const cleared = exec(deps(), ['--', 'sh', '-c', `: > started-again; ${untilGate('go-again')}`]);
  await until(() => fs.existsSync(path.join(w.project, 'started-again')), 30_000);
  sim.clearLocation(udid);
  fs.writeFileSync(path.join(w.project, 'go-again'), '');
  assert.equal(await cleared, 0, w.lines.join('\n'));
  assert.equal(located(sim, udid), undefined, 'the cleared location stays cleared');
  assert.deepEqual(restoredLine(w), []);
});

test(
  'a test run that ended before the command started is not the command’s, and exec leaves the location to up',
  LIMIT,
  async t => {
    const { w, sim, deps, udid } = await laneUp(t);
    sim.endTestSession(udid);
    await sim.sleep(1000);
    const from = sim.calls.length;
    assert.equal(await exec(deps(), ['--', 'true']), 0, w.lines.join('\n'));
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
  const { w, sim, deps, udid } = await laneUp(t);
  const from = sim.calls.length;
  const running = exec(deps(), ['--', 'sh', '-c', `: > started; ${untilGate('go')}`]);
  await until(() => fs.existsSync(path.join(w.project, 'started')), 30_000);
  sim.endTestSession(udid);
  await sim.shutdown(udid);
  fs.writeFileSync(path.join(w.project, 'go'), '');
  assert.equal(await running, 0, w.lines.join('\n'));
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
    const { w, sim, deps, lane, udid } = await laneUp(t);
    const from = sim.calls.length;
    const running = exec(deps(), ['--', 'sh', '-c', `: > started; ${untilGate('go')}`]);
    await until(() => fs.existsSync(path.join(w.project, 'started')), 30_000);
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
    assert.deepEqual(readRegistryStatus({ dir: w.state, processes: systemProcesses }).lanes, [], `lane ${lane.id}`);
    if ((await sim.device(udid))?.state !== 'Booted') await sim.boot(udid);
    sim.endTestSession(udid);
    fs.writeFileSync(path.join(w.project, 'go'), '');
    assert.equal(await running, 0, w.lines.join('\n'));
    assert.deepEqual(
      sim.calls.slice(from).filter(c => /^(readLocationSimulation|setLocation) /.test(c)),
      [],
    );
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
