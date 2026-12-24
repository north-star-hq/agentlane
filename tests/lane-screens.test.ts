import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { browserPaths } from '../src/browser/paths.ts';
import type { Ran } from '../src/driver/exec.ts';
import { enginePaths, ensurePrivateDir } from '../src/driver/paths.ts';
import type { EvidenceSystem } from '../src/evidence/device.ts';
import { laneEvidence } from '../src/evidence/evidence.ts';
import { writeInProgress } from '../src/evidence/files.ts';
import { guard } from '../src/plugin/guard.ts';
import { runHookCommand, SESSION_END_OWNER_ENV } from '../src/plugin/hook-cli.ts';
import { DEFAULT_CONFIG, MINUTE_MS, type RegistryConfig } from '../src/registry/config.ts';
import { OWNER_CHECK_MS, RETURN_WINDOW_MS } from '../src/registry/owner-checks.ts';
import { ownerKey, type Owner } from '../src/registry/owner.ts';
import { databasePath } from '../src/registry/paths.ts';
import { Refusal, UsageError } from '../src/registry/refusal.ts';
import type { LaneScreen } from '../src/registry/screens.ts';
import { laneLastCall, recordCall } from '../src/registry/touch.ts';
import type { Lane, LaneRef } from '../src/registry/types.ts';
import { runRegistryCommand, type CliDeps } from '../src/registry-cli.ts';
import { realServiceSystem } from '../src/services/system.ts';
import { laneDir, readUpRecord, writeOnRecord, writeUpRecord, type OnRecord } from '../src/up/lane-files.ts';
import { runSweep, sweepDue, type SweepReport } from '../src/up/sweep.ts';
import { enterLane } from '../src/up/wake.ts';
import { FakeAdb } from './devices/fake-adb.ts';
import { FakeSim } from './devices/fake.ts';
import { FakeBrowser } from './support/fake-browser.ts';
import { tempDir } from './support/fakes.ts';
import { portBlock } from './support/ports.ts';
import { readRegistry } from './support/registry-read.ts';
import { world as fakeWorld, type World } from './support/world.ts';

const BUNDLE = 'com.example.fake';
const RECORDER = 'recordVideo';
const PARK_MS = 30 * MINUTE_MS;
const PORTS = await portBlock();

function world(config: Partial<RegistryConfig> = {}): World {
  const block = (from: number, count: number) => ({ first: PORTS + from, last: PORTS + from + count - 1 });
  const blocks = { ...DEFAULT_CONFIG.blocks, metro: block(0, 8), api: block(8, 8), browser: block(16, 16) };
  const w = fakeWorld({ blocks, ...config });
  w.procs.recycle(process.pid);
  return w;
}

function refOf(lane: Lane): LaneRef {
  return { id: lane.id, token: lane.token };
}

function claude(w: World, session: string): Owner {
  return { kind: 'claude', process: w.procs.spawn('claude'), sessionId: session, threadId: null };
}

function lines(file: string): string[] {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n') : [];
}

/** xcrun and adb as device evidence runs them: recorders that run until they are interrupted. */
class Recorders implements EvidenceSystem {
  readonly running = new Set<number>();

  run(): Promise<Ran> {
    return Promise.resolve({ code: 0, signal: null, stdout: '', stderr: '', error: undefined });
  }

  start(): number | undefined {
    return undefined;
  }

  commandOf(pid: number): string | undefined {
    return this.running.has(pid) ? RECORDER : undefined;
  }

  startTimes(pids: readonly number[]): ReadonlyMap<number, string> {
    return new Map(pids.filter(pid => this.running.has(pid)).map(pid => [pid, 'started']));
  }

  signal(pid: number): void {
    this.running.delete(pid);
  }
}

const started: ChildProcess[] = [];

after(() => {
  for (const driver of started) driver.kill('SIGKILL');
});

/** Starts a process that stands in for the driver of the row `id`, holding its lock until it is stopped. */
function startDriver(w: World, id: string): ChildProcess {
  const driver = spawn('sleep', ['60'], { stdio: 'ignore' });
  started.push(driver);
  const { pid } = driver;
  assert.ok(pid);
  const { dir, lock } = enginePaths(w.dir, id);
  ensurePrivateDir(dir);
  fs.writeFileSync(lock, JSON.stringify(w.procs.recycle(pid)));
  driver.once('exit', () => {
    w.procs.kill(pid);
  });
  return driver;
}

/** An iPhone lane `up` brought up, with an emulator called android, an iPhone called small and a browser called seller. */
interface Several {
  w: World;
  owner: Owner;
  folder: string;
  lane: Lane;
  android: LaneScreen;
  small: LaneScreen;
  sim: FakeSim;
  adb: FakeAdb;
  browser: FakeBrowser;
  recorders: Recorders;
  drivers: ChildProcess[];
  hooks: string;
  sweep: () => Promise<SweepReport>;
  cli: (command: string, args: string[]) => Promise<{ code: number; out: string }>;
  deps: CliDeps;
  screens: () => string[];
  held: () => string[];
}

async function several(w: World, owner: Owner = claude(w, 'session-1')): Promise<Several> {
  const folder = fs.realpathSync(w.folder('project'));
  const hooks = path.join(tempDir('screens-hooks'), 'hooks.log');
  const config = path.join(folder, 'agentlane.json');
  fs.writeFileSync(
    config,
    JSON.stringify({
      app: { platform: 'ios', bundleId: BUNDLE, scheme: 'fakeapp', launch: 'bundler-pin', output: 'build/Fake.app' },
      services: {
        metro: { type: 'metro', start: 'exec node metro.mjs', ready: { kind: 'http', path: '/status' } },
        api: { type: 'api', start: 'exec node api.mjs', ready: { kind: 'http', path: '/' }, dial: { argument: '-apiBaseUrl' } },
      },
      hooks: { build: 'true', teardown: `echo "teardown $AGENTLANE_LANE" >> '${hooks}'` },
    }),
  );
  const { lane } = await w.registry().claim(w.request(owner, folder, { boot: true }));
  const add = async (name: string, device: 'ios' | 'android') =>
    (await w.registry().addScreen(refOf(lane), { name, device: { platform: device }, boot: true })).screen;
  const android = await add('android', 'android');
  const small = await add('small', 'ios');
  const seller = (await w.registry().addScreen(refOf(lane), { name: 'seller', browser: { driver: 'playwright' } })).screen;

  const sim = new FakeSim();
  const pinned = { version: 1, lane: lane.id, config, bundleId: BUNDLE, launch: 'bundler-pin', updatedAt: 0 } as const;
  for (const phone of [lane.device, small.row.device]) {
    sim.addDevice(phone?.id ?? '', 'Booted', phone?.name);
    const app = sim.install(BUNDLE, phone?.id ?? '');
    app.defaults.set('RCT_jsLocation', 'localhost:1');
    app.defaults.set('apiBaseUrl', 'http://localhost:2');
  }
  writeUpRecord(laneDir(w.dir, lane.id), { ...pinned, platform: 'ios', platforms: ['ios'], pinned: true });
  const record = (screen: LaneScreen, extra: Partial<OnRecord>) => {
    const { name, row } = screen;
    writeOnRecord(laneDir(w.dir, row.id), { ...pinned, name, appName: null, platform: 'ios', pinned: true, ...extra });
  };
  record(small, {});
  record(android, { platform: 'android', pinned: false, reversed: [PORTS + 8] });
  const adb = new FakeAdb(android.row.device?.serial ?? '');
  adb.reverseRules.set(PORTS + 8, PORTS + 8);

  const browser = new FakeBrowser(tempDir('screens-browser'));
  const { profile } = browserPaths(w.dir, seller.row.id, seller.row.browser?.session ?? '');
  browser.add({ pid: 7_100_000, ppid: 1, pgid: 7_100_000, args: `/browsers/chrome --user-data-dir=${profile}` });
  const recorders = new Recorders();
  for (const [at, { id, device }] of [lane, android.row, small.row].entries()) {
    const evidence = laneEvidence(w.dir, id);
    const file = path.join(evidence, 'video.mp4');
    fs.mkdirSync(evidence, { recursive: true });
    fs.writeFileSync(file, 'video');
    recorders.running.add(8_000_000 + at);
    writeInProgress(evidence, 'video', {
      version: 1,
      target: 'device',
      startedAt: w.clock.now(),
      file,
      pid: 8_000_000 + at,
      command: RECORDER,
      platform: device?.platform ?? 'ios',
      device: device?.serial ?? device?.id ?? '',
    });
  }
  const drivers = [lane, android.row, small.row].map(({ id }) => startDriver(w, id));
  const tools = {
    processes: w.procs,
    system: realServiceSystem,
    clock: w.clock,
    ports: w.probe,
    devices: { ios: w.devices, android: w.emulators },
    browser,
    evidence: recorders,
    sim,
    adb: () => adb,
  };
  const env = { AGENTLANE_STATE_DIR: w.dir, PATH: process.env.PATH, HOME: tempDir('screens-home') };
  const out: string[] = [];
  const say = (text: string) => out.push(text);
  const session = { CLAUDE_CODE_SESSION_ID: owner.sessionId ?? '', CLAUDE_PID: String(owner.process?.pid ?? 0) };
  const deps: CliDeps = { ...tools, env: { ...env, ...session }, cwd: folder, stdout: say, stderr: say };
  return {
    w,
    owner,
    folder,
    lane,
    android,
    small,
    sim,
    adb,
    browser,
    recorders,
    drivers,
    hooks,
    deps,
    sweep: () => runSweep({ ...tools, dir: w.dir, env, config: w.config, self: w.procs.spawn(), makesTemplates: false }),
    cli: async (command, args) => {
      out.length = 0;
      const code = await runRegistryCommand(command, args, deps);
      return { code, out: out.join('') };
    },
    screens: () =>
      w
        .registry()
        .screens(lane.id)
        .map(s => `${s.name} ${s.state}`),
    held: () =>
      readRegistry(w.dir, db =>
        db
          .prepare('SELECT name FROM devices WHERE claim_id IS NOT NULL')
          .all()
          .map(r => String(r.name)),
      ),
  };
}

/**
 * How long each row of the lane has gone unused, whether it is held, and its owner's pid, as the sweep of agentlane 0.8.0
 * or earlier reads them: it judges each row by itself, and parks or ends one that looks unused or without its owner.
 */
function judgedAlone(s: Several): { idle: number; held: boolean; owner: number }[] {
  const rows = readRegistry(s.w.dir, db =>
    db
      .prepare(
        `SELECT id, token, last_used_at, owner_pid, EXISTS (SELECT 1 FROM holds h WHERE h.claim_id = c.id
           AND h.owner_key = c.owner_key AND h.until > ?) AS held FROM claims c`,
      )
      .all(s.w.clock.now()),
  );
  return rows.map(r => {
    const row = { id: String(r.id), token: String(r.token), lastUsedAt: Number(r.last_used_at) };
    return { idle: s.w.clock.now() - laneLastCall(s.w.dir, row), held: r.held === 1, owner: Number(r.owner_pid) };
  });
}

const ALL_RUNNING = ['ios running', 'android running', 'seller running', 'small running'];
const ALL_AWAY = ['ios put away', 'android put away', 'seller put away', 'small put away'];

/** That no phone is held or left booted, nothing `up` wrote on one is left, and no row of the lane is. */
function assertNothingLeft(s: Several, how: string, kept: readonly string[] = []): void {
  assertPhonesClean(s, how, kept);
  const rows = readRegistry(s.w.dir, db =>
    ['claims', 'lane_screens', 'ports', 'browsers', 'parks', 'holds', 'owner_checks', 'device_leases'].flatMap(table =>
      db
        .prepare(`SELECT * FROM ${table}`)
        .all()
        .map(row => ({ table, row })),
    ),
  );
  assert.deepEqual(rows, [], `${how}: rows left behind`);
}

function driversRunning(s: Several): number {
  return s.drivers.filter(d => d.exitCode === null && d.signalCode === null).length;
}

function assertPhonesClean(s: Several, how: string, kept: readonly string[] = []): void {
  assert.deepEqual(s.held(), [], `${how}: a phone is still held`);
  const booted = [...s.w.devices.all(), ...s.w.emulators.all()].filter(d => d.booted).map(d => d.name);
  assert.deepEqual(booted, [], `${how}: a phone was left running`);
  assert.deepEqual([...s.adb.reverseRules], [], `${how}: an adb reverse rule was left`);
  assert.equal(driversRunning(s), 0, `${how}: a driver was left running`);
  assert.equal(s.recorders.running.size, 0, `${how}: a recording was left running`);
  assert.deepEqual(s.browser.table, [], `${how}: a browser was left running`);
  for (const id of [s.lane.device?.id, s.small.row.device?.id]) {
    const left = [
      ...(s.sim
        .get(id ?? '')
        .apps.get(BUNDLE)
        ?.defaults.keys() ?? []),
    ];
    assert.deepEqual(left, kept, `${how}: the app's defaults were left`);
  }
}

test('a phone added by name shares the lane, counts in the pool and the budget, and asking for it again gives the same one', async () => {
  const w = world({ memoryBudgetMb: 12_000 });
  try {
    const owner = w.procs.owner();
    const registry = w.registry();
    const { lane } = await registry.claim(w.request(owner, w.folder('a'), { boot: true }));
    registry.startResource(refOf(lane), {
      name: 'db',
      cwd: lane.worktree,
      teardown: 'true',
      timeoutMs: 1000,
      env: {},
      cleared: [],
      needs: [],
    });
    registry.finishResource(lane.id, 'db', { DATABASE_URL: 'file:db' });
    const first = await registry.addScreen(refOf(lane), { name: 'android', device: { platform: 'android' } });
    const again = await registry.addScreen(refOf(lane), { name: 'android', device: { platform: 'android' } });
    assert.deepEqual([first.created, again.created], [true, false]);
    assert.equal(again.screen.row.device?.id, first.screen.row.device?.id);
    assert.equal(first.lane.id, lane.id);
    assert.deepEqual(first.lane.ports, lane.ports);
    assert.deepEqual(first.lane.resources, [{ name: 'db', exports: { DATABASE_URL: 'file:db' } }]);

    const status = registry.status();
    assert.deepEqual(
      status.lanes.map(c => c.id),
      [lane.id],
      'a phone of a lane shows as a lane of its own',
    );
    assert.deepEqual(
      status.lanes[0]?.phonesAndBrowsers?.map(p => [p.name, p.state, p.device?.id]),
      [
        ['ios', 'running', lane.device?.id],
        ['android', 'running', first.screen.row.device?.id],
      ],
    );

    await w.registry().claim(w.request(w.procs.owner(), w.folder('b')));
    const before = readRegistry(w.dir, db => db.prepare('SELECT * FROM claims ORDER BY id').all());
    await assert.rejects(
      registry.addScreen(refOf(lane), { name: 'small', device: { platform: 'ios' } }),
      (error: unknown) =>
        error instanceof Refusal &&
        error.code === 'pool-busy' &&
        error.message.includes('11.4 GB of the 12 GB memory budget in use') &&
        error.message.includes(`android of lane ${lane.id}`) &&
        error.message.includes('release --on android'),
    );
    assert.deepEqual(
      readRegistry(w.dir, db => db.prepare('SELECT * FROM claims ORDER BY id').all()),
      before,
      'a refused phone changed a lane',
    );
    assert.equal(registry.status().queue.length, 0);
  } finally {
    w.close();
  }
});

test('a name the lane has for another platform, or for another type asked for exactly, is refused with the command that frees it', async () => {
  const w = world();
  try {
    const registry = w.registry();
    const { lane } = await registry.claim(w.request(w.procs.owner(), w.folder('a')));
    await registry.addScreen(refOf(lane), { name: 'seller', device: { platform: 'android' } });
    const refusals = [
      { name: 'seller', device: { platform: 'ios' as const } },
      { name: 'seller', browser: { driver: 'playwright' as const } },
      { name: 'seller', device: { platform: 'android' as const, deviceType: 'pixel_9', strict: true } },
    ];
    for (const request of refusals) {
      await assert.rejects(
        registry.addScreen(refOf(lane), request),
        (error: unknown) => error instanceof UsageError && error.message.includes('release --on seller'),
        JSON.stringify(request),
      );
    }
    assert.equal(registry.screens(lane.id).length, 2);
  } finally {
    w.close();
  }
});

test("a lane waiting for its first phone gets the one that frees before another lane's second phone does", async () => {
  const w = world({ poolSize: 2 });
  try {
    const owner = w.procs.owner();
    const { lane } = await w.registry().claim(w.request(owner, w.folder('a')));
    const other = w.procs.owner();
    const b = await w.registry().claim(w.request(other, w.folder('b')));
    const waiting = w.registry().claim(w.request(w.procs.owner(), w.folder('c'), { waitMs: 60_000 }));
    while (w.registry().status().queue.length === 0) await new Promise(resolve => setTimeout(resolve, 5));
    w.registry().release(refOf(b.lane), other);
    await assert.rejects(
      w.registry().addScreen(refOf(lane), { name: 'small', device: { platform: 'ios' } }),
      (error: unknown) => error instanceof Refusal && error.message.includes('1 lane waiting for a first phone goes first'),
    );
    await w.clock.advance(1000);
    assert.equal((await waiting).lane.device?.id, b.lane.device?.id);
  } finally {
    w.close();
  }
});

test('two calls adding the same name at once end with one phone', async () => {
  const w = world();
  try {
    const { lane } = await w.registry().claim(w.request(w.procs.owner(), w.folder('a')));
    const request = { name: 'android', device: { platform: 'android' as const } };
    const both = await Promise.all([w.registry().addScreen(refOf(lane), request), w.registry().addScreen(refOf(lane), request)]);
    assert.equal(new Set(both.map(b => b.screen.row.id)).size, 1);
    assert.equal(w.emulators.all().length, 1, 'the pool grew by a phone nobody uses');
  } finally {
    w.close();
  }
});

test('a lane whose calls all go to one of its phones keeps them all, and once nothing calls it each goes back and returns by itself', async () => {
  const w = world();
  try {
    const s = await several(w);
    for (let i = 0; i < 8; i++) {
      await w.clock.advance(5 * MINUTE_MS);
      recordCall(w.dir, refOf(s.android.row), w.clock.now());
      assert.deepEqual((await s.sweep()).outcomes, []);
    }
    assert.deepEqual(s.screens(), ALL_RUNNING, 'a phone was put away while its lane was in use');
    const inUse = { idle: 0, held: false, owner: s.owner.process?.pid ?? 0 };
    assert.deepEqual(judgedAlone(s), Array(4).fill(inUse), 'an older version would put a phone of a lane in use away');
    await w.clock.advance(5 * MINUTE_MS);
    w.registry().touch(refOf(s.small.row), 'tap');
    assert.deepEqual(judgedAlone(s), Array(4).fill(inUse));

    w.registry().keep(refOf(s.lane), 'demo', 60 * MINUTE_MS);
    assert.deepEqual(judgedAlone(s), Array(4).fill({ ...inUse, held: true }));
    await w.clock.advance(PARK_MS + MINUTE_MS);
    await s.sweep();
    assert.deepEqual(s.screens(), ALL_RUNNING, 'a held lane gave back a phone');

    await w.clock.advance(30 * MINUTE_MS);
    const report = await s.sweep();
    assert.deepEqual(
      report.outcomes.map(o => [o.kind, o.lane]),
      [['parked', s.lane.id]],
    );
    assert.deepEqual(s.screens(), ALL_AWAY);
    assertPhonesClean(s, 'park');
    assert.deepEqual(lines(s.hooks), [], 'parking ran the teardown hook');

    const { row, park } = w.registry().screens(s.lane.id)[1] ?? s.android;
    const self = w.procs.spawn();
    const entry = { stateDir: w.dir, processes: w.procs, clock: w.clock, self };
    const awake = await enterLane(entry, row, park, async () => {
      await w.registry({ self }).addScreen(refOf(s.lane), { name: 'android', device: { platform: 'android' } });
    });
    assert.equal(awake.device?.id, s.android.row.device?.id);
    assert.deepEqual(s.screens(), ['ios put away', 'android running', 'seller put away', 'small put away']);
  } finally {
    w.close();
  }
});

test('however a lane ends, every phone and browser it has goes back clean, and its teardown hook runs once', async t => {
  const ways: Record<string, (s: Several) => Promise<unknown>> = {
    release: s => s.cli('release', []),
    'release --lane --force': s => s.cli('release', ['--lane', s.lane.id, '--force']),
    'the session ending': s =>
      runHookCommand(['session-end'], {
        ...s.deps,
        env: { ...s.deps.env, [SESSION_END_OWNER_ENV]: JSON.stringify(s.owner) },
        stdin: '',
        startWorker: () => undefined,
      }),
    'its owner dying': async s => {
      s.w.procs.kill(s.owner.process?.pid ?? 0);
      await s.w.clock.advance(OWNER_CHECK_MS);
      await s.sweep();
      assertPhonesClean(s, 'its owner dying');
      assert.deepEqual(lines(s.hooks), []);
      await s.w.clock.advance(RETURN_WINDOW_MS);
      await s.sweep();
    },
    'its folder deleted': async s => {
      fs.renameSync(s.folder, `${s.folder}-gone`);
      await s.w.clock.advance(OWNER_CHECK_MS);
      await s.sweep();
      await s.w.clock.advance(RETURN_WINDOW_MS);
      await s.sweep();
    },
    'released once parked': async s => {
      await s.w.clock.advance(PARK_MS);
      await s.sweep();
      await s.cli('release', []);
    },
  };
  for (const [how, end] of Object.entries(ways)) {
    await t.test(how, async () => {
      const w = world();
      try {
        const s = await several(w);
        await end(s);
        const noConfig = how === 'its folder deleted';
        assertNothingLeft(s, how, noConfig ? ['apiBaseUrl'] : []);
        assert.deepEqual(lines(s.hooks), noConfig ? [] : [`teardown ${s.lane.id}`]);
        assert.deepEqual(
          w
            .registry()
            .status()
            .recent.map(r => r.id),
          [s.lane.id],
          'a phone of the lane is told as a lane that ended',
        );
      } finally {
        w.close();
      }
    });
  }
});

test('release --on gives back one phone or browser, clean, and the lane keeps its servers, data and the others', async () => {
  const w = world();
  try {
    const s = await several(w);
    const given = await s.cli('release', ['--on', 'android']);
    assert.equal(given.code, 0, given.out);
    assert.deepEqual([...s.adb.reverseRules], []);
    assert.deepEqual(s.screens(), ['ios running', 'seller running', 'small running']);
    assert.deepEqual([driversRunning(s), s.recorders.running.size, s.browser.table.length], [2, 2, 1]);
    assert.equal(w.emulators.all()[0]?.booted, false);

    const own = await s.cli('release', ['--on', 'ios']);
    assert.equal(own.code, 0, own.out);
    assert.deepEqual([...(s.sim.get(s.lane.device?.id ?? '').apps.get(BUNDLE)?.defaults ?? [])], []);
    assert.equal(s.sim.get(s.small.row.device?.id ?? '').apps.get(BUNDLE)?.defaults.size, 2, "another phone's app was touched");
    assert.deepEqual(readUpRecord(laneDir(w.dir, s.lane.id))?.released, ['ios']);

    for (const name of ['small', 'seller']) assert.equal((await s.cli('release', ['--on', name])).code, 0);
    assert.deepEqual(s.screens(), []);
    const lane = w.registry().find(s.owner, s.folder);
    assert.equal(lane?.id, s.lane.id, 'giving back its last phone ended the lane');
    assert.deepEqual(lane.ports, s.lane.ports);
    assert.deepEqual(lines(s.hooks), [], 'giving back a phone ran the teardown hook');

    const unknown = await s.cli('release', ['--on', 'android']);
    assert.equal(unknown.code, 2);
    assert.match(unknown.out, /nothing was released/);
    const back = await w.registry().addScreen(refOf(s.lane), { name: 'ios', device: { platform: 'ios' } });
    assert.equal(back.screen.own, true);
  } finally {
    w.close();
  }
});

/** Writes to the registry as agentlane 0.8.0 and earlier do, which know nothing of a lane's rows beside its own. */
function asAnOlderVersion(w: World, write: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(databasePath(w.dir), { timeout: 5000 });
  try {
    db.exec('PRAGMA foreign_keys = ON');
    write(db);
  } finally {
    db.close();
  }
}

test('a session that comes back finds every phone and browser of its lane, and keeps them', async t => {
  const agents = {
    'a resumed Claude session': (w: World) => claude(w, 'session-1'),
    'a Codex thread in a new process': (w: World): Owner => ({
      kind: 'codex',
      process: w.procs.spawn('codex exec'),
      sessionId: null,
      threadId: 'thread-1',
    }),
  };
  for (const [who, owner] of Object.entries(agents)) {
    await t.test(who, async () => {
      const w = world();
      try {
        const s = await several(w, owner(w));
        w.procs.kill(s.owner.process?.pid ?? 0);
        await w.clock.advance(OWNER_CHECK_MS);
        await s.sweep();
        assert.deepEqual(s.screens(), ALL_AWAY);
        const back = w.registry().takeBack(owner(w), s.folder);
        assert.equal(back?.id, s.lane.id);
        assert.deepEqual(s.screens(), ALL_AWAY);
        await w.clock.advance(RETURN_WINDOW_MS + OWNER_CHECK_MS);
        await s.sweep();
        assert.deepEqual(s.screens(), ALL_AWAY, 'a phone ended though its session came back');
        await w.registry().addScreen(refOf(s.lane), { name: 'android', device: { platform: 'android' } });
        assert.equal(w.registry().screens(s.lane.id)[1]?.state, 'running');
      } finally {
        w.close();
      }
    });
  }
});

test('a session that comes back through an older version first still has every phone, with its hold and its use', async () => {
  const w = world();
  try {
    const s = await several(w);
    const back = claude(w, 'session-1');
    w.procs.kill(s.owner.process?.pid ?? 0);
    await w.clock.advance(OWNER_CHECK_MS);
    asAnOlderVersion(w, db => {
      db.prepare('UPDATE claims SET owner_key = ?, owner_pid = ?, owner_start = ?, last_used_at = ? WHERE id = ?').run(
        ownerKey(back),
        back.process?.pid ?? null,
        back.process?.start ?? null,
        w.clock.now(),
        s.lane.id,
      );
    });
    assert.deepEqual((await s.sweep()).found, []);
    assert.equal(w.registry().takeBack(back, s.folder)?.id, s.lane.id);
    assert.deepEqual(s.screens(), ALL_RUNNING);
    const owned = { idle: 0, held: false, owner: back.process?.pid ?? 0 };
    assert.deepEqual(judgedAlone(s), Array(4).fill(owned), 'an older version would end a phone of a lane its session took back');
    await w.clock.advance(PARK_MS - OWNER_CHECK_MS);
    asAnOlderVersion(w, db => db.prepare('UPDATE claims SET last_used_at = ? WHERE id = ?').run(w.clock.now(), s.lane.id));
    await w.clock.advance(OWNER_CHECK_MS);
    await s.sweep();
    assert.deepEqual(s.screens(), ALL_RUNNING, "a phone was put away though its lane's own was used");
  } finally {
    w.close();
  }
});

for (const by of ['sweep', 'claim'] as const) {
  test(`phones and browsers whose lane an older version ended without them go back at the next ${by}`, async () => {
    const w = world();
    try {
      const s = await several(w);
      asAnOlderVersion(w, db => {
        db.prepare('UPDATE devices SET claim_id = NULL WHERE claim_id = ?').run(s.lane.id);
        db.prepare('DELETE FROM claims WHERE id = ?').run(s.lane.id);
      });
      w.devices.shutdown(s.lane.device?.id ?? '');
      const status = w.registry().status();
      assert.deepEqual(status.lanes, []);
      assert.equal(status.pool.find(d => d.on === 'android')?.laneId, s.lane.id);
      assert.throws(() => w.registry().touch(refOf(s.android.row), 'tap'), /has ended|does not exist/);
      if (by === 'sweep') {
        assert.equal(sweepDue({ dir: w.dir, clock: w.clock, processes: w.procs, makesTemplates: false }), true);
        const report = await s.sweep();
        assert.deepEqual(report.leftBehind?.map(l => l.name).sort(), ['android', 'seller', 'small']);
        assert.deepEqual([...s.adb.reverseRules], []);
      } else {
        const other = w.procs.owner();
        const { lane } = await w.registry().claim(w.request(other, w.folder('b'), { device: null }));
        w.registry().release(refOf(lane), other);
      }
      assert.deepEqual(s.held(), []);
      assert.equal(w.emulators.all()[0]?.booted, false);
      assert.deepEqual(lines(s.hooks), []);
    } finally {
      w.close();
    }
  });
}

test('a park that dies partway leaves no phone booted once the next sweep has looked at the lane', async () => {
  const w = world();
  try {
    const s = await several(w);
    await w.clock.advance(PARK_MS);
    const dying = w.procs.spawn();
    const interrupted = w.registry({ self: dying });
    assert.ok(interrupted.beginPark(refOf(s.android.row), w.clock.now(), 'attempt', null));
    w.procs.kill(dying.pid);
    await w.clock.advance(5 * MINUTE_MS);
    await s.sweep();
    assert.deepEqual(s.screens(), ALL_AWAY);
    assertPhonesClean(s, 'an interrupted park');
  } finally {
    w.close();
  }
});

test("the guard keeps another session off every phone and browser of a lane, and lets the lane's own session through to them all", async () => {
  const w = world();
  try {
    const s = await several(w);
    const other = claude(w, 'session-2');
    const judge = (command: string, self: Owner, cwd: string) => {
      const { lanes, pool } = w.registry().status();
      const worktreeOf = (dir: string) => dir;
      return guard(
        command,
        {},
        { self: ownerKey(self), cwd, lanes, pool, now: w.clock.now(), worktreeOf, sessionName: () => null },
      );
    };
    const seller = w.registry().screens(s.lane.id)[2]?.row.browser;
    const phone = s.small.row.device;
    const aimed: Record<string, string> = {
      'android by serial': `adb -s ${s.android.row.device?.serial ?? ''} shell pm clear ${BUNDLE}`,
      'small by id': `xcrun simctl terminate ${phone?.id ?? ''} ${BUNDLE}`,
      'small by name': `xcrun simctl shutdown '${phone?.name ?? ''}'`,
      'seller by session': `playwright-cli -s=${seller?.session ?? ''} close`,
      'seller by port': `agent-browser --cdp ${String(seller?.debugPort ?? 0)} close`,
      'ios by id': `xcrun simctl terminate ${s.lane.device?.id ?? ''} ${BUNDLE}`,
    };
    for (const [what, command] of Object.entries(aimed)) {
      assert.deepEqual(judge(command, s.owner, s.folder), { allow: true }, `${what}: the lane's own session is blocked`);
      const verdict = judge(command, other, w.folder('b'));
      assert.equal(verdict.allow, false, `${what}: another session got through to ${command}`);
      assert.ok(verdict.reason.includes(`${what.split(' ')[0] ?? ''} of lane ${s.lane.id}`), verdict.reason);
    }

    await w.clock.advance(PARK_MS);
    await s.sweep();
    const taken = await w.registry().claim(w.request(other, w.folder('b'), { device: { platform: 'android' } }));
    const { serial } = taken.lane.device ?? {};
    assert.equal(taken.lane.device?.id, s.android.row.device?.id);
    assert.deepEqual(judge(`adb -s ${serial ?? ''} shell ls`, other, w.folder('b')), { allow: true });
    assert.equal(
      judge(`adb -s ${serial ?? ''} shell ls`, s.owner, s.folder).allow,
      false,
      "a phone put away is still its lane's",
    );
  } finally {
    w.close();
  }
});

test('status names each phone and browser under its lane, and prune the lane and name that hold a phone', async () => {
  const w = world();
  try {
    const s = await several(w);
    const alone = w.procs.owner();
    const one = await w.registry().claim(w.request(alone, w.folder('one')));
    const status = await s.cli('status', []);
    assert.match(status.out, /^lanes \(2\):$/m);
    assert.match(
      status.out,
      new RegExp(`^ {6}android +running +${s.android.row.device?.name ?? ''} .* emulator-\\d+ +booted$`, 'm'),
    );
    assert.match(status.out, /^ {6}seller +running +playwright browser, session /m);
    assert.match(
      status.out,
      new RegExp(`^ {6}device +${one.lane.device?.name ?? ''} `, 'm'),
      'a lane with one phone reads as before',
    );
    assert.match(status.out, new RegExp(`${s.small.row.device?.name ?? ''} .* lane ${s.lane.id} \\(small\\) `));
    const { lanes } = JSON.parse((await s.cli('status', ['--json'])).out) as {
      lanes: { id: string; phonesAndBrowsers?: unknown }[];
    };
    assert.deepEqual(
      lanes.map(c => [c.id, Array.isArray(c.phonesAndBrowsers)]),
      [
        [s.lane.id, true],
        [one.lane.id, false],
      ],
    );
    const prune = await s.cli('prune', []);
    assert.match(prune.out, new RegExp(`held by lane ${s.lane.id} \\(android\\)`));
    assert.doesNotMatch(status.out + prune.out, new RegExp(s.android.row.id), 'a phone is shown as a lane of its own');
  } finally {
    w.close();
  }
});
