import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { Platform } from '../src/devices/backend.ts';
import { EMULATOR_NAME_PREFIX, POOL_NAME_PREFIX } from '../src/name.ts';
import { identityOf, systemProcesses } from '../src/processes.ts';
import type { RegistryConfig } from '../src/registry/config.ts';
import { DEFAULT_CONFIG, DEVICE_MEMORY_MB, emulatorPorts, poolCap } from '../src/registry/config.ts';
import type { Owner } from '../src/registry/owner.ts';
import type { Step } from '../src/registry/registry.ts';
import { Registry, STEPS } from '../src/registry/registry.ts';
import { OWNER_CHECK_MS, RETURN_WINDOW_MS } from '../src/registry/owner-checks.ts';
import { readShared, SHARED_IDLE_MS } from '../src/registry/shared.ts';
import { Store } from '../src/registry/store.ts';
import { realServiceSystem } from '../src/services/system.ts';
import { runSweep } from '../src/up/sweep.ts';
import { FakeDevices, tempDir } from './support/fakes.ts';
import { parkNow } from './support/world.ts';
import type { ClaimerPlan, SlowDevices, StressOp } from './support/stress-plan.ts';
import type { ClaimerExit } from './support/stress-plan.ts';
import { barrierOpen, barrierReady, EXIT_REFUSED, runClaimer, sharedRegistry, startClaimer } from './support/stress-plan.ts';
import { openRegistryReadOnly, readRegistry } from './support/registry-read.ts';
import type { SharedClaimerPlan } from './support/shared-claimer.ts';
import type { SharedHolderPlan } from './support/shared-holder.ts';

const CLAIMERS = 16;
const SEEDS = Number(process.env.STRESS_SEEDS ?? 10);
const SLOW_SEEDS = Number(process.env.STRESS_SLOW_SEEDS ?? 4);
const SLOW_MS = { create: 150, shutdown: 100, delete: 80 } as const;
const LEASE_STEPS: readonly Step[] = ['claim:lease-committed', 'claim:stopped-device'];
const SLOW_LEASE_STEPS: readonly Step[] = [...LEASE_STEPS, 'release:committed', 'release:stopped-device'];
const DEVICE_WORK_STEPS: readonly Step[] = [
  'claim:reserve-committed',
  'claim:retired-device',
  'claim:created-device',
  ...LEASE_STEPS,
  'release:committed',
  'release:stopped-device',
];
const DEVICE_TYPES = { ios: ['iPhone 17', 'iPhone 17 Pro'], android: ['pixel_8', 'pixel_9'] } as const;
const THREAD = 'stress-thread';

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sleeper(): ChildProcess {
  return spawn('sleep', ['300'], { stdio: 'ignore' });
}

interface SeedResult {
  emulatorLanes: number;
  emulatorStops: number;
  reasons: Record<string, number>;
  crashes: Step[];
  reached: Partial<Record<Step, number>>;
  runs: number;
  ops: number;
  ended: number;
  claims: number;
  refusals: number;
  slowCalls: number;
  overlaps: number;
}

function overlapsIn(journal: string): { calls: number; overlaps: number } {
  const lines = fs.existsSync(journal) ? fs.readFileSync(journal, 'utf8').trim().split('\n') : [];
  const open = new Map<string, number>();
  const calls: { pid: string; from: number; to: number }[] = [];
  const commits: { pid: string; at: number }[] = [];
  for (const line of lines) {
    const [kind = '', second = '', third = '', fourth = ''] = line.split(' ');
    if (kind === 'commit') commits.push({ pid: second, at: Number(third) });
    else if (kind === 'start') open.set(`${third} ${second}`, Number(fourth));
    else if (kind === 'end') {
      const from = open.get(`${third} ${second}`);
      if (from !== undefined) calls.push({ pid: third, from, to: Number(fourth) });
    }
  }
  const overlaps = commits.filter(c => calls.some(k => k.pid !== c.pid && k.from < c.at && c.at < k.to)).length;
  return { calls: calls.length, overlaps };
}

async function runSeed(
  seed: number,
  parkSquatters: boolean,
  targets: readonly Step[],
  lead: Step | null,
  slowMs: SlowDevices['ms'] | null = null,
): Promise<SeedResult> {
  const random = rng(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  const root = tempDir(`stress-${String(seed)}`);
  const stateDir = path.join(root, 'state');
  const devicesDir = path.join(root, 'devices');
  const emulatorsDir = path.join(root, 'emulators');
  const slow: SlowDevices | null = slowMs ? { ms: slowMs, journal: path.join(root, 'calls.journal') } : null;
  const config: RegistryConfig = {
    poolSize: 3,
    emulatorPoolSize: 2,
    memoryBudgetMb: 3 * DEVICE_MEMORY_MB.ios + DEVICE_MEMORY_MB.android,
    parkMs: 30 * 60_000,
    blocks: {
      metro: { first: 48000, last: 48008 },
      api: { first: 48100, last: 48108 },
      browser: { first: 48300, last: 48339 },
    },
  };
  const immortal = [sleeper(), sleeper(), sleeper()];
  const mortal = [sleeper(), sleeper()];
  const killedAt = new Map<number, number>();
  const folders = new Map<number, string[]>();
  const folder = (name: string) => {
    const dir = path.join(root, 'worktrees', name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  for (const owner of [...immortal, ...mortal]) {
    const pid = owner.pid ?? 0;
    folders.set(pid, [folder(`${String(pid)}-a`), folder(`${String(pid)}-b`)]);
  }
  try {
    const plans: ClaimerPlan[] = [];
    let ops = 0;
    const squat = (worktree: string, platform: Platform): StressOp => ({
      kind: 'claim',
      worktree,
      platform,
      device: DEVICE_TYPES[platform][0],
      strict: false,
      boot: false,
      waitMs: 0,
    });
    const squatters: ClaimerPlan[] = immortal.map(owner => ({
      stateDir,
      devicesDir,
      emulatorsDir,
      config,
      ...(slow ? { slow } : {}),
      ownerPid: owner.pid ?? null,
      threadOwner: null,
      startMs: 0,
      ops: [squat(folders.get(owner.pid ?? 0)?.[0] ?? '', 'ios')],
      crashAt: [],
      crashOccurrence: 1,
    }));
    squatters.push({
      stateDir,
      devicesDir,
      emulatorsDir,
      config,
      ...(slow ? { slow } : {}),
      ownerPid: null,
      threadOwner: THREAD,
      startMs: 0,
      ops: [squat(folder('thread'), 'android')],
      crashAt: [],
      crashOccurrence: 1,
    });
    for (let i = 0; i < CLAIMERS; i++) {
      const hunter = i % 4 === 3;
      const shared = i % 2 === 1 ? pick([...immortal, ...mortal]) : null;
      const worktree = shared ? pick(folders.get(shared.pid ?? 0)?.slice(1) ?? []) : folder(`self-${String(i)}`);
      let script: StressOp[] = [];
      const startMs = 30 + Math.floor(random() * 300);
      let crashAt: Step[] = [];
      if (hunter) {
        const platform: Platform = i % 8 === 7 ? 'android' : 'ios';
        script = [
          { kind: 'claim', worktree, platform, device: DEVICE_TYPES[platform][1], strict: true, boot: true, waitMs: 700 },
          { kind: 'touch' },
          { kind: 'add', name: 'second', platform: platform === 'ios' ? 'android' : 'ios' },
          { kind: 'park' },
          { kind: 'release' },
        ];
        crashAt = [targets[(i >> 2) % targets.length] ?? 'claim:booted'];
      } else {
        const count = 2 + Math.floor(random() * 4);
        for (let k = 0; k < count; k++) {
          const roll = random();
          if (k === 0 || roll < 0.35) {
            const platform: Platform = random() < 0.35 ? 'android' : 'ios';
            script.push({
              kind: 'claim',
              worktree,
              platform,
              device: random() < 0.85 ? pick(DEVICE_TYPES[platform]) : null,
              strict: random() < 0.5,
              boot: random() < 0.3,
              waitMs: Math.floor(random() * 700),
            });
          } else if (roll < 0.42) script.push({ kind: 'touch' });
          else if (roll < 0.52) script.push({ kind: 'add', name: 'second', platform: pick(['ios', 'android', 'web'] as const) });
          else if (roll < 0.55) script.push({ kind: 'give-back', name: 'second' });
          else if (roll < 0.75) script.push({ kind: 'release' });
          else if (roll < 0.85) script.push({ kind: 'park' });
          else script.push({ kind: 'pause', ms: Math.floor(random() * 500) });
        }
        if (random() < 0.65) crashAt = [targets[(4 + i) % targets.length] ?? 'claim:locked'];
      }
      ops += script.length;
      plans.push({
        stateDir,
        devicesDir,
        emulatorsDir,
        config,
        ...(slow ? { slow } : {}),
        ownerPid: shared ? (shared.pid ?? null) : null,
        threadOwner: null,
        startMs,
        ops: script,
        crashAt,
        crashOccurrence: hunter ? 1 : 1 + Math.floor(random() * 2),
      });
    }
    const squatted = parkSquatters || lead !== null;
    if (squatted) {
      for (const exit of await Promise.all(squatters.map(runClaimer)))
        assert.equal(exit.code, 0, `squatter: ${exit.stdout}${exit.stderr}`);
    }
    if (parkSquatters) {
      const parker = Registry.open({
        dir: stateDir,
        processes: systemProcesses,
        ports: { listening: () => Promise.resolve(new Set<number>()) },
        devices: { ios: new FakeDevices(devicesDir), android: new FakeDevices(emulatorsDir, 'android') },
        config,
      });
      try {
        const db = openRegistryReadOnly(stateDir);
        const lanes = db.prepare('SELECT id, token FROM claims').all();
        db.close();
        for (const lane of lanes) {
          const ref = { id: String(lane.id), token: String(lane.token) };
          assert.ok(parkNow(parker, ref), `seed ${String(seed)}: squatter lane ${ref.id} was not parked`);
        }
      } finally {
        parker.close();
      }
    }
    const crashes: Step[] = [];
    if (lead !== null && LEASE_STEPS.includes(lead)) {
      const dropper = await runClaimer({
        stateDir,
        devicesDir,
        emulatorsDir,
        config,
        ...(slow ? { slow } : {}),
        ownerPid: null,
        threadOwner: null,
        startMs: 0,
        ops: [
          {
            kind: 'claim',
            worktree: folder('dropper'),
            platform: 'android',
            device: DEVICE_TYPES.android[0],
            strict: false,
            boot: true,
            waitMs: 700,
          },
          { kind: 'release' },
        ],
        crashAt: ['release:committed'],
        crashOccurrence: 1,
      });
      assert.equal(
        dropper.signal,
        'SIGKILL',
        `seed ${String(seed)}: the claimer meant to leave a booted emulator behind never booted one\n${dropper.stdout}${dropper.stderr}`,
      );
    }
    if (lead !== null) {
      const exit = await runClaimer({
        stateDir,
        devicesDir,
        emulatorsDir,
        config,
        ...(slow ? { slow } : {}),
        ownerPid: null,
        threadOwner: null,
        startMs: 0,
        ops: [
          {
            kind: 'claim',
            worktree: folder('lead'),
            platform: 'ios',
            device: DEVICE_TYPES.ios[1],
            strict: true,
            boot: true,
            waitMs: 700,
          },
          { kind: 'touch' },
          ...(lead.startsWith('park:') ? [{ kind: 'park' } as const] : []),
          { kind: 'release' },
        ],
        crashAt: [lead],
        crashOccurrence: 1,
      });
      const crashed = /^crash (\S+)$/m.exec(exit.stdout)?.[1];
      assert.ok(
        exit.signal === 'SIGKILL' && crashed === lead,
        `seed ${String(seed)}: the lead claimer, alone on a full pool, never reached ${lead}: code ${String(exit.code)} signal ${String(exit.signal)}\n${exit.stdout}${exit.stderr}`,
      );
      crashes.push(lead);
    }
    const killer = (async () => {
      for (const owner of mortal) {
        await new Promise(resolve => setTimeout(resolve, 50 + Math.floor(random() * 400)));
        killedAt.set(owner.pid ?? 0, Date.now());
        owner.kill('SIGKILL');
      }
    })();
    const exits = await Promise.all(plans.map(runClaimer));
    await killer;

    const reached: Partial<Record<Step, number>> = {};
    exits.forEach((exit, i) => {
      const counts = /^reached (.*)$/m.exec(exit.stdout)?.[1];
      for (const [step, n] of Object.entries(counts ? (JSON.parse(counts) as Record<Step, number>) : {})) {
        reached[step as Step] = (reached[step as Step] ?? 0) + n;
      }
      const detail = `seed ${String(seed)} claimer ${String(i)}: code ${String(exit.code)} signal ${String(exit.signal)}\n${exit.stdout}${exit.stderr}`;
      const crashed = /^crash (\S+)$/m.exec(exit.stdout)?.[1];
      if (exit.signal === 'SIGKILL') {
        assert.ok(crashed, `killed without an injected crash: ${detail}`);
        crashes.push(crashed as Step);
        return;
      }
      assert.ok(exit.code === 0 || exit.code === EXIT_REFUSED, detail);
    });
    const claims = exits.reduce((n, exit) => n + (exit.stdout.match(/^claimed /gm)?.length ?? 0), 0);
    const refusals = exits.filter(exit => exit.code === EXIT_REFUSED).length;
    const timing = slow ? overlapsIn(slow.journal) : { calls: 0, overlaps: 0 };

    const settler: Owner = {
      kind: 'process',
      process: identityOf(systemProcesses, process.pid) ?? null,
      sessionId: null,
      threadId: null,
    };
    const devices = new FakeDevices(devicesDir);
    const emulators = new FakeDevices(emulatorsDir, 'android');
    const registry = Registry.open({
      dir: stateDir,
      processes: systemProcesses,
      ports: { listening: () => Promise.resolve(new Set<number>()) },
      devices: { ios: devices, android: emulators },
      config,
    });
    try {
      const settled = await registry.claim({
        owner: settler,
        worktree: folder('settler'),
        projectRoot: root,
        services: [],
        device: null,
        waitMs: 0,
      });
      registry.release({ id: settled.lane.id, token: settled.lane.token }, settler);
      const found = Date.now() + OWNER_CHECK_MS;
      for (const at of [found, found + RETURN_WINDOW_MS]) {
        const swept = await runSweep({
          dir: stateDir,
          env: process.env,
          processes: systemProcesses,
          system: realServiceSystem,
          clock: { now: () => at, sleep: ms => new Promise(resolve => setTimeout(resolve, ms)) },
          devices: { ios: devices, android: emulators },
          ports: { listening: () => Promise.resolve(new Set<number>()) },
          config,
          log: () => undefined,
        });
        assert.deepEqual(swept.problems, [], `seed ${String(seed)}: the sweep at ${String(at)}: ${JSON.stringify(swept)}`);
      }
      const status = registry.status();
      const immortalKeys = new Set(
        immortal.map(o => {
          const id = identityOf(systemProcesses, o.pid ?? 0);
          assert.ok(id, 'immortal owners are still running');
          return `process:${String(id.pid)}:${id.start}`;
        }),
      );

      const db = openRegistryReadOnly(stateDir);
      const history = db.prepare('SELECT * FROM history').all();
      db.close();
      for (const h of history) {
        const where = `seed ${String(seed)}: ${JSON.stringify(h)}`;
        const reason = String(h.reason);
        const ownerKey = String(h.owner_key).replace(/#second(~.*)?$/, '');
        if (reason === 'released') assert.equal(h.by_owner_key, ownerKey, `released by someone else: ${where}`);
        else if (reason === 'dead' || reason === 'pid-reused') {
          assert.notEqual(ownerKey, `codex:thread:${THREAD}`, `a can't-tell owner's lane was freed: ${where}`);
          assert.equal(immortalKeys.has(ownerKey), false, `a live owner's lane was freed: ${where}`);
          const pid = Number(ownerKey.split(':')[1]);
          const kill = killedAt.get(pid);
          if (kill !== undefined) assert.ok(Number(h.ended_at) >= kill, `freed before its owner was killed: ${where}`);
        } else assert.fail(`unexpected end: ${where}`);
      }

      assert.deepEqual(status.queue, [], `seed ${String(seed)}: queue tickets left behind`);
      for (const platform of ['ios', 'android'] as const) {
        const count = status.pool.filter(d => d.platform === platform).length;
        assert.ok(count <= poolCap(config, platform), `seed ${String(seed)}: ${String(count)} ${platform} pool devices`);
      }
      const claimedMb = status.pool.filter(d => d.laneId !== null).reduce((sum, d) => sum + DEVICE_MEMORY_MB[d.platform], 0);
      assert.ok(claimedMb <= config.memoryBudgetMb, `seed ${String(seed)}: claimed devices use ${String(claimedMb)} MB`);
      assert.ok(
        status.pool.length <= config.poolSize + config.emulatorPoolSize,
        `seed ${String(seed)}: pool grew to ${String(status.pool.length)}\npool ${JSON.stringify(status.pool, null, 1)}\ndevices ${JSON.stringify(devices.all(), null, 1)}\ncrashes ${crashes.join(' ')}\nnotes ${settled.notes.join(' | ')}\nhistory ${JSON.stringify(history.map(h => [h.reason, h.device, h.owner_label]))}`,
      );
      const listed = [...devices.list(), ...emulators.list()];
      for (const d of status.pool) {
        assert.notEqual(d.state, 'creating', `seed ${String(seed)}: reservation left behind: ${d.name}`);
        assert.ok(
          listed.some(x => x.id === d.id),
          `seed ${String(seed)}: pool row ${d.name} points at a missing device`,
        );
      }
      for (const d of listed.filter(x => x.name.startsWith(POOL_NAME_PREFIX) || x.name.startsWith(EMULATOR_NAME_PREFIX))) {
        assert.ok(
          status.pool.some(p => p.id === d.id),
          `seed ${String(seed)}: device ${d.name} was created but never recorded`,
        );
      }
      for (const d of listed) {
        const row = status.pool.find(p => p.id === d.id);
        if (row?.laneId === null) assert.equal(d.booted, false, `seed ${String(seed)}: unclaimed ${d.name} left booted`);
      }
      const serials = emulators.list().flatMap(d => (d.serial ? [d.serial] : []));
      assert.equal(new Set(serials).size, serials.length, `seed ${String(seed)}: two emulators on one port pair`);
      for (const c of status.lanes) {
        if (c.device?.platform === 'android') assert.ok(c.device.serial, `seed ${String(seed)}: lane ${c.id} has no port`);
      }
      const journal = fs.existsSync(emulators.journal) ? fs.readFileSync(emulators.journal, 'utf8').split('\n') : [];
      let emulatorStops = 0;
      journal.forEach((line, at) => {
        if (!line.startsWith('emu kill ')) return;
        emulatorStops++;
        const serial = line.slice('emu kill '.length);
        assert.equal(
          journal[at - 1],
          `force-stop dev.mobile.maestro ${serial}`,
          `seed ${String(seed)}: killed before force-stop`,
        );
      });
      const emulatorLanes = history.filter(h => String(h.device).startsWith(EMULATOR_NAME_PREFIX)).length;
      const { ports, left } = readRegistry(stateDir, db => ({
        ports: db
          .prepare('SELECT port FROM ports')
          .all()
          .map(r => Number(r.port)),
        left: db.prepare('SELECT * FROM lane_screens WHERE lane_id NOT IN (SELECT id FROM claims)').all(),
      }));
      assert.deepEqual(left, [], `seed ${String(seed)}: a phone or browser outlived its lane`);
      assert.equal(new Set(ports).size, ports.length, `seed ${String(seed)}: a port is held twice`);
      const held = status.lanes.flatMap(c =>
        (c.phonesAndBrowsers ?? [{ state: 'running', device: c.device }]).flatMap(p =>
          p.device && p.state === 'running' ? [p.device.id] : [],
        ),
      );
      assert.deepEqual(
        [...held].sort(),
        status.pool.flatMap(d => (d.laneId === null || d.id === null ? [] : [d.id])).sort(),
        `seed ${String(seed)}: the pool lends a phone no lane shows`,
      );
      assert.equal(new Set(held).size, held.length, `seed ${String(seed)}: a device is held twice`);
      for (const c of status.lanes) {
        assert.ok(
          immortalKeys.has(c.ownerKey) || c.ownerKey === `codex:thread:${THREAD}`,
          `seed ${String(seed)}: lane ${c.id} of a gone owner survived the sweep (${c.ownerState})`,
        );
      }
      const reasons: Record<string, number> = {};
      for (const h of history) reasons[String(h.reason)] = (reasons[String(h.reason)] ?? 0) + 1;
      return {
        reasons,
        crashes,
        reached,
        runs: plans.length + (squatted ? squatters.length : 0) + (lead === null ? 0 : 1),
        ops,
        ended: history.length,
        emulatorLanes,
        emulatorStops,
        claims,
        refusals,
        slowCalls: timing.calls,
        overlaps: timing.overlaps,
      };
    } finally {
      registry.close();
    }
  } finally {
    for (const owner of [...immortal, ...mortal]) owner.kill('SIGKILL');
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test(`stress: ${String(CLAIMERS)} parallel claimers per seed with crashes injected at every step never double-allocate or free a live lane`, async () => {
  const started = Date.now();
  const crashes = new Map<Step, number>(STEPS.map(s => [s, 0]));
  const reached = new Map<Step, number>(STEPS.map(s => [s, 0]));
  const endings = new Map<string, number>();
  let runs = 0;
  let ops = 0;
  let ended = 0;
  let emulatorLanes = 0;
  let emulatorStops = 0;
  const seeds: number[] = [];
  const seed = async (n: number, lead: Step | null) => {
    seeds.push(n);
    const parkSquatters = lead === null ? n % 2 === 0 : lead !== 'claim:waiting';
    const targets = [...STEPS].sort(
      (a, b) => (crashes.get(a) ?? 0) - (crashes.get(b) ?? 0) || STEPS.indexOf(a) - STEPS.indexOf(b),
    );
    const result = await runSeed(n, parkSquatters, targets, lead);
    for (const [reason, k] of Object.entries(result.reasons)) endings.set(reason, (endings.get(reason) ?? 0) + k);
    for (const step of result.crashes) crashes.set(step, (crashes.get(step) ?? 0) + 1);
    for (const [step, k] of Object.entries(result.reached)) reached.set(step as Step, (reached.get(step as Step) ?? 0) + k);
    runs += result.runs;
    ops += result.ops;
    ended += result.ended;
    emulatorLanes += result.emulatorLanes;
    emulatorStops += result.emulatorStops;
  };
  for (let n = 1; n <= SEEDS; n++) await seed(n, null);
  const leads = [...crashes].filter(([, k]) => k === 0).map(([s]) => s);
  for (const [k, lead] of leads.entries()) await seed(SEEDS + 1 + k, lead);
  const missed = [...crashes].filter(([, n]) => n === 0).map(([s]) => s);
  console.log(
    `stress seeds ${seeds.join(',')} (odd: no squatters, even: squatters' lanes parked first; each seed past ${String(SEEDS)} first runs one claimer alone on a full pool, crashing at a step the others missed: ${leads.join(' ') || 'none'}); ${String(runs)} claimer processes, ${String(ops)} operations, ${String(ended)} lanes ended; ${String(Date.now() - started)} ms`,
  );
  console.log(`lanes ended by reason: ${[...endings].map(([r, n]) => `${r}=${String(n)}`).join(' ')}`);
  console.log(
    `emulator lanes ended: ${String(emulatorLanes)}; emulators stopped (each after a Maestro force-stop): ${String(emulatorStops)}`,
  );
  console.log(`crashes injected per step: ${[...crashes].map(([s, n]) => `${s}=${String(n)}`).join(' ')}`);
  console.log(
    `steps passed without a crash, by claimers that exited normally: ${[...reached].map(([s, n]) => `${s}=${String(n)}`).join(' ')}`,
  );
  assert.deepEqual(missed, [], 'every step had at least one injected crash');
  assert.ok(emulatorLanes > 0 && emulatorStops > 0, 'emulator lanes were in the mix');
});

test(`stress with a slow device backend (create ${String(SLOW_MS.create)} ms, shutdown ${String(SLOW_MS.shutdown)} ms, delete ${String(SLOW_MS.delete)} ms): other claims commit while devices are made and stopped, and no device in flight is ever held by a lane`, async () => {
  const started = Date.now();
  const crashes = new Map<Step, number>(STEPS.map(s => [s, 0]));
  let claims = 0;
  let refusals = 0;
  let ended = 0;
  let slowCalls = 0;
  let overlaps = 0;
  const seeds: number[] = [];
  const seed = async (n: number, parkSquatters: boolean, lead: Step | null) => {
    seeds.push(n);
    const targets = [...DEVICE_WORK_STEPS].sort(
      (a, b) => (crashes.get(a) ?? 0) - (crashes.get(b) ?? 0) || STEPS.indexOf(a) - STEPS.indexOf(b),
    );
    const result = await runSeed(n, parkSquatters, targets, lead, SLOW_MS);
    for (const step of result.crashes) crashes.set(step, (crashes.get(step) ?? 0) + 1);
    claims += result.claims;
    refusals += result.refusals;
    ended += result.ended;
    slowCalls += result.slowCalls;
    overlaps += result.overlaps;
  };
  for (let n = 101; n < 101 + SLOW_SEEDS; n++) await seed(n, n % 2 === 0, null);
  const leads = SLOW_LEASE_STEPS.filter(step => (crashes.get(step) ?? 0) === 0);
  for (const [k, lead] of leads.entries()) await seed(101 + SLOW_SEEDS + k, true, lead);
  console.log(
    `slow stress seeds ${seeds.join(',')} (each past ${String(100 + SLOW_SEEDS)} first runs one claimer alone on a full pool, crashing at a lease step the others missed: ${leads.join(' ') || 'none'}): ${String(claims)} claims granted, ${String(refusals)} claimers refused at least once, ${String(ended)} lanes ended; ${String(slowCalls)} slow device calls finished, ${String(overlaps)} commits by other processes landed during one; ${String(Date.now() - started)} ms`,
  );
  console.log(
    `crashes injected per device-work step: ${DEVICE_WORK_STEPS.map(s => `${s}=${String(crashes.get(s) ?? 0)}`).join(' ')}`,
  );
  assert.ok(slowCalls > 0, 'devices were created and stopped');
  assert.ok(overlaps > 0, 'other processes committed while a device call ran');
  assert.deepEqual(
    SLOW_LEASE_STEPS.filter(step => (crashes.get(step) ?? 0) === 0),
    [],
    'every lease step had an injected crash with the slow backend',
  );
});

const SHARED_CLAIMERS = 4;
const SHARED_DOOMED_CLAIMERS = 2;
const SHARED_ROUNDS = 6;
const SHARED_BARRIER_ROUND = 2;
const SHARED_CLAIMER = path.join(import.meta.dirname, 'support', 'shared-claimer.ts');
const SHARED_HOLDER = path.join(import.meta.dirname, 'support', 'shared-holder.ts');
const SHARED_SWEEP_STEP_MS = SHARED_IDLE_MS + 60_000;
const SHARED_SWEEP_TRIES = 200;
const DOOMED_COMMAND_SECONDS = '0.6';
const SHARED_TIMEOUT_MS = 120_000;

interface ChildExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function runChild(script: string, plan: object, env: NodeJS.ProcessEnv = process.env): Promise<ChildExit> {
  const child = spawn(process.execPath, [script, JSON.stringify(plan)], { stdio: ['ignore', 'pipe', 'pipe'], env });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  return new Promise(resolve => {
    child.on('close', (code, signal) => {
      resolve({ code, signal, stdout, stderr });
    });
  });
}

function describeExit(exit: ChildExit): string {
  return `code ${String(exit.code)}, signal ${String(exit.signal)}\n${exit.stdout}${exit.stderr}`;
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function runSharedSeed(seed: number): Promise<void> {
  const started = Date.now();
  const random = rng(seed);
  const root = tempDir(`stress-shared-${String(seed)}`);
  const stateDir = path.join(root, 'state');
  const repository = path.join(root, 'repo');
  const lock = path.join(root, 'lock');
  const overlaps = path.join(root, 'overlaps');
  const log = path.join(root, 'log');
  const up = path.join(root, 'up');
  const go = path.join(root, 'go');
  const parkedAtBarrier = (i: number) => path.join(root, `parked-${String(i)}`);
  fs.mkdirSync(repository, { recursive: true });
  const guarded = (what: string, body: string) =>
    `mkdir '${lock}' 2>/dev/null || { echo '${what}' >> '${overlaps}'; exit 1; }; echo ${what} >> '${log}'; sleep \${STRESS_COMMAND_SECONDS:-0.03}; ${body}; rmdir '${lock}'`;
  const spec = {
    name: 'db',
    start: guarded('start', `touch '${up}'`),
    stop: guarded('stop', `rm -f '${up}'`),
    ready: `test -f '${up}'`,
    cwd: repository,
    timeoutMs: SHARED_TIMEOUT_MS,
  };
  const config: RegistryConfig = {
    poolSize: 0,
    emulatorPoolSize: 0,
    memoryBudgetMb: 0,
    parkMs: 365 * 24 * 60 * 60_000,
    blocks: { metro: { first: 48200, last: 48219 } },
  };
  let aheadMs = 0;
  const nextAheadMs = () => (aheadMs += SHARED_SWEEP_STEP_MS);
  const state = { running: true, sweeps: 0, midStart: 0, midStop: 0, problems: [] as string[] };
  const sweep = async () => {
    const ahead = nextAheadMs();
    const report = await runSweep({
      dir: stateDir,
      env: process.env,
      processes: systemProcesses,
      system: realServiceSystem,
      clock: { now: () => Date.now() + ahead, sleep: delay },
      devices: {},
      ports: { listening: () => Promise.resolve(new Set<number>()) },
      config,
      log: () => undefined,
    });
    state.sweeps++;
    state.problems.push(...report.problems);
  };
  const doomedEnv = { ...process.env, STRESS_COMMAND_SECONDS: DOOMED_COMMAND_SECONDS };
  const doomedSweep = async (): Promise<'died' | 'lived'> => {
    const plan: SharedHolderPlan = {
      stateDir,
      config,
      aheadMs: nextAheadMs(),
      action: { kind: 'stop' },
      dieMidCommand: 'running',
    };
    const exit = await runChild(SHARED_HOLDER, plan, doomedEnv);
    state.sweeps++;
    if (exit.signal === 'SIGKILL') {
      state.midStop++;
      return 'died';
    }
    if (exit.code !== 0) state.problems.push(`a sweeper that dies mid-stop: ${describeExit(exit)}`);
    return 'lived';
  };
  const service = () => readRegistry(stateDir, db => readShared(db, Date.now()).find(s => s.name === spec.name));
  const sweepUntilStopped = async (when: string) => {
    for (let i = 0; i < SHARED_SWEEP_TRIES; i++) {
      await sweep();
      if (service()?.state === 'stopped') return;
      await delay(50);
    }
    state.problems.push(`${when}: the sweep did not stop the service: ${JSON.stringify(service())}`);
  };
  const events = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
  const claimerPlan = (i: number, rounds: SharedClaimerPlan['rounds']): SharedClaimerPlan => {
    const worktree = path.join(root, 'worktrees', String(i));
    fs.mkdirSync(worktree, { recursive: true });
    return { stateDir, repository, worktree, config, spec, up, startMs: Math.floor(random() * 200), rounds };
  };
  const killHoldersMidCommand = async () => {
    await sweepUntilStopped('with every lane parked');
    const lane = await runChild(
      SHARED_CLAIMER,
      {
        ...claimerPlan(SHARED_CLAIMERS + SHARED_DOOMED_CLAIMERS, [{ upMs: 0, parkedMs: 0 }]),
        startMs: 0,
        dieMidCommand: 'running',
      },
      doomedEnv,
    );
    if (lane.signal === 'SIGKILL') state.midStart++;
    else state.problems.push(`a lane whose process dies mid-start lived: ${describeExit(lane)}`);
    for (let i = 0; i < SHARED_SWEEP_TRIES && (service()?.lanes.length ?? 0) > 0; i++) await sweep();
    for (let i = 0; i < SHARED_SWEEP_TRIES; i++) {
      if ((await doomedSweep()) === 'died') break;
      await delay(50);
    }
    await sweepUntilStopped('after a sweeper died mid-stop');
  };
  try {
    Store.open(stateDir, 5000).close();
    const plans: SharedClaimerPlan[] = Array.from({ length: SHARED_CLAIMERS + SHARED_DOOMED_CLAIMERS }, (_, i) => ({
      ...claimerPlan(
        i,
        Array.from({ length: SHARED_ROUNDS }, () => ({
          upMs: Math.floor(random() * 60),
          parkedMs: 150 + Math.floor(random() * 300),
        })),
      ),
      ...(i >= SHARED_CLAIMERS ? { dieMidCommand: 'running' as const } : {}),
      barrier: { round: SHARED_BARRIER_ROUND, parked: parkedAtBarrier(i), go },
    }));
    const exited = new Set<number>();
    const atBarrier = () => plans.every((_, i) => exited.has(i) || fs.existsSync(parkedAtBarrier(i)));
    const sweeper = (async () => {
      while (state.running) {
        if (!fs.existsSync(go) && atBarrier()) {
          try {
            await killHoldersMidCommand();
          } catch (error) {
            state.problems.push(`killing holders mid-command with every lane parked: ${String(error)}`);
          } finally {
            fs.writeFileSync(go, '');
          }
          continue;
        }
        if (random() < 0.3) await doomedSweep();
        else await sweep();
        await delay(Math.floor(random() * 20));
      }
    })();
    const exits = await Promise.all(
      plans.map(async (plan, i) => {
        const exit = await runChild(SHARED_CLAIMER, plan, plan.dieMidCommand ? doomedEnv : process.env);
        exited.add(i);
        return exit;
      }),
    );
    state.running = false;
    await sweeper;
    const where = `seed ${String(seed)}`;
    for (const [i, exit] of exits.entries()) {
      if (plans[i]?.dieMidCommand && exit.signal === 'SIGKILL') state.midStart++;
      else assert.equal(exit.code, 0, `${where} claimer ${String(i)}: ${describeExit(exit)}`);
    }
    await sweepUntilStopped('once every lane had parked and gone');
    assert.deepEqual(state.problems, [], `${where}: no sweep met a problem`);
    const all = events();
    assert.equal(all.at(-1), 'stop', `${where}: once the last lane has parked and gone, a sweep stops it`);
    assert.equal(fs.existsSync(up), false, `${where}: the last stop ran to its end`);

    assert.equal(fs.existsSync(overlaps) ? fs.readFileSync(overlaps, 'utf8') : '', '', `${where}: a start and a stop overlapped`);
    const collapsed = all.filter((event, i) => !(event === 'stop' && all[i - 1] === 'stop'));
    assert.ok(
      all.length - collapsed.length <= state.midStop,
      `${where}: a stop runs again only after one whose sweeper died: ${all.join(' ')}`,
    );
    collapsed.forEach((event, i) => {
      assert.equal(event, i % 2 === 0 ? 'start' : 'stop', `${where}: event ${String(i)} of ${all.join(' ')}`);
    });
    const starts = exits.reduce((n, exit) => n + Number(/^starts (\d+)$/m.exec(exit.stdout)?.[1] ?? 0), 0);
    const waits = exits.map(exit => /^waited (\d+) (\d+) (\d+)$/m.exec(exit.stdout));
    const onStops = waits.reduce((n, m) => n + Number(m?.[1] ?? 0), 0);
    const onStarts = waits.reduce((n, m) => n + Number(m?.[2] ?? 0), 0);
    const onOrphans = waits.reduce((n, m) => n + Number(m?.[3] ?? 0), 0);
    assert.equal(
      starts + state.midStart,
      all.filter(e => e === 'start').length,
      `${where}: every start in the log is one a lane ran, or one whose lane's process died running it`,
    );
    const stopsDuring = collapsed.filter(e => e === 'stop').length - 1;
    assert.ok(stopsDuring > 0, `${where}: the sweep stopped the service while lanes still woke and parked`);
    assert.ok(state.midStart > 0 && state.midStop > 0, `${where}: holders died mid-start and mid-stop`);
    console.log(
      `shared stress seed ${String(seed)}: ${String(SHARED_CLAIMERS)} claimers and ${String(SHARED_DOOMED_CLAIMERS)} that die mid-start x ${String(SHARED_ROUNDS)} rounds; ${String(state.sweeps)} sweeps; ${String(starts + state.midStart)} starts and ${String(stopsDuring)} stops while lanes woke and parked; holders killed mid-start: ${String(state.midStart)}, mid-stop: ${String(state.midStop)}; starts that waited on a stop: ${String(onStops)}, on another lane's start: ${String(onStarts)}, on a dead holder's command: ${String(onOrphans)}; ${String(Date.now() - started)} ms`,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const SHARED_SEEDS = [7, 8, 9];

test(`stress: ${String(SHARED_CLAIMERS + SHARED_DOOMED_CLAIMERS)} lanes in separate processes wake and park around one shared service while the sweep stops it, and holders die mid-start and mid-stop: its start and stop never overlap, and every start returns with it running`, async () => {
  for (const seed of SHARED_SEEDS) await runSharedSeed(seed);
});

const RACE_ROUNDS = Number(process.env.STRESS_BORROW_ROUNDS ?? 12);

interface RaceTally {
  borrowed: number;
  claimed: number;
  refused: number;
}

async function borrowRace(round: number, tally: RaceTally): Promise<void> {
  const spare = 1 + (round % 2);
  const borrowers = 1 + ((round >> 1) % 2);
  const claimers = 1 + ((round >> 2) % 2);
  const s = sharedRegistry({
    ...DEFAULT_CONFIG,
    poolSize: 1 + spare,
    blocks: { metro: { first: 48600, last: 48609 }, api: { first: 48700, last: 48709 } },
  });
  const where = `borrow race round ${String(round)} (${String(spare)} free, ${String(borrowers)} borrowers, ${String(claimers)} claimers)`;
  try {
    const request = (name: string) => ({
      owner: s.owner,
      worktree: s.folder(name),
      projectRoot: s.folder(name),
      services: [
        { name: 'metro', type: 'metro' },
        { name: 'api', type: 'api' },
      ],
      device: { platform: 'ios' as const },
      waitMs: 0,
    });
    const a = (await s.registry().claim(request('a'))).lane;
    for (let i = 0; i < spare; i++) await s.registry().claim(request(`free-${String(i)}`));
    for (let i = 0; i < spare; i++) s.registry().releaseOwn(s.owner, s.folder(`free-${String(i)}`));
    const free = s
      .registry()
      .status()
      .pool.filter(d => d.laneId === null)
      .map(d => d.id ?? '');
    assert.equal(free.length, spare, where);

    const start = path.join(s.stateDir, '..', 'start');
    const finish = path.join(s.stateDir, '..', 'finish');
    for (const dir of [start, finish]) fs.mkdirSync(dir, { recursive: true });
    const plans = [
      ...Array.from({ length: borrowers }, (_, i): StressOp[] => [
        { kind: 'barrier', dir: start },
        { kind: 'pause', ms: ((round + i) % 4) * 3 },
        { kind: 'borrow', lane: { id: a.id, token: a.token }, count: spare },
        { kind: 'barrier', dir: finish },
      ]),
      ...Array.from({ length: claimers }, (_, i): StressOp[] => [
        { kind: 'barrier', dir: start },
        {
          kind: 'claim',
          worktree: s.folder(`claimer-${String(i)}`),
          platform: 'ios',
          device: 'iPhone 17',
          strict: false,
          boot: false,
          waitMs: 0,
        },
        { kind: 'barrier', dir: finish },
      ]),
    ];
    const running = plans.map(ops => startClaimer(s.plan(ops)));
    const ended = new Set<number>();
    running.forEach((r, i) => void r.exited.then(() => ended.add(i)));
    const reached = async (dir: string, what: string) => {
      const deadline = Date.now() + 30_000;
      while (!running.every((r, i) => ended.has(i) || fs.existsSync(barrierReady(dir, r.pid)))) {
        if (Date.now() > deadline) throw new Error(`${where}: not every contestant reached ${what}`);
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    };
    await reached(start, 'the start');
    fs.writeFileSync(barrierOpen(start), '');
    await reached(finish, 'the finish');
    const recorded = readRegistry(s.stateDir, db => ({
      claimed: db
        .prepare('SELECT device_id FROM devices WHERE claim_id IS NOT NULL')
        .all()
        .map(r => String(r.device_id)),
      leases: db
        .prepare('SELECT device_id, holder_pid, lane FROM device_leases')
        .all()
        .map(r => ({ id: String(r.device_id), pid: Number(r.holder_pid), lane: String(r.lane) })),
    }));
    fs.writeFileSync(barrierOpen(finish), '');
    const exits: ClaimerExit[] = await Promise.all(running.map(r => r.exited));

    const lent = new Map<number, string[]>();
    const claimed: string[] = [];
    exits.forEach((exit, i) => {
      const detail = `${where}, contestant ${String(i)}: code ${String(exit.code)} signal ${String(exit.signal)}\n${exit.stdout}${exit.stderr}`;
      const pid = running[i]?.pid ?? 0;
      if (i < borrowers) {
        assert.equal(exit.code, 0, detail);
        const line = /^borrowed (.*)$/m.exec(exit.stdout)?.[1];
        assert.ok(line, detail);
        const { ids } = JSON.parse(line) as { ids: string[] };
        lent.set(pid, ids);
        tally.borrowed += ids.length;
        return;
      }
      const won = /^claimed (.*)$/m.exec(exit.stdout)?.[1];
      if (won) {
        assert.equal(exit.code, 0, detail);
        claimed.push((JSON.parse(won) as { device: string }).device);
        tally.claimed += 1;
      } else {
        assert.equal(exit.code, EXIT_REFUSED, detail);
        tally.refused += 1;
      }
    });

    const given = [...[...lent.values()].flat(), ...claimed];
    assert.deepEqual([...given].sort(), [...free].sort(), `${where}: each free simulator went to exactly one contestant`);
    assert.deepEqual(
      recorded.claimed.filter(id => recorded.leases.some(l => l.id === id)),
      [],
      `${where}: no simulator is both claimed and lent`,
    );
    for (const [pid, ids] of lent) {
      assert.deepEqual(
        recorded.leases
          .filter(l => l.pid === pid)
          .map(l => l.id)
          .sort(),
        [...ids].sort(),
        `${where}: borrower ${String(pid)}'s leases`,
      );
    }
    assert.ok(
      recorded.leases.every(l => l.lane === a.id),
      where,
    );
    assert.equal(s.sims.all().length, 1 + spare, `${where}: nothing was created past the pool`);
  } finally {
    s.close();
  }
}

test(`stress: in ${String(RACE_ROUNDS)} rounds, borrowers and claimers in separate processes race for the pool's last free simulators: each goes to exactly one of them, and none is both lent and claimed`, async () => {
  const started = Date.now();
  const tally: RaceTally = { borrowed: 0, claimed: 0, refused: 0 };
  for (let round = 0; round < RACE_ROUNDS; round++) await borrowRace(round, tally);
  console.log(
    `borrow race: ${String(RACE_ROUNDS)} rounds; simulators lent ${String(tally.borrowed)}, claimed ${String(tally.claimed)}; claims refused ${String(tally.refused)}; ${String(Date.now() - started)} ms`,
  );
});

/**
 * One round of emulator borrowers and claimers released together against one lane's spare emulators, with only `pairs`
 * console and adb port pairs left that no lane holds and nothing listens on: each lent or claimed emulator takes one.
 */
async function emulatorBorrowRace(round: number, tally: RaceTally): Promise<void> {
  const spare = 1 + (round % 2);
  const pairs = 1 + ((round >> 1) % 2);
  const borrowers = 1 + ((round >> 2) % 2);
  const claimers = 1 + ((round >> 3) % 2);
  const s = sharedRegistry({
    ...DEFAULT_CONFIG,
    emulatorPoolSize: 1 + spare,
    blocks: { metro: { first: 48600, last: 48609 }, api: { first: 48700, last: 48709 } },
  });
  const where = `emulator borrow race round ${String(round)} (${String(spare)} free, ${String(pairs)} port pairs, ${String(borrowers)} borrowers, ${String(claimers)} claimers)`;
  try {
    const request = (name: string) => ({
      owner: s.owner,
      worktree: s.folder(name),
      projectRoot: s.folder(name),
      services: [
        { name: 'metro', type: 'metro' },
        { name: 'api', type: 'api' },
      ],
      device: { platform: 'android' as const },
      waitMs: 0,
    });
    const a = (await s.registry().claim(request('a'))).lane;
    for (let i = 0; i < spare; i++) await s.registry().claim(request(`free-${String(i)}`));
    for (let i = 0; i < spare; i++) s.registry().releaseOwn(s.owner, s.folder(`free-${String(i)}`));
    const free = s
      .registry()
      .status()
      .pool.filter(d => d.platform === 'android' && d.laneId === null)
      .map(d => d.id ?? '');
    assert.equal(free.length, spare, where);
    const open = [5560, 5556].slice(0, pairs);
    const listening = emulatorPorts().filter(p => !open.some(c => p === c || p === c + 1));

    const start = path.join(s.stateDir, '..', 'start');
    const finish = path.join(s.stateDir, '..', 'finish');
    for (const dir of [start, finish]) fs.mkdirSync(dir, { recursive: true });
    const plans = [
      ...Array.from({ length: borrowers }, (_, i): StressOp[] => [
        { kind: 'barrier', dir: start },
        { kind: 'pause', ms: ((round + i) % 4) * 3 },
        { kind: 'borrow', lane: { id: a.id, token: a.token }, count: spare },
        { kind: 'barrier', dir: finish },
      ]),
      ...Array.from({ length: claimers }, (_, i): StressOp[] => [
        { kind: 'barrier', dir: start },
        { kind: 'pause', ms: ((round + i + 2) % 4) * 3 },
        {
          kind: 'claim',
          worktree: s.folder(`claimer-${String(i)}`),
          platform: 'android',
          device: 'pixel_8',
          strict: false,
          boot: false,
          waitMs: 0,
        },
        { kind: 'barrier', dir: finish },
      ]),
    ];
    const running = plans.map(ops => startClaimer({ ...s.plan(ops), listening }));
    const ended = new Set<number>();
    running.forEach((r, i) => void r.exited.then(() => ended.add(i)));
    const reached = async (dir: string, what: string) => {
      const deadline = Date.now() + 30_000;
      while (!running.every((r, i) => ended.has(i) || fs.existsSync(barrierReady(dir, r.pid)))) {
        if (Date.now() > deadline) throw new Error(`${where}: not every contestant reached ${what}`);
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    };
    await reached(start, 'the start');
    fs.writeFileSync(barrierOpen(start), '');
    await reached(finish, 'the finish');
    const recorded = readRegistry(s.stateDir, db => ({
      claimed: db
        .prepare('SELECT device_id FROM devices WHERE claim_id IS NOT NULL')
        .all()
        .map(r => String(r.device_id)),
      lanePorts: db
        .prepare("SELECT port FROM ports WHERE service = 'emulator'")
        .all()
        .map(r => Number(r.port)),
      leases: db
        .prepare('SELECT device_id, holder_pid, lane, console_port FROM device_leases')
        .all()
        .map(r => ({ id: String(r.device_id), pid: Number(r.holder_pid), lane: String(r.lane), port: Number(r.console_port) })),
    }));
    fs.writeFileSync(barrierOpen(finish), '');
    const exits: ClaimerExit[] = await Promise.all(running.map(r => r.exited));

    const lent = new Map<number, string[]>();
    const claimed: string[] = [];
    exits.forEach((exit, i) => {
      const detail = `${where}, contestant ${String(i)}: code ${String(exit.code)} signal ${String(exit.signal)}\n${exit.stdout}${exit.stderr}`;
      const pid = running[i]?.pid ?? 0;
      if (i < borrowers) {
        assert.equal(exit.code, 0, detail);
        const line = /^borrowed (.*)$/m.exec(exit.stdout)?.[1];
        assert.ok(line, detail);
        const { ids, serials } = JSON.parse(line) as { ids: string[]; serials: string[] };
        assert.ok(
          serials.every(serial => open.some(p => serial === `emulator-${String(p)}`)),
          detail,
        );
        lent.set(pid, ids);
        tally.borrowed += ids.length;
        return;
      }
      const won = /^claimed (.*)$/m.exec(exit.stdout)?.[1];
      if (won) {
        assert.equal(exit.code, 0, detail);
        const got = JSON.parse(won) as { device: string; serial: string };
        assert.ok(
          open.some(p => got.serial === `emulator-${String(p)}`),
          detail,
        );
        claimed.push(got.device);
        tally.claimed += 1;
      } else {
        assert.equal(exit.code, EXIT_REFUSED, detail);
        tally.refused += 1;
      }
    });

    const given = [...[...lent.values()].flat(), ...claimed];
    assert.equal(
      given.length,
      Math.min(spare, pairs),
      `${where}: every emulator or pair that could go went: ${given.join(', ')}`,
    );
    assert.equal(new Set(given).size, given.length, `${where}: no emulator went to two contestants`);
    assert.ok(
      given.every(id => free.includes(id)),
      `${where}: only the spare emulators went`,
    );
    assert.deepEqual(
      recorded.claimed.filter(id => recorded.leases.some(l => l.id === id)),
      [],
      `${where}: no emulator is both claimed and lent`,
    );
    const held = [...recorded.lanePorts, ...recorded.leases.map(l => l.port)];
    assert.equal(new Set(held).size, held.length, `${where}: each console port pair is held once: ${held.join(', ')}`);
    for (const [pid, ids] of lent) {
      assert.deepEqual(
        recorded.leases
          .filter(l => l.pid === pid)
          .map(l => l.id)
          .sort(),
        [...ids].sort(),
        `${where}: borrower ${String(pid)}'s leases`,
      );
    }
    assert.ok(
      recorded.leases.every(l => l.lane === a.id),
      where,
    );
    assert.equal(s.emulators.all().length, 1 + spare, `${where}: nothing was created past the pool`);
  } finally {
    s.close();
  }
}

const EMULATOR_RACE_ROUNDS = Math.max(RACE_ROUNDS, 16);

test(`stress: in ${String(EMULATOR_RACE_ROUNDS)} rounds, emulator borrowers and claimers in separate processes race for the last free emulators and console port pairs: each goes to exactly one of them`, async () => {
  const started = Date.now();
  const tally: RaceTally = { borrowed: 0, claimed: 0, refused: 0 };
  for (let round = 0; round < EMULATOR_RACE_ROUNDS; round++) await emulatorBorrowRace(round, tally);
  console.log(
    `emulator borrow race: ${String(EMULATOR_RACE_ROUNDS)} rounds; emulators lent ${String(tally.borrowed)}, claimed ${String(tally.claimed)}; claims refused ${String(tally.refused)}; ${String(Date.now() - started)} ms`,
  );
});
