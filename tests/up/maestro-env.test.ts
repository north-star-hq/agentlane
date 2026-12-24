import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { identityOf, systemProcesses, type ProcessIdentity } from '../../src/processes.ts';
import { loadProjectConfig } from '../../src/project/config.ts';
import { shellQuote } from '../../src/registry/format.ts';
import type { Lane } from '../../src/registry/types.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import { realServiceSystem } from '../../src/services/system.ts';
import { laneDir } from '../../src/up/lane-files.ts';
import { endLoan, writeLoan } from '../../src/up/loans.ts';
import { driverVariables, maestroShim } from '../../src/up/maestro-env.ts';
import { up } from '../../src/up/up.ts';
import { tempDir } from '../support/fakes.ts';
import { signalGroupOf } from '../support/signals.ts';
import { alive, CONFIG, OPTIONS, until, world } from '../support/up-world.ts';

interface Ran {
  status: number | null;
  stdout: string;
  stderr: string;
}

function run(command: string, args: readonly string[], env: NodeJS.ProcessEnv, cwd?: string): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('close', status => {
      resolve({ status, stdout, stderr });
    });
  });
}

const lines = (file: string): string[] => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n') : []);

function laneMaestro(
  device = 'emulator-5554',
  env: NodeJS.ProcessEnv = process.env,
  loans = path.join(tempDir('loans'), 'loans'),
) {
  const dir = tempDir('lane-maestro');
  const log = path.join(dir, 'calls.log');
  const fake = path.join(dir, 'fake-maestro');
  fs.writeFileSync(fake, `#!/bin/sh\nprintf 'maestro %s\\n' "$*" >> ${shellQuote(log)}\n`, { mode: 0o755 });
  const shim = path.join(dir, 'maestro');
  fs.writeFileSync(
    shim,
    maestroShim({
      maestro: fake,
      device,
      platform: device.startsWith('emulator-') ? 'android' : 'ios',
      laneId: 'abcd1234',
      evidence: path.join(dir, 'evidence'),
      runs: path.join(dir, 'runs'),
      loans,
    }),
    { mode: 0o755 },
  );
  return async (...args: string[]) => {
    fs.rmSync(log, { force: true });
    return { ...(await run(shim, args, env, dir)), calls: lines(log) };
  };
}

test("maestro test's output folder goes after the test subcommand, found past root options and their values", async () => {
  const maestro = laneMaestro();
  const ran = await maestro('-p', 'android', 'test', 'test.yaml');
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(
    ran.calls[0] ?? '',
    /^maestro --udid emulator-5554 -p android test --debug-output \S+-maestro-test-\d+-failed test\.yaml$/,
  );
  assert.deepEqual(
    (await maestro('record', '--local', 'test', 'out.mp4')).calls,
    ['maestro --udid emulator-5554 record --local test out.mp4'],
    'a flow file named test is not the test subcommand',
  );
});

/** Maestro as a JVM runs: a process that keeps the signal dispositions it started with, and starts a child that does too. */
const JVM_MAESTRO = `#!/usr/bin/perl
my $pid = fork() // die;
if ($pid == 0) { exec 'sleep', '30' or die; }
open(my $out, '>', 'child.pid') or die;
print $out "$pid\\n";
close($out);
waitpid($pid, 0);
`;

test("Ctrl-C to a lane's maestro running a test stops Maestro and every process Maestro started", async t => {
  const dir = tempDir('lane-maestro');
  const fake = path.join(dir, 'fake-maestro');
  fs.writeFileSync(fake, JVM_MAESTRO, { mode: 0o755 });
  const shim = path.join(dir, 'maestro');
  fs.writeFileSync(
    shim,
    maestroShim({
      maestro: fake,
      device: 'OWN-UDID',
      platform: 'ios',
      laneId: 'abcd1234',
      evidence: path.join(dir, 'evidence'),
      runs: path.join(dir, 'runs'),
      loans: path.join(dir, 'loans'),
    }),
    { mode: 0o755 },
  );
  const child = spawn(shim, ['test', 'flow.yaml'], { cwd: dir, detached: true, stdio: 'ignore' });
  const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once('exit', (code, signal) => {
      resolve({ code, signal });
    });
  });
  const childPid = () =>
    Number(fs.existsSync(path.join(dir, 'child.pid')) ? fs.readFileSync(path.join(dir, 'child.pid'), 'utf8') : '');
  t.after(() => {
    signalGroupOf(child.pid, 'SIGKILL');
    const pid = childPid();
    if (Number.isSafeInteger(pid) && pid > 1 && alive(pid)) process.kill(pid, 'SIGKILL');
  });
  await until(() => childPid() > 1, 10_000);
  const started = childPid();
  assert.ok(alive(started));
  assert.ok(signalGroupOf(child.pid, 'SIGINT'));
  const end = await ended;
  assert.ok(end.signal === 'SIGINT' || end.code === 130, JSON.stringify(end));
  await until(() => !alive(started), 5_000).catch(() => assert.fail('the process Maestro started ran on after Ctrl-C'));
});

/** A process that runs until the test ends, to hold a loan. */
async function holder(t: TestContext): Promise<{ identity: ProcessIdentity; end: () => Promise<void> }> {
  const child = spawn('sleep', ['60'], { stdio: 'ignore' });
  const ended = new Promise<void>(resolve => {
    child.once('exit', () => {
      resolve();
    });
  });
  t.after(() => child.kill('SIGKILL'));
  let identity: ProcessIdentity | undefined;
  await until(() => (identity = identityOf(systemProcesses, child.pid ?? -1)) !== undefined);
  assert.ok(identity);
  return {
    identity,
    end: async () => {
      child.kill('SIGKILL');
      await ended;
    },
  };
}

const LOAN = '0123456789abcdef';
const LIST = 'OWN-UDID,LENT-1,LENT-2';

test("under exec --devices, maestro takes --udid or --device naming a simulator of the command's live loan, and refuses any other", async t => {
  const loans = path.join(tempDir('loans'), 'loans');
  const { identity } = await holder(t);
  writeLoan(loans, { id: LOAN, holder: identity, devices: LIST.split(',') }, realServiceSystem);
  const lent = laneMaestro('OWN-UDID', { ...process.env, AGENTLANE_DEVICES: LIST, AGENTLANE_LOAN: LOAN }, loans);
  for (const args of [['--udid', 'LENT-1'], ['--device=LENT-2'], ['--udid', 'OWN-UDID']]) {
    const ran = await lent(...args, '--version');
    assert.equal(ran.status, 0, ran.stderr);
    assert.deepEqual(ran.calls, [`maestro ${args.join(' ')} --version`]);
  }
  for (const named of ['OTHER', 'LENT-1,LENT-2']) {
    const ran = await lent('--udid', named, '--version');
    assert.equal(ran.status, 2, named);
    assert.deepEqual(ran.calls, [], `${named}: Maestro ran`);
    assert.equal(
      ran.stderr.trim(),
      `agentlane: this maestro drives lane abcd1234's simulators in AGENTLANE_DEVICES, ${LIST}, not ${named}. Name one of them with --udid, or drop --udid/--device for the lane's own.`,
    );
  }
  assert.deepEqual((await lent('--version')).calls, ['maestro --udid OWN-UDID --version'], "with none named, the lane's own");

  for (const env of [
    { AGENTLANE_DEVICES: 'OTHER-UDID,OWN-UDID,LENT-1', AGENTLANE_LOAN: LOAN },
    { AGENTLANE_DEVICES: 'OWN-UDID' },
    {},
  ]) {
    const ran = await laneMaestro('OWN-UDID', { ...process.env, ...env }, path.join(tempDir('loans'), 'loans'))(
      '--udid',
      'LENT-1',
      '--version',
    );
    assert.equal(ran.status, 2, JSON.stringify(env));
    assert.match(ran.stderr, /this maestro drives lane abcd1234's device OWN-UDID, not LENT-1\./, JSON.stringify(env));
  }
});

test('maestro refuses a simulator its inherited AGENTLANE_DEVICES lists once the loan has ended, or when no live loan of the lane names it', async t => {
  const loans = path.join(tempDir('loans'), 'loans');
  const run = await holder(t);
  writeLoan(loans, { id: LOAN, holder: run.identity, devices: LIST.split(',') }, realServiceSystem);
  const inherited = { ...process.env, AGENTLANE_DEVICES: LIST };
  const ended =
    "agentlane: LENT-1 was lent to the run on lane abcd1234 that started this command, and that run has given it back. This maestro drives lane abcd1234's device OWN-UDID now; drop --udid/--device.";
  const refused = async (env: NodeJS.ProcessEnv, why: string) => {
    const ran = await laneMaestro('OWN-UDID', env, loans)('--udid', 'LENT-1', '--version');
    assert.equal(ran.status, 2, why);
    assert.deepEqual(ran.calls, [], `${why}: Maestro ran`);
    assert.equal(ran.stderr.trim(), ended, why);
  };
  await refused(inherited, 'the list alone, with no loan');
  await refused({ ...inherited, AGENTLANE_LOAN: 'fedcba9876543210' }, 'a loan the lane has no file for');
  await refused({ ...inherited, AGENTLANE_LOAN: `../${path.basename(loans)}/${LOAN}` }, 'a loan id that is a path');

  const recycled = path.join(loans, 'aaaaaaaaaaaaaaaa');
  fs.writeFileSync(recycled, `${String(run.identity.pid)}\nThu Jan 1 00:00:00 2026\n${LIST}\n`);
  await refused({ ...inherited, AGENTLANE_LOAN: 'aaaaaaaaaaaaaaaa' }, "a loan whose holder's pid another process has now");

  const live = { ...inherited, AGENTLANE_LOAN: LOAN };
  assert.equal((await laneMaestro('OWN-UDID', live, loans)('--udid', 'LENT-1', '--version')).status, 0, 'the live loan');
  await run.end();
  await refused(live, 'a loan whose holder has ended');

  const again = await holder(t);
  writeLoan(loans, { id: LOAN, holder: again.identity, devices: LIST.split(',') }, realServiceSystem);
  assert.equal((await laneMaestro('OWN-UDID', live, loans)('--udid', 'LENT-1', '--version')).status, 0, 'the loan again');
  endLoan(loans, LOAN);
  await refused(live, 'a loan given back');
});

const SERIALS = 'emulator-5584,emulator-5582,emulator-5580';

test("on an Android lane, maestro takes --udid or --device naming an emulator of the command's live loan by its adb serial, refuses any other, and refuses a lent one once the loan has ended", async t => {
  const loans = path.join(tempDir('loans'), 'loans');
  const run = await holder(t);
  writeLoan(loans, { id: LOAN, holder: run.identity, devices: SERIALS.split(',') }, realServiceSystem);
  const env = { ...process.env, AGENTLANE_DEVICES: SERIALS, AGENTLANE_LOAN: LOAN };
  const lent = laneMaestro('emulator-5584', env, loans);
  for (const args of [['--udid', 'emulator-5582'], ['--device=emulator-5580'], ['--device', 'emulator-5584']]) {
    const ran = await lent(...args, '--version');
    assert.equal(ran.status, 0, ran.stderr);
    assert.deepEqual(ran.calls, [`maestro ${args.join(' ')} --version`]);
  }
  assert.deepEqual(
    (await lent('--version')).calls,
    ['maestro --udid emulator-5584 --version'],
    "with none named, the lane's own",
  );
  const foreign = await lent('--udid', 'emulator-5554', '--version');
  assert.equal(foreign.status, 2);
  assert.deepEqual(foreign.calls, []);
  assert.equal(
    foreign.stderr.trim(),
    `agentlane: this maestro drives lane abcd1234's emulators in AGENTLANE_DEVICES, ${SERIALS}, not emulator-5554. Name one of them with --udid, or drop --udid/--device for the lane's own.`,
  );

  await run.end();
  const after = await lent('--udid', 'emulator-5582', '--version');
  assert.equal(after.status, 2);
  assert.deepEqual(after.calls, [], 'Maestro ran on an emulator given back');
  assert.equal(
    after.stderr.trim(),
    "agentlane: emulator-5582 was lent to the run on lane abcd1234 that started this command, and that run has given it back. This maestro drives lane abcd1234's device emulator-5584 now; drop --udid/--device.",
  );
});

test("a loan written while the process table can't be read keeps every other loan of the lane, whose maestro still drives its simulators", async t => {
  const loans = path.join(tempDir('loans'), 'loans');
  const live = await holder(t);
  writeLoan(loans, { id: LOAN, holder: live.identity, devices: LIST.split(',') }, realServiceSystem);
  const gone = await holder(t);
  const ENDED = 'bbbbbbbbbbbbbbbb';
  writeLoan(loans, { id: ENDED, holder: gone.identity, devices: ['OWN-UDID', 'LENT-3'] }, realServiceSystem);
  await gone.end();
  const RECYCLED = 'cccccccccccccccc';
  fs.writeFileSync(path.join(loans, RECYCLED), `${String(live.identity.pid)}\nThu Jan 1 00:00:00 2026\nOWN-UDID,LENT-4\n`);

  const unreadable = { running: () => undefined };
  writeLoan(loans, { id: 'dddddddddddddddd', holder: live.identity, devices: ['OWN-UDID', 'LENT-5'] }, unreadable);
  assert.deepEqual(
    fs.readdirSync(loans).sort(),
    [LOAN, ENDED, RECYCLED, 'dddddddddddddddd'],
    'a loan file went with no evidence that its holder had ended',
  );
  const ran = await laneMaestro('OWN-UDID', { ...process.env, AGENTLANE_DEVICES: LIST, AGENTLANE_LOAN: LOAN }, loans)(
    '--udid',
    'LENT-1',
    '--version',
  );
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(ran.calls, ['maestro --udid LENT-1 --version']);

  writeLoan(loans, { id: 'eeeeeeeeeeeeeeee', holder: live.identity, devices: ['OWN-UDID', 'LENT-6'] }, realServiceSystem);
  assert.deepEqual(
    fs.readdirSync(loans).sort(),
    [LOAN, 'dddddddddddddddd', 'eeeeeeeeeeeeeeee'],
    'with the table read, the loans whose holder ended, or whose pid another process has, go',
  );
});

test('maestro mcp is refused, because it takes its device from each tool call', async () => {
  const maestro = laneMaestro();
  for (const args of [['mcp'], ['--udid', 'emulator-5554', 'mcp', '--no-viewer']]) {
    const ran = await maestro(...args);
    assert.equal(ran.status, 2);
    assert.deepEqual(ran.calls, [], 'Maestro did not run');
    assert.match(
      ran.stderr,
      /maestro mcp takes its device from each tool call, so it can't be held to lane abcd1234's device emulator-5554\. The look, .* the lane's own MCP server: npx -y agentlane mcp$/m,
    );
  }
});

test("under exec, a lane whose config can't give it a Maestro gets a maestro that says why, and the maestro on PATH never runs", async t => {
  const w = world(t);
  const result = await up(w.deps(), OPTIONS);
  assert.equal(result.doctor.ok, true, w.lines.join('\n'));
  const other = path.join(w.root, 'other-bin');
  fs.mkdirSync(other);
  const marker = path.join(w.root, 'other-maestro-ran');
  fs.writeFileSync(path.join(other, 'maestro'), `#!/bin/sh\ntouch ${shellQuote(marker)}\n`, { mode: 0o755 });
  const deps = () => {
    const base = w.deps();
    return { ...base, env: { ...base.env, PATH: `${other}${path.delimiter}${base.env.PATH ?? ''}` } };
  };
  const file = path.join(w.project, 'agentlane.json');
  const cases: [string, string, RegExp][] = [
    ['no driver block', JSON.stringify(CONFIG), /has no driver block\nto fix: add "driver": \{\} to \S+agentlane\.json$/],
    [
      'an invalid config',
      JSON.stringify({ ...CONFIG, driver: { flows: 5 } }),
      /agentlane\.json is not a valid agentlane\.json:\n {2}\/driver\/flows must be a string, not an integer\n/,
    ],
    [
      'a config that is not JSON',
      '{ "app": ',
      /agentlane\.json is not a valid agentlane\.json:\n.*\(schema: \(JSON syntax\)\)$/s,
    ],
  ];
  for (const [name, text, reason] of cases) {
    fs.writeFileSync(file, text);
    const direct = await runUpCommand('exec', ['--', 'maestro', '--version'], deps(), () => undefined);
    assert.notEqual(direct, 0, name);
    const viaShell = await runUpCommand('exec', ['--', 'sh', '-c', 'maestro --version 2> maestro.err'], deps(), () => undefined);
    assert.notEqual(viaShell, 0, name);
    const said = w.read('maestro.err').trim();
    assert.match(said, new RegExp(`^agentlane: maestro is off in lane ${result.lane.id}, because `), name);
    assert.match(said, reason, name);
    assert.equal(fs.existsSync(marker), false, `${name}: the maestro on PATH ran`);
  }
  assert.ok(
    w.lines.some(line =>
      /^agentlane exec: only the lane's own variables are set, and maestro refuses to run, because \S+ is not a valid agentlane\.json:/.test(
        line,
      ),
    ),
    w.lines.join('\n'),
  );
});

test('a lane with no device, or an emulator that is not running, gets a maestro that says so', async t => {
  const w = world(t);
  const result = await up(w.deps(), OPTIONS);
  w.write({ ...CONFIG, driver: {} });
  const config = loadProjectConfig(path.join(w.project, 'agentlane.json'));
  const emulator = {
    platform: 'android' as const,
    id: 'agentlane-emu-0a0a0a',
    name: 'agentlane-emu-0a0a0a',
    deviceType: 'pixel_8',
    deviceTypeName: 'Pixel 8',
    runtime: 'system-images;android-36;google_apis;arm64-v8a',
    runtimeName: 'Android API 36',
    serial: null,
  };
  const cases: [Lane, RegExp][] = [
    [
      { ...result.lane, device: null },
      /because the lane holds no simulator or emulator\nto fix: npx -y agentlane up --platform ios {3}\(it brings a phone up in this lane, whose servers and data stay\)$/,
    ],
    [
      { ...result.lane, id: '0a0a0a0a', device: emulator },
      /because its emulator agentlane-emu-0a0a0a isn't running \(adb has no serial for it\)\nto fix: cd \S+ && npx -y agentlane up --platform android {3}/,
    ],
  ];
  for (const [lane, reason] of cases) {
    const vars = await driverVariables(w.deps(), config, lane, laneDir(w.state, lane.id));
    assert.equal(vars.JAVA_HOME, undefined);
    const ran = await run('maestro', ['test', 'flow.yaml'], { ...process.env, ...vars });
    assert.equal(ran.status, 2);
    assert.match(ran.stderr.trim(), reason);
    assert.equal(fs.existsSync(path.join(laneDir(w.state, lane.id), 'bin', 'adb')), false, 'no adb stub shadows adb');
  }
});

test("under exec and in the signin hook on an Android lane, adb is the SDK's and ANDROID_SERIAL is the lane's emulator, whatever the caller's said; on an iOS lane, adb is the stub that fails fast and ANDROID_SERIAL is unset", async t => {
  const probe = ['--', 'sh', '-c', 'command -v adb > adb.path; printf %s "${ANDROID_SERIAL-unset}" > serial.out'];
  const fake = path.join(tempDir('fake-maestro'), 'maestro');
  fs.writeFileSync(fake, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const android = world(t);
  android.write({
    ...CONFIG,
    app: { ...CONFIG.app, launch: 'hook', android: { output: 'build/app.apk' } },
    services: {},
    hooks: {
      build: 'mkdir -p build && printf com.example.fake > build/app.apk',
      launch: 'echo launched >> launch.log',
      signin: 'command -v adb > signin.adb; printf %s "${ANDROID_SERIAL-unset}" > signin.serial',
    },
    preconditions: [],
    driver: {},
  });
  const base = android.deps();
  const caller = { ...base, env: { ...base.env, AGENTLANE_MAESTRO: fake, ANDROID_SERIAL: 'emulator-9998' } };
  const onAndroid = await up(caller, { ...OPTIONS, platform: 'android' });
  const serial = onAndroid.lane.device?.serial;
  assert.ok(serial, android.lines.join('\n'));
  assert.equal(android.read('signin.adb').trim(), path.join(android.sdk, 'platform-tools', 'adb'));
  assert.equal(android.read('signin.serial'), serial);
  assert.equal(await runUpCommand('exec', probe, caller, () => undefined), 0, android.lines.join('\n'));
  assert.equal(android.read('adb.path').trim(), path.join(android.sdk, 'platform-tools', 'adb'));
  assert.equal(android.read('serial.out'), serial);
  assert.equal(fs.existsSync(path.join(laneDir(android.state, onAndroid.lane.id), 'bin', 'adb')), false, 'no adb stub is left');

  const ios = world(t);
  const onIos = await up(ios.deps(), OPTIONS);
  assert.equal(onIos.lane.device?.platform, 'ios', ios.lines.join('\n'));
  ios.write({ ...CONFIG, driver: {} });
  const iosBase = ios.deps();
  const iosCaller = { ...iosBase, env: { ...iosBase.env, AGENTLANE_MAESTRO: fake } };
  assert.equal(await runUpCommand('exec', probe, iosCaller, () => undefined), 0, ios.lines.join('\n'));
  const stub = path.join(laneDir(ios.state, onIos.lane.id), 'bin', 'adb');
  assert.equal(ios.read('adb.path').trim(), stub);
  assert.equal(fs.readFileSync(stub, 'utf8'), '#!/bin/sh\nexit 1\n');
  assert.equal(ios.read('serial.out'), 'unset');
});
