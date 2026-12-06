import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { DeviceBackendError } from '../../src/devices/backend.ts';
import { DEFAULT_FIXTURE_LOCATION } from '../../src/devices/hygiene.ts';
import { identityOf, systemProcesses, type ProcessIdentity } from '../../src/processes.ts';
import { consolePortOf } from '../../src/registry/config.ts';
import { tcpProbe } from '../../src/registry/ports.ts';
import { readRegistryStatus, Registry } from '../../src/registry/registry.ts';
import type { Lane, LaneStatus, PoolDeviceStatus } from '../../src/registry/types.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import type { EnvDeps } from '../../src/up/deps.ts';
import { up } from '../../src/up/up.ts';
import { FakeAdb } from '../devices/fake-adb.ts';
import type { ExecRunPlan } from '../support/exec-runner.ts';
import { FakeDevices, tempDir } from '../support/fakes.ts';
import { pidsIn, signalGroupOf, signalProcess } from '../support/signals.ts';
import { alive, CONFIG, OPTIONS, until, world, type World } from '../support/up-world.ts';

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
    const names = lent.map(serial => avdOn(w, serial));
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
      `${SUMMARY}2 of the 3 emulators it asked for in AGENTLANE_DEVICES: the lane's own and 1 borrowed from the pool until it ends (${avdOn(w, spare)}), because no other ${lane.device?.deviceTypeName ?? ''}, ${lane.device?.runtimeName ?? ''} emulator is free, and the pool has no room for another: 2 of at most 2 emulators`,
    ]);
    allBack(w, [spare]);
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
        () => 'because the memory budget allows no more emulators: 3.4 GB of 4 GB in use',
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
          void registry.claim(request('third', 4000)).catch(() => undefined);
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
      `${SUMMARY}2 of the 3 emulators it asked for in AGENTLANE_DEVICES: the lane's own and 1 borrowed from the pool until it ends (${avdOn(w, kept)}), because ${String(failed)} did not boot (boot failed (fake))`,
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
        `^${SUMMARY}1 of the 2 emulators it asked for in AGENTLANE_DEVICES: the lane's own, because agentlane-emu-\\S+: capture hygiene did not take on `,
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
    const run = execApart(t, w, ['--devices', '3', '--', ...RECORD_AND_SLEEP], { bootMs: 1500, bootStarted: started });
    await until(() => fs.existsSync(started), 30_000).catch(() => assert.fail(`no boot started:\n${run.stderr()}`));
    const lent = borrowed(w).map(d => d.borrow?.serial ?? '');
    assert.equal(lent.length, 2, run.stderr());
    run.child.kill('SIGTERM');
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

    const registry = Registry.open({ dir: w.state, processes: systemProcesses, ports: tcpProbe, devices: w.deps().devices });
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

const DEVICES_PAGE = path.join(import.meta.dirname, '..', '..', 'site', 'docs', 'devices.md');

test("the devices page's shard script runs its share of the Maestro flows on the emulator it is given, and nothing when it has none", () => {
  const found = /```sh title="scripts\/ui-test-shard\.sh"\n([\s\S]*?)```/.exec(fs.readFileSync(DEVICES_PAGE, 'utf8'))?.[1];
  assert.ok(found, 'the devices page has no scripts/ui-test-shard.sh');
  const dir = tempDir('shard-script');
  fs.mkdirSync(path.join(dir, '.maestro'));
  for (const flow of ['a', 'b', 'c', 'd', 'e']) fs.writeFileSync(path.join(dir, '.maestro', `${flow}.yaml`), '');
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'bin', 'maestro'), '#!/bin/sh\necho "$*" >> maestro.log\n', { mode: 0o755 });
  const script = path.join(dir, 'ui-test-shard.sh');
  fs.writeFileSync(script, found, { mode: 0o755 });
  const env = { PATH: `${path.join(dir, 'bin')}:${process.env.PATH ?? ''}` };
  for (const [serial, shard, shards] of [
    ['emulator-5584', '0', '3'],
    ['emulator-5582', '1', '3'],
    ['emulator-5580', '5', '6'],
  ] as const) {
    const ran = spawnSync(script, [serial, shard, shards], { cwd: dir, env, encoding: 'utf8' });
    assert.equal(ran.status, 0, ran.stderr);
  }
  assert.deepEqual(fs.readFileSync(path.join(dir, 'maestro.log'), 'utf8').trim().split('\n'), [
    '--udid emulator-5584 test .maestro/a.yaml .maestro/d.yaml',
    '--udid emulator-5582 test .maestro/b.yaml .maestro/e.yaml',
  ]);
});
