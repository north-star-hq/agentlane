import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { SharedServiceConfig } from '../src/project/config.ts';
import { databasePath } from '../src/registry/paths.ts';
import { SHARED_IDLE_MS, SHARED_STOP_RETRY_MS } from '../src/registry/shared.ts';
import type { Lane } from '../src/registry/types.ts';
import { renderStatus } from '../src/registry-cli.ts';
import { realServiceSystem } from '../src/services/system.ts';
import type { SharedRunDeps } from '../src/up/shared.ts';
import { SHARED_WAIT_POLL_MS, SharedServiceFailed, startSharedForLane, startSharedForTeardown } from '../src/up/shared.ts';
import { runSweep, type SweepDeps } from '../src/up/sweep.ts';
import { tempDir, untilGate } from './support/fakes.ts';
import type { World } from './support/world.ts';
import { parkNow, sawOwners, world } from './support/world.ts';

/** One server for the machine: its commands append what ran to a log file, and it runs while its `up` file exists. */
function server() {
  const dir = tempDir('server');
  const log = path.join(dir, 'log');
  const up = path.join(dir, 'up');
  return {
    up,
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
type Server = ReturnType<typeof server>;

function deps(w: World): SharedRunDeps {
  return { env: { PATH: process.env.PATH }, clock: w.clock };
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

async function sweep(w: World, said: string[] = []): Promise<string[]> {
  sawOwners(w.registry());
  return (await runSweep(sweepDeps(w, said))).shared.map(s => `${path.basename(s.repository)} ${s.outcome}`);
}

function refOf(lane: Lane) {
  return { id: lane.id, token: lane.token };
}

async function lane(w: World, name: string, repository: string): Promise<Lane> {
  const request = w.request(w.procs.owner(), w.folder(name), { device: null, services: [], projectRoot: repository });
  return (await w.registry().claim(request)).lane;
}

async function up(w: World, l: Lane, spec: SharedServiceConfig): Promise<string[]> {
  return (await startSharedForLane(deps(w), w.registry(), refOf(l), [spec])).map(r => r.outcome);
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

async function until(check: () => boolean): Promise<void> {
  const end = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

/** Each record of the server as the registry stores it, which is all an older agentlane reads. */
function records(w: World): string[] {
  const db = new DatabaseSync(databasePath(w.dir));
  try {
    return db
      .prepare('SELECT repository, state FROM shared_services ORDER BY repository')
      .all()
      .map(r => `${path.basename(String(r.repository))} ${String(r.state)}`);
  } finally {
    db.close();
  }
}

/**
 * The shared-service sweep of agentlane 0.6.3 and older, which shares the registry: it reads each record as its own
 * repository's server. A record that runs, with no active lane of its own repository needing it and no stop failed in
 * the last minute, is marked unneeded at first sight and stopped once the mark is 5 minutes old, whatever the lanes of
 * other repositories need. It returns the repositories whose record it would stop now, and writes the marks it would.
 * Held resource rows and dead holders, which it also weighs, are left out: these tests have none.
 */
function olderSweep(w: World): string[] {
  const now = w.clock.now();
  const db = new DatabaseSync(databasePath(w.dir));
  try {
    const rows = db
      .prepare(
        `SELECT s.repository, s.name, s.unneeded_since FROM shared_services s
         WHERE s.state = 'running' AND (s.last_attempt_at IS NULL OR s.last_attempt_at <= ?)
           AND (s.unneeded_since IS NULL OR s.unneeded_since <= ?)
           AND NOT EXISTS (SELECT 1 FROM shared_needs n JOIN claims c ON c.id = n.claim_id LEFT JOIN parks p ON p.claim_id = c.id
             WHERE c.project_root = s.repository AND n.name = s.name
               AND (p.claim_id IS NULL OR p.state = 'waking' OR (p.state = 'parking' AND p.parked_at IS NULL)))
         ORDER BY s.repository`,
      )
      .all(now - SHARED_STOP_RETRY_MS, now - SHARED_IDLE_MS);
    const mark = db.prepare('UPDATE shared_services SET unneeded_since = ? WHERE repository = ? AND name = ?');
    const stops: string[] = [];
    for (const row of rows) {
      const [repository, name] = [String(row.repository), String(row.name)];
      if (row.unneeded_since === null) mark.run(now, repository, name);
      else stops.push(path.basename(repository));
    }
    return stops;
  } finally {
    db.close();
  }
}

/** Runs the older sweep now and again 5 minutes on, as an older install's MCP server would, while a lane needs the server. */
async function olderSweepsStopNothing(w: World, s: Server): Promise<void> {
  assert.deepEqual(olderSweep(w), [], 'an older sweep would stop the server at first sight');
  await w.clock.advance(SHARED_IDLE_MS + 1);
  assert.deepEqual(olderSweep(w), [], 'an older sweep would stop the server 5 minutes on');
  assert.ok(fs.existsSync(s.up));
}

/** Leaves a record of the server for `repository` with no lane, as a scratch clone does once its lanes are done and a sweep stopped the server. */
async function staleRecord(w: World, s: Server, repository: string): Promise<void> {
  const l = await lane(w, `lane-in-${path.basename(repository)}`, repository);
  await up(w, l, s.spec(repository));
  w.registry().release(refOf(l), l.owner);
  await w.clock.advance(SHARED_IDLE_MS);
  await sweep(w);
  assert.ok(!fs.existsSync(s.up), 'the sweep stopped the server');
}

type LaneStep = [checkout: 'main' | 'clone', action: 'claim' | 'park' | 'wake' | 'release'];

function* laneOrders(): Generator<LaneStep[]> {
  const main: LaneStep[] = [
    ['main', 'claim'],
    ['main', 'park'],
    ['main', 'wake'],
    ['main', 'release'],
  ];
  for (let join = 0; join <= main.length; join++) {
    for (let leave = join; leave <= main.length; leave++) {
      yield [...main.slice(0, join), ['clone', 'claim'], ...main.slice(join, leave), ['clone', 'release'], ...main.slice(leave)];
    }
  }
}

async function checkLaneOrder(order: LaneStep[], rejoin: 'before cleanup' | 'after cleanup'): Promise<void> {
  const fiveMinutes = 5 * 60_000;
  const w = world();
  const s = server();
  const lanes = new Map<string, Lane>();
  const users = new Set<string>();
  const expected: string[] = [];
  const history: string[] = [];
  try {
    const registry = w.registry();
    for (const [index, [checkout, action]] of order.entries()) {
      history.push(`${checkout} ${action}`);
      const at = history.join(', ');
      const repo = w.folder(checkout);
      if (action === 'claim') lanes.set(checkout, await lane(w, `lane-${checkout}`, repo));
      const current = lanes.get(checkout);
      assert.ok(current, at);
      const ref = refOf(current);
      if (action === 'claim' || action === 'wake') {
        if (action === 'wake') assert.equal(registry.beginWake(ref, 'wake', null).kind, 'taken', at);
        await up(w, current, s.spec(repo));
        if (action === 'wake') registry.finishWake(ref, 'wake');
        users.add(checkout);
        if (expected.at(-1) !== 'start') expected.push('start');
      } else {
        if (action === 'park') assert.ok(parkNow(registry, ref), at);
        else registry.release(ref, current.owner);
        users.delete(checkout);
      }

      if (users.size > 0) {
        assert.deepEqual(olderSweep(w), [], `${at}: an older sweep would stop the server immediately`);
        await w.clock.advance(fiveMinutes);
        assert.deepEqual(olderSweep(w), [], `${at}: an older sweep would stop the server while needed`);
      } else {
        await w.clock.advance(fiveMinutes - 1);
      }
      assert.deepEqual(await sweep(w), [], at);
      assert.deepEqual(s.lines(), expected, at);
      assert.ok(fs.existsSync(s.up), at);

      if (users.size === 0 && (rejoin === 'after cleanup' || index === order.length - 1)) {
        history.push('five idle minutes');
        const idle = history.join(', ');
        await w.clock.advance(1);
        assert.equal((await sweep(w)).length, 1, idle);
        expected.push('stop');
        assert.ok(!fs.existsSync(s.up), idle);
        await w.clock.advance(fiveMinutes);
        assert.deepEqual(olderSweep(w), [], idle);
        assert.deepEqual(await sweep(w), [], idle);
        assert.deepEqual(s.lines(), expected, idle);
      }
    }
  } finally {
    w.close();
  }
}

test('in every order a clone can join and leave across a park and wake, the shared server stops once after five idle minutes', async () => {
  const orders = [...laneOrders()];
  assert.equal(
    new Set(orders.map(order => JSON.stringify(order))).size,
    15,
    'every pair of positions for the clone in six steps',
  );
  for (const order of orders) {
    await checkLaneOrder(order, 'before cleanup');
    await checkLaneOrder(order, 'after cleanup');
  }
});

test("a start from the main checkout writes its own record running and the stale records of lane-less clones stopped, so an older sweep never stops the server under the main checkout's lane", async () => {
  const w = world();
  const s = server();
  try {
    const [main, clone] = [w.folder('main'), w.folder('scratch-clone')];
    await staleRecord(w, s, clone);
    const a = await lane(w, 'a', main);
    assert.deepEqual(await up(w, a, s.spec(main)), ['started']);
    await olderSweepsStopNothing(w, s);
    assert.deepEqual(records(w), ['main running', 'scratch-clone stopped']);
    assert.deepEqual(await sweep(w), [], 'the lane still needs it');
    assert.deepEqual(s.lines(), ['start', 'stop', 'start']);
  } finally {
    w.close();
  }
});

test("a start from a clone with no lane of its own, for a teardown, while the main checkout's lane needs the server, leaves the clone's record stopped", async () => {
  const w = world();
  const s = server();
  try {
    const [main, clone] = [w.folder('main'), w.folder('clone')];
    const a = await lane(w, 'a', main);
    const b = await lane(w, 'b', clone);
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
    assert.deepEqual(await up(w, a, s.spec(main)), ['started']);
    assert.deepEqual(await up(w, b, s.spec(clone)), ['kept']);
    w.registry().release(refOf(b), b.owner);
    fs.rmSync(s.up);

    const reaper = w.registry();
    const [teardown] = reaper.takeTeardowns();
    assert.ok(teardown);
    assert.deepEqual(
      (await startSharedForTeardown(deps(w), reaper, teardown)).map(r => r.outcome),
      ['started'],
      'the teardown found the server down and started it',
    );
    reaper.finishTeardown(b.id, 'appdb');
    await olderSweepsStopNothing(w, s);
    assert.deepEqual(records(w), ['clone stopped', 'main running']);
  } finally {
    w.close();
  }
});

test("a clone's last lane parking or ending while the main checkout's lane needs the server writes the clone's record stopped, and the server stops once that lane is done too", async () => {
  const w = world();
  const s = server();
  try {
    const [main, parked, ended] = [w.folder('main'), w.folder('clone-parked'), w.folder('clone-ended')];
    const a = await lane(w, 'a', main);
    const b = await lane(w, 'b', parked);
    const c = await lane(w, 'c', ended);
    assert.deepEqual(await up(w, a, s.spec(main)), ['started']);
    assert.deepEqual(await up(w, b, s.spec(parked)), ['kept']);
    assert.deepEqual(await up(w, c, s.spec(ended)), ['kept']);
    assert.deepEqual(records(w), ['clone-ended running', 'clone-parked running', 'main running']);

    assert.ok(parkNow(w.registry(), refOf(b)));
    w.registry().release(refOf(c), c.owner);
    await olderSweepsStopNothing(w, s);
    assert.deepEqual(records(w), ['clone-ended stopped', 'clone-parked stopped', 'main running']);
    const status = renderStatus(w.registry().status());
    assert.ok(
      status.includes(`shared service db: running, used by 1 lane (${a.id}) in ${main}\n      repository   clone-parked`),
      `status reads the clone's record as the running server:\n${status}`,
    );

    assert.ok(parkNow(w.registry(), refOf(a)));
    const done = w.clock.now();
    assert.deepEqual(
      records(w),
      ['clone-ended stopped', 'clone-parked stopped', 'main running'],
      "the server's last lane leaves its record running",
    );
    await w.clock.advance(SHARED_IDLE_MS - 1);
    assert.deepEqual(await sweep(w), []);
    await w.clock.advance(done + SHARED_IDLE_MS - w.clock.now());
    assert.deepEqual(await sweep(w), ['main stopped']);
    assert.deepEqual(s.lines(), ['start', 'stop']);
    assert.deepEqual(records(w), ['clone-ended stopped', 'clone-parked stopped', 'main stopped']);
  } finally {
    w.close();
  }
});

test("a lane in a clone joining a server whose last lane was in the main checkout takes its record over: the main checkout's record is written stopped", async () => {
  const w = world();
  const s = server();
  try {
    const [main, clone] = [w.folder('main'), w.folder('clone')];
    const a = await lane(w, 'a', main);
    assert.deepEqual(await up(w, a, s.spec(main)), ['started']);
    assert.ok(parkNow(w.registry(), refOf(a)));
    await w.clock.advance(3 * 60_000);
    const b = await lane(w, 'b', clone);
    assert.deepEqual(await up(w, b, s.spec(clone)), ['kept']);
    await olderSweepsStopNothing(w, s);
    assert.deepEqual(records(w), ['clone running', 'main stopped']);
    assert.deepEqual(await sweep(w), []);
  } finally {
    w.close();
  }
});

test("a failed start writes the problem on the record of the lane's repository and leaves the stale records of lane-less clones stopped", async () => {
  const w = world();
  const s = server();
  try {
    const [main, clone] = [w.folder('main'), w.folder('scratch-clone')];
    await staleRecord(w, s, clone);
    const a = await lane(w, 'a', main);
    const failing = s.spec(main, { start: `touch '${s.up}' && exit 3` });
    await assert.rejects(up(w, a, failing), SharedServiceFailed);
    await olderSweepsStopNothing(w, s);
    assert.deepEqual(records(w), ['main running', 'scratch-clone stopped']);
    const mainRecord = w
      .registry()
      .sharedServices()
      .find(r => r.repository === main);
    assert.match(mainRecord?.problem ?? '', /^start exited 3/);
  } finally {
    w.close();
  }
});

test("a stop that fails while a clone's lane waits for it leaves the server recorded as running for that lane alone, and the lane keeps the server it finds answering", async () => {
  const w = world();
  const s = server();
  const gate = path.join(path.dirname(s.up), 'gate');
  try {
    const [main, clone] = [w.folder('main'), w.folder('clone')];
    const spec = (cwd: string) => s.spec(cwd, { stop: `echo stop >> '${path.dirname(s.up)}/log'; ${untilGate(gate)}; exit 1` });
    const a = await lane(w, 'a', main);
    const earlier = await lane(w, 'earlier', clone);
    assert.deepEqual(await up(w, a, spec(main)), ['started']);
    assert.deepEqual(await up(w, earlier, spec(clone)), ['kept']);
    w.registry().release(refOf(earlier), earlier.owner);
    assert.ok(parkNow(w.registry(), refOf(a)));
    await w.clock.advance(SHARED_IDLE_MS);

    sawOwners(w.registry());
    const sweeping = runSweep(sweepDeps(w));
    await until(() => s.lines().includes('stop'));
    const b = await lane(w, 'b', clone);
    const starting = up(w, b, spec(clone));
    await until(() => w.clock.sleeping > 0);
    fs.writeFileSync(gate, '');
    assert.deepEqual(
      (await sweeping).shared.map(r => `${path.basename(r.repository)} ${r.outcome}`),
      ['main failed'],
    );
    assert.deepEqual(records(w), ['clone running', 'main stopped'], "the waiting lane's record carries the failed stop");
    assert.deepEqual(await settle(w, starting), ['found-running']);
    await olderSweepsStopNothing(w, s);
    assert.deepEqual(records(w), ['clone running', 'main stopped']);
    assert.deepEqual(s.lines(), ['start', 'stop']);
  } finally {
    w.close();
  }
});

test("the sweep writes stopped a record an older version left running with no lane while another repository's lane needs the server", async () => {
  const w = world();
  const s = server();
  try {
    const [main, clone] = [w.folder('main'), w.folder('clone')];
    const a = await lane(w, 'a', main);
    const b = await lane(w, 'b', clone);
    assert.deepEqual(await up(w, a, s.spec(main)), ['started']);
    assert.deepEqual(await up(w, b, s.spec(clone)), ['kept']);
    w.registry().release(refOf(b), b.owner);
    const db = new DatabaseSync(databasePath(w.dir));
    db.prepare("UPDATE shared_services SET state = 'running', unneeded_since = ? WHERE repository = ?").run(w.clock.now(), clone);
    db.close();
    assert.deepEqual(records(w), ['clone running', 'main running'], 'as 0.7.1 and older leave it');

    assert.equal(w.registry().sharedStopsDue(), true, 'a command passing by starts a sweeper for it');
    const said: string[] = [];
    assert.deepEqual(await sweep(w, said), []);
    assert.deepEqual(records(w), ['clone stopped', 'main running']);
    assert.deepEqual(said, [
      `recorded shared service db of ${clone} as stopped, since no lane there needs it: lane ${a.id} in ${main} needs it (the same server: same name and stop command)`,
    ]);
    await olderSweepsStopNothing(w, s);
    assert.equal(w.registry().sharedStopsDue(), false);
  } finally {
    w.close();
  }
});

test("a lane's start that finds its own repository's record running writes stopped a record an older version left running with no lane in another repository", async () => {
  const w = world();
  const s = server();
  try {
    const [main, clone] = [w.folder('main'), w.folder('clone')];
    const a = await lane(w, 'a', main);
    const b = await lane(w, 'b', clone);
    assert.deepEqual(await up(w, a, s.spec(main)), ['started']);
    assert.deepEqual(await up(w, b, s.spec(clone)), ['kept']);
    w.registry().release(refOf(b), b.owner);
    const db = new DatabaseSync(databasePath(w.dir));
    db.prepare("UPDATE shared_services SET state = 'running', unneeded_since = ? WHERE repository = ?").run(w.clock.now(), clone);
    db.close();
    assert.deepEqual(records(w), ['clone running', 'main running'], 'as 0.7.1 and older leave it');

    const second = await lane(w, 'second', main);
    assert.deepEqual(await up(w, second, s.spec(main)), ['kept']);
    assert.deepEqual(records(w), ['clone stopped', 'main running']);
    await olderSweepsStopNothing(w, s);
    assert.deepEqual(s.lines(), ['start']);
  } finally {
    w.close();
  }
});
