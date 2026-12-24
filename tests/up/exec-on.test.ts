import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { CLI } from '../../src/name.ts';
import { readScreens, Registry } from '../../src/registry/registry.ts';
import { runnerToken, type LaneScreen } from '../../src/registry/screens.ts';
import type { Lane } from '../../src/registry/types.ts';
import { realServiceSystem } from '../../src/services/system.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import type { EnvDeps } from '../../src/up/deps.ts';
import { laneDir } from '../../src/up/lane-files.ts';
import { readRuns } from '../../src/up/runs.ts';
import { up } from '../../src/up/up.ts';
import type { ExecRunPlan } from '../support/exec-runner.ts';
import { untilGate } from '../support/fakes.ts';
import { pidsIn, signalGroupOf } from '../support/signals.ts';
import { alive, CONFIG, failures, listener, OPTIONS, parkIdle, registry, until, world, type World } from '../support/up-world.ts';

const LIMIT = { timeout: 90_000 };
const RUNNER = path.join(import.meta.dirname, '..', 'support', 'exec-runner.ts');

const PHONES = {
  ...CONFIG,
  app: { ...CONFIG.app, android: { output: 'build/app.apk' } },
  driver: {},
  resources: {
    db: {
      create: 'echo "DATABASE_URL=file:$AGENTLANE_LANE.db" >> "$AGENTLANE_EXPORTS"',
      exports: ['DATABASE_URL'],
      teardown: 'true',
    },
  },
  hooks: {
    setup: 'mkdir -p node_modules',
    build:
      'if [ "$AGENTLANE_PLATFORM" = android ]; then mkdir -p build && printf com.example.fake > build/app.apk; else mkdir -p build/Fake.app && printf com.example.fake > build/Fake.app/bundle-id; fi',
  },
};

/** What Gradle's device tasks get for a serial, and answer that they didn't find. */
const NO_SERIAL = `none - name the Android phone with ${CLI} exec --on android`;

/** What stands in AGENTLANE_DEVICE for a command that named none of the lane's phones. */
const NO_DEVICE = `none - name the phone with ${CLI} exec --on ios or --on android`;

/** A project's own test script, which names no phone: what it sees, and a Maestro and an adb call. */
const E2E = `echo "on=\${AGENTLANE_ON-none} platform=\${AGENTLANE_PLATFORM-none} device=\${AGENTLANE_DEVICE-none} serial=\${ANDROID_SERIAL-none} lane=$AGENTLANE_LANE api=$AGENTLANE_API_PORT db=$DATABASE_URL"
maestro test flow.yaml 2>&1
echo "maestro exited $?"
adb install app.apk 2>&1
echo "adb exited $?"
`;

interface Phones {
  w: World;
  lane: Lane;
  ios: LaneScreen;
  android: LaneScreen;
  udid: string;
  serial: string;
  deps: EnvDeps;
  exec: (...args: string[]) => Promise<{ code: number; out: string; said: string }>;
  /** What reached Maestro and adb since it was last asked, a phone and what it was told on each line. */
  reached: () => string[];
}

function screenOf(w: World, lane: string, name: string): LaneScreen {
  const found = readScreens(w.state, lane).find(s => s.name === name);
  assert.ok(found, `the lane has no ${name}`);
  return found;
}

/** A lane with an iPhone and an Android phone, over a Maestro and an adb that write down what they were told. */
async function withPhones(t: TestContext): Promise<Phones> {
  const w = world(t);
  const calls = path.join(w.root, 'calls.log');
  const maestro = path.join(w.root, 'maestro');
  fs.writeFileSync(maestro, `#!/bin/sh\necho "maestro $2 $3 token=$MAESTRO_RUNNER_TOKEN" >> '${calls}'\n`, { mode: 0o755 });
  fs.writeFileSync(
    path.join(w.sdk, 'platform-tools', 'adb'),
    `#!/bin/sh\necho "adb \${ANDROID_SERIAL:-none} $*" >> '${calls}'\n`,
  );
  fs.writeFileSync(path.join(w.project, 'e2e.sh'), E2E);
  w.write(PHONES);
  const base = w.deps();
  const deps = { ...base, env: { ...base.env, AGENTLANE_MAESTRO: maestro } };
  const first = await up(deps, { ...OPTIONS, platform: 'ios' });
  assert.equal(first.doctor.ok, true, failures(first));
  const second = await up(deps, { ...OPTIONS, platform: 'android' });
  assert.equal(second.doctor.ok, true, failures(second));
  const [ios, android] = [screenOf(w, first.lane.id, 'ios'), screenOf(w, first.lane.id, 'android')];
  return {
    w,
    lane: first.lane,
    ios,
    android,
    udid: ios.row.device?.id ?? '',
    serial: android.row.device?.serial ?? '',
    deps,
    exec: async (...args) => {
      const out: string[] = [];
      const said: string[] = [];
      const code = await runUpCommand('exec', args, { ...deps, log: line => said.push(line) }, text => out.push(text));
      return { code, out: out.join(''), said: said.join('\n') };
    },
    reached: () => {
      const lines = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : [];
      fs.rmSync(calls, { force: true });
      return lines;
    },
  };
}

/** Has the emulator `serial` answer whether it has booted only once `answer` is called; `asked` resolves when that is first asked. */
function holdUp(w: World, serial: string): { asked: Promise<void>; answer: () => void } {
  const phone = w.emulators.get(serial);
  assert.ok(phone);
  const { promise: asked, resolve: ask } = Promise.withResolvers<undefined>();
  const { promise: booted, resolve } = Promise.withResolvers<boolean>();
  phone.bootCompleted = () => {
    ask(undefined);
    return booted;
  };
  return {
    asked,
    answer: () => {
      resolve(true);
    },
  };
}

/** The shell command of an `exec` in a process of its own, as a command under `exec` or a hook runs it. */
function execWithin(w: World, args: readonly string[], script: string): string {
  const plan: ExecRunPlan = {
    envAdded: { AGENTLANE_MAESTRO: path.join(w.root, 'maestro') },
    cwd: w.project,
    devices: path.join(w.root, 'devices'),
    avds: path.join(w.root, 'avds'),
    args: [...args, '--', 'sh', '-c', script],
  };
  const file = path.join(w.root, `plan-${createHash('sha256').update(JSON.stringify(plan)).digest('hex').slice(0, 12)}.json`);
  fs.writeFileSync(file, JSON.stringify(plan));
  return `'${process.execPath}' '${RUNNER}' '${file}'`;
}

test('a script that names no phone reaches the one exec named, and none when exec named none of several', LIMIT, async t => {
  const { w, lane, ios, android, udid, serial, exec, reached } = await withPhones(t);
  const own = `lane=${lane.id} api=${String(lane.ports.find(p => p.service === 'api')?.port)} db=file:${lane.id}.db`;
  const tokens = [runnerToken(w.state, ios.row), runnerToken(w.state, android.row)];
  assert.notEqual(tokens[0], tokens[1]);
  const script = ['--', 'sh', '-c', 'sh ./e2e.sh > e2e.log'];
  const log = () => w.read('e2e.log').trim().split('\n');

  for (const args of [
    ['--on', 'ios'],
    ['--platform', 'ios'],
  ]) {
    const ran = await exec(...args, ...script);
    assert.equal(ran.code, 0, ran.said);
    assert.equal(log()[0], `on=ios platform=ios device=${udid} serial=${NO_SERIAL} ${own}`);
    assert.deepEqual(reached(), [`maestro ${udid} test token=${tokens[0] ?? ''}`]);
    assert.match(
      w.read('e2e.log'),
      /this command is for ios of lane \w+, which adb can't reach; .*\nto fix: run it for android:\n/,
    );
  }
  for (const args of [
    ['--on', 'android'],
    ['--platform', 'android'],
  ]) {
    const ran = await exec(...args, ...script);
    assert.equal(ran.code, 0, ran.said);
    assert.equal(log()[0], `on=android platform=android device=${serial} serial=${serial} ${own}`);
    assert.deepEqual(reached(), [`maestro ${serial} test token=${tokens[1] ?? ''}`, `adb ${serial} install app.apk`]);
  }

  const open = await exec(...script);
  assert.equal(open.code, 0, open.said);
  assert.deepEqual(log(), [
    `on=none platform=none device=${NO_DEVICE} serial=${NO_SERIAL} ${own}`,
    `agentlane: maestro needs a name here: lane ${lane.id} has ios and android; nothing was read or changed`,
    'to fix: say which one:',
    "  node_modules/.bin/agentlane exec --on ios -- sh -c 'sh ./e2e.sh > e2e.log'",
    "  node_modules/.bin/agentlane exec --on android -- sh -c 'sh ./e2e.sh > e2e.log'",
    'maestro exited 2',
    `agentlane: adb needs a name here: lane ${lane.id} has ios and android; nothing was read or changed`,
    'to fix: run it for android:',
    "  node_modules/.bin/agentlane exec --on android -- sh -c 'sh ./e2e.sh > e2e.log'",
    'adb exited 2',
  ]);
  assert.deepEqual(reached(), [], 'a command that named no phone reached one');

  const byId = `maestro --udid ${udid} test a.yaml && maestro --device ${serial} test b.yaml; adb -s ${serial} shell true; ANDROID_SERIAL=${serial} adb shell true; adb devices`;
  const held = await exec('--', 'sh', '-c', `(${byId}) 2> byid.log`);
  assert.equal(held.code, 0, w.read('byid.log'));
  assert.deepEqual(reached(), [
    `maestro ${udid} test token=${tokens[0] ?? ''}`,
    `maestro ${serial} test token=${tokens[1] ?? ''}`,
    `adb none -s ${serial} shell true`,
    `adb ${serial} shell true`,
    'adb none devices',
  ]);
  const unnamed =
    'maestro --udid "$AGENTLANE_DEVICE" test a.yaml; adb -s "$AGENTLANE_DEVICE" shell true; adb -s $AGENTLANE_DEVICE shell true';
  await exec('--', 'sh', '-c', `(${unnamed}) 2> unnamed.log`);
  assert.deepEqual(reached(), []);
  assert.equal(w.read('unnamed.log').match(/(maestro|adb) needs a name here/g)?.length, 3, w.read('unnamed.log'));
  const foreign = 'maestro --udid OTHER test a.yaml; adb -s emulator-5554 shell true; adb -e shell true; adb kill-server';
  await exec('--', 'sh', '-c', `(${foreign}) 2> foreign.log`);
  assert.deepEqual(reached(), [], "a command reached a phone the lane doesn't hold");
  assert.match(w.read('foreign.log'), /maestro was told to use OTHER, and lane \w+ has ios \(.*\) and android \(emulator-\d+\);/);

  const calls = (
    [
      [[], 'e2e.log'],
      [['--on', 'ios'], 'other.log'],
    ] as const
  ).map(([args, log]) => execWithin(w, args, `sh ./e2e.sh > ${log}`));
  const nested = await exec('--on', 'android', '--', 'sh', '-c', calls.join(' && '));
  assert.equal(nested.code, 0, nested.said);
  assert.equal(log()[0], `on=android platform=android device=${serial} serial=${serial} ${own}`);
  assert.equal(w.read('other.log').split('\n')[0], `on=ios platform=ios device=${udid} serial=${NO_SERIAL} ${own}`);
  assert.deepEqual(
    reached().map(line => line.split(' ').slice(0, 2)),
    [
      ['maestro', serial],
      ['adb', serial],
      ['maestro', udid],
    ],
  );

  const before = readScreens(w.state, lane.id).map(s => s.row.id);
  for (const [name, code] of [
    ['andriod', 2],
    ['web', 2],
    ['ios,andriod', 2],
    ['all', 2],
  ] as const) {
    const refused = await exec('--on', name, '--', 'touch', 'ran');
    assert.equal(refused.code, code, refused.said);
    assert.match(refused.said, /; nothing was read or changed\nto fix: /, name);
    assert.equal(fs.existsSync(path.join(w.project, 'ran')), false, `${name}: the command ran`);
  }
  assert.deepEqual(
    readScreens(w.state, lane.id).map(s => s.row.id),
    before,
  );
});

test(
  'of two Android phones a command under exec --on reaches its own alone, also through a nested exec, and none once that is given back',
  LIMIT,
  async t => {
    const { w, lane, serial, deps, exec, reached } = await withPhones(t);
    const added = await up(deps, { ...OPTIONS, platform: 'android', on: 'pixel' });
    assert.equal(added.doctor.ok, true, failures(added));
    const pixel = screenOf(w, lane.id, 'pixel').row.device?.serial ?? '';
    const nested = execWithin(w, ['--platform', 'android'], 'maestro test a.yaml');
    const both = await exec('--on', 'pixel,android', '--', 'sh', '-c', `${nested} 2>/dev/null`);
    assert.equal(both.code, 0, both.said);
    const phonesOf = (calls: string[]) => calls.map(call => call.split(' ').slice(0, 2).join(' ')).sort();
    assert.deepEqual(phonesOf(reached()), [`maestro ${serial}`, `maestro ${pixel}`].sort());

    const script = `adb -s ${serial} shell a; adb -e shell b; ANDROID_SERIAL=${serial} adb shell c; adb -s ${pixel} shell d; env -u ANDROID_SERIAL adb shell e; adb devices`;
    await exec('--on', 'pixel', '--', 'sh', '-c', `(${script}) 2> adb.log`);
    assert.deepEqual(reached(), [`adb ${pixel} -s ${pixel} shell d`, `adb ${pixel} shell e`, `adb ${pixel} devices`]);
    assert.match(
      w.read('adb.log'),
      new RegExp(`adb was told to use ${serial}, and this command is for pixel of lane .*\\nto fix: [^]* exec --on android -- `),
    );

    const { asked, answer } = holdUp(w, serial);
    const given = exec('--on', 'pixel,android', '--', 'sh', '-c', 'touch "ran-$AGENTLANE_ON"');
    await asked;
    const onIos = execWithin(w, ['--platform', 'ios'], 'maestro test a.yaml');
    const waits = (name: string, command: string) =>
      exec('--on', name, '--', 'sh', '-c', `touch at-${name}; ${untilGate('go')}; ${command} 2> nested-${name}.log`);
    const inside = [waits('pixel', nested), waits('ios', onIos)];
    for (const name of ['pixel', 'ios']) {
      await until(() => fs.existsSync(path.join(w.project, `at-${name}`)), 20_000);
      assert.equal((await registry(w, 'release', ['--on', name])).code, 0);
    }
    answer();
    const ended = await given;
    assert.match(
      ended.said,
      /pixel: .*gave pixel back while exec prepared the command[^]*pixel did not run \(exit 3\) and android exited 0$/,
    );
    assert.deepEqual(
      ['pixel', 'android'].map(on => fs.existsSync(path.join(w.project, `ran-${on}`))),
      [false, true],
    );
    reached();
    fs.writeFileSync(path.join(w.project, 'go'), '');
    assert.deepEqual(
      (await Promise.all(inside)).map(({ code }) => code),
      [3, 3],
    );
    for (const name of ['pixel', 'ios']) {
      const gone = new RegExp(`runs inside a command for ${name} of lane \\w+, which the lane has given back since`);
      assert.match(w.read(`nested-${name}.log`), gone);
    }
    assert.deepEqual(reached(), [], 'a nested exec went to the phone that is left');
    assert.deepEqual(
      readScreens(w.state, lane.id).map(s => s.name),
      ['android'],
      'a nested exec got the lane another phone',
    );
  },
);

test('exec sets no rules on an emulator that was given back while it waited for it to answer', LIMIT, async t => {
  const { w, serial, exec } = await withPhones(t);
  const rules = w.emulators.get(serial)?.reverseRules;
  rules?.clear();
  const { asked, answer } = holdUp(w, serial);
  const running = exec('--', 'true');
  await asked;
  assert.equal((await registry(w, 'release', ['--on', 'android'])).code, 0);
  answer();
  assert.equal((await running).code, 0);
  assert.equal(rules?.size, 0);
});

test(
  'two names run the command once for each at the same time, and neither the output nor the exit hides a failure',
  LIMIT,
  async t => {
    const { w, lane, ios, android, udid, serial, exec, reached } = await withPhones(t);
    const meet = 'touch "here-$AGENTLANE_ON"; while [ ! -e here-ios ] || [ ! -e here-android ]; do sleep 0.05; done';
    const body = `${meet}; echo "for $AGENTLANE_ON"; echo "warn $AGENTLANE_ON" >&2; maestro test flow.yaml; printf 'no newline'`;
    const tokens = [runnerToken(w.state, ios.row), runnerToken(w.state, android.row)];
    const both = await exec('--on', 'ios,android', '--', 'sh', '-c', body);
    assert.equal(both.code, 0, both.said);
    const outOf = (text: string, name: string) => text.split('\n').filter(line => line.startsWith(`${name}: `));
    for (const name of ['ios', 'android']) {
      assert.deepEqual(outOf(both.out, name), [`${name}: for ${name}`, `${name}: no newline`]);
      assert.equal(outOf(both.said, name)[0], `${name}: warn ${name}`);
    }
    assert.equal(both.said.split('\n').at(-1), 'agentlane exec: ios exited 0 and android exited 0');
    assert.deepEqual(
      reached().sort(),
      [`maestro ${serial} test token=${tokens[1] ?? ''}`, `maestro ${udid} test token=${tokens[0] ?? ''}`].sort(),
    );

    for (const failing of ['ios', 'android']) {
      const ran = await exec('--on', 'ios', '--on', 'android', '--', 'sh', '-c', `[ "$AGENTLANE_ON" != ${failing} ] || exit 7`);
      assert.equal(ran.code, 7, ran.said);
      const other = failing === 'ios' ? 'android' : 'ios';
      assert.match(ran.said, new RegExp(`${failing} exited 7\\b`));
      assert.match(ran.said, new RegExp(`${other} exited 0\\b`));
    }
    assert.deepEqual(
      readRuns(laneDir(w.state, lane.id))
        .slice(0, 2)
        .map(run => [run.on, run.exit])
        .sort(),
      [
        ['android', 7],
        ['ios', 0],
      ],
    );
    const missing = await exec('--on', 'ios,android', '--', 'no-such-command');
    assert.equal(missing.code, 127, missing.said);
    assert.match(missing.said, /android: agentlane exec: no-such-command: command not found/);
  },
);

for (const [how, stop, code] of [
  ['SIGTERM to exec', (exec: ChildProcess) => exec.kill('SIGTERM'), 143],
  ['Ctrl-C', (exec: ChildProcess) => signalGroupOf(exec.pid, 'SIGINT'), 130],
  ['SIGKILL to exec', (exec: ChildProcess) => exec.kill('SIGKILL'), null],
] as const) {
  test(`${how} stops the command of both names, and all each started`, LIMIT, async t => {
    const { w, deps } = await withPhones(t);
    const pids = path.join(w.root, 'pids');
    const plan: ExecRunPlan = {
      env: deps.env,
      cwd: w.project,
      devices: path.join(w.root, 'devices'),
      avds: path.join(w.root, 'avds'),
      args: ['--on', 'ios,android', '--', 'sh', '-c', `sleep 300 & echo $! >> '${pids}'; echo $$ >> '${pids}'; exec sleep 300`],
    };
    const file = path.join(w.root, 'plan.json');
    fs.writeFileSync(file, JSON.stringify(plan));
    const exec = spawn(process.execPath, [RUNNER, file], { cwd: w.project, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let said = '';
    exec.stderr.on('data', (chunk: Buffer) => (said += chunk.toString()));
    const ended = new Promise<number | null>(resolve => exec.once('close', resolve));
    const started = () => (fs.existsSync(pids) ? pidsIn(pids) : []);
    t.after(() => {
      for (const pid of [exec.pid ?? 0, ...started()]) if (pid > 1 && alive(pid)) process.kill(pid, 'SIGKILL');
    });
    await until(() => started().length === 4, 30_000).catch(() => assert.fail(`the commands never started:\n${said}`));
    stop(exec);
    assert.equal(await ended, code, said);
    await until(() => !started().some(alive), 15_000).catch(() => assert.fail(`something still runs:\n${said}`));
    if (code !== null) assert.match(said, new RegExp(`ios exited ${String(code)} and android exited ${String(code)}\\n$`));
  });
}

test('the commands of both names end once nobody reads their output', LIMIT, async t => {
  const { w, deps } = await withPhones(t);
  const plan: ExecRunPlan = {
    env: deps.env,
    cwd: w.project,
    devices: path.join(w.root, 'devices'),
    avds: path.join(w.root, 'avds'),
    args: ['--on', 'ios,android', '--', 'sh', '-c', 'while :; do echo tick; sleep 0.05; done'],
  };
  const file = path.join(w.root, 'plan.json');
  fs.writeFileSync(file, JSON.stringify(plan));
  const exec = spawn(process.execPath, [RUNNER, file], { cwd: w.project, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => exec.kill('SIGKILL'));
  let said = '';
  exec.stderr.on('data', (chunk: Buffer) => (said += chunk.toString()));
  exec.stdout.once('data', () => exec.stdout.destroy());
  assert.equal(await new Promise(resolve => exec.once('close', resolve)), 141, said);
  assert.match(said, /ios exited 141 and android exited 141\n$/);
});

test('exec keeps the network of the phone it named, and of each it could reach when it named none', LIMIT, async t => {
  const { w, serial, exec } = await withPhones(t);
  const adb = w.emulators.get(serial);
  assert.ok(adb);
  const rules = new Map(adb.reverseRules);
  assert.ok(rules.size > 0);
  for (const args of [['--on', 'android'], []]) {
    adb.reverseRules.clear();
    const ran = await exec(...args, '--', 'true');
    assert.equal(ran.code, 0, ran.said);
    assert.deepEqual(adb.reverseRules, rules, `with '${args.join(' ')}'`);
  }
  adb.reverseRules.clear();
  await exec('--on', 'ios', '--', 'true');
  assert.equal(adb.reverseRules.size, 0, 'a command for the iPhone changed the Android phone');

  const duringOne = async (tag: string, during: () => Promise<unknown>) => {
    await exec('--on', 'android', '--', 'true');
    const running = exec('--on', 'android', '--', 'sh', '-c', `touch at-${tag}; ${untilGate(`go-${tag}`)}`);
    await until(() => fs.existsSync(path.join(w.project, `at-${tag}`)), 20_000);
    await during();
    adb.reverseRules.clear();
    fs.writeFileSync(path.join(w.project, `go-${tag}`), '');
    return running;
  };
  await duringOne('reset', () => Promise.resolve());
  assert.deepEqual(adb.reverseRules, rules, 'rules lost while the command ran stayed lost');
  const given = await duringOne('released', () => registry(w, 'release', ['--on', 'android']));
  assert.equal(given.code, 0, given.said);
  assert.equal(adb.reverseRules.size, 0, 'exec set rules on an emulator the lane gave back');
});

test("another worktree's server stops the command for every name, and nothing runs", LIMIT, async t => {
  const { w, lane, exec } = await withPhones(t);
  const api = lane.ports.find(p => p.service === 'api')?.port ?? 0;
  for (const { pid, service } of w.processes()) if (service === 'api') process.kill(-pid, 'SIGKILL');
  const other = path.join(w.root, 'other');
  const git = (...args: string[]) => {
    const ran = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: w.project });
    assert.equal(ran.status, 0, String(ran.stderr));
  };
  git('add', '-A');
  git('commit', '-q', '-m', 'all');
  git('worktree', 'add', '-q', other);
  await until(() => (realServiceSystem.listeners(api) ?? []).length === 0);
  const squatter = await listener(api, other);
  t.after(() => squatter.kill('SIGKILL'));
  const ran = await exec('--on', 'ios,android', '--', 'touch', 'ran');
  assert.equal(ran.code, 3, ran.said);
  assert.match(ran.said, /ios did not run \(exit 3\) and android did not run \(exit 3\)$/);
  assert.equal(fs.existsSync(path.join(w.project, 'ran')), false);
});

test('a phone that is away still makes a command name one, and one left without room is refused', LIMIT, async t => {
  const { w, lane, exec, reached } = await withPhones(t);
  await parkIdle(w, lane.id);
  for (const args of [
    ['--on', 'andriod'],
    ['--on', 'all'],
    ['--devices', '2'],
  ]) {
    const typo = await exec(...args, '--', 'true');
    assert.equal(typo.code, 2, typo.said);
    assert.equal(screenOf(w, lane.id, 'android').state, 'put away', `${args.join(' ')} woke the lane`);
  }
  const settings = path.join(w.state, 'config.json');
  const roomy = fs.readFileSync(settings, 'utf8');
  fs.writeFileSync(settings, JSON.stringify({ ...(JSON.parse(roomy) as object), memoryBudgetGB: 5 }));
  const partly = await exec('--', 'sh', '-c', 'maestro test a.yaml 2> away.log || true');
  assert.equal(partly.code, 0, partly.said);
  assert.equal(screenOf(w, lane.id, 'android').state, 'put away');
  assert.match(w.read('away.log'), /has ios and android \(put away\);/);
  assert.deepEqual(reached(), []);

  const one = await exec('--on', 'ios,android', '--', 'sh', '-c', 'touch "ran-$AGENTLANE_ON"');
  assert.notEqual(one.code, 0, one.said);
  assert.match(one.said, /ios exited 0 and android did not run/);
  assert.equal(
    fs.existsSync(path.join(w.project, 'ran-ios')),
    true,
    "the phone without room kept the other's command from running",
  );
  const given = await registry(w, 'release', ['--on', 'ios']);
  assert.equal(given.code, 0, given.said);
  for (const on of [[], ['--on', 'android']]) {
    const alone = await exec(...on, '--', 'touch', 'alone');
    assert.equal(alone.code, 2, alone.said);
    assert.match(alone.said, /came back without android; nothing was read or changed\nto fix: .* up --platform android /);
  }
  assert.equal(fs.existsSync(path.join(w.project, 'alone')), false);
  fs.writeFileSync(settings, roomy);
  await up(w.deps(), { ...OPTIONS, platform: 'android' });
  const back = await exec('--on', 'android', '--', 'sh', '-c', 'maestro test a.yaml');
  assert.equal(back.code, 0, back.said);
  assert.equal(screenOf(w, lane.id, 'android').state, 'running');
  assert.match(reached().join('\n'), new RegExp(`^maestro ${String(screenOf(w, lane.id, 'android').row.device?.serial)} `));
});

test('exec --devices borrows for the phone it named, and needs a name in a lane with two', LIMIT, async t => {
  const { w, serial, exec, reached } = await withPhones(t);
  const unnamed = await exec('--devices', '2', '--', 'touch', 'ran');
  assert.equal(unnamed.code, 2, unnamed.said);
  assert.match(
    unnamed.said,
    /exec needs a name here.*\nto fix: say which one:\n {2}\S+ exec --devices 2 --on ios -- touch \.\.\.\n/,
  );
  const two = await exec('--devices', '2', '--on', 'ios,android', '--', 'touch', 'ran');
  assert.equal(two.code, 2, two.said);
  assert.equal(fs.existsSync(path.join(w.project, 'ran')), false);

  const script =
    'printf %s "$AGENTLANE_DEVICES" > devices.out; maestro --udid "${AGENTLANE_DEVICES#*,}" test a.yaml; adb -s "${AGENTLANE_DEVICES#*,}" shell true';
  const lent = await exec('--devices', '2', '--on', 'android', '--', 'sh', '-c', script);
  assert.equal(lent.code, 0, lent.said);
  const [own, borrowed, ...rest] = w.read('devices.out').split(',');
  assert.deepEqual([own, rest], [serial, []]);
  assert.match(borrowed ?? '', /^emulator-\d+$/);
  assert.match(
    reached().join('\n'),
    new RegExp(`^maestro ${String(borrowed)} test .*\\nadb \\S+ -s ${String(borrowed)} shell true$`),
  );
});

test('exec --on brings no lane up, and a command in a lane with one phone sees what it always did', LIMIT, async t => {
  const w = world(t);
  w.write(PHONES);
  const none = await runUpCommand('exec', ['--on', 'ios', '--', 'touch', 'ran'], w.deps(), () => undefined);
  assert.equal(none, 3, w.lines.join('\n'));
  assert.match(w.lines.join('\n'), /holds no lane in .*\nto recover: \S+ up --platform ios /);
  assert.equal(fs.existsSync(path.join(w.project, 'ran')), false);
  const status = await registry(w, 'status', ['--json']);
  assert.deepEqual((JSON.parse(status.said) as { lanes: unknown[] }).lanes, [], 'a name brought a lane up');

  const maestro = path.join(w.root, 'maestro');
  fs.writeFileSync(maestro, '#!/bin/sh\n', { mode: 0o755 });
  const base = w.deps();
  const deps = { ...base, env: { ...base.env, AGENTLANE_MAESTRO: maestro } };
  const { lane } = await up(deps, { ...OPTIONS, platform: 'ios' });
  w.lines.length = 0;
  const seen = async (...args: string[]) => {
    assert.equal(await runUpCommand('exec', [...args, '--', 'sh', '-c', 'env > seen.env'], deps, () => undefined), 0);
    assert.deepEqual(w.lines, []);
    const all = Object.fromEntries(
      w
        .read('seen.env')
        .split('\n')
        .map(line => line.split(/=(.*)/s).slice(0, 2) as [string, string]),
    );
    return Object.entries(all).filter(([name]) => /^(AGENTLANE|ANDROID|MAESTRO|PLAYWRIGHT|PW|JAVA|PATH$|DATABASE)/.test(name));
  };
  const plain = Object.fromEntries(await seen());
  const dir = laneDir(w.state, lane.id);
  assert.equal(plain.PATH, [path.join(dir, 'bin'), '/jdk17/bin', base.env.PATH].join(path.delimiter));
  assert.equal(plain.MAESTRO_RUNNER_TOKEN, lane.token);
  const { AGENTLANE_PLATFORM, AGENTLANE_DEVICE, AGENTLANE_EVIDENCE } = plain;
  assert.deepEqual(
    [AGENTLANE_PLATFORM, AGENTLANE_DEVICE, AGENTLANE_EVIDENCE],
    ['ios', lane.device?.id, path.join(dir, 'evidence')],
  );
  const names =
    'API_PORT DEVICE EVIDENCE LANE LANE_TOKEN LOGS METRO_PORT OWNER_PID OWNER_PROCESS PLATFORM RUN STATE_DIR VARIANT WORKTREE';
  assert.deepEqual(
    Object.keys(plain)
      .filter(name => name.startsWith('AGENTLANE_') && name !== 'AGENTLANE_USER_TEMP')
      .sort(),
    names.split(' ').map(name => `AGENTLANE_${name}`),
  );
  const steady = (all: Record<string, string | undefined>) => ({ ...all, AGENTLANE_RUN: '' });
  assert.deepEqual(steady(Object.fromEntries(await seen('--on', 'ios'))), steady({ ...plain, AGENTLANE_ON: 'ios' }));
});

test('of several browsers the driver CLIs need a name, and the project gets the saved sign-in of the first', LIMIT, async t => {
  const w = world(t);
  const server = `require('node:http').createServer((q, r) => r.end('ok')).listen(process.env.AGENTLANE_WEB_PORT, '127.0.0.1');`;
  fs.writeFileSync(path.join(w.project, 'site.cjs'), server);
  w.write({
    web: { service: 'web' },
    services: { web: { type: 'web', start: 'exec node site.cjs', ready: { kind: 'http', path: '/' }, timeoutSeconds: 10 } },
  });
  const { lane } = await up(w.deps(), OPTIONS);
  const see = (file: string) =>
    `printf '%s ' "\${AGENTLANE_ON-none}" "\${AGENTLANE_BROWSER_SESSION-none}" "\${PLAYWRIGHT_CLI_SESSION-none}" "$AGENTLANE_STORAGE_STATE" "$AGENTLANE_BROWSER_PORT" > ${file}; playwright-cli list 2>> ${file} >/dev/null; echo "exited $?" >> ${file}`;
  const run = async (args: string[], file: string) => {
    const lines: string[] = [];
    const deps = { ...w.deps(), log: (line: string) => lines.push(line) };
    assert.equal(await runUpCommand('exec', [...args, '--', 'sh', '-c', see(file)], deps, () => undefined), 0, lines.join('\n'));
    return w.read(file);
  };
  const alone = await run([], 'one.log');
  const signIn = path.join(laneDir(w.state, lane.id), 'browser', 'signin.json');
  const session = lane.browser?.session ?? '';
  assert.ok(alone.startsWith(`none ${session} ${session} ${signIn} ${String(lane.browser?.debugPort)} `), alone);

  const { processes, ports, devices, clock } = w.deps();
  const opened = Registry.open({ dir: w.state, processes, ports, devices, clock });
  try {
    await opened.addScreen(lane, { name: 'seller', browser: { driver: 'playwright' } });
  } finally {
    opened.close();
  }
  const open = await run([], 'open.log');
  assert.ok(
    open.startsWith(`none none none ${signIn}  agentlane: playwright-cli needs a name here: lane ${lane.id} has web and seller;`),
    open,
  );
  assert.match(open, /exec --on web -- .*\n {2}\S+ exec --on seller -- [^]*exited 2\n$/);
  const seller = screenOf(w, lane.id, 'seller').row;
  const named = await run(['--on', 'seller'], 'seller.log');
  const theirSignIn = path.join(laneDir(w.state, seller.id), 'browser', 'signin.json');
  const theirs = seller.browser;
  assert.ok(
    named.startsWith(`seller ${String(theirs?.session)} ${String(theirs?.session)} ${theirSignIn} ${String(theirs?.debugPort)} `),
    named,
  );
  assert.doesNotMatch(named, /needs a name/);

  const third = Registry.open({ dir: w.state, processes, ports, devices, clock });
  try {
    await third.addScreen(lane, { name: 'admin', browser: { driver: 'agent-browser' } });
  } finally {
    third.close();
  }
  await run(['--on', 'seller'], 'seller.log');
  const envOf = async (env: NodeJS.ProcessEnv, ...args: string[]) => {
    const code = await runUpCommand('exec', [...args, '--', 'sh', '-c', 'env > all.env'], { ...w.deps(), env }, () => undefined);
    assert.equal(code, 0, w.lines.join('\n'));
    const all = w.read('all.env').split('\n');
    return Object.fromEntries(all.map(line => line.split(/=(.*)/s).slice(0, 2) as [string, string]));
  };
  const outer = await envOf(w.deps().env, '--on', 'seller');
  const inner = await envOf(outer, '--on', 'admin');
  const plain = await envOf(w.deps().env, '--on', 'admin');
  const steady = (all: Record<string, string>) => ({ ...all, AGENTLANE_RUN: '', SHLVL: '', _: '' });
  assert.deepEqual(steady(inner), steady(plain), "something of the outer exec's browser reached the inner one's command");
  const other = await run(['--on', 'admin'], 'admin.log');
  assert.match(
    other,
    /playwright-cli doesn't drive admin of lane \w+, whose driver is agent-browser;[^]*exec --on seller -- [^]*exited 2\n$/,
  );

  const again = Registry.open({ dir: w.state, processes, ports, devices, clock });
  try {
    for (const platform of ['ios', 'android'] as const) await again.addScreen(lane, { name: platform, device: { platform } });
  } finally {
    again.close();
  }
  for (const [args, platform] of [
    [[], 'none'],
    [['--on', 'web'], 'web'],
    [['--on', 'android'], 'android'],
  ] as const) {
    const code = await runUpCommand(
      'exec',
      [...args, '--', 'sh', '-c', 'printf %s "${AGENTLANE_PLATFORM-none}" > platform.log'],
      w.deps(),
      () => undefined,
    );
    assert.deepEqual([code, w.read('platform.log')], [0, platform], w.lines.join('\n'));
  }
});
