import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { systemClock } from '../../src/clock.ts';
import { DeviceBackendError } from '../../src/devices/backend.ts';
import { DEFAULT_FIXTURE_LOCATION } from '../../src/devices/hygiene.ts';
import { DEVICE_ENV } from '../../src/hooks/env.ts';
import { identityOf, systemProcesses, type ProcessIdentity } from '../../src/processes.ts';
import { consolePortOf } from '../../src/registry/config.ts';
import { databasePath } from '../../src/registry/paths.ts';
import { tcpProbe } from '../../src/registry/ports.ts';
import { runRegistryCommand } from '../../src/registry-cli.ts';
import { readRegistryStatus, Registry } from '../../src/registry/registry.ts';
import type { LaneScreen } from '../../src/registry/screens.ts';
import type { Lane, LaneStatus, PoolDeviceStatus } from '../../src/registry/types.ts';
import { realServiceSystem } from '../../src/services/system.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import type { EnvDeps } from '../../src/up/deps.ts';
import { laneDir, lastCallFile, readUpRecord, writeUpRecord } from '../../src/up/lane-files.ts';
import { noPhoneVariables } from '../../src/up/no-phone.ts';
import { runSweep } from '../../src/up/sweep.ts';
import { up } from '../../src/up/up.ts';
import { FakeAdb } from '../devices/fake-adb.ts';
import type { ExecRunPlan } from '../support/exec-runner.ts';
import {
  blockUninstall,
  BUILD_ENV,
  FAKE_ADB,
  FAKE_MAESTRO,
  FAKE_XCRUN,
  pageScript,
  placeApp,
  READY_ENV,
  STATE_ENV,
  toolsRecord,
  uninstalled,
  writeFlows,
  writePageScripts,
  type ToolsRecord,
} from '../support/page-scripts.ts';
import { FakeDevices, tempDir, untilGate } from '../support/fakes.ts';
import { pidsIn, signalGroupOf, signalProcess } from '../support/signals.ts';
import { alive, BUNDLE, CONFIG, OPTIONS, until, world, type World } from '../support/up-world.ts';

const LIMIT = { timeout: 60_000 };
const RUNNER = path.join(import.meta.dirname, '..', 'support', 'exec-runner.ts');
const SUMMARY = 'agentlane exec: the command has ';

/** An app with no services to start, built for Android, so each up is quick. */
const ANDROID = {
  ...CONFIG,
  app: { ...CONFIG.app, launch: 'hook', android: { output: 'build/app.apk' } },
  services: {},
  hooks: {
    build: 'mkdir -p build && printf com.example.fake > build/app.apk',
    launch: 'echo launched >> launch.log',
  },
  preconditions: [],
};

/** The same app with a server it dials, which up makes reachable on the emulator with adb reverse. */
const DIALED = { ...ANDROID, services: { api: CONFIG.services.api } };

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

interface Setup {
  w: World;
  lane: Lane;
  /** The lane's own emulator's adb serial. */
  own: string;
}

function setRegistryConfig(w: World, settings: Record<string, unknown>): void {
  const file = path.join(w.state, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ ...(JSON.parse(fs.readFileSync(file, 'utf8')) as object), ...settings }));
}

/** A world with its Android lane up on a fake emulator. */
async function laneUp(t: TestContext, config: unknown = ANDROID): Promise<Setup> {
  const w = world(t);
  w.write(config);
  const result = await up(w.deps(), { ...OPTIONS, platform: 'android' });
  const own = result.lane.device?.serial;
  assert.equal(result.lane.device?.platform, 'android', w.lines.join('\n'));
  assert.ok(own, 'the lane has an adb serial');
  w.lines.length = 0;
  return { w, lane: result.lane, own };
}

function avds(w: World): FakeDevices {
  const android = w.deps().devices.android;
  assert.ok(android instanceof FakeDevices);
  return android;
}

function journal(w: World): string[] {
  return fs.existsSync(avds(w).journal) ? fs.readFileSync(avds(w).journal, 'utf8').split('\n') : [];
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

/** The AVD last booted as `serial`, by the fake emulator backend's journal. */
function avdOn(w: World, serial: string): string {
  const port = consolePortOf(serial);
  const booted = journal(w)
    .map(line => new RegExp(`^boot (\\S+) on ${String(port)}$`).exec(line)?.[1])
    .filter((id): id is string => id !== undefined);
  const id = booted.at(-1);
  assert.ok(id, `no emulator booted as ${serial}`);
  return id;
}

/** The adb serial the AVD `id` was last booted as, by the fake emulator backend's journal. */
function serialBooted(w: World, id: string): string {
  const port = journal(w)
    .map(line => new RegExp(`^boot ${id} on (\\d+)$`).exec(line)?.[1])
    .filter((p): p is string => p !== undefined)
    .at(-1);
  assert.ok(port, `${id} was never booted`);
  return `emulator-${port}`;
}

/** Each emulator lent as one of `serials` was stopped through adb on that serial and is back in the pool: free, lent to no one, not running. */
function allBack(w: World, serials: readonly string[]): void {
  assert.deepEqual(borrowed(w), [], 'status shows no borrow');
  const lines = journal(w);
  const devices = pool(w);
  for (const serial of serials) {
    assert.ok(lines.includes(`emu kill ${serial}`), `${serial} was stopped`);
    const id = avdOn(w, serial);
    const device = devices.find(d => d.id === id);
    assert.ok(device, id);
    assert.deepEqual([device.laneId, device.borrow, device.state], [null, null, 'shutdown'], serial);
  }
}

test(
  "exec --devices 3 on an Android lane gives the command the lane's emulator and two borrowed ones by adb serial, each booted on a console port of its own with the lane's adb reverse rules and hygiene and no app, says so, and gives them back stopped",
  LIMIT,
  async t => {
    const { w, lane, own } = await laneUp(t, DIALED);
    const api = lane.ports.find(p => p.service === 'api')?.port;
    assert.ok(api);
    const startsBefore = w.driverStarts.length;
    const ran = await exec(w.deps(), ['--devices', '3', '--', ...record()]);
    assert.equal(ran.code, 0, w.lines.join('\n'));
    assert.equal(ran.stdout, '');

    const ids = deviceIds(w);
    const [first, ...lent] = ids;
    assert.equal(first, own, "the lane's own emulator comes first");
    assert.equal(w.read('device.out'), own, 'AGENTLANE_DEVICE is unchanged');
    assert.equal(lent.length, 2);
    assert.equal(new Set(ids).size, 3);
    for (const serial of lent) {
      assert.match(serial, /^emulator-\d+$/);
      const port = consolePortOf(serial);
      assert.ok(port !== null && journal(w).includes(`boot ${avdOn(w, serial)} on ${String(port)}`), serial);
      const adb = w.emulators.get(serial);
      assert.ok(adb, `nothing ran adb on ${serial}`);
      assert.deepEqual(adb.location, DEFAULT_FIXTURE_LOCATION, `the fixture location on ${serial}`);
      assert.equal(adb.night, 'light');
      for (const key of ['window_animation_scale', 'transition_animation_scale', 'animator_duration_scale'])
        assert.equal(adb.globals.get(key), '0', `${key} on ${serial}`);
      assert.deepEqual([...adb.reverseRules], [[api, api]], `the lane's api reaches ${serial} as it reaches the lane's own`);
      assert.deepEqual(
        adb.calls.filter(c => c.startsWith('install ') || c.startsWith('am start') || c.startsWith('force-stop')),
        [],
        `no app on ${serial}`,
      );
    }
    assert.equal(w.driverStarts.length, startsBefore, 'no driver was started');
    const names = lent.map(serial => `${avdOn(w, serial)} as ${serial}`);
    assert.deepEqual(summaries(w), [
      `${SUMMARY}3 emulators in AGENTLANE_DEVICES: the lane's own and 2 borrowed from the pool until it ends (${names.join(', ')})`,
    ]);
    allBack(w, lent);
    assert.equal(lanes(w)[0]?.device?.serial, own, 'the lane still holds its own emulator, on its own port');
    assert.ok(!journal(w).includes(`emu kill ${own}`), "the lane's own emulator kept running");
  },
);

test(
  'with one spare emulator, --devices 3 gives the command two and says why not three; a failing command still gives it back, and exec exits with its code',
  LIMIT,
  async t => {
    const { w, lane, own } = await laneUp(t);
    setRegistryConfig(w, { emulatorPoolSize: 2 });
    const ran = await exec(w.deps(), ['--devices', '3', '--', ...record(5)]);
    assert.equal(ran.code, 5, w.lines.join('\n'));
    const [first, spare, ...more] = deviceIds(w);
    assert.equal(first, own);
    assert.ok(spare);
    assert.deepEqual(more, []);
    assert.deepEqual(summaries(w), [
      `${SUMMARY}2 of the 3 emulators it asked for in AGENTLANE_DEVICES: the lane's own and 1 borrowed from the pool until it ends (${avdOn(w, spare)} as ${spare}), because no other ${lane.device?.deviceTypeName ?? ''}, ${lane.device?.runtimeName ?? ''} emulator is free, and the pool has no room for another: 2 of at most 2 emulators`,
    ]);
    allBack(w, [spare]);
  },
);

test(
  'what an emulator says while it is slow to boot, and about how it started, reaches the user of up and of exec --devices',
  LIMIT,
  async t => {
    const w = world(t);
    avds(w).bootNote = 'started without the GPU';
    avds(w).slowBootNote = 'still booting';
    w.write(ANDROID);
    await up(w.deps(), { ...OPTIONS, platform: 'android' });
    assert.ok(w.lines.includes('agentlane up: still booting'), w.lines.join('\n'));
    assert.ok(w.lines.includes('agentlane up: started without the GPU'), w.lines.join('\n'));
    const ran = await exec(w.deps(), ['--devices', '2', '--', 'true']);
    assert.equal(ran.code, 0, w.lines.join('\n'));
    assert.ok(w.lines.includes('agentlane exec: still booting'), w.lines.join('\n'));
    assert.ok(w.lines.includes('agentlane exec: started without the GPU'), w.lines.join('\n'));
  },
);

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
  "with the pool full, the memory budget spent, every console port pair taken or a lane queued for a device, --devices 3 runs the command on the lane's emulator alone and says why",
  LIMIT,
  async t => {
    const everyPortListening = { listening: (ports: readonly number[]) => Promise.resolve(new Set(ports)) };
    const cases: [string, (s: Setup) => Promise<Partial<EnvDeps>>, (s: Setup) => string | RegExp][] = [
      [
        'pool full',
        s => {
          setRegistryConfig(s.w, { emulatorPoolSize: 1 });
          return Promise.resolve({});
        },
        s =>
          `because no other ${s.lane.device?.deviceTypeName ?? ''}, ${s.lane.device?.runtimeName ?? ''} emulator is free, and the pool has no room for another: 1 of at most 1 emulators`,
      ],
      [
        'memory budget',
        s => {
          setRegistryConfig(s.w, { memoryBudgetGB: 4 });
          return Promise.resolve({});
        },
        () => 'because the memory budget allows no more emulators: 4.5 GB of 4.5 GB in use',
      ],
      [
        'ports',
        () => Promise.resolve({ ports: everyPortListening }),
        () => 'because no emulator console and adb port pair is free in 5554-5585, the only ports a running adb server scans',
      ],
      [
        'queued',
        async s => {
          setRegistryConfig(s.w, { emulatorPoolSize: 2 });
          const registry = Registry.open({
            dir: s.w.state,
            processes: systemProcesses,
            ports: tcpProbe,
            devices: s.w.deps().devices,
          });
          t.after(() => {
            registry.close();
          });
          const owner = { kind: 'process' as const, process: await sleeper(t), sessionId: null, threadId: null };
          const request = (folder: string, waitMs: number) => ({
            owner,
            worktree: path.join(s.w.root, folder),
            projectRoot: path.join(s.w.root, folder),
            services: [],
            device: { platform: 'android' as const },
            waitMs,
          });
          await registry.claim(request('second', 0));
          void registry.claim(request('third', LIMIT.timeout)).catch(() => undefined);
          await until(() => readRegistryStatus({ dir: s.w.state, processes: systemProcesses }).queue.length === 1);
          return {};
        },
        s => new RegExp(`because a lane is queued for a device: .* in ${path.join(s.w.root, 'third')} \\(pid \\d+\\)$`),
      ],
    ];
    for (const [name, arrange, why] of cases) {
      const s = await laneUp(t);
      const over = await arrange(s);
      const ran = await exec(s.w.deps(over), ['--devices', '3', '--', ...record(0)]);
      assert.equal(ran.code, 0, `${name}: ${s.w.lines.join('\n')}`);
      assert.deepEqual(deviceIds(s.w), [s.own], name);
      const [line = ''] = summaries(s.w);
      const head = `${SUMMARY}1 of the 3 emulators it asked for in AGENTLANE_DEVICES: the lane's own, `;
      assert.ok(line.startsWith(head), `${name}: ${line}`);
      const reason = why(s);
      if (typeof reason === 'string') assert.equal(line.slice(head.length), reason, name);
      else assert.match(line.slice(head.length), reason, name);
      assert.deepEqual(borrowed(s.w), [], name);
    }
  },
);

test(
  "--devices 1 on an Android lane borrows nothing and gives the command the lane's own serial in AGENTLANE_DEVICES",
  LIMIT,
  async t => {
    const { w, own } = await laneUp(t);
    const before = journal(w).length;
    const ran = await exec(w.deps(), ['--devices', '1', '--', ...record(0)]);
    assert.equal(ran.code, 0, w.lines.join('\n'));
    assert.deepEqual(deviceIds(w), [own]);
    assert.deepEqual(summaries(w), [`${SUMMARY}1 emulator in AGENTLANE_DEVICES: the lane's own`]);
    assert.deepEqual(journal(w).slice(before), [], 'no emulator was made, booted or stopped');
  },
);

test(
  'a borrowed emulator that does not boot, or whose hygiene does not take, goes back at once, stopped, and the command runs on the rest',
  LIMIT,
  async t => {
    const { w, own } = await laneUp(t);
    let failed: string | null = null;
    avds(w).onBoot = id => {
      if (failed !== null) return;
      failed = id;
      throw new DeviceBackendError('boot failed (fake)');
    };
    let lentAtSummary: PoolDeviceStatus[] = [];
    const watching = w.deps({
      log: line => {
        w.lines.push(line);
        if (line.startsWith(SUMMARY)) lentAtSummary = borrowed(w);
      },
    });
    const ran = await exec(watching, ['--devices', '3', '--', ...record(0)]);
    avds(w).onBoot = null;
    assert.equal(ran.code, 0, w.lines.join('\n'));
    const [first, kept, ...more] = deviceIds(w);
    assert.equal(first, own);
    assert.ok(kept && failed);
    assert.deepEqual(more, []);
    assert.deepEqual(summaries(w), [
      `${SUMMARY}2 of the 3 emulators it asked for in AGENTLANE_DEVICES: the lane's own and 1 borrowed from the pool until it ends (${avdOn(w, kept)} as ${kept}), because ${String(failed)} as ${serialBooted(w, String(failed))} did not boot (boot failed (fake))`,
    ]);
    assert.deepEqual(
      lentAtSummary.map(d => d.id),
      [avdOn(w, kept)],
      'the one that did not boot was back in the pool before the command ran',
    );
    allBack(w, [kept]);

    w.lines.length = 0;
    const stuck = new FakeAdb('stuck');
    stuck.stickyNight = true;
    stuck.night = 'dark';
    const again = await exec(w.deps({ adb: serial => (serial === own ? (w.emulators.get(own) ?? stuck) : stuck) }), [
      '--devices',
      '2',
      '--',
      ...record(0),
    ]);
    assert.equal(again.code, 0, w.lines.join('\n'));
    assert.deepEqual(deviceIds(w), [own]);
    const [line = ''] = summaries(w);
    assert.match(
      line,
      new RegExp(
        `^${SUMMARY}1 of the 2 emulators it asked for in AGENTLANE_DEVICES: the lane's own, because agentlane-emu-\\S+ as emulator-\\d+: capture hygiene did not take on `,
      ),
    );
    assert.deepEqual(borrowed(w), []);
  },
);

test(
  'maestro under exec --devices on an Android lane drives an emulator lent to the command when --udid or --device names its serial, and still refuses any other',
  LIMIT,
  async t => {
    const { w, own } = await laneUp(t, { ...ANDROID, driver: {} });
    const log = path.join(w.root, 'maestro.log');
    const fake = path.join(w.root, 'fake-maestro');
    fs.writeFileSync(fake, `#!/bin/sh\nprintf 'maestro %s\\n' "$*" >> '${log}'\n`, { mode: 0o755 });
    const base = w.deps();
    const script = [
      'set -- $(printf %s "$AGENTLANE_DEVICES" | tr , " ")',
      'maestro --udid "$2" test a.yaml; echo "lent $?" >> codes',
      'maestro --device "$3" test b.yaml; echo "other lent $?" >> codes',
      'maestro test c.yaml; echo "none $?" >> codes',
      'maestro --udid emulator-9998 test d.yaml 2> refused.err; echo "foreign $?" >> codes',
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
    const [, first = '', second = ''] = deviceIds(w);
    assert.deepEqual(w.read('codes').trim().split('\n'), ['lent 0', 'other lent 0', 'none 0', 'foreign 2']);
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
    assert.equal(calls.length, 3);
    assert.match(calls[0] ?? '', new RegExp(`^maestro --udid ${first} test --debug-output \\S+ a\\.yaml$`));
    assert.match(calls[1] ?? '', new RegExp(`^maestro --device ${second} test --debug-output \\S+ b\\.yaml$`));
    assert.match(calls[2] ?? '', new RegExp(`^maestro --udid ${own} test --debug-output \\S+ c\\.yaml$`));
    assert.equal(
      w.read('refused.err').trim(),
      `agentlane: this maestro drives lane ${lanes(w)[0]?.id ?? ''}'s emulators in AGENTLANE_DEVICES, ${[own, first, second].join(',')}, not emulator-9998. Name one of them with --udid, or drop --udid/--device for the lane's own.`,
    );
    allBack(w, [first, second]);
  },
);

test(
  "inside exec --devices on an Android lane, a plain exec on the same lane passes on the outer loan's serials and borrows nothing",
  LIMIT,
  async t => {
    const { w, own } = await laneUp(t);
    const plan: ExecRunPlan = {
      cwd: w.project,
      devices: path.join(w.root, 'devices'),
      avds: path.join(w.root, 'avds'),
      args: ['--', 'sh', '-c', `printf '%s|%s' "\${AGENTLANE_DEVICES-}" "\${AGENTLANE_LOAN-}" > inner.env`],
    };
    const planFile = path.join(w.root, 'inner-plan.json');
    fs.writeFileSync(planFile, JSON.stringify(plan));
    const outer = [
      'printf %s "$AGENTLANE_DEVICES" > devices.out',
      `'${process.execPath}' '${RUNNER}' '${planFile}' 2> inner.err`,
    ].join('\n');
    const before = journal(w).length;
    const ran = await exec(w.deps(), ['--devices', '2', '--', 'sh', '-c', outer]);
    assert.equal(ran.code, 0, `${w.lines.join('\n')}\n${w.read('inner.err')}`);
    const ids = deviceIds(w);
    assert.equal(ids[0], own);
    const [devices = '', loan = ''] = w.read('inner.env').split('|');
    assert.equal(devices, ids.join(','));
    assert.match(loan, /^[0-9a-f]{16}$/);
    assert.ok(!w.read('inner.err').includes(SUMMARY), `the inner exec lent:\n${w.read('inner.err')}`);
    const lent = ids[1] ?? '';
    assert.equal(
      journal(w)
        .slice(before)
        .filter(line => line === `emu kill ${lent}`).length,
      1,
      'given back once',
    );
    allBack(w, [lent]);
  },
);

/** The whole app, with its bundler and the server it dials, so the lane up brings up is ready. */
const READY = {
  ...CONFIG,
  app: { ...CONFIG.app, android: { output: 'build/app.apk' } },
  hooks: { ...CONFIG.hooks, build: ANDROID.hooks.build },
};

test(
  "with no lane, exec --platform android --devices 2 brings the lane up through up, then borrows beside the lane's emulator, which reaches the lane's bundler and server as the lane's own does",
  LIMIT,
  async t => {
    const w = world(t);
    w.write(READY);
    const ran = await exec(w.deps(), ['--platform', 'android', '--devices', '2', '--', ...record(0)]);
    assert.equal(ran.code, 0, w.lines.join('\n'));
    const [lane] = lanes(w);
    const [own = '', lent, ...more] = deviceIds(w);
    assert.equal(own, lane?.device?.serial);
    assert.ok(lent);
    assert.deepEqual(more, []);
    const ready = w.lines.findIndex(l => l.startsWith('agentlane up: ready in '));
    const summary = w.lines.findIndex(l => l.startsWith(SUMMARY));
    assert.ok(ready >= 0 && summary > ready, w.lines.join('\n'));
    assert.deepEqual(
      [...(w.emulators.get(lent)?.reverseRules ?? [])].sort(),
      [...(w.emulators.get(own)?.reverseRules ?? [])].sort(),
      "the lane's own reverse rules",
    );
    assert.equal(w.emulators.get(lent)?.reverseRules.size, 2, 'the bundler and the dialed server');
    allBack(w, [lent]);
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
    devices: path.join(w.root, 'devices'),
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
  t.after(() => {
    signalGroupOf(child.pid, 'SIGKILL');
    for (const pid of pidsIn(path.join(w.project, 'command.pid'))) signalProcess(pid, 'SIGKILL');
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
  ['SIGHUP', 129, false],
] as const) {
  test(
    `exec stopped by ${signal} while its command runs on an Android lane gives back every borrowed emulator, stopped, with its port pair, and exits with the command's code`,
    LIMIT,
    async t => {
      const { w, lane } = await laneUp(t);
      const run = execApart(t, w, ['--devices', '3', '--', ...RECORD_AND_SLEEP]);
      const lent = await commandRunning(w, run);
      assert.equal(lent.length, 2, run.stderr());
      assert.deepEqual(
        borrowed(w)
          .map(d => [d.borrow?.serial, d.borrow?.lane, d.borrow?.pid, d.state])
          .sort(),
        lent.map(serial => [serial, lane.id, run.child.pid, 'booted']).sort(),
        'lent to the exec process, for the lane, booted on their serials',
      );
      assert.ok(group ? signalGroupOf(run.child.pid, signal) : signalProcess(run.child.pid, signal), 'exec is running');
      assert.deepEqual(await run.ended, { code, signal: null }, run.stderr());
      assert.equal(alive(Number(w.read('command.pid'))), false, 'the command was stopped');
      allBack(w, lent);
    },
  );
}

test(
  'exec stopped by SIGTERM while it boots the borrowed emulators gives them back and never runs the command',
  LIMIT,
  async t => {
    const { w } = await laneUp(t);
    const started = path.join(w.root, 'boot-started');
    const gate = path.join(w.root, 'boot-gate');
    const run = execApart(t, w, ['--devices', '3', '--', ...RECORD_AND_SLEEP], { bootGate: gate, bootStarted: started });
    await until(() => fs.existsSync(started), 30_000).catch(() => assert.fail(`no boot started:\n${run.stderr()}`));
    const lent = borrowed(w).map(d => d.borrow?.serial ?? '');
    assert.equal(lent.length, 2, run.stderr());
    run.child.kill('SIGTERM');
    fs.writeFileSync(gate, '');
    assert.deepEqual(await run.ended, { code: 143, signal: null }, run.stderr());
    assert.match(
      run.stderr(),
      /^agentlane exec: stopped by SIGTERM while it booted the borrowed emulators, so it gave them back and the command did not run$/m,
    );
    assert.equal(fs.existsSync(path.join(w.project, 'devices.out')), false, 'the command ran');
    allBack(w, lent);
  },
);

test(
  'exec on an Android lane stops a process the command left running and names it among the borrowed emulators, and does not count one the command had already stopped',
  LIMIT,
  async t => {
    const { w } = await laneUp(t);
    t.after(() => {
      for (const pid of pidsIn(path.join(w.project, 'worker.pid'))) signalProcess(pid, 'SIGKILL');
    });
    const leaves = execApart(t, w, [
      '--devices',
      '2',
      '--',
      'sh',
      '-c',
      'printf %s "$AGENTLANE_DEVICES" > devices.out; sleep 30 & echo $! > worker.pid; exit 4',
    ]);
    assert.deepEqual(await leaves.ended, { code: 4, signal: null }, leaves.stderr());
    const worker = Number(w.read('worker.pid'));
    assert.equal(alive(worker), false, 'the worker was stopped');
    allBack(w, deviceIds(w).slice(1));
    assert.match(
      leaves.stderr(),
      new RegExp(
        `^agentlane exec: stopped 1 process the command left running \\(pid ${String(worker)}\\) before giving back the borrowed emulators$`,
        'm',
      ),
    );

    fs.rmSync(path.join(w.project, 'devices.out'));
    const stopsItsOwn = execApart(t, w, [
      '--devices',
      '2',
      '--',
      'sh',
      '-c',
      [
        'printf %s "$AGENTLANE_DEVICES" > devices.out',
        `sh -c 'trap "sleep 0.1; exit 0" TERM; while :; do sleep 0.01; done' &`,
        'echo $! > worker.pid',
        'sleep 0.3',
        'kill $!',
        'exit 4',
      ].join('\n'),
    ]);
    assert.deepEqual(await stopsItsOwn.ended, { code: 4, signal: null }, stopsItsOwn.stderr());
    allBack(w, deviceIds(w).slice(1));
    assert.doesNotMatch(stopsItsOwn.stderr(), /left running/);
  },
);

test(
  'when exec on an Android lane is killed by SIGKILL, its command stops, and the next claim takes back the emulators it borrowed, stopped, and their port pairs',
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

    const lentPorts = new Set(lent.map(consolePortOf).flatMap(port => (port === null ? [] : [port, port + 1])));
    const onlyThoseFree = {
      listening: (ports: readonly number[]) => Promise.resolve(new Set(ports.filter(p => !lentPorts.has(p)))),
    };
    const registry = Registry.open({
      dir: w.state,
      processes: systemProcesses,
      ports: onlyThoseFree,
      devices: w.deps().devices,
    });
    t.after(() => {
      registry.close();
    });
    const next = await registry.claim({
      owner: { kind: 'process', process: await sleeper(t), sessionId: null, threadId: null },
      worktree: path.join(w.root, 'next'),
      projectRoot: path.join(w.root, 'next'),
      services: [],
      device: { platform: 'android' },
      waitMs: 0,
    });
    for (const serial of lent) {
      assert.ok(
        next.notes.includes(
          `took back pool emulator ${avdOn(w, serial)} to shut it down: the run that borrowed it for lane ${lane.id} (pid ${String(execPid)}) ended without giving it back`,
        ),
        next.notes.join('\n'),
      );
      assert.ok(journal(w).includes(`emu kill ${serial}`), `${serial} was stopped`);
    }
    assert.deepEqual(borrowed(w), []);
    const ids = lent.map(serial => avdOn(w, serial));
    assert.ok(
      next.lane.device?.serial && lent.includes(next.lane.device.serial) && ids.includes(next.lane.device.id),
      'the next lane got an emulator taken back, on a port pair the run had held',
    );
  },
);

interface PageRun {
  status: number | null;
  stderr: string;
  record: ToolsRecord;
  /** The app ids the shards removed from each device. */
  removed: Record<string, string[]>;
}

/** What a page run's lane gives its command: AGENTLANE_APP's file, or null to leave it unset, and the shard script. */
interface PageLane {
  app?: string | null;
  shard?: string;
  /**
   * Which device variables the command gets: both, as under exec --devices; AGENTLANE_DEVICE alone, as under exec; none; or
   * what stands in AGENTLANE_DEVICE under an exec that named none of several phones.
   */
  ids?: 'both' | 'own' | 'none' | 'unnamed';
  /** The borrowed devices that have the app from their last use. */
  had?: readonly string[];
  /** The devices whose uninstall fails. */
  stuck?: readonly string[];
}

const PAGE_BUILD = 'the lane build';
const NO_DEVICE = noPhoneVariables(
  (['ios', 'android'] as const).map(platform => ({ name: platform, platform }) as LaneScreen),
  { device: null },
)[DEVICE_ENV];

/**
 * Runs the devices page's ui-tests.sh, as printed, in a folder of its own with the given flows, on fake devices of
 * `platform`, the first the lane's own, which runs the build already, whose test tools record what they did. Its
 * AGENTLANE_PLATFORM says web, as on a lane brought up for a device and then the web.
 */
function runPageScripts(
  platform: 'ios' | 'android',
  devices: readonly string[],
  flows: readonly string[],
  lane: PageLane = {},
): PageRun {
  const dir = tempDir('page-scripts');
  writePageScripts(dir, lane.shard);
  writeFlows(dir, flows);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'adb'), FAKE_ADB, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'xcrun'), FAKE_XCRUN, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'maestro'), FAKE_MAESTRO, { mode: 0o755 });
  let built: string;
  if (platform === 'ios') {
    built = path.join(dir, 'build', 'Lane.app');
    fs.mkdirSync(built, { recursive: true });
    fs.writeFileSync(path.join(built, 'bundle-id'), PAGE_BUILD);
  } else {
    built = path.join(dir, 'build', 'com.example.lane.apk');
    fs.mkdirSync(path.dirname(built));
    fs.writeFileSync(built, PAGE_BUILD);
  }
  const app = lane.app === undefined ? built : lane.app;
  const state = path.join(dir, 'state');
  for (const device of lane.had ?? []) placeApp(state, device, shardApp());
  for (const device of lane.stuck ?? []) blockUninstall(state, device);
  const ran = spawnSync('./scripts/ui-tests.sh', [], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      LC_ALL: 'C',
      [STATE_ENV]: state,
      [BUILD_ENV]: PAGE_BUILD,
      [READY_ENV]: devices[0],
      AGENTLANE_PLATFORM: 'web',
      ...(lane.ids === 'none' ? {} : { AGENTLANE_DEVICE: lane.ids === 'unnamed' ? NO_DEVICE : devices[0] }),
      ...((lane.ids ?? 'both') === 'both' ? { AGENTLANE_DEVICES: devices.join(',') } : {}),
      ...(app === null ? {} : { AGENTLANE_APP: app }),
    },
  });
  return { status: ran.status, stderr: ran.stderr, record: toolsRecord(state), removed: uninstalled(state) };
}

/** The app id the devices page's shard removes from a borrowed device before it installs the lane's build. */
function shardApp(): string {
  const app = /^app=(.+)$/m.exec(pageScript('ui-test-shard.sh'))?.[1];
  assert.ok(app, 'the shard script names no app');
  return app;
}

test("the devices page's scripts install the lane's build from AGENTLANE_APP on each borrowed device, by its kind of file, whatever AGENTLANE_PLATFORM says, and not on the lane's own, then run each shard's share of the .yaml and .yml flows, a name with a space as one and config.yaml left out; a suite with no flows, or a borrowed shard with no build to install, fails", () => {
  for (const [platform, devices] of [
    [
      'ios',
      ['A1B2C3D4-0000-0000-0000-000000000001', 'A1B2C3D4-0000-0000-0000-000000000002', 'A1B2C3D4-0000-0000-0000-000000000003'],
    ],
    ['android', ['emulator-5584', 'emulator-5582', 'emulator-5580']],
  ] as const) {
    const [own = '', second = '', third = ''] = devices;
    const suite = ['a.yaml', 'sign in.yaml', 'config.yaml', 'd.yml', 'e.yaml'];
    const full = runPageScripts(platform, devices, suite, { had: [second] });
    assert.equal(full.status, 0, `${platform}: ${full.stderr}`);
    assert.deepEqual(
      full.record,
      {
        installed: { [second]: PAGE_BUILD, [third]: PAGE_BUILD },
        ran: {
          [own]: ['.maestro/a.yaml', '.maestro/d.yml'],
          [second]: ['.maestro/e.yaml'],
          [third]: ['.maestro/sign in.yaml'],
        },
      },
      platform,
    );
    assert.deepEqual(
      full.removed,
      { [second]: [shardApp()] },
      `${platform}: the shard removes the app where it is, and only there`,
    );

    const short = runPageScripts(platform, devices, ['a.yaml', 'b.yml']);
    assert.equal(short.status, 0, `${platform}: ${short.stderr}`);
    assert.deepEqual(
      short.record,
      {
        installed: { [second]: PAGE_BUILD },
        ran: { [own]: ['.maestro/a.yaml'], [second]: ['.maestro/b.yml'] },
      },
      `${platform}: a shard with no flows of its own installs and runs nothing`,
    );

    for (const flows of [[], ['config.yaml'], ['config.yml']]) {
      const none = runPageScripts(platform, devices, flows);
      assert.equal(none.status, 1, `${platform} ${flows.join(' ')}: a suite with no flows passed`);
      assert.match(none.stderr, /^no Maestro flows in \.maestro$/m, platform);
      assert.deepEqual(none.record, { installed: {}, ran: {} }, platform);
    }

    for (const app of [null, '/elsewhere/build.zip']) {
      const missing = runPageScripts(platform, devices, ['a.yaml', 'b.yaml', 'c.yaml'], { app });
      assert.equal(missing.status, 1, `${platform} ${String(app)}: shards with nothing to install passed`);
      for (const device of [second, third]) {
        assert.match(
          missing.stderr,
          new RegExp(`^AGENTLANE_APP names no \\.app or \\.apk to install on ${device}$`, 'm'),
          `${platform} ${String(app)}`,
        );
      }
      assert.deepEqual(
        missing.record,
        { installed: {}, ran: { [own]: ['.maestro/a.yaml'] } },
        `${platform} ${String(app)}: the lane's own shard still runs`,
      );
    }

    const shard = pageScript('ui-test-shard.sh');
    const install = /^if \[ "\$device" != "\$AGENTLANE_DEVICE" \]; then\n[\s\S]*?^fi\n/m;
    assert.match(shard, install, 'the shard script installs the build');
    const skipped = runPageScripts(platform, devices, suite, { shard: shard.replace(install, '') });
    assert.equal(skipped.status, 1, `${platform}: the fake maestro ran flows on a device with no app`);
    assert.match(skipped.stderr, /maestro: the app is not installed on /, platform);
    assert.deepEqual(skipped.record.ran, { [own]: ['.maestro/a.yaml', '.maestro/d.yml'] }, platform);
  }
});

test("the devices page's shard fails, running no flows there, on a borrowed device that won't let the app it had from its last use go", () => {
  for (const [platform, devices] of [
    [
      'ios',
      ['A1B2C3D4-0000-0000-0000-000000000001', 'A1B2C3D4-0000-0000-0000-000000000002', 'A1B2C3D4-0000-0000-0000-000000000003'],
    ],
    ['android', ['emulator-5584', 'emulator-5582', 'emulator-5580']],
  ] as const) {
    const [own = '', second = '', third = ''] = devices;
    const stuck = runPageScripts(platform, devices, ['a.yaml', 'b.yaml', 'c.yaml'], { had: [second, third], stuck: [third] });
    assert.equal(stuck.status, 1, `${platform}: the suite passed on an app with the data of its last run`);
    assert.match(stuck.stderr, new RegExp(`could not be removed from ${third}$`, 'm'), platform);
    assert.deepEqual(
      stuck.record,
      { installed: { [second]: PAGE_BUILD }, ran: { [own]: ['.maestro/a.yaml'], [second]: ['.maestro/b.yaml'] } },
      platform,
    );
    assert.deepEqual(stuck.removed, { [second]: [shardApp()] }, platform);
  }
});

test("the devices page's script runs every flow on the lane's own device when AGENTLANE_DEVICES is unset, as under exec without --devices, and fails with neither it nor AGENTLANE_DEVICE set, or with several phones and none named, running nothing", () => {
  for (const [platform, own] of [
    ['ios', 'A1B2C3D4-0000-0000-0000-000000000001'],
    ['android', 'emulator-5584'],
  ] as const) {
    const alone = runPageScripts(platform, [own], ['a.yaml', 'b.yaml'], { ids: 'own' });
    assert.equal(alone.status, 0, `${platform}: ${alone.stderr}`);
    assert.deepEqual(alone.record, { installed: {}, ran: { [own]: ['.maestro/a.yaml', '.maestro/b.yaml'] } }, platform);
    assert.deepEqual(alone.removed, {}, platform);

    const none = runPageScripts(platform, [own], ['a.yaml', 'b.yaml'], { ids: 'none' });
    assert.equal(none.status, 1, `${platform}: the script passed with no device to test on`);
    assert.match(none.stderr, /^no device to test on: run this under agentlane exec$/m, platform);

    const unnamed = runPageScripts(platform, [own], ['a.yaml', 'b.yaml'], { ids: 'unnamed' });
    assert.equal(unnamed.status, 1);
    assert.match(unnamed.stderr, /^this lane has several phones: run this under agentlane exec --on <name>$/m);
    assert.deepEqual(unnamed.record, { installed: {}, ran: {} }, platform);
    assert.deepEqual(none.record, { installed: {}, ran: {} }, platform);
  }
});

test(
  "under exec --devices 3 on an Android lane, the devices page's scripts install the APK up installed, from AGENTLANE_APP, with the SDK's adb on each borrowed emulator and not on the lane's own, then run each shard's flows through the lane's maestro, and nothing is pulled from the lane's emulator",
  LIMIT,
  async t => {
    const { w, own } = await laneUp(t, { ...ANDROID, driver: {} });
    writePageScripts(w.project);
    writeFlows(w.project, ['a.yaml', 'b.yaml', 'c.yaml']);
    fs.writeFileSync(path.join(w.sdk, 'platform-tools', 'adb'), FAKE_ADB, { mode: 0o755 });
    const maestro = path.join(w.root, 'fake-maestro');
    fs.writeFileSync(maestro, FAKE_MAESTRO, { mode: 0o755 });
    const ownAdb = w.emulators.get(own);
    assert.ok(ownAdb);
    const state = path.join(w.root, 'tools');
    const base = w.deps();
    const ran = await exec(
      { ...base, env: { ...base.env, AGENTLANE_MAESTRO: maestro, [STATE_ENV]: state, [BUILD_ENV]: BUNDLE, [READY_ENV]: own } },
      [
        '--devices',
        '3',
        '--',
        'sh',
        '-c',
        'printf %s "$AGENTLANE_APP" > app.out; printf %s "$AGENTLANE_DEVICES" > devices.out; exec ./scripts/ui-tests.sh',
      ],
    );
    assert.equal(ran.code, 0, w.lines.join('\n'));
    const ids = deviceIds(w);
    const [first = '', second = '', third = ''] = ids;
    assert.equal(first, own);
    assert.equal(ids.length, 3);
    assert.deepEqual(toolsRecord(state), {
      installed: { [second]: BUNDLE, [third]: BUNDLE },
      ran: { [first]: ['.maestro/a.yaml'], [second]: ['.maestro/b.yaml'], [third]: ['.maestro/c.yaml'] },
    });
    assert.equal(w.read('app.out'), path.join(w.project, 'build', 'app.apk'), 'the build output up installed');
    assert.deepEqual(
      ownAdb.calls.filter(c => c.startsWith('pull ')),
      [],
      "something was pulled from the lane's emulator",
    );
    allBack(w, [second, third]);
  },
);

test(
  "AGENTLANE_APP names the APK up installed the lane's app from, its build output and then the build cache's copy, and is unset, with exec saying why, once that file is gone, when up installed none from a file, or when an older up recorded none",
  LIMIT,
  async t => {
    const { w, own, lane } = await laneUp(t);
    const appOf = async (): Promise<string> => {
      w.lines.length = 0;
      const ran = await exec(w.deps(), ['--devices', '1', '--', 'sh', '-c', 'printf %s "${AGENTLANE_APP-unset}" > app.out']);
      assert.equal(ran.code, 0, w.lines.join('\n'));
      return w.read('app.out');
    };
    const without = (why: RegExp) => {
      assert.ok(
        w.lines.some(l => l.startsWith('agentlane exec: the command gets no AGENTLANE_APP, because ') && why.test(l)),
        w.lines.join('\n'),
      );
    };
    assert.equal(await appOf(), path.join(w.project, 'build', 'app.apk'));

    const dir = laneDir(w.state, lane.id);
    const record = readUpRecord(dir);
    assert.ok(record);
    const older = { ...record };
    delete older.app;
    delete older.appStamp;
    writeUpRecord(dir, older);
    assert.equal(await appOf(), 'unset');
    without(
      /because no record names the file up installed the lane's app from, as when up ran from an older agentlane; \S+ up --platform android with this version records it$/,
    );

    const again = await up(w.deps(), { ...OPTIONS, platform: 'android' });
    const build = again.build;
    assert.ok(build?.source === 'cache', w.lines.join('\n'));
    const cached = await appOf();
    assert.equal(cached, build.output);
    assert.equal(fs.readFileSync(cached, 'utf8'), BUNDLE);

    fs.rmSync(cached);
    assert.equal(await appOf(), 'unset');
    without(new RegExp(`because ${cached}, the build up installed, is gone; \\S+ up --platform android builds it again$`));

    w.write({ ...ANDROID, hooks: { launch: ANDROID.hooks.launch } });
    const installed = await up(w.deps(), { ...OPTIONS, platform: 'android' });
    assert.equal(installed.build?.source, 'installed', w.lines.join('\n'));
    assert.equal(await appOf(), 'unset');
    without(/because up didn't install the lane's app from a file, as it does from a build hook's app\.android\.output$/);
    assert.equal(readUpRecord(laneDir(w.state, installed.lane.id))?.app, undefined);
    assert.deepEqual(
      w.emulators.get(own)?.calls.filter(c => c.startsWith('pull ')),
      [],
      "something was pulled from the lane's emulator",
    );
  },
);

test(
  "a build written to the APK's path after up, as by a build outside up, gives exec --devices no AGENTLANE_APP, with exec saying why, so the devices page's shards fail on the borrowed emulators instead of installing a build the lane's own doesn't run",
  LIMIT,
  async t => {
    const { w, own } = await laneUp(t, { ...ANDROID, driver: {} });
    const output = path.join(w.project, 'build', 'app.apk');
    writePageScripts(w.project);
    writeFlows(w.project, ['a.yaml', 'b.yaml', 'c.yaml']);
    fs.writeFileSync(path.join(w.sdk, 'platform-tools', 'adb'), FAKE_ADB, { mode: 0o755 });
    const maestro = path.join(w.root, 'fake-maestro');
    fs.writeFileSync(maestro, FAKE_MAESTRO, { mode: 0o755 });
    const state = path.join(w.root, 'tools');
    const base = w.deps();
    const deps = { ...base, env: { ...base.env, AGENTLANE_MAESTRO: maestro } };
    const unchanged = await exec(deps, ['--devices', '1', '--', 'sh', '-c', 'printf %s "${AGENTLANE_APP-unset}" > app.out']);
    assert.equal(unchanged.code, 0, w.lines.join('\n'));
    assert.equal(w.read('app.out'), output, 'an unchanged build output');

    fs.writeFileSync(output, `${BUNDLE} rebuilt`);
    w.lines.length = 0;
    const ran = await exec(
      { ...deps, env: { ...deps.env, [STATE_ENV]: state, [BUILD_ENV]: `${BUNDLE} rebuilt`, [READY_ENV]: own } },
      [
        '--devices',
        '3',
        '--',
        'sh',
        '-c',
        'printf %s "${AGENTLANE_APP-unset}" > app.out; printf %s "$AGENTLANE_DEVICES" > devices.out; exec ./scripts/ui-tests.sh 2> shards.err',
      ],
    );
    assert.notEqual(ran.code, 0, w.lines.join('\n'));
    assert.equal(w.read('app.out'), 'unset');
    assert.ok(
      w.lines.some(
        l =>
          l.startsWith(
            `agentlane exec: the command gets no AGENTLANE_APP, because ${output} has changed since up installed it on the lane's emulator; `,
          ) && l.endsWith(' up --platform android installs the new build there'),
      ),
      w.lines.join('\n'),
    );
    const [first = '', second = '', third = '', ...more] = deviceIds(w);
    assert.equal(first, own);
    assert.deepEqual(more, []);
    const shards = w.read('shards.err');
    for (const lent of [second, third]) {
      assert.ok(shards.includes(`AGENTLANE_APP names no .app or .apk to install on ${lent}`), shards);
    }
    assert.deepEqual(toolsRecord(state), { installed: {}, ran: { [first]: ['.maestro/a.yaml'] } });
    allBack(w, [second, third]);
  },
);

test(
  "a mobile up whose build hook fails keeps the APK up installed before in the lane's record, which the emulator still runs, so exec --devices still gives it as AGENTLANE_APP",
  LIMIT,
  async t => {
    const { w, lane } = await laneUp(t);
    const output = path.join(w.project, 'build', 'app.apk');
    const dir = laneDir(w.state, lane.id);
    const before = readUpRecord(dir);
    assert.ok(before?.appStamp);
    assert.equal(before.app, output);
    w.write({ ...ANDROID, hooks: { ...ANDROID.hooks, build: 'exit 3' } });
    await assert.rejects(up(w.deps(), { ...OPTIONS, platform: 'android', cacheMode: 'no-cache' }), /the build hook exited 3/);
    const after = readUpRecord(dir);
    assert.deepEqual([after?.app, after?.appStamp], [before.app, before.appStamp]);
    w.lines.length = 0;
    const ran = await exec(w.deps(), ['--devices', '1', '--', 'sh', '-c', 'printf %s "${AGENTLANE_APP-unset}" > app.out']);
    assert.equal(ran.code, 0, w.lines.join('\n'));
    assert.equal(w.read('app.out'), output);
    assert.deepEqual(
      w.lines.filter(l => l.includes('AGENTLANE_APP')),
      [],
    );
  },
);

test(
  'after the config names another package and an up whose build hook fails, exec --devices gives no AGENTLANE_APP, the APK of the package before, and says why',
  LIMIT,
  async t => {
    const { w, lane } = await laneUp(t);
    const output = path.join(w.project, 'build', 'app.apk');
    const other = 'com.example.other';
    w.write({ ...ANDROID, app: { ...ANDROID.app, bundleId: other }, hooks: { ...ANDROID.hooks, build: 'exit 3' } });
    await assert.rejects(up(w.deps(), { ...OPTIONS, platform: 'android', cacheMode: 'no-cache' }), /the build hook exited 3/);
    const record = readUpRecord(laneDir(w.state, lane.id));
    assert.deepEqual([record?.bundleId, record?.app], [other, output]);
    w.lines.length = 0;
    const ran = await exec(w.deps(), ['--devices', '1', '--', 'sh', '-c', 'printf %s "${AGENTLANE_APP-unset}" > app.out']);
    assert.equal(ran.code, 0, w.lines.join('\n'));
    assert.equal(w.read('app.out'), 'unset');
    assert.deepEqual(
      w.lines.filter(l => l.includes('AGENTLANE_APP')),
      [
        `agentlane exec: the command gets no AGENTLANE_APP, because ${output} is the build of ${BUNDLE} up installed, and the lane's app is ${other} now; node_modules/.bin/agentlane up --platform android installs ${other}`,
      ],
    );
  },
);

test(
  'a lane parked while another lane installed its own build on the emulator, then given that emulator back by an up that fails before its install, gives exec --devices no AGENTLANE_APP, and exec says why',
  LIMIT,
  async t => {
    const w = world(t);
    setRegistryConfig(w, { emulatorPoolSize: 1 });
    w.write(ANDROID);
    const first = await up(w.deps(), { ...OPTIONS, platform: 'android' });
    const avd = first.lane.device?.id;
    assert.ok(avd);
    const output = path.join(w.project, 'build', 'app.apk');
    const dir = laneDir(w.state, first.lane.id);
    assert.equal(readUpRecord(dir)?.appStamp?.device, avd);

    const db = new DatabaseSync(databasePath(w.state), { timeout: 5000 });
    try {
      db.prepare("UPDATE claims SET last_used_at = ?, last_action = 'aged' WHERE id = ?").run(
        Date.now() - 31 * 60_000,
        first.lane.id,
      );
    } finally {
      db.close();
    }
    fs.rmSync(lastCallFile(dir), { force: true });
    const deps = w.deps();
    const report = await runSweep({
      dir: w.state,
      env: deps.env,
      processes: systemProcesses,
      system: realServiceSystem,
      clock: systemClock,
      devices: deps.devices,
      ports: tcpProbe,
      browser: w.browser,
    });
    assert.deepEqual(
      report.outcomes.map(o => [o.kind, o.lane]),
      [['parked', first.lane.id]],
    );

    const other = path.join(w.root, 'other');
    fs.mkdirSync(other);
    assert.equal(spawnSync('git', ['init', '-q', other]).status, 0);
    fs.writeFileSync(path.join(other, 'app.json'), '{"name":"fake"}\n');
    fs.writeFileSync(
      path.join(other, 'agentlane.json'),
      JSON.stringify({
        ...ANDROID,
        hooks: { ...ANDROID.hooks, build: 'mkdir -p build && printf "com.example.fake other" > build/app.apk' },
      }),
    );
    const second = await up(w.deps({ cwd: other }), { ...OPTIONS, platform: 'android' });
    assert.equal(second.lane.device?.id, avd);
    assert.deepEqual(
      w.emulators.get(second.lane.device.serial ?? '')?.calls.filter(c => c.startsWith('install ')),
      [`install ${path.join(other, 'build', 'app.apk')}`],
    );
    const out: string[] = [];
    const released = await runRegistryCommand('release', [], {
      env: deps.env,
      cwd: other,
      stdout: text => out.push(text),
      stderr: text => out.push(text),
      processes: systemProcesses,
      ports: tcpProbe,
      devices: deps.devices,
      system: realServiceSystem,
      adb: serial => w.emulators.get(serial) ?? new FakeAdb(serial),
    });
    assert.equal(released, 0, out.join(''));

    w.write({ ...ANDROID, hooks: { ...ANDROID.hooks, build: 'exit 3' } });
    await assert.rejects(
      up(w.deps(), { ...OPTIONS, platform: 'android', cacheMode: 'no-cache', setup: false }),
      /the build hook exited 3/,
    );
    const back = readRegistryStatus({ dir: w.state, processes: systemProcesses }).lanes.find(l => l.id === first.lane.id);
    assert.equal(back?.device?.id, avd);
    assert.equal(readUpRecord(dir)?.appStamp, undefined);
    w.lines.length = 0;
    const ran = await exec(w.deps(), ['--devices', '1', '--', 'sh', '-c', 'printf %s "${AGENTLANE_APP-unset}" > app.out']);
    assert.equal(ran.code, 0, w.lines.join('\n'));
    assert.equal(w.read('app.out'), 'unset');
    assert.ok(
      w.lines.some(
        l =>
          l.startsWith(
            `agentlane exec: the command gets no AGENTLANE_APP, because nothing records which build of ${output} up installed on the lane's emulator; `,
          ) && l.endsWith(' up --platform android installs it again'),
      ),
      w.lines.join('\n'),
    );
  },
);

const SITE_SERVER = `import { createServer } from 'node:http';
createServer((req, res) => res.end(req.url === '/health' ? 'ok' : 'page ' + req.url))
  .listen(Number(process.env.AGENTLANE_SITE_PORT), '127.0.0.1');
`;

test(
  "on a lane up for Android and then the web, exec --devices gives a borrowed emulator the lane's own adb reverse rules, and puts back the lane's own before the command",
  LIMIT,
  async t => {
    const w = world(t);
    fs.writeFileSync(path.join(w.project, 'site.mjs'), SITE_SERVER);
    w.write({
      ...READY,
      hooks: { setup: CONFIG.hooks.setup, build: ANDROID.hooks.build },
      web: { service: 'site' },
      services: {
        ...CONFIG.services,
        site: { type: 'web', start: 'exec node site.mjs', ready: { kind: 'http', path: '/health' }, timeoutSeconds: 10 },
      },
    });
    for (const platform of ['android', 'web']) {
      const brought = await exec(w.deps(), ['--platform', platform, '--', 'true']);
      assert.equal(brought.code, 0, `${platform}: ${w.lines.join('\n')}`);
    }
    const [lane] = lanes(w);
    const own = lane?.device?.serial ?? '';
    const ownAdb = w.emulators.get(own);
    assert.ok(ownAdb, w.lines.join('\n'));
    const rules = [...ownAdb.reverseRules].sort();
    assert.equal(rules.length, 2, 'the bundler and the dialed server');
    ownAdb.reverseRules.clear();
    w.lines.length = 0;

    const ran = await exec(w.deps(), ['--devices', '2', '--', ...record(0)]);
    assert.equal(ran.code, 0, w.lines.join('\n'));
    const [first, lent = '', ...more] = deviceIds(w);
    assert.equal(first, own);
    assert.deepEqual(more, []);
    assert.deepEqual(
      [...(w.emulators.get(lent)?.reverseRules ?? [])].sort(),
      rules,
      "the borrowed emulator has the lane's rules",
    );
    assert.deepEqual([...ownAdb.reverseRules].sort(), rules, "the lane's own has its rules back");
    assert.ok(
      w.lines.some(l => l.startsWith(`agentlane exec: put back adb reverse `) && l.includes(` on ${own} before the command,`)),
      w.lines.join('\n'),
    );
    allBack(w, [lent]);
  },
);

test(
  "on a lane up for Android and then the web, exec --devices 3 runs the devices page's scripts as on an Android lane: the APK up installed goes on each borrowed emulator and not on the lane's own, and every shard runs its flows",
  LIMIT,
  async t => {
    const w = world(t);
    fs.writeFileSync(path.join(w.project, 'site.mjs'), SITE_SERVER);
    w.write({
      ...READY,
      driver: {},
      hooks: { setup: CONFIG.hooks.setup, build: ANDROID.hooks.build },
      web: { service: 'site' },
      services: {
        ...CONFIG.services,
        site: { type: 'web', start: 'exec node site.mjs', ready: { kind: 'http', path: '/health' }, timeoutSeconds: 10 },
      },
    });
    const maestro = path.join(w.root, 'fake-maestro');
    fs.writeFileSync(maestro, FAKE_MAESTRO, { mode: 0o755 });
    const base = w.deps();
    for (const platform of ['android', 'web']) {
      const brought = await exec({ ...base, env: { ...base.env, AGENTLANE_MAESTRO: maestro } }, [
        '--platform',
        platform,
        '--',
        'true',
      ]);
      assert.equal(brought.code, 0, `${platform}: ${w.lines.join('\n')}`);
    }
    const own = lanes(w)[0]?.device?.serial ?? '';
    writePageScripts(w.project);
    writeFlows(w.project, ['a.yaml', 'b.yaml', 'c.yml']);
    fs.writeFileSync(path.join(w.sdk, 'platform-tools', 'adb'), FAKE_ADB, { mode: 0o755 });
    const state = path.join(w.root, 'tools');
    w.lines.length = 0;
    const ran = await exec(
      { ...base, env: { ...base.env, AGENTLANE_MAESTRO: maestro, [STATE_ENV]: state, [BUILD_ENV]: BUNDLE, [READY_ENV]: own } },
      [
        '--devices',
        '3',
        '--',
        'sh',
        '-c',
        'printf %s "$AGENTLANE_PLATFORM" > platform.out; printf %s "$AGENTLANE_DEVICES" > devices.out; exec ./scripts/ui-tests.sh',
      ],
    );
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

/** Runs a command that marks it has started and then waits for `go`, giving up after about a minute, so a test can act while it runs. */
const WAIT_FOR_GO = [
  'sh',
  '-c',
  `printf %s "$AGENTLANE_DEVICES" > devices.out; : > started; ${untilGate('go')}; rm -f started go`,
];

/** Counts the calls made to the emulator's adb tools from now on. */
function countCalls(adb: FakeAdb): () => number {
  let count = 0;
  const tools = adb as unknown as Record<string, unknown>;
  for (const name of Object.getOwnPropertyNames(FakeAdb.prototype)) {
    const method = tools[name];
    if (name === 'constructor' || typeof method !== 'function') continue;
    tools[name] = (...args: unknown[]): unknown => {
      count += 1;
      return (method as (...given: unknown[]) => unknown).apply(adb, args);
    };
  }
  return () => count;
}

/** Drops the emulator's reverse rules and takes it offline, as an adb transport reset does, until `polls` boot checks have passed. */
function resetTransport(adb: FakeAdb, polls: number): () => number {
  let seen = 0;
  adb.reverseRules.clear();
  adb.booted = false;
  adb.bootCompleted = () => {
    seen += 1;
    if (seen >= polls) adb.booted = true;
    return Promise.resolve(adb.booted);
  };
  return () => seen;
}

test(
  "exec asks its emulators nothing while the command runs, and after it puts back the adb reverse rules a transport reset dropped on the lane's own, once the emulator answers, before it gives the borrowed one back",
  LIMIT,
  async t => {
    const { w, lane, own } = await laneUp(t, DIALED);
    const api = lane.ports.find(p => p.service === 'api')?.port ?? 0;
    const running = exec(w.deps(), ['--devices', '2', '--', ...WAIT_FOR_GO]);
    await until(() => fs.existsSync(path.join(w.project, 'started')), 30_000);
    const [, lent = ''] = deviceIds(w);
    const ownAdb = w.emulators.get(own);
    const lentAdb = w.emulators.get(lent);
    assert.ok(ownAdb && lentAdb);
    assert.deepEqual([...lentAdb.reverseRules], [[api, api]]);
    const asked = [countCalls(ownAdb), countCalls(lentAdb)];
    await new Promise(resolve => setTimeout(resolve, 2500));
    assert.deepEqual(
      asked.map(count => count()),
      [0, 0],
      'exec ran adb on an emulator while the command ran',
    );

    const polls = resetTransport(ownAdb, 3);
    lentAdb.reverseRules.clear();
    w.lines.length = 0;
    fs.writeFileSync(path.join(w.project, 'go'), '');
    assert.equal((await running).code, 0, w.lines.join('\n'));
    assert.deepEqual([...ownAdb.reverseRules], [[api, api]]);
    assert.equal(polls(), 3, 'exec waited for the emulator to answer');
    assert.ok(
      w.lines.includes(
        `agentlane exec: put back adb reverse localhost:${String(api)} on ${own} after the command, which an adb transport reset had dropped`,
      ),
      w.lines.join('\n'),
    );
    assert.equal(lentAdb.reverseRules.size, 0, 'the borrowed emulator, given back, got its rules back');
    assert.deepEqual(
      w.sim.calls.filter(c => c.startsWith('readLocationSimulation')),
      [],
      'exec read no simulator log on an Android lane',
    );
    allBack(w, [lent]);
  },
);

test(
  "exec puts back after the command none of the adb reverse rules of a lane released while it ran, since the emulator's serial can name another lane's next",
  LIMIT,
  async t => {
    const { w, lane, own } = await laneUp(t, DIALED);
    const ownAdb = w.emulators.get(own);
    assert.ok(ownAdb);
    const running = exec(w.deps(), ['--', ...WAIT_FOR_GO]);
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
      adb: serial => w.emulators.get(serial) ?? new FakeAdb(serial),
    });
    assert.equal(released, 0, out.join(''));
    assert.deepEqual(lanes(w), [], `lane ${lane.id} was not released`);
    ownAdb.reverseRules.clear();
    const reversesBefore = ownAdb.calls.filter(c => c.startsWith('reverse tcp:')).length;
    w.lines.length = 0;
    fs.writeFileSync(path.join(w.project, 'go'), '');
    assert.equal((await running).code, 0, w.lines.join('\n'));
    assert.equal(ownAdb.calls.filter(c => c.startsWith('reverse tcp:')).length, reversesBefore, 'a rule was added');
    assert.equal(ownAdb.reverseRules.size, 0);
    assert.deepEqual(
      w.lines.filter(l => l.includes('adb reverse')),
      [],
    );
  },
);

test(
  'exec puts back after the command none of the adb reverse rules of a lane released while it waits for the emulator to answer, once that serial answers',
  LIMIT,
  async t => {
    const { w, own } = await laneUp(t, DIALED);
    const ownAdb = w.emulators.get(own);
    assert.ok(ownAdb);
    const running = exec(w.deps(), ['--', ...WAIT_FOR_GO]);
    await until(() => fs.existsSync(path.join(w.project, 'started')), 30_000);
    ownAdb.reverseRules.clear();
    let online = false;
    let polls = 0;
    ownAdb.bootCompleted = async () => {
      polls += 1;
      await new Promise(resolve => setTimeout(resolve, 50));
      return online;
    };
    w.lines.length = 0;
    fs.writeFileSync(path.join(w.project, 'go'), '');
    await until(() => polls >= 2, 10_000);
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
      adb: serial => w.emulators.get(serial) ?? new FakeAdb(serial),
    });
    assert.equal(released, 0, out.join(''));
    assert.deepEqual(lanes(w), []);
    ownAdb.reverseRules.clear();
    const reversesBefore = ownAdb.calls.filter(c => c.startsWith('reverse tcp:')).length;
    online = true;
    assert.equal((await running).code, 0, w.lines.join('\n'));
    assert.equal(ownAdb.calls.filter(c => c.startsWith('reverse tcp:')).length, reversesBefore, 'a rule was added');
    assert.equal(ownAdb.reverseRules.size, 0);
    assert.deepEqual(
      w.lines.filter(l => l.includes('adb reverse')),
      [],
    );
  },
);

test(
  "a top-level exec --devices on an Android lane gives its command the lane's own emulator in ANDROID_SERIAL, even when the caller's names the emulator it borrows",
  LIMIT,
  async t => {
    const { w, own } = await laneUp(t);
    const probe = [
      '--devices',
      '2',
      '--',
      'sh',
      '-c',
      'printf %s "$AGENTLANE_DEVICES" > devices.out; printf %s "$ANDROID_SERIAL" > serial.out',
    ];
    assert.equal((await exec(w.deps(), probe)).code, 0, w.lines.join('\n'));
    const [, lent = ''] = deviceIds(w);
    const base = w.deps();
    assert.equal((await exec({ ...base, env: { ...base.env, ANDROID_SERIAL: lent } }, probe)).code, 0, w.lines.join('\n'));
    assert.deepEqual(deviceIds(w), [own, lent], 'the second run borrowed the emulator the caller named');
    assert.equal(w.read('serial.out'), own);
    allBack(w, [lent]);
  },
);

test(
  "inside exec --devices on an Android lane, a plain exec on the same lane passes on AGENTLANE_APP while it names the lane's build, and keeps an ANDROID_SERIAL naming one of the command's emulators but gives any other the lane's own",
  LIMIT,
  async t => {
    const { w, own } = await laneUp(t);
    const plan: ExecRunPlan = {
      cwd: w.project,
      devices: path.join(w.root, 'devices'),
      avds: path.join(w.root, 'avds'),
      args: ['--', 'sh', '-c', `printf '%s|%s\\n' "\${AGENTLANE_APP-}" "\${ANDROID_SERIAL-}" >> inner.env`],
    };
    const planFile = path.join(w.root, 'inner-plan.json');
    fs.writeFileSync(planFile, JSON.stringify(plan));
    const inner = `'${process.execPath}' '${RUNNER}' '${planFile}' 2>> inner.err`;
    const outer = [
      'set -- $(printf %s "$AGENTLANE_DEVICES" | tr , " ")',
      'printf %s "$AGENTLANE_DEVICES" > devices.out',
      'printf %s "$AGENTLANE_APP" > app.out',
      'printf %s "$ANDROID_SERIAL" > outer.serial',
      `ANDROID_SERIAL="$2" ${inner}`,
      `ANDROID_SERIAL=emulator-9998 ${inner}`,
      `AGENTLANE_APP=/elsewhere/other.apk ${inner}`,
      'mv "$AGENTLANE_APP" "$AGENTLANE_APP.moved"',
      inner,
      'mv "$AGENTLANE_APP.moved" "$AGENTLANE_APP"',
    ].join('\n');
    const ran = await exec(w.deps(), ['--devices', '2', '--', 'sh', '-c', outer]);
    assert.equal(ran.code, 0, `${w.lines.join('\n')}\n${w.read('inner.err')}`);
    const [, lent = ''] = deviceIds(w);
    const app = w.read('app.out');
    assert.equal(app, path.join(w.project, 'build', 'app.apk'), w.lines.join('\n'));
    assert.equal(w.read('outer.serial'), own);
    assert.deepEqual(w.read('inner.env').trim().split('\n'), [`${app}|${lent}`, `${app}|${own}`, `|${own}`, `|${own}`]);
    assert.deepEqual(
      w
        .read('inner.err')
        .split('\n')
        .filter(l => l.includes('AGENTLANE_APP')),
      [
        `agentlane exec: the command gets no AGENTLANE_APP, because /elsewhere/other.apk is not the file up installed the lane's app from, ${app}`,
        `agentlane exec: the command gets no AGENTLANE_APP, because ${app}, the build up installed, is gone; node_modules/.bin/agentlane up --platform android builds it again`,
      ],
    );
    allBack(w, [lent]);
  },
);
