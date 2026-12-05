import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { SharedServiceConfig } from '../src/project/config.ts';
import { MINUTE_MS } from '../src/registry/config.ts';
import { formatTime } from '../src/registry/format.ts';
import { SHARED_IDLE_MS } from '../src/registry/shared.ts';
import type { Lane } from '../src/registry/types.ts';
import { renderStatus } from '../src/registry-cli.ts';
import { realServiceSystem } from '../src/services/system.ts';
import type { SharedRunDeps } from '../src/up/shared.ts';
import { SHARED_WAIT_POLL_MS, startSharedForLane, startSharedForTeardown } from '../src/up/shared.ts';
import { runSweep, sweepDue, type SweepDeps } from '../src/up/sweep.ts';
import { tempDir, untilGate } from './support/fakes.ts';
import type { World } from './support/world.ts';
import { parkNow, sawOwners, world } from './support/world.ts';

/** One server for the machine: its commands append what ran to a log file, and it runs while its `up` file exists. */
function server(label = 'server') {
  const dir = tempDir(label);
  const log = path.join(dir, 'log');
  const up = path.join(dir, 'up');
  return {
    dir,
    log,
    up,
    /** The config each checkout declares: the same commands, run from that checkout's folder. */
    spec: (cwd: string, over: Partial<SharedServiceConfig> = {}): SharedServiceConfig => ({
      name: 'db',
      start: `echo start >> '${log}' && touch '${up}'`,
      stop: `echo stop >> '${log}' && rm -f '${up}'`,
      ready: `test -f '${up}'`,
      cwd,
      timeoutMs: 5000,
      ...over,
    }),
    lines: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []),
  };
}

function deps(w: World, env: NodeJS.ProcessEnv = {}): SharedRunDeps {
  return { env: { PATH: process.env.PATH, ...env }, clock: w.clock };
}

function sweepDeps(w: World, said: string[] = []): SweepDeps {
  return {
    dir: w.dir,
    env: { PATH: process.env.PATH, HOME: tempDir('shared-home') },
    processes: w.procs,
    system: realServiceSystem,
    clock: w.clock,
    devices: { ios: w.devices, android: w.emulators },
    ports: w.probe,
    config: w.config,
    self: w.procs.spawn(),
    log: line => said.push(line),
  };
}

function refOf(lane: Lane) {
  return { id: lane.id, token: lane.token };
}

async function lane(w: World, name: string, repository: string): Promise<Lane> {
  const request = w.request(w.procs.owner(), w.folder(name), { device: null, services: [], projectRoot: repository });
  return (await w.registry().claim(request)).lane;
}

function recordOf(w: World, repository: string) {
  const found = w
    .registry()
    .sharedServices()
    .find(s => s.repository === repository);
  assert.ok(found, `no shared service is recorded for ${repository}`);
  return found;
}

function states(w: World): string[] {
  return w
    .registry()
    .sharedServices()
    .map(s => `${s.repository === w.folder('a-repo') ? 'a' : 'b'} ${s.state}`)
    .sort();
}

async function sweep(w: World, said: string[] = []): Promise<string[]> {
  sawOwners(w.registry());
  const report = await runSweep(sweepDeps(w, said));
  return report.shared.map(s => `${s.repository === w.folder('a-repo') ? 'a' : 'b'} ${s.outcome}`);
}

function due(w: World): boolean {
  sawOwners(w.registry());
  return sweepDue({ dir: w.dir, clock: w.clock, processes: w.procs });
}

function statusText(w: World): string {
  return renderStatus(w.registry().status());
}

/** Advances the fake clock until `promise` settles, for a start that waits on another process's start or stop. */
async function settle<T>(w: World, promise: Promise<T>): Promise<T> {
  const state = { done: false };
  const tracked = promise.finally(() => {
    state.done = true;
  });
  tracked.catch(() => undefined);
  const deadline = Date.now() + 20_000;
  while (!state.done) {
    if (Date.now() > deadline) throw new Error('the start never finished');
    await new Promise(resolve => setTimeout(resolve, 5));
    if (w.clock.sleeping > 0) await w.clock.advance(SHARED_WAIT_POLL_MS);
  }
  return tracked;
}

async function until(check: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('a second checkout whose lanes are done leaves the server running while a lane of the first needs it, and the sweep says which lane and checkout', async () => {
  const w = world();
  const s = server();
  try {
    const [repoA, repoB] = [w.folder('a-repo'), w.folder('b-repo')];
    const a = await lane(w, 'a', repoA);
    const b = await lane(w, 'b', repoB);
    await startSharedForLane(deps(w), w.registry(), refOf(a), [s.spec(repoA)]);
    assert.deepEqual(
      (await startSharedForLane(deps(w), w.registry(), refOf(b), [s.spec(repoB)])).map(r => r.outcome),
      ['kept'],
      'the clone joins the server it finds running, and runs no start',
    );
    assert.deepEqual(states(w), ['a running', 'b running']);

    assert.ok(parkNow(w.registry(), refOf(b)));
    await w.clock.advance(SHARED_IDLE_MS * 2);
    assert.equal(due(w), false, 'passing commands start no sweeper for a server a lane still needs');
    const said: string[] = [];
    assert.deepEqual(await sweep(w, said), []);
    assert.deepEqual(s.lines(), ['start'], 'the stop did not run');
    assert.deepEqual(said, [
      `left shared service db of ${repoB} as it is: lane ${a.id} in ${repoA} needs it (the same server: same name and stop command)`,
    ]);

    const clone = recordOf(w, repoB);
    assert.deepEqual(
      [clone.state, clone.lanes, clone.sameServer, clone.unneededSince, clone.stopsAt],
      ['running', [], [{ repository: repoA, folderGone: false, lanes: [a.id], holding: [] }], null, null],
    );
    assert.deepEqual(recordOf(w, repoA).sameServer, [{ repository: repoB, folderGone: false, lanes: [], holding: [] }]);
    const text = statusText(w);
    assert.match(text, new RegExp(`shared service db: running, used by 1 lane \\(${a.id}\\) in ${repoA}\\n.*\\(${repoB}\\)`));
    assert.ok(text.includes(`same server  a-repo  (${repoA}), which records it with the same stop command`), text);
  } finally {
    w.close();
  }
});

test('the server stops once, 5 minutes after the last lane in either checkout is done with it, and then either starts it again', async () => {
  const w = world();
  const s = server();
  try {
    const [repoA, repoB] = [w.folder('a-repo'), w.folder('b-repo')];
    const a = await lane(w, 'a', repoA);
    const b = await lane(w, 'b', repoB);
    await startSharedForLane(deps(w), w.registry(), refOf(a), [s.spec(repoA)]);
    await startSharedForLane(deps(w), w.registry(), refOf(b), [s.spec(repoB)]);

    assert.ok(parkNow(w.registry(), refOf(a)));
    const firstDone = w.clock.now();
    await w.clock.advance(3 * MINUTE_MS);
    assert.ok(parkNow(w.registry(), refOf(b)));
    const lastDone = w.clock.now();
    for (const repository of [repoA, repoB]) {
      const record = recordOf(w, repository);
      assert.deepEqual([record.unneededSince, record.stopsAt], [lastDone, lastDone + SHARED_IDLE_MS], repository);
    }
    assert.match(statusText(w), /shared service db: running, used by no lane; stops .* \(in 5m\)/);

    await w.clock.advance(firstDone + SHARED_IDLE_MS - w.clock.now());
    assert.equal(due(w), false);
    assert.deepEqual(await sweep(w), [], 'the first checkout was done 5 minutes ago, but the clone only 2');
    await w.clock.advance(lastDone + SHARED_IDLE_MS - 1 - w.clock.now());
    assert.deepEqual(await sweep(w), []);
    await w.clock.advance(1);
    assert.equal(due(w), true);
    const said: string[] = [];
    assert.deepEqual(await sweep(w, said), ['a stopped']);
    assert.deepEqual(s.lines(), ['start', 'stop'], 'one stop for the one server');
    assert.deepEqual(states(w), ['a stopped', 'b stopped'], 'neither record reads as running');
    assert.deepEqual(
      said,
      [`stopped shared service db of ${repoA} and ${repoB}: nothing has needed it since ${formatTime(lastDone)}`],
      'the clone, stopped with it, is not looked at again',
    );
    assert.equal(due(w), false);
    assert.deepEqual(await sweep(w), []);

    const c = await lane(w, 'c', repoB);
    assert.deepEqual(
      (await startSharedForLane(deps(w), w.registry(), refOf(c), [s.spec(repoB)])).map(r => r.outcome),
      ['started'],
    );
    assert.ok(fs.existsSync(s.up));
    assert.deepEqual(states(w), ['a running', 'b running']);
    const d = await lane(w, 'd', repoA);
    assert.deepEqual(
      (await startSharedForLane(deps(w), w.registry(), refOf(d), [s.spec(repoA)])).map(r => r.outcome),
      ['kept'],
    );
    assert.deepEqual(s.lines(), ['start', 'stop', 'start']);
  } finally {
    w.close();
  }
});

test('a teardown in the clone that needs the server holds off a stop the first checkout would begin', async () => {
  const w = world();
  const s = server();
  try {
    const [repoA, repoB] = [w.folder('a-repo'), w.folder('b-repo')];
    const a = await lane(w, 'a', repoA);
    const b = await lane(w, 'b', repoB);
    const maker = w.registry();
    maker.startResource(refOf(b), {
      name: 'appdb',
      cwd: b.worktree,
      teardown: 'true',
      timeoutMs: 1000,
      env: {},
      cleared: [],
      needs: ['db'],
    });
    maker.finishResource(b.id, 'appdb', {});
    await startSharedForLane(deps(w), w.registry(), refOf(a), [s.spec(repoA)]);
    await startSharedForLane(deps(w), w.registry(), refOf(b), [s.spec(repoB)]);
    w.registry().release(refOf(b), b.owner);
    w.registry().release(refOf(a), a.owner);
    await w.clock.advance(SHARED_IDLE_MS);

    const reaper = w.registry();
    const [teardown] = reaper.takeTeardowns();
    assert.ok(teardown);
    assert.deepEqual([teardown.repository, teardown.needs], [repoB, ['db']]);
    assert.deepEqual(
      (await startSharedForTeardown(deps(w), reaper, teardown)).map(r => r.outcome),
      ['kept'],
    );
    await w.clock.advance(SHARED_IDLE_MS * 2);
    assert.deepEqual(await sweep(w), [], 'the teardown in the clone holds the server');
    const left = w.registry().beginSharedStop({ repository: repoA, name: 'db' });
    assert.deepEqual(
      left.kind === 'left' ? left.reason : left.kind,
      `resource appdb of lane ${b.id} in ${repoB}, which needs it, is being created or torn down`,
    );
    assert.deepEqual(recordOf(w, repoA).sameServer, [
      { repository: repoB, folderGone: false, lanes: [], holding: [{ lane: b.id, resource: 'appdb' }] },
    ]);
    assert.match(statusText(w), new RegExp(`held by resource appdb of lane ${b.id} in ${repoB}; it stops 5m after they let go`));
    fs.rmSync(repoB, { recursive: true, force: true });
    assert.ok(
      statusText(w).includes(`same server  b-repo  (${repoB}), which records it with the same stop command`),
      'a clone whose folder is gone is still named while a resource of its lane holds the server',
    );

    reaper.finishTeardown(b.id, 'appdb');
    const doneAt = w.clock.now();
    assert.equal(recordOf(w, repoA).unneededSince, doneAt);
    await w.clock.advance(SHARED_IDLE_MS - 1);
    assert.deepEqual(await sweep(w), []);
    await w.clock.advance(1);
    assert.deepEqual(await sweep(w), ['a stopped']);
    assert.deepEqual(s.lines(), ['start', 'stop']);
  } finally {
    w.close();
  }
});

test("a lane in the clone that comes up while the sweep stops the first checkout's record waits for the stop, then starts the server", async () => {
  const w = world();
  const s = server();
  const gate = path.join(s.dir, 'gate');
  try {
    const [repoA, repoB] = [w.folder('a-repo'), w.folder('b-repo')];
    const spec = (cwd: string) =>
      s.spec(cwd, {
        start: `echo start-begin >> '${s.log}'; touch '${s.up}'; echo start-end >> '${s.log}'`,
        stop: `echo stop-begin >> '${s.log}'; ${untilGate(gate)}; rm -f '${s.up}'; echo stop-end >> '${s.log}'`,
      });
    const a = await lane(w, 'a', repoA);
    await startSharedForLane(deps(w), w.registry(), refOf(a), [spec(repoA)]);
    assert.ok(parkNow(w.registry(), refOf(a)));
    await w.clock.advance(SHARED_IDLE_MS);

    sawOwners(w.registry());
    const sweeping = runSweep(sweepDeps(w));
    await until(() => s.lines().includes('stop-begin'));
    const b = await lane(w, 'b', repoB);
    const starting = startSharedForLane(deps(w), w.registry(), refOf(b), [spec(repoB)]);
    await until(() => w.clock.sleeping > 0);
    assert.deepEqual(s.lines(), ['start-begin', 'start-end', 'stop-begin'], 'the start waits for the stop');
    fs.writeFileSync(gate, '');
    assert.deepEqual(
      (await sweeping).shared.map(r => r.outcome),
      ['stopped'],
    );
    assert.deepEqual(
      (await settle(w, starting)).map(r => r.outcome),
      ['started'],
    );
    assert.ok(fs.existsSync(s.up));
    assert.deepEqual(s.lines(), ['start-begin', 'start-end', 'stop-begin', 'stop-end', 'start-begin', 'start-end']);
    assert.deepEqual(states(w), ['a running', 'b running']);
  } finally {
    w.close();
  }
});

test('a lane of the first checkout that comes up while the clone starts the server waits for that start, and the server is started once', async () => {
  const w = world();
  const s = server();
  const gate = path.join(s.dir, 'gate');
  try {
    const [repoA, repoB] = [w.folder('a-repo'), w.folder('b-repo')];
    const spec = (cwd: string) => s.spec(cwd, { start: `echo start >> '${s.log}'; ${untilGate(gate)}; touch '${s.up}'` });
    const a = await lane(w, 'a', repoA);
    const b = await lane(w, 'b', repoB);
    const inB = startSharedForLane(deps(w), w.registry(), refOf(b), [spec(repoB)]);
    await until(() => s.lines().includes('start'));
    const inA = startSharedForLane(deps(w), w.registry(), refOf(a), [spec(repoA)]);
    await until(() => w.clock.sleeping > 0);
    assert.deepEqual(states(w), ['b starting'], "the first checkout's lane waits before it records the server");
    fs.writeFileSync(gate, '');
    const both = await settle(w, Promise.all([inB, inA]));
    assert.deepEqual(
      both.flat().map(r => r.outcome),
      ['started', 'kept'],
    );
    assert.deepEqual(s.lines(), ['start']);
    assert.deepEqual(states(w), ['a running', 'b running']);
  } finally {
    w.close();
  }
});

test('two repositories with a service of one name and different stop commands are two servers: each stops on its own lanes alone', async () => {
  const w = world();
  const x = server('server-x');
  const y = server('server-y');
  try {
    const [repoA, repoB] = [w.folder('a-repo'), w.folder('b-repo')];
    const a = await lane(w, 'a', repoA);
    const b = await lane(w, 'b', repoB);
    await startSharedForLane(deps(w), w.registry(), refOf(a), [x.spec(repoA)]);
    await startSharedForLane(deps(w), w.registry(), refOf(b), [y.spec(repoB)]);
    assert.deepEqual([x.lines(), y.lines()], [['start'], ['start']]);
    assert.deepEqual(recordOf(w, repoA).sameServer, []);

    assert.ok(parkNow(w.registry(), refOf(a)));
    await w.clock.advance(SHARED_IDLE_MS);
    assert.deepEqual(await sweep(w), ['a stopped'], "the other repository's lane does not keep it up");
    assert.deepEqual([x.lines(), y.lines()], [['start', 'stop'], ['start']]);
    assert.deepEqual(states(w), ['a stopped', 'b running']);
  } finally {
    w.close();
  }
});

test('the stop command and the variables that choose the server make it one server; the PATH each start had does not', async () => {
  const w = world();
  const s = server();
  try {
    const [repoA, repoB, repoC] = [w.folder('a-repo'), w.folder('b-repo'), w.folder('c-repo')];
    const a = await lane(w, 'a', repoA);
    const b = await lane(w, 'b', repoB);
    const c = await lane(w, 'c', repoC);
    const local = (repo: string) => `${path.join(repo, 'node_modules', '.bin')}:${process.env.PATH ?? ''}`;
    await startSharedForLane(deps(w, { PATH: local(repoA) }), w.registry(), refOf(a), [s.spec(repoA)]);
    await startSharedForLane(deps(w, { PATH: local(repoB) }), w.registry(), refOf(b), [s.spec(repoB)]);
    await startSharedForLane(deps(w, { DOCKER_HOST: 'ssh://elsewhere' }), w.registry(), refOf(c), [s.spec(repoC)]);
    assert.deepEqual(
      recordOf(w, repoA).sameServer.map(p => p.repository),
      [repoB],
      'a different DOCKER_HOST reaches another daemon',
    );
    assert.deepEqual(recordOf(w, repoC).sameServer, []);
  } finally {
    w.close();
  }
});

test("the stop of a server whose first checkout's folder is gone runs in the folder of a clone that still has one", async () => {
  const w = world();
  const s = server();
  try {
    const [repoA, repoB] = [w.folder('a-repo'), w.folder('b-repo')];
    const spec = (cwd: string) => s.spec(cwd, { stop: `echo "stop $(pwd)" >> '${s.log}'; rm -f '${s.up}'` });
    const a = await lane(w, 'a', repoA);
    const b = await lane(w, 'b', repoB);
    await startSharedForLane(deps(w), w.registry(), refOf(a), [spec(repoA)]);
    await startSharedForLane(deps(w), w.registry(), refOf(b), [spec(repoB)]);
    for (const l of [a, b]) w.registry().release(refOf(l), l.owner);
    fs.rmSync(repoA, { recursive: true, force: true });

    await w.clock.advance(SHARED_IDLE_MS);
    sawOwners(w.registry());
    const report = await runSweep(sweepDeps(w));
    assert.deepEqual(
      report.shared.map(r => [r.repository, r.outcome, r.moved]),
      [[repoA, 'stopped', false]],
    );
    assert.deepEqual(s.lines(), ['start', `stop ${fs.realpathSync(repoB)}`]);
  } finally {
    w.close();
  }
});

/** The shared-service part of `status`, which follows the lanes. */
function sharedSection(text: string): string[] {
  const at = text.indexOf('\nshared service ');
  const [section] = text.slice(at + 1).split('\n\n');
  return at < 0 || section === undefined ? [] : section.split('\n');
}

test('ten deleted scratch clones that recorded the server add one line to status and none to the sweep, which names the lane and checkout that keep it up', async () => {
  const w = world();
  const s = server();
  try {
    const [repoA, repoB] = [w.folder('a-repo'), w.folder('b-repo')];
    const a = await lane(w, 'a', repoA);
    const b = await lane(w, 'b', repoB);
    await startSharedForLane(deps(w), w.registry(), refOf(a), [s.spec(repoA)]);
    await startSharedForLane(deps(w), w.registry(), refOf(b), [s.spec(repoB)]);
    const scratch = Array.from({ length: 10 }, (_, i) => w.folder(`scratch-${String(i)}`));
    for (const [i, repo] of scratch.entries()) {
      const l = await lane(w, `s${String(i)}`, repo);
      await startSharedForLane(deps(w), w.registry(), refOf(l), [s.spec(repo)]);
      w.registry().release(refOf(l), l.owner);
      fs.rmSync(repo, { recursive: true, force: true });
    }
    assert.deepEqual(s.lines(), ['start'], 'the scratch clones joined the running server');
    assert.ok(parkNow(w.registry(), refOf(b)));

    const head = `shared service db: running, used by 1 lane (${a.id})`;
    const same = (repo: string) =>
      `      same server  ${path.basename(repo)}  (${repo}), which records it with the same stop command`;
    const gone = '      same server  10 more records, in folders that no longer exist';
    const section = sharedSection(statusText(w));
    assert.deepEqual(
      section.filter(l => !l.startsWith('      repository ')),
      [head, same(repoB), gone, `${head} in ${repoA}`, same(repoA), gone],
      section.join('\n'),
    );
    assert.equal(section.length, 8, section.join('\n'));
    assert.ok(!scratch.some(repo => section.some(l => l.includes(repo))), 'no line names a deleted clone');

    const json = recordOf(w, repoA).sameServer;
    assert.deepEqual(json[0], { repository: repoB, folderGone: false, lanes: [], holding: [] });
    assert.deepEqual(
      json.slice(1).map(p => [p.repository, p.folderGone]),
      scratch.map(repo => [repo, true]),
      'lanes --json still lists every record, and says which folders are gone',
    );

    await w.clock.advance(SHARED_IDLE_MS * 2);
    const said: string[] = [];
    assert.deepEqual(await sweep(w, said), []);
    assert.deepEqual(said, [
      `left shared service db of ${repoB} and 10 records in folders that no longer exist as it is: lane ${a.id} in ${repoA} needs it (the same server: same name and stop command)`,
    ]);

    assert.ok(parkNow(w.registry(), refOf(a)));
    const lastDone = w.clock.now();
    await w.clock.advance(SHARED_IDLE_MS);
    const stopped: string[] = [];
    assert.deepEqual(await sweep(w, stopped), ['a stopped']);
    assert.deepEqual(stopped, [
      `stopped shared service db of ${repoA} and ${repoB} and 10 records in folders that no longer exist: nothing has needed it since ${formatTime(lastDone)}`,
    ]);
    assert.deepEqual(s.lines(), ['start', 'stop']);

    for (const repo of [repoA, repoB]) fs.rmSync(repo, { recursive: true, force: true });
    assert.deepEqual(
      sharedSection(statusText(w)).filter(l => !l.startsWith('      repository ')),
      ['shared service db: stopped', '      same server  11 more records, in folders that no longer exist'],
      'with every folder gone, the server prints once, under the first record',
    );
  } finally {
    w.close();
  }
});
