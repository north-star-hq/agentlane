import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { DeviceSpec } from '../../src/devices/backend.ts';
import type { ProcessIdentity } from '../../src/processes.ts';
import { consolePortOf, DEVICE_MEMORY_MB, emulatorPorts, MINUTE_MS } from '../../src/registry/config.ts';
import { dataHolder } from '../../src/registry/hands.ts';
import { describeOwner } from '../../src/registry/owner.ts';
import { OWNER_CHECK_MS, RETURN_WINDOW_MS } from '../../src/registry/owner-checks.ts';
import { databasePath } from '../../src/registry/paths.ts';
import { Refusal, UsageError } from '../../src/registry/refusal.ts';
import type { PoolWait, Registry } from '../../src/registry/registry.ts';
import { describeWait } from '../../src/registry/registry.ts';
import { SCHEMA_VERSION } from '../../src/registry/store.ts';
import type { DeviceRequest, Lane, LaneRef, PoolDeviceStatus } from '../../src/registry/types.ts';
import { renderStatus, runRegistryCommand } from '../../src/registry-cli.ts';
import { CLI, TOOL } from '../../src/name.ts';
import { configPath } from '../../src/registry/paths.ts';
import { realServiceSystem } from '../../src/services/system.ts';
import { passBy, runSweep, SWEEP_RESPAWN_MS, sweepDue, type SweepDeps } from '../../src/up/sweep.ts';
import { tempDir } from '../support/fakes.ts';
import { readRegistry } from '../support/registry-read.ts';
import type { World } from '../support/world.ts';
import { parkNow, waitForStep, world } from '../support/world.ts';

const FIXTURES = path.join(import.meta.dirname, '..', 'fixtures');

function refOf(lane: Lane): LaneRef {
  return { id: lane.id, token: lane.token };
}

async function lane(w: World, folder: string, device: Partial<DeviceRequest> = {}): Promise<Lane> {
  const owner = w.procs.owner();
  const out = await w.registry().claim(w.request(owner, w.folder(folder), { device: { platform: 'ios', ...device } }));
  return out.lane;
}

/** Leaves a free pool simulator of each of `kinds` behind: each is made for a lane that is then released. */
async function freeSimulators(w: World, kinds: readonly { deviceType?: string; runtime?: string }[]): Promise<string[]> {
  const owner = w.procs.owner();
  const made: string[] = [];
  for (const [i, kind] of kinds.entries()) {
    const out = await w
      .registry()
      .claim(w.request(owner, w.folder(`free-${String(i)}`), { device: { platform: 'ios', ...kind } }));
    made.push(out.lane.device?.id ?? '');
  }
  w.registry().releaseOwn(owner, null);
  return made;
}

/** A run's registry: every borrow and return it makes is recorded against `run`. */
function runOn(w: World): { run: ProcessIdentity; registry: Registry } {
  const run = w.procs.spawn('exec');
  return { run, registry: w.registry({ self: run }) };
}

/** The pool's borrowed devices, by id. */
function borrowed(w: World): PoolDeviceStatus[] {
  return w
    .registry()
    .status()
    .pool.filter(d => d.borrow !== null)
    .sort((a, b) => (a.id ?? '').localeCompare(b.id ?? ''));
}

function byId<T extends { id: string | null }>(devices: readonly T[]): T[] {
  return [...devices].sort((a, b) => (a.id ?? '').localeCompare(b.id ?? ''));
}

function specOf(l: Lane): Pick<DeviceSpec, 'deviceTypeName' | 'runtimeName'> {
  return { deviceTypeName: l.device?.deviceTypeName ?? '', runtimeName: l.device?.runtimeName ?? '' };
}

function deviceCalls(w: World, verb: string): string[] {
  return w.devices.calls.filter(c => c.startsWith(`${verb} `));
}

function leases(w: World): { work: string; lane: string | null }[] {
  return readRegistry(w.dir, db =>
    db
      .prepare('SELECT work, lane FROM device_leases ORDER BY since, reservation')
      .all()
      .map(r => ({ work: String(r.work), lane: r.lane === null ? null : String(r.lane) })),
  );
}

function queueLength(w: World): number {
  return readRegistry(w.dir, db => Number(db.prepare('SELECT COUNT(*) AS n FROM queue').get()?.n));
}

function sweepDeps(w: World): SweepDeps {
  return {
    dir: w.dir,
    env: { PATH: process.env.PATH, HOME: tempDir('borrow-home') },
    processes: w.procs,
    system: realServiceSystem,
    clock: w.clock,
    devices: { ios: w.devices, android: w.emulators },
    ports: w.probe,
    config: w.config,
    self: w.procs.spawn(),
  };
}

interface ClaimCommand {
  said: string[];
  exit: { code: number | null };
}

/** Starts `agentlane claim --timeout <seconds>` for a new lane in `folder`, with the world's pool size in config.json. */
function claimCommand(w: World, folder: string, seconds: number): ClaimCommand {
  fs.mkdirSync(w.dir, { recursive: true });
  fs.writeFileSync(configPath(w.dir), JSON.stringify({ poolSize: w.config.poolSize }));
  const shell = w.procs.spawn('zsh');
  w.procs.recycle(process.pid);
  const run: ClaimCommand = { said: [], exit: { code: null } };
  void runRegistryCommand('claim', ['--timeout', String(seconds), '--worktree', w.folder(folder)], {
    env: {
      AGENTLANE_STATE_DIR: w.dir,
      AGENTLANE_OWNER_PID: String(shell.pid),
      PATH: process.env.PATH,
      HOME: tempDir('borrow-cli-home'),
    },
    cwd: w.folder(folder),
    stdout: () => undefined,
    stderr: text => run.said.push(text),
    processes: w.procs,
    ports: w.probe,
    devices: { ios: w.devices },
    clock: w.clock,
  }).then(code => (run.exit.code = code));
  return run;
}

/** The lane whose app data the registry has simulator `id` hold. */
function leftOn(w: World, id: string): string | null {
  const db = new DatabaseSync(databasePath(w.dir), { readOnly: true });
  try {
    return dataHolder(db, id)?.row ?? null;
  } finally {
    db.close();
  }
}

/** Moves the clock on until the claim command exits, and returns its exit code and what it printed. */
async function exited(w: World, run: ClaimCommand): Promise<{ code: number | null; said: string }> {
  for (let i = 0; i < 100 && run.exit.code === null; i++) await w.clock.advance(500);
  return { code: run.exit.code, said: run.said.join('') };
}

function waitLines(said: string): string[] {
  return said.split('\n').filter(l => l.startsWith(`${TOOL}: waiting for a pool `));
}

test("a borrow lends free simulators of the lane's exact type and runtime first, then creates them while the pool has room, and never more than asked", async () => {
  const w = world({ poolSize: 6 });
  try {
    const a = await lane(w, 'a');
    const [matchOne = '', matchTwo = '', pro, older] = await freeSimulators(w, [
      {},
      {},
      { deviceType: 'iPhone 17 Pro' },
      { deviceType: 'iPhone 17', runtime: 'iOS 26.1' },
    ]);
    const { registry } = runOn(w);
    const created = deviceCalls(w, 'create').length;
    assert.notEqual(leftOn(w, matchOne), null, 'the test needs a simulator with what a lane left on it');

    const one = registry.borrow(refOf(a), 1);
    assert.equal(one.devices.length, 1);
    assert.equal(one.short, null);
    assert.ok([matchOne, matchTwo].includes(one.devices[0]?.id ?? ''), 'a free matching simulator, not a new one');
    assert.equal(deviceCalls(w, 'create').length, created);

    const more = registry.borrow(refOf(a), 3);
    assert.equal(more.devices.length, 2, 'the other free match, and one new simulator for the one slot left');
    assert.deepEqual(more.short?.limit, 'pool-full');
    assert.match(
      more.short.reason,
      /^no other iPhone 17, iOS 26\.5 simulator is free, and the pool has no room for another: 6 of at most 6 simulators$/,
    );
    const ids = [...one.devices, ...more.devices].map(d => d.id);
    assert.ok(ids.includes(matchOne) && ids.includes(matchTwo));
    assert.equal(leftOn(w, matchOne), null, 'a phone back on this simulator would take what this run left for its own');
    assert.equal(deviceCalls(w, 'create').length, created + 1);
    for (const d of [...one.devices, ...more.devices]) {
      assert.deepEqual({ deviceTypeName: d.deviceTypeName, runtimeName: d.runtimeName }, specOf(a));
      assert.equal(d.deviceType, a.device?.deviceType);
      assert.equal(d.runtime, a.device?.runtime);
    }
    assert.deepEqual(deviceCalls(w, 'delete'), []);
    const pool = w.registry().status().pool;
    for (const id of [pro, older])
      assert.deepEqual(
        pool.filter(d => d.id === id).map(d => [d.laneId, d.borrow]),
        [[null, null]],
      );
    assert.deepEqual(
      borrowed(w)
        .map(d => d.id)
        .sort(),
      [...ids].sort(),
    );
    assert.deepEqual(leases(w), [
      { work: 'borrow', lane: a.id },
      { work: 'borrow', lane: a.id },
      { work: 'borrow', lane: a.id },
    ]);
  } finally {
    w.close();
  }
});

test('with the pool full a borrow returns at once with none and why, takes no queue ticket, and waits for nothing', async () => {
  const w = world({ poolSize: 2 });
  try {
    const a = await lane(w, 'a');
    await lane(w, 'b');
    const started = w.clock.now();
    const got = runOn(w).registry.borrow(refOf(a), 2);
    assert.deepEqual(got.devices, []);
    assert.equal(got.short?.limit, 'pool-full');
    assert.equal(queueLength(w), 0);
    assert.equal(w.clock.sleeping, 0);
    assert.equal(w.clock.now(), started);
    assert.deepEqual(leases(w), []);
  } finally {
    w.close();
  }
});

test('a borrow lends nothing while a lane is queued for a device, even with a matching simulator free, and that lane gets it', async () => {
  const w = world({ poolSize: 2 });
  try {
    const a = await lane(w, 'a');
    const bOwner = w.procs.owner();
    const b = await w.registry().claim(w.request(bOwner, w.folder('b')));
    const waiting = waitForStep('claim:waiting');
    const cOwner = w.procs.owner();
    const claim = w.registry({ onStep: waiting.onStep }).claim(w.request(cOwner, w.folder('c'), { waitMs: 60_000 }));
    await waiting.reached;
    w.registry().release(refOf(b.lane), bOwner);

    const got = runOn(w).registry.borrow(refOf(a), 1);
    assert.deepEqual(got.devices, []);
    assert.equal(got.short?.limit, 'queued');
    assert.match(got.short.reason, new RegExp(`^a lane is queued for a device: .* in ${w.folder('c')} \\(pid \\d+\\)$`));
    assert.equal(queueLength(w), 1, "the queued lane's ticket stays, and the borrow added none");

    await w.clock.advance(500);
    const c = await claim;
    assert.equal(c.lane.device?.id, b.lane.device?.id);
  } finally {
    w.close();
  }
});

test('a ticket left by a waiter that died does not hold a borrow back', async () => {
  const w = world({ poolSize: 2 });
  try {
    const a = await lane(w, 'a');
    const bOwner = w.procs.owner();
    const b = await w.registry().claim(w.request(bOwner, w.folder('b')));
    const waiting = waitForStep('claim:waiting');
    const waiter = w.procs.spawn();
    void w
      .registry({ self: waiter, onStep: waiting.onStep })
      .claim(w.request(w.procs.owner(), w.folder('c'), { waitMs: 60_000 }))
      .catch(() => undefined);
    await waiting.reached;
    w.registry().release(refOf(b.lane), bOwner);
    w.procs.kill(waiter.pid);

    const got = runOn(w).registry.borrow(refOf(a), 1);
    assert.deepEqual(
      got.devices.map(d => d.id),
      [b.lane.device?.id],
    );
    assert.equal(got.short, null);
    assert.equal(queueLength(w), 0);
  } finally {
    w.close();
  }
});

test('a borrow never lends a simulator of another type or runtime and never deletes one to make room, though the lane is not strict', async () => {
  const w = world({ poolSize: 3 });
  try {
    const a = await lane(w, 'a', { strict: false });
    const free = await freeSimulators(w, [{ deviceType: 'iPhone 17 Pro' }, { deviceType: 'iPhone 17', runtime: 'iOS 26.1' }]);
    const before = [...w.devices.calls];
    const got = runOn(w).registry.borrow(refOf(a), 2);
    assert.deepEqual(got.devices, []);
    assert.equal(got.short?.limit, 'pool-full');
    assert.deepEqual(w.devices.calls, before, 'no create, delete or shutdown');
    assert.deepEqual(
      w
        .registry()
        .status()
        .pool.filter(d => free.includes(d.id ?? ''))
        .map(d => [d.laneId, d.borrow]),
      [
        [null, null],
        [null, null],
      ],
    );
  } finally {
    w.close();
  }
});

test("lending and creating simulators to lend count against the memory budget as a lane's claim does", async () => {
  const w = world({ poolSize: 5, memoryBudgetMb: 12_000 });
  try {
    const a = await lane(w, 'a');
    const { registry } = runOn(w);
    const got = registry.borrow(refOf(a), 4);
    assert.equal(got.devices.length, 2, 'room for four, memory for two');
    assert.equal(got.short?.limit, 'memory-budget');
    assert.equal(got.short.reason, 'the memory budget allows no more simulators: 12 GB of 12 GB in use');
    await assert.rejects(
      w.registry().claim(w.request(w.procs.owner(), w.folder('b'))),
      (error: unknown) =>
        error instanceof Refusal &&
        error.code === 'pool-busy' &&
        error.summary.includes('1 of 3 simulators claimed, 2 borrowed (at most 5)') &&
        error.summary.includes('12 GB of the 12 GB memory budget in use'),
    );
    assert.equal(registry.returnBorrowed([got.devices[0]?.name ?? '']).length, 1);
    const b = await w.registry().claim(w.request(w.procs.owner(), w.folder('b')));
    assert.equal(b.lane.device?.id, got.devices[0]?.id);
  } finally {
    w.close();
  }

  const v = world({ poolSize: 5, memoryBudgetMb: 8000 });
  try {
    const made = await freeSimulators(v, [{}, {}]);
    const a = await lane(v, 'a');
    const got = runOn(v).registry.borrow(refOf(a), 2);
    assert.deepEqual(
      got.devices.map(d => d.id),
      made.filter(id => id !== a.device?.id),
      'a free simulator lent counts against the budget too: only one fits',
    );
    assert.equal(got.short?.limit, 'memory-budget');
  } finally {
    v.close();
  }
});

test('a lane that claims after a borrow took the spares waits, its wait line and pool-busy refusal name the borrowing run, and it gets a simulator once the run gives one back', async () => {
  const w = world({ poolSize: 2 });
  try {
    const a = await lane(w, 'a');
    const { run, registry } = runOn(w);
    const got = registry.borrow(refOf(a), 1);
    const [lent] = got.devices;
    assert.ok(lent);
    w.devices.setBooted(lent.id, true);
    const named = {
      who: `a run borrowing 1 simulator for lane ${a.id} (pid ${String(run.pid)})`,
      folder: a.worktree,
      detail: `${lent.name}; given back when its run ends`,
    };

    await assert.rejects(w.registry().claim(w.request(w.procs.owner(), w.folder('b'))), (error: unknown) => {
      assert.ok(error instanceof Refusal);
      assert.equal(error.code, 'pool-busy');
      assert.match(error.summary, /1 of 2 simulators claimed, 1 borrowed \(at most 2\)/);
      assert.deepEqual(
        error.holders.filter(h => h.who.startsWith('a run')).map(h => ({ who: h.who, folder: h.folder, detail: h.detail })),
        [named],
      );
      return true;
    });

    const waits: PoolWait[] = [];
    const waiting = waitForStep('claim:waiting');
    const claim = w
      .registry({
        onStep: waiting.onStep,
        onWait: wait => {
          if ('holders' in wait) waits.push(wait);
        },
      })
      .claim(w.request(w.procs.owner(), w.folder('c'), { waitMs: 60_000 }));
    await waiting.reached;
    await w.clock.advance(500);
    await w.clock.advance(500);
    assert.equal(waits.length, 1, 'one line while the holders stay the same');
    const [wait] = waits;
    assert.ok(wait);
    assert.deepEqual(
      wait.holders.filter(h => h.who.startsWith('a run')).map(h => ({ who: h.who, folder: h.folder, detail: h.detail })),
      [named],
    );
    const line = describeWait(wait);
    assert.match(
      line,
      /^waiting for a pool simulator: none is free and none can be made \(1 of 2 simulators claimed, 1 borrowed/,
    );
    assert.ok(line.includes(`\n  held by ${named.who} in ${named.folder}, since `) && line.includes(`; ${named.detail}`), line);

    assert.deepEqual(registry.returnBorrowed(), [lent.name]);
    await w.clock.advance(500);
    const c = await claim;
    assert.equal(c.lane.device?.id, lent.id);
    assert.equal(w.devices.all().find(d => d.id === lent.id)?.booted, false);
  } finally {
    w.close();
  }
});

test("a pool-busy refusal where only borrowing runs hold the pool says the simulators come back when the run ends, not to release a lane, and a lane's holder still gets that advice", async () => {
  const w = world({ poolSize: 2 });
  try {
    const aOwner = w.procs.owner();
    const a = (await w.registry().claim(w.request(aOwner, w.folder('a')))).lane;
    const { registry } = runOn(w);
    assert.equal(registry.borrow(refOf(a), 1).devices.length, 1);
    const release = `${CLI} release   (run by a holder's session, in its folder)`;
    const recovery = async (config: Partial<typeof w.config>): Promise<readonly string[]> => {
      try {
        await w.registry({ config: { ...w.config, ...config } }).claim(w.request(w.procs.owner(), w.folder('c')));
      } catch (error) {
        assert.ok(error instanceof Refusal && error.code === 'pool-busy', String(error));
        return error.recovery;
      }
      return assert.fail('the claim got a simulator');
    };

    assert.ok((await recovery({})).includes(release), 'a lane holds one');

    w.registry({ config: { ...w.config, poolSize: 1 } }).release(refOf(a), aOwner);
    assert.equal(w.registry().status().pool.length, 1, 'only the borrowed simulator is left');
    const runsOnly = await recovery({ poolSize: 1 });
    assert.ok(!runsOnly.includes(release), runsOnly.join('\n'));
    assert.equal(
      runsOnly[0],
      `${CLI} claim --timeout 1800   (wait up to 30 minutes: each run gives its borrowed simulators back when it ends)`,
    );
  } finally {
    w.close();
  }
});

test(`${TOOL} claim prints one wait line naming the run that borrowed the spares, and its pool-busy refusal names it too`, async () => {
  const w = world({ poolSize: 2 });
  try {
    const a = await lane(w, 'a');
    const { run, registry } = runOn(w);
    const [lent] = registry.borrow(refOf(a), 1).devices;
    assert.ok(lent);
    const { code, said } = await exited(w, claimCommand(w, 'b', 2));
    assert.equal(code, 3, said);
    const holder = `held by a run borrowing 1 simulator for lane ${a.id} (pid ${String(run.pid)}) in ${a.worktree}, since `;
    assert.equal(waitLines(said).length, 1, said);
    assert.match(
      said,
      new RegExp(
        `^${TOOL}: waiting for a pool simulator: none is free and none can be made \\(1 of 2 simulators claimed, 1 borrowed`,
        'm',
      ),
    );
    assert.ok(said.includes(`\n  ${holder}`) && said.includes(`; ${lent.name}; given back when its run ends\n`), said);
    assert.match(said, /no pool simulator is free and none can be reclaimed/);
    assert.equal(said.split(holder).length - 1, 2, 'the wait line and the refusal each name the run once');
  } finally {
    w.close();
  }
});

test(`${TOOL} claim --timeout 0 on a full pool says nothing of waiting: its refusal alone names the holders, once`, async () => {
  for (const spare of ['claimed', 'borrowed'] as const) {
    const w = world({ poolSize: spare === 'claimed' ? 1 : 2 });
    try {
      const a = await lane(w, 'a');
      const run = spare === 'borrowed' ? runOn(w) : null;
      if (run) assert.equal(run.registry.borrow(refOf(a), 1).devices.length, 1);
      const { code, said } = await exited(w, claimCommand(w, 'b', 0));
      assert.equal(code, 3, said);
      assert.deepEqual(waitLines(said), [], `${spare}: a claim that does not wait says nothing of waiting\n${said}`);
      assert.match(said, /no pool simulator is free and none can be reclaimed \(.*\); did not wait \(--timeout 0\)/);
      const holders = [`held by process ${String(a.owner.process?.pid)} in ${a.worktree}, since `];
      if (run)
        holders.push(
          `held by a run borrowing 1 simulator for lane ${a.id} (pid ${String(run.run.pid)}) in ${a.worktree}, since `,
        );
      for (const holder of holders) assert.equal(said.split(holder).length - 1, 1, `${spare}: ${holder}\n${said}`);
    } finally {
      w.close();
    }
  }
});

test(`${TOOL} claim waiting only behind a lane queued ahead of it says so, then says when none is free and none can be made`, async () => {
  const w = world({ poolSize: 2 });
  try {
    await lane(w, 'a');
    const bOwner = w.procs.owner();
    const b = (await w.registry().claim(w.request(bOwner, w.folder('b')))).lane;
    const waiting = waitForStep('claim:waiting');
    const cOwner = w.procs.owner();
    const c = w.registry({ onStep: waiting.onStep }).claim(w.request(cOwner, w.folder('c'), { waitMs: 60_000 }));
    await waiting.reached;
    w.registry().release(refOf(b), bOwner);

    const d = claimCommand(w, 'd', 2);
    for (let i = 0; i < 100 && waitLines(d.said.join('')).length === 0; i++) await new Promise(resolve => setImmediate(resolve));
    const first = d.said.join('');
    assert.match(
      first,
      new RegExp(
        `^${TOOL}: waiting for a pool simulator: 1 lane queued ahead of this one goes first \\(1 of 2 simulators claimed`,
        'm',
      ),
    );
    assert.ok(first.includes(`\n  held by ${describeOwner(cOwner)}, queued ahead of you in ${w.folder('c')}, since `), first);

    const { code, said } = await exited(w, d);
    assert.equal((await c).lane.device?.id, b.device?.id, 'the lane queued ahead gets the free simulator');
    assert.equal(code, 3, said);
    assert.deepEqual(
      waitLines(said).map(l => l.replace(/ \(.*$/, '')),
      [
        `${TOOL}: waiting for a pool simulator: 1 lane queued ahead of this one goes first`,
        `${TOOL}: waiting for a pool simulator: none is free and none can be made`,
      ],
      said,
    );
  } finally {
    w.close();
  }
});

test(`${TOOL} claim behind a queued lane on a full pool says none is free and none can be made, not that the queue goes first`, async () => {
  const w = world({ poolSize: 1 });
  try {
    await lane(w, 'a');
    const waiting = waitForStep('claim:waiting');
    const b = w.registry({ onStep: waiting.onStep }).claim(w.request(w.procs.owner(), w.folder('b'), { waitMs: 60_000 }));
    b.catch(() => undefined);
    await waiting.reached;

    const { code, said } = await exited(w, claimCommand(w, 'c', 2));
    assert.equal(code, 3, said);
    assert.deepEqual(
      waitLines(said).map(l => l.replace(/ \(.*$/, '')),
      [`${TOOL}: waiting for a pool simulator: none is free and none can be made`],
      said,
    );
  } finally {
    w.close();
  }
});

test('a return shuts each borrowed simulator down and puts it back free; returning one by name leaves the rest, and a second return does nothing', async () => {
  const w = world();
  try {
    const a = await lane(w, 'a');
    const { registry } = runOn(w);
    const got = registry.borrow(refOf(a), 2);
    const [first, second] = byId(got.devices);
    assert.ok(first && second);
    for (const d of got.devices) w.devices.setBooted(d.id, true);
    assert.deepEqual(
      borrowed(w).map(d => [d.id, d.state, d.borrow?.lane, d.borrow?.holder]),
      [
        [first.id, 'booted', a.id, 'running'],
        [second.id, 'booted', a.id, 'running'],
      ],
    );

    const notes: string[] = [];
    assert.deepEqual(registry.returnBorrowed([first.name], notes), [first.name]);
    assert.deepEqual(notes, []);
    assert.deepEqual(deviceCalls(w, 'shutdown'), [`shutdown ${first.id}`]);
    const pool = () =>
      byId(
        w
          .registry()
          .status()
          .pool.filter(d => d.id === first.id || d.id === second.id),
      ).map(d => [d.name, d.laneId, d.borrow === null ? 'free' : 'borrowed', d.state]);
    assert.deepEqual(pool(), [
      [first.name, null, 'free', 'shutdown'],
      [second.name, null, 'borrowed', 'booted'],
    ]);
    assert.deepEqual(registry.returnBorrowed([first.name]), [], 'given back already');

    assert.deepEqual(registry.returnBorrowed(), [second.name]);
    assert.deepEqual(registry.returnBorrowed(), []);
    assert.deepEqual(deviceCalls(w, 'shutdown'), [`shutdown ${first.id}`, `shutdown ${second.id}`]);
    assert.deepEqual(pool(), [
      [first.name, null, 'free', 'shutdown'],
      [second.name, null, 'free', 'shutdown'],
    ]);
    assert.deepEqual(leases(w), []);
    assert.deepEqual(deviceCalls(w, 'delete'), []);
    const b = await lane(w, 'b');
    assert.ok([first.id, second.id].includes(b.device?.id ?? ''));
  } finally {
    w.close();
  }
});

test("only the borrowing process gives its simulators back: another process's return leaves them lent", async () => {
  const w = world();
  try {
    const a = await lane(w, 'a');
    const got = runOn(w).registry.borrow(refOf(a), 1);
    assert.deepEqual(runOn(w).registry.returnBorrowed(), []);
    assert.deepEqual(
      borrowed(w).map(d => d.id),
      got.devices.map(d => d.id),
    );
  } finally {
    w.close();
  }
});

test('a run that dies without giving back has its simulators taken back by the next claim or release: shut down, not deleted', async () => {
  for (const next of ['claim', 'release'] as const) {
    const w = world({ poolSize: 4 });
    try {
      const aOwner = w.procs.owner();
      const a = (await w.registry().claim(w.request(aOwner, w.folder('a')))).lane;
      const { run, registry } = runOn(w);
      const got = registry.borrow(refOf(a), 3);
      assert.equal(got.devices.length, 3);
      const [up, alsoUp, down] = got.devices;
      assert.ok(up && alsoUp && down);
      w.devices.setBooted(up.id, true);
      w.devices.setBooted(alsoUp.id, true);
      w.procs.kill(run.pid);
      assert.deepEqual(
        borrowed(w).map(d => d.borrow?.holder),
        ['gone', 'gone', 'gone'],
      );

      const notes: string[] = [];
      const ended = `the run that borrowed it for lane ${a.id} (pid ${String(run.pid)}) ended without giving it back`;
      if (next === 'claim') {
        const b = await w.registry().claim(w.request(w.procs.owner(), w.folder('b')));
        notes.push(...b.notes);
        assert.ok(
          got.devices.some(d => d.id === b.lane.device?.id),
          'the new lane got a simulator taken back',
        );
      } else {
        w.registry().release(refOf(a), aOwner, notes);
      }
      for (const d of [up, alsoUp])
        assert.ok(notes.includes(`took back pool simulator ${d.name} to shut it down: ${ended}`), notes.join('\n'));
      assert.ok(notes.includes(`returned pool simulator ${down.name} to the pool: ${ended}`), notes.join('\n'));
      assert.deepEqual(
        deviceCalls(w, 'shutdown')
          .filter(c => got.devices.some(d => c.endsWith(d.id)))
          .sort(),
        [`shutdown ${up.id}`, `shutdown ${alsoUp.id}`].sort(),
      );
      assert.deepEqual(deviceCalls(w, 'delete'), []);
      for (const d of got.devices) assert.equal(w.devices.all().find(x => x.id === d.id)?.booted, false);
      assert.deepEqual(borrowed(w), []);
      assert.deepEqual(leases(w), []);
    } finally {
      w.close();
    }
  }
});

test('a run that dies without giving back has its simulators taken back by the sweep alone, with no claim or release on the Mac: shut down, not deleted', async () => {
  const w = world({ poolSize: 4 });
  try {
    const a = await lane(w, 'a');
    const { run, registry } = runOn(w);
    const got = registry.borrow(refOf(a), 2);
    assert.equal(got.devices.length, 2);
    for (const d of got.devices) w.devices.setBooted(d.id, true);
    const site = { dir: w.dir, clock: w.clock, processes: w.procs };
    const later = async (ms: number) => {
      await w.clock.advance(ms);
      w.registry().touch(refOf(a), 'test');
    };

    await later(OWNER_CHECK_MS - 1);
    assert.equal(sweepDue(site), false);
    await later(1);
    assert.equal(sweepDue(site), true, 'a borrow no sweep has looked at for OWNER_CHECK_MS is work for the sweep');
    const looked = await runSweep(sweepDeps(w));
    assert.deepEqual(looked.recovered, []);
    assert.equal(borrowed(w).length, 2, 'a live run keeps its simulators through the sweep');
    assert.equal(sweepDue(site), false, 'not again until OWNER_CHECK_MS after that sweep');

    w.procs.kill(run.pid);
    await later(OWNER_CHECK_MS);
    assert.equal(sweepDue(site), true);
    const swept = await runSweep(sweepDeps(w));
    const ended = `the run that borrowed it for lane ${a.id} (pid ${String(run.pid)}) ended without giving it back`;
    for (const d of got.devices) {
      assert.ok(
        swept.recovered.includes(`took back pool simulator ${d.name} to shut it down: ${ended}`),
        swept.recovered.join('\n'),
      );
    }
    assert.deepEqual(swept.problems, []);
    assert.deepEqual(deviceCalls(w, 'shutdown').sort(), got.devices.map(d => `shutdown ${d.id}`).sort());
    assert.deepEqual(deviceCalls(w, 'delete'), []);
    for (const d of got.devices) assert.equal(w.devices.all().find(x => x.id === d.id)?.booted, false);
    assert.deepEqual(borrowed(w), []);
    assert.deepEqual(leases(w), []);
    assert.deepEqual(
      byId(
        w
          .registry()
          .status()
          .pool.filter(d => got.devices.some(g => g.id === d.id)),
      ).map(d => [d.id, d.laneId, d.borrow]),
      byId(got.devices).map(d => [d.id, null, null]),
      'both back in the pool, free',
    );
    assert.equal(sweepDue(site), false);
  } finally {
    w.close();
  }
});

test('a borrow coming due for a holder check while a sweep runs starts no second sweeper, since that sweep judged every holder as it started', async () => {
  const w = world({ poolSize: 4 });
  try {
    const a = await lane(w, 'a');
    const { registry } = runOn(w);
    assert.equal(registry.borrow(refOf(a), 1).devices.length, 1);
    const site = { dir: w.dir, clock: w.clock, processes: w.procs };
    const later = async (ms: number) => {
      await w.clock.advance(ms);
      w.registry().touch(refOf(a), 'test');
    };
    let started = 0;
    const start = () => {
      started++;
    };

    await later(OWNER_CHECK_MS - MINUTE_MS);
    assert.equal(passBy(site, start), false);
    fs.writeFileSync(path.join(w.dir, 'sweep.json'), JSON.stringify({ startedAt: w.clock.now(), finishedAt: null }));
    await later(MINUTE_MS);
    assert.equal(sweepDue(site), true, 'the borrow is due for a holder check');
    assert.equal(passBy(site, start), false, 'the running sweep covers it');
    assert.equal(started, 0);

    await later(SWEEP_RESPAWN_MS);
    assert.equal(passBy(site, start), true, 'a sweep that never finished is started again');
    assert.equal(started, 1);
  } finally {
    w.close();
  }
});

test('a borrow after a run died holding simulators takes them back, shut down, and lends them, rather than finding the pool full', async () => {
  const w = world({ poolSize: 3 });
  try {
    const a = await lane(w, 'a');
    const first = runOn(w);
    const got = first.registry.borrow(refOf(a), 2);
    assert.equal(got.devices.length, 2);
    for (const d of got.devices) w.devices.setBooted(d.id, true);
    w.procs.kill(first.run.pid);

    const second = runOn(w);
    const again = second.registry.borrow(refOf(a), 2);
    assert.equal(again.short, null, JSON.stringify(again.short));
    assert.deepEqual(
      byId(again.devices).map(d => d.id),
      byId(got.devices).map(d => d.id),
    );
    const ended = `the run that borrowed it for lane ${a.id} (pid ${String(first.run.pid)}) ended without giving it back`;
    for (const d of got.devices) {
      assert.ok(again.notes.includes(`took back pool simulator ${d.name} to shut it down: ${ended}`), again.notes.join('\n'));
    }
    assert.deepEqual(deviceCalls(w, 'shutdown').sort(), got.devices.map(d => `shutdown ${d.id}`).sort());
    assert.deepEqual(deviceCalls(w, 'delete'), []);
    for (const d of got.devices) assert.equal(w.devices.all().find(x => x.id === d.id)?.booted, false);
    assert.deepEqual(
      borrowed(w).map(d => [d.borrow?.pid, d.borrow?.holder]),
      [
        [second.run.pid, 'running'],
        [second.run.pid, 'running'],
      ],
    );
    assert.equal(w.devices.all().length, 3, 'nothing created past the pool');
  } finally {
    w.close();
  }
});

test("a free simulator that no longer exists is forgotten by a borrow, not counted against the pool's room", async () => {
  const w = world({ poolSize: 2 });
  try {
    const a = await lane(w, 'a');
    const [gone = ''] = await freeSimulators(w, [{}]);
    const name = w
      .registry()
      .status()
      .pool.find(d => d.id === gone)?.name;
    w.devices.delete(gone);

    const got = runOn(w).registry.borrow(refOf(a), 1);
    assert.equal(got.short, null, JSON.stringify(got.short));
    assert.equal(got.devices.length, 1);
    assert.notEqual(got.devices[0]?.id, gone);
    assert.ok(got.notes.includes(`forgot pool simulator ${name ?? ''}: it no longer exists`), got.notes.join('\n'));
    assert.deepEqual(
      w
        .registry()
        .status()
        .pool.map(d => d.id)
        .sort(),
      [a.device?.id, got.devices[0]?.id].sort(),
    );
  } finally {
    w.close();
  }
});

test('a run killed while a borrow created a simulator leaves a reservation the sweep drops, saying creating it was interrupted', async () => {
  const w = world({ poolSize: 2 });
  try {
    const a = await lane(w, 'a');
    const run = w.procs.spawn('exec');
    const reservation = 'agentlane-pool-dead01';
    const db = new DatabaseSync(databasePath(w.dir));
    try {
      const own = db.prepare('SELECT * FROM devices WHERE claim_id = ?').get(a.id);
      assert.ok(own);
      db.prepare(
        `INSERT INTO devices (name, platform, device_id, device_type, device_type_name, runtime, runtime_name,
           creator_pid, creator_start, claim_id, created_at)
         VALUES (?, 'ios', NULL, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      ).run(
        reservation,
        String(own.device_type),
        String(own.device_type_name),
        String(own.runtime),
        String(own.runtime_name),
        run.pid,
        run.start,
        w.clock.now(),
      );
    } finally {
      db.close();
    }
    w.procs.kill(run.pid);

    const swept = await runSweep(sweepDeps(w));
    assert.deepEqual(swept.recovered, [`dropped the reservation for ${reservation}, left when creating it was interrupted`]);
    assert.equal(
      w
        .registry()
        .status()
        .pool.some(d => d.name === reservation),
      false,
    );
  } finally {
    w.close();
  }
});

test('a dead run whose borrowed simulator no longer exists is forgotten', async () => {
  const w = world();
  try {
    const a = await lane(w, 'a');
    const { run, registry } = runOn(w);
    const [gone] = registry.borrow(refOf(a), 1).devices;
    assert.ok(gone);
    w.devices.delete(gone.id);
    w.procs.kill(run.pid);
    const b = await w.registry().claim(w.request(w.procs.owner(), w.folder('b')));
    assert.ok(
      b.notes.includes(
        `forgot pool simulator ${gone.name}: it no longer exists, and the run that borrowed it for lane ${a.id} (pid ${String(run.pid)}) has ended`,
      ),
      b.notes.join('\n'),
    );
    assert.deepEqual(leases(w), []);
  } finally {
    w.close();
  }
});

test("a live run keeps its borrowed simulators through the sweep's park and reap of another lane, other claims, the park of its own lane and the end of its own lane", async () => {
  const w = world({ poolSize: 6 });
  try {
    const aOwner = w.procs.owner();
    const a = (await w.registry().claim(w.request(aOwner, w.folder('a')))).lane;
    const dOwner = w.procs.owner();
    await w.registry().claim(w.request(dOwner, fs.realpathSync(w.folder('d'))));
    const { registry } = runOn(w);
    const got = registry.borrow(refOf(a), 2);
    const ids = got.devices.map(d => d.id).sort();
    for (const id of ids) w.devices.setBooted(id, true);
    const kept = (when: string) => {
      assert.deepEqual(
        borrowed(w).map(d => [d.id, d.borrow?.lane, d.state]),
        ids.map(id => [id, a.id, 'booted']),
        when,
      );
      assert.deepEqual(
        w.devices.calls.filter(c => ids.some(id => c.includes(id)) && !c.startsWith('create')),
        [],
        when,
      );
    };

    w.procs.kill(dOwner.process?.pid ?? 0);
    await w.clock.advance(OWNER_CHECK_MS);
    const found = await runSweep(sweepDeps(w));
    assert.equal(found.found.length, 1);
    assert.equal(found.outcomes[0]?.kind, 'parked');
    kept('after the sweep parked a lane whose owner died');
    await w.clock.advance(RETURN_WINDOW_MS + MINUTE_MS);
    const reaped = await runSweep(sweepDeps(w));
    assert.equal(reaped.reaps[0]?.kind, 'ended');
    kept('after the sweep ended that lane');

    await lane(w, 'e');
    kept('after another lane claimed');
    assert.ok(parkNow(w.registry(), refOf(a)));
    assert.equal(
      w
        .registry()
        .status()
        .lanes.find(l => l.id === a.id)?.device,
      null,
    );
    kept('after its own lane was parked');
    w.registry().release(refOf(a), aOwner);
    kept('after its own lane ended');
    assert.match(
      renderStatus(w.registry().status()),
      new RegExp(
        `\n  ${got.devices[0]?.name ?? ''}  iPhone 17, iOS 26\\.5  ${got.devices[0]?.id ?? ''}  borrowed for lane ${a.id} \\(ended\\) by pid \\d+  booted\n`,
      ),
    );

    assert.equal(registry.returnBorrowed().length, 2);
    assert.deepEqual(borrowed(w), []);
    for (const id of ids) assert.equal(w.devices.all().find(d => d.id === id)?.booted, false);
  } finally {
    w.close();
  }
});

test("the borrowing process's own claims, cancels and settles leave its borrowed simulators lent", async () => {
  const w = world();
  try {
    const a = await lane(w, 'a');
    const { registry } = runOn(w);
    const ids = registry
      .borrow(refOf(a), 2)
      .devices.map(d => d.id)
      .sort();
    await registry.claim(w.request(w.procs.owner(), w.folder('own')));
    assert.equal(registry.cancelPending(), null);
    registry.settleOwn();
    assert.deepEqual(
      borrowed(w).map(d => d.id),
      ids,
    );
    assert.deepEqual(deviceCalls(w, 'shutdown'), []);
  } finally {
    w.close();
  }
});

test('a borrow whose create fails keeps what it lent, says why, and leaves no reservation behind', async () => {
  const w = world();
  try {
    const a = await lane(w, 'a');
    const [spare] = await freeSimulators(w, [{}]);
    w.devices.failCreate = true;
    const got = runOn(w).registry.borrow(refOf(a), 3);
    assert.deepEqual(
      got.devices.map(d => d.id),
      [spare],
    );
    assert.deepEqual(got.short, { limit: 'create-failed', reason: 'could not create a simulator: create failed (fake)' });
    assert.ok(
      w
        .registry()
        .status()
        .pool.every(d => d.state !== 'creating'),
    );
    assert.equal(
      readRegistry(w.dir, db => Number(db.prepare('SELECT COUNT(*) AS n FROM devices WHERE device_id IS NULL').get()?.n)),
      1,
      'only the stand-in for the lent simulator',
    );
  } finally {
    w.close();
  }
});

test('a borrow that cannot record the simulators it created, the registry staying locked, says why in one line naming the holder', async () => {
  const w = world({ poolSize: 4 });
  let blocker: DatabaseSync | null = null;
  try {
    const a = await lane(w, 'a');
    w.devices.during = call => {
      if (call !== 'create' || blocker) return;
      blocker = new DatabaseSync(databasePath(w.dir));
      blocker.exec('BEGIN IMMEDIATE');
    };
    const got = w.registry({ self: w.procs.spawn('exec'), lockWaitMs: 50 }).borrow(refOf(a), 1);
    w.devices.during = null;
    assert.deepEqual(got.devices, []);
    assert.equal(got.short?.limit, 'create-failed');
    const reason = got.short.reason;
    assert.ok(!reason.includes('\n'), reason);
    assert.match(
      reason,
      new RegExp(
        `^could not record the simulators it created: the registry in .* stayed locked for 0s; held by ${TOOL} lending pool devices to a run, on lane ${a.id}, pid \\d+ running .*; they go back to the pool as free devices$`,
      ),
    );
  } finally {
    (blocker as DatabaseSync | null)?.close();
    w.close();
  }
});

test('a process blocked behind a borrow or a return is told which one holds the registry', async () => {
  const w = world({ poolSize: 4 });
  try {
    const a = await lane(w, 'a');
    const run = w.procs.spawn('exec');
    const holderSeenWhenBlocked = (): string => {
      const blocker = new DatabaseSync(databasePath(w.dir));
      blocker.exec('BEGIN IMMEDIATE');
      try {
        w.registry({ lockWaitMs: 50 }).touch(refOf(a), 'test');
      } catch (error) {
        assert.ok(error instanceof Refusal && error.code === 'registry-busy', String(error));
        return error.holders[0]?.who ?? '';
      } finally {
        blocker.close();
      }
      assert.fail('the touch was not blocked');
    };

    assert.equal(w.registry({ self: run }).borrow(refOf(a), 1).devices.length, 1);
    assert.match(
      holderSeenWhenBlocked(),
      new RegExp(`^${TOOL} lending pool devices to a run, on lane ${a.id}, pid \\d+ running `),
    );
    assert.equal(w.registry({ self: run }).returnBorrowed().length, 1);
    assert.match(holderSeenWhenBlocked(), new RegExp(`^${TOOL} giving back borrowed pool devices, pid \\d+ running `));
  } finally {
    w.close();
  }
});

test('a borrow lends nothing, and says why, to a lane with no device; asks for a whole number; and refuses an ended lane or a wrong token', async () => {
  const w = world();
  try {
    const none = (await w.registry().claim(w.request(w.procs.owner(), w.folder('web'), { device: null }))).lane;
    const { registry } = runOn(w);
    assert.equal(registry.borrow(refOf(none), 2).short?.limit, 'no-device');
    assert.deepEqual(registry.borrow(refOf(none), 0), { devices: [], short: null, notes: [] });
    for (const count of [-1, 1.5]) assert.throws(() => registry.borrow(refOf(none), count), UsageError);
    assert.throws(() => registry.borrow({ id: none.id, token: 'not-its-token' }, 1), { code: 'token-mismatch' });
    w.registry().releaseOwn(none.owner, null);
    assert.throws(() => registry.borrow(refOf(none), 1), { code: 'lane-gone' });
    assert.deepEqual(leases(w), []);
  } finally {
    w.close();
  }
});

test('borrowing keeps the registry at format 1, and registries 0.5.1 and 0.1.3 wrote open, gain the lane column, and lend', async () => {
  for (const fixture of ['registry-0.5.1.sql', 'registry-0.1.3.sql']) {
    const w = world();
    try {
      fs.mkdirSync(w.dir, { recursive: true });
      const old = new DatabaseSync(databasePath(w.dir));
      old.exec(fs.readFileSync(path.join(FIXTURES, fixture), 'utf8'));
      old.exec('PRAGMA user_version = 1');
      old.close();

      const a = await lane(w, 'a');
      const { registry } = runOn(w);
      const got = registry.borrow(refOf(a), 1);
      assert.equal(got.devices.length, 1, fixture);
      assert.deepEqual(leases(w), [{ work: 'borrow', lane: a.id }], fixture);
      assert.deepEqual(registry.returnBorrowed(), [got.devices[0]?.name], fixture);
      readRegistry(w.dir, db => {
        assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, SCHEMA_VERSION, fixture);
        assert.equal(SCHEMA_VERSION, 1);
        assert.ok(
          db
            .prepare("SELECT name FROM pragma_table_info('device_leases')")
            .all()
            .some(r => r.name === 'lane'),
          fixture,
        );
      });
    } finally {
      w.close();
    }
  }
});

test('a borrow that cannot list the simulators lends nothing and says why', async () => {
  const w = world();
  try {
    const a = await lane(w, 'a');
    await freeSimulators(w, [{}]);
    w.devices.failList = true;
    const got = runOn(w).registry.borrow(refOf(a), 1);
    assert.deepEqual(got.devices, []);
    assert.deepEqual(got.short, { limit: 'unlisted', reason: 'could not list the simulators: list failed (fake)' });
    assert.deepEqual(leases(w), []);
  } finally {
    w.close();
  }
});

async function emulatorLane(w: World, folder: string, device: Partial<DeviceRequest> = {}): Promise<Lane> {
  const owner = w.procs.owner();
  const out = await w.registry().claim(w.request(owner, w.folder(folder), { device: { platform: 'android', ...device } }));
  return out.lane;
}

/** Leaves a free pool emulator of each of `kinds` behind: each is made for a lane that is then released. */
async function freeEmulators(w: World, kinds: readonly { deviceType?: string; runtime?: string }[]): Promise<string[]> {
  const owner = w.procs.owner();
  const made: string[] = [];
  for (const [i, kind] of kinds.entries()) {
    const out = await w
      .registry()
      .claim(w.request(owner, w.folder(`free-emulator-${String(i)}`), { device: { platform: 'android', ...kind } }));
    made.push(out.lane.device?.id ?? '');
  }
  w.registry().releaseOwn(owner, null);
  return made;
}

/** The ports of every emulator console and adb pair but those of `consolePorts`, as a probe finding them listening. */
function onlyPairs(...consolePorts: number[]): Set<number> {
  return new Set(emulatorPorts().filter(p => !consolePorts.some(c => p === c || p === c + 1)));
}

function leasedPorts(w: World): (number | null)[] {
  return readRegistry(w.dir, db =>
    db
      .prepare('SELECT console_port FROM device_leases ORDER BY since, reservation')
      .all()
      .map(r => (r.console_port === null ? null : Number(r.console_port))),
  );
}

function emulatorCalls(w: World, verb: string): string[] {
  return w.emulators.calls.filter(c => c.startsWith(`${verb} `));
}

/** Boots each lent emulator on the console port the borrow held for it, as exec does. */
async function bootLent(w: World, devices: readonly { id: string; serial: string | null }[]): Promise<void> {
  for (const d of devices) await w.emulators.boot(d.id, consolePortOf(d.serial) ?? undefined);
}

test("an emulator borrow lends free emulators of the lane's exact device profile and system image first, then creates them, each with a console and adb port pair of its own that nothing else holds or listens on", async () => {
  const w = world({ emulatorPoolSize: 6, memoryBudgetMb: 6 * DEVICE_MEMORY_MB.android });
  try {
    const a = await emulatorLane(w, 'a');
    const own = consolePortOf(a.device?.serial);
    assert.equal(own, 5584, "the lane's own emulator has the highest pair");
    const [matchOne = '', matchTwo = '', pixel7, older] = await freeEmulators(w, [
      {},
      {},
      { deviceType: 'pixel_7' },
      { runtime: 'android-35' },
    ]);
    w.probe.busy.add(5583);
    const listening = await w.probe.listening(emulatorPorts());
    const { registry } = runOn(w);
    const created = emulatorCalls(w, 'create').length;

    const one = registry.borrow(refOf(a), 1, listening);
    const [first] = one.devices;
    assert.equal(one.devices.length, 1);
    assert.ok(first && [matchOne, matchTwo].includes(first.id), 'a free match');
    assert.equal(first.serial, 'emulator-5580', 'on the highest pair no lane holds and nothing listens on');
    assert.equal(one.short, null);
    assert.equal(emulatorCalls(w, 'create').length, created);

    const more = registry.borrow(refOf(a), 3, listening);
    assert.equal(more.devices.length, 2);
    const [second, made] = more.devices;
    const other = first.id === matchOne ? matchTwo : matchOne;
    assert.deepEqual([second?.id, second?.serial], [other, 'emulator-5578']);
    assert.ok(made, 'a third was lent');
    assert.equal(made.serial, 'emulator-5576');
    assert.ok(![matchOne, matchTwo, pixel7, older].includes(made.id), 'the third was made');
    assert.deepEqual(emulatorCalls(w, 'create').length, created + 1);
    assert.deepEqual(more.short, {
      limit: 'pool-full',
      reason: `no other ${a.device?.deviceTypeName ?? ''}, ${a.device?.runtimeName ?? ''} emulator is free, and the pool has no room for another: 6 of at most 6 emulators`,
    });
    for (const d of [...one.devices, ...more.devices]) {
      assert.deepEqual([d.platform, d.deviceType, d.runtime], ['android', a.device?.deviceType, a.device?.runtime]);
    }
    assert.deepEqual(leasedPorts(w).sort(), [5576, 5578, 5580]);
    assert.deepEqual(
      w
        .registry()
        .status()
        .pool.filter(d => d.id === pixel7 || d.id === older)
        .map(d => [d.laneId, d.borrow]),
      [
        [null, null],
        [null, null],
      ],
      'emulators of another profile or system image stay free',
    );

    const report = w.registry().status();
    assert.deepEqual(
      report.pool
        .filter(d => d.borrow !== null)
        .map(d => [d.id, d.borrow?.lane, d.borrow?.serial])
        .sort(),
      [
        [first.id, a.id, 'emulator-5580'],
        [other, a.id, 'emulator-5578'],
        [made.id, a.id, 'emulator-5576'],
      ].sort(),
    );
    const text = renderStatus(report);
    assert.match(text, new RegExp(`borrowed for lane ${a.id} by pid \\d+, adb serial emulator-5580  `));
    assert.match(text, /^pool: 0 of 5 simulators, 6 of 6 emulators; claimed and borrowed devices use 18 of 27 GB;/m);
  } finally {
    w.close();
  }
});

test('a claim while emulators are lent gets a console and adb port pair none of them holds, and none of the lent emulators', async () => {
  const w = world();
  try {
    const a = await emulatorLane(w, 'a');
    const got = runOn(w).registry.borrow(refOf(a), 2);
    await bootLent(w, got.devices);
    const lent = got.devices.map(d => d.serial ?? '');
    assert.deepEqual(lent, ['emulator-5582', 'emulator-5580']);
    const b = await emulatorLane(w, 'b');
    assert.equal(b.device?.serial, 'emulator-5578');
    assert.ok(!got.devices.some(d => d.id === b.device?.id));
    assert.deepEqual(
      borrowed(w)
        .map(d => [d.state, d.borrow?.serial])
        .sort(),
      [
        ['booted', 'emulator-5580'],
        ['booted', 'emulator-5582'],
      ],
    );
    assert.deepEqual(
      emulatorCalls(w, 'emu').filter(c => lent.some(s => c.endsWith(` ${s}`))),
      [],
      'no lent emulator was stopped',
    );
  } finally {
    w.close();
  }
});

test('an emulator borrow with no free console and adb port pair lends none and makes none, and with fewer pairs than asked lends that many, and says so', async () => {
  const w = world();
  try {
    const a = await emulatorLane(w, 'a');
    await freeEmulators(w, [{}]);
    const { registry } = runOn(w);
    const created = emulatorCalls(w, 'create').length;

    const none = registry.borrow(refOf(a), 2, new Set(emulatorPorts()));
    assert.deepEqual(none.devices, []);
    assert.deepEqual(none.short, {
      limit: 'ports-exhausted',
      reason: 'no emulator console and adb port pair is free in 5554-5585, the only ports a running adb server scans',
    });
    assert.deepEqual(leases(w), []);

    w.emulators.addByHand('Pixel_8_by_hand', true, w.emulators.resolveSpec({}), 5560);
    const byHand = registry.borrow(refOf(a), 2, onlyPairs(5560));
    assert.deepEqual(byHand.devices, [], 'an emulator started outside the registry holds its pair');
    assert.equal(byHand.short?.limit, 'ports-exhausted');

    const some = registry.borrow(refOf(a), 2, onlyPairs(5560, 5558));
    assert.deepEqual(
      some.devices.map(d => d.serial),
      ['emulator-5558'],
    );
    assert.deepEqual(some.short, {
      limit: 'ports-exhausted',
      reason: 'no other emulator console and adb port pair is free in 5554-5585, the only ports a running adb server scans',
    });
    assert.equal(emulatorCalls(w, 'create').length, created, 'no emulator was made without a pair to lend it on');
  } finally {
    w.close();
  }
});

test('an emulator a borrow made, whose last port pair another run took meanwhile, stays in the pool free, and the borrow says why', async () => {
  const w = world();
  try {
    const a = await emulatorLane(w, 'a');
    const b = await emulatorLane(w, 'b', { deviceType: 'pixel_7' });
    const [spare] = await freeEmulators(w, [{ deviceType: 'pixel_7' }]);
    const listening = onlyPairs(5560);
    const other = runOn(w);
    let raced: string[] = [];
    w.emulators.during = call => {
      if (call !== 'create' || raced.length > 0) return;
      raced = other.registry.borrow(refOf(b), 1, listening).devices.map(d => `${d.id} ${d.serial ?? ''}`);
    };
    const got = runOn(w).registry.borrow(refOf(a), 1, listening);
    w.emulators.during = null;
    assert.deepEqual(raced, [`${spare ?? ''} emulator-5560`], 'the other run took the last pair');
    assert.deepEqual(got.devices, []);
    assert.deepEqual(got.short, {
      limit: 'ports-exhausted',
      reason: 'no emulator console and adb port pair is free in 5554-5585, the only ports a running adb server scans',
    });
    const made = emulatorCalls(w, 'create').at(-1)?.split(' ')[1] ?? '';
    assert.deepEqual(
      w
        .registry()
        .status()
        .pool.filter(d => d.id === made)
        .map(d => [d.laneId, d.borrow, d.state]),
      [[null, null, 'shutdown']],
      'the emulator it made is free in the pool',
    );
    assert.deepEqual(leasedPorts(w), [5560]);
  } finally {
    w.close();
  }
});

test('a borrow that the pool had room to make one emulator for, whose last port pair another run took meanwhile, names the missing pair, not the full pool', async () => {
  const w = world({ emulatorPoolSize: 4 });
  try {
    const a = await emulatorLane(w, 'a');
    const b = await emulatorLane(w, 'b', { deviceType: 'pixel_7' });
    await freeEmulators(w, [{ deviceType: 'pixel_7' }]);
    const listening = onlyPairs(5560);
    const other = runOn(w);
    let raced = 0;
    w.emulators.during = call => {
      if (call !== 'create' || raced > 0) return;
      raced = other.registry.borrow(refOf(b), 1, listening).devices.length;
    };
    const got = runOn(w).registry.borrow(refOf(a), 2, listening);
    w.emulators.during = null;
    assert.equal(raced, 1, 'the other run took the last pair');
    assert.deepEqual(got.devices, []);
    assert.deepEqual(got.short, {
      limit: 'ports-exhausted',
      reason: 'no emulator console and adb port pair is free in 5554-5585, the only ports a running adb server scans',
    });
  } finally {
    w.close();
  }
});

test('a simulator a borrow made, whose pool record was dropped meanwhile, is not lent, and the borrow says so without naming emulator ports', async () => {
  const w = world({ poolSize: 4 });
  try {
    const a = await lane(w, 'a');
    w.devices.during = call => {
      if (call !== 'create') return;
      const db = new DatabaseSync(databasePath(w.dir));
      try {
        db.prepare('DELETE FROM devices WHERE device_id IS NULL').run();
      } finally {
        db.close();
      }
    };
    const got = runOn(w).registry.borrow(refOf(a), 1);
    w.devices.during = null;
    assert.deepEqual(got.devices, []);
    assert.deepEqual(got.short, {
      limit: 'create-failed',
      reason: 'the pool record of a simulator it created was dropped while it was being created, so it was not lent',
    });
    assert.ok(
      got.notes.some(n => n.includes('its reservation had been dropped')),
      got.notes.join('\n'),
    );
  } finally {
    w.close();
  }
});

test('lending and making emulators to lend count against the memory budget at their own size', async () => {
  const w = world({ memoryBudgetMb: 2 * DEVICE_MEMORY_MB.android });
  try {
    const a = await emulatorLane(w, 'a');
    const got = runOn(w).registry.borrow(refOf(a), 2);
    assert.equal(got.devices.length, 1, "memory for one beside the lane's own");
    assert.deepEqual(got.short, {
      limit: 'memory-budget',
      reason: 'the memory budget allows no more emulators: 9 GB of 9 GB in use',
    });
  } finally {
    w.close();
  }
});

test('an emulator borrow lends nothing while a lane is queued for a device, even with a matching emulator free, and that lane gets it', async () => {
  const w = world({ emulatorPoolSize: 2 });
  try {
    const a = await emulatorLane(w, 'a');
    const bOwner = w.procs.owner();
    const b = await w.registry().claim(w.request(bOwner, w.folder('b'), { device: { platform: 'android' } }));
    const waiting = waitForStep('claim:waiting');
    const claim = w
      .registry({ onStep: waiting.onStep })
      .claim(w.request(w.procs.owner(), w.folder('c'), { device: { platform: 'android' }, waitMs: 60_000 }));
    await waiting.reached;
    w.registry().release(refOf(b.lane), bOwner);

    const got = runOn(w).registry.borrow(refOf(a), 1);
    assert.deepEqual(got.devices, []);
    assert.equal(got.short?.limit, 'queued');
    assert.equal(queueLength(w), 1);
    assert.deepEqual(leasedPorts(w), []);

    await w.clock.advance(500);
    const c = await claim;
    assert.equal(c.lane.device?.id, b.lane.device?.id);
  } finally {
    w.close();
  }
});

test('a run that dies without giving back has its emulators and their port pairs taken back by the next claim or release: shut down through adb, not deleted', async () => {
  for (const next of ['claim', 'release'] as const) {
    const w = world({ emulatorPoolSize: 3 });
    try {
      const aOwner = w.procs.owner();
      const a = (await w.registry().claim(w.request(aOwner, w.folder('a'), { device: { platform: 'android' } }))).lane;
      const { run, registry } = runOn(w);
      const got = registry.borrow(refOf(a), 2);
      assert.equal(got.devices.length, 2);
      await bootLent(w, got.devices);
      const serials = got.devices.map(d => d.serial ?? '');
      w.procs.kill(run.pid);

      const notes: string[] = [];
      const ended = `the run that borrowed it for lane ${a.id} (pid ${String(run.pid)}) ended without giving it back`;
      if (next === 'claim') {
        const b = await w.registry().claim(w.request(w.procs.owner(), w.folder('b'), { device: { platform: 'android' } }));
        notes.push(...b.notes);
        assert.ok(
          got.devices.some(d => d.id === b.lane.device?.id),
          'the new lane got an emulator taken back',
        );
        assert.ok(serials.includes(b.lane.device?.serial ?? ''), "and one of the run's port pairs");
      } else {
        w.registry().release(refOf(a), aOwner, notes);
      }
      for (const d of got.devices)
        assert.ok(notes.includes(`took back pool emulator ${d.name} to shut it down: ${ended}`), notes.join('\n'));
      assert.deepEqual(emulatorCalls(w, 'emu').filter(c => serials.some(s => c === `emu kill ${s}`)).length, 2);
      assert.deepEqual(emulatorCalls(w, 'delete'), []);
      assert.deepEqual(borrowed(w), []);
      assert.deepEqual(leases(w), []);
    } finally {
      w.close();
    }
  }
});

test('a return shuts each lent emulator down through adb on its serial, frees its port pair, and puts it back free', async () => {
  const w = world();
  try {
    const a = await emulatorLane(w, 'a');
    const { registry } = runOn(w);
    const got = registry.borrow(refOf(a), 2);
    await bootLent(w, got.devices);
    const serials = got.devices.map(d => d.serial ?? '').sort();
    assert.deepEqual(serials, ['emulator-5580', 'emulator-5582']);
    assert.deepEqual(registry.returnBorrowed().sort(), got.devices.map(d => d.name).sort());
    assert.deepEqual(
      emulatorCalls(w, 'emu')
        .filter(c => serials.some(s => c.endsWith(` ${s}`)))
        .sort(),
      serials.map(s => `emu kill ${s}`),
    );
    assert.deepEqual(leasedPorts(w), []);
    assert.deepEqual(borrowed(w), []);
    for (const d of got.devices) assert.equal(w.emulators.all().find(x => x.id === d.id)?.booted, false);
    const again = runOn(w).registry.borrow(refOf(a), 2);
    assert.deepEqual(again.devices.map(d => d.serial).sort(), serials, 'the pairs are free again');
  } finally {
    w.close();
  }
});
