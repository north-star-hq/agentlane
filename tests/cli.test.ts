import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { AGENT_COMMANDS } from '../src/agents/cli.ts';
import { BENCH_COMMANDS } from '../src/bench-cli.ts';
import { DRIVER_COMMANDS } from '../src/driver-cli.ts';
import { HOOK_COMMANDS } from '../src/plugin/hook-cli.ts';
import { databasePath } from '../src/registry/paths.ts';
import { REGISTRY_COMMANDS } from '../src/registry-cli.ts';
import { UP_COMMANDS } from '../src/up-cli.ts';
import { CATALOG, tempDir } from './support/fakes.ts';
import { portBlock } from './support/ports.ts';
import { until } from './support/up-world.ts';

const PORTS = await portBlock();

const ROOT = path.resolve(import.meta.dirname, '..');
const CLI = path.join(ROOT, 'src', 'cli.ts');
/** How a call prints the command that runs it, in a folder with no install of its own, as a pattern. */
const RUN = `node ${CLI}`;
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version: string };

function cli(args: string[], env: NodeJS.ProcessEnv = {}, cwd?: string) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    ...(cwd ? { cwd } : {}),
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      AGENTLANE_STATE_DIR: path.join(tempDir('cli-default'), 'state'),
      ...env,
    },
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function sleeper(): ChildProcess {
  return spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
}

function registryEnv() {
  const stateDir = path.join(tempDir('cli'), 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, 'config.json'),
    JSON.stringify({ ports: { metro: [PORTS, PORTS + 3], api: [PORTS + 10, PORTS + 13], web: [PORTS + 20, PORTS + 23] } }),
  );
  return { AGENTLANE_STATE_DIR: stateDir };
}

test('--version prints the package version and exits 0', () => {
  const result = cli(['--version']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, `${manifest.version}\n`);
});

test('--help prints usage, including the lanes commands, and exits 0', () => {
  const result = cli(['--help']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^Usage: agentlane <command>$/m);
  for (const command of ['claim', 'release', 'status', 'lanes', 'touch', 'prune'])
    assert.match(result.stdout, new RegExp(`^  ${command} `, 'm'));
});

test('no command prints usage to stderr and exits 2', () => {
  const result = cli([]);
  assert.equal(result.code, 2);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^Usage: agentlane <command>$/m);
});

test('an unknown command says it is not built yet and exits 2', () => {
  const result = cli(['frobnicate']);
  assert.equal(result.code, 2);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, "agentlane: 'frobnicate' isn't built yet.\n");
});

test('--help lists the environment commands', () => {
  const result = cli(['--help']);
  for (const command of ['up', 'exec', 'doctor', 'schema']) assert.match(result.stdout, new RegExp(`^  ${command} `, 'm'));
});

function listedCommands(): string[] {
  const help = cli(['--help']).stdout;
  return [...new Set([...help.matchAll(/^ {2}([a-z][a-z-]*) /gm)].map(m => m[1] ?? ''))];
}

test('the top-level help lists exactly the commands the CLI dispatches', () => {
  const dispatched = [
    ...REGISTRY_COMMANDS,
    ...UP_COMMANDS,
    ...DRIVER_COMMANDS,
    ...HOOK_COMMANDS,
    ...AGENT_COMMANDS,
    ...BENCH_COMMANDS,
  ];
  assert.deepEqual(listedCommands().sort(), [...dispatched].sort());
});

test("<command> --help prints that command's own usage and exits 0, for every command in the top-level help", () => {
  const commands = listedCommands();
  assert.ok(commands.length >= 19, commands.join(' '));
  for (const command of commands) {
    for (const flag of ['--help', '-h']) {
      const result = cli([command, flag]);
      assert.equal(result.code, 0, `${command} ${flag}: ${result.stderr}`);
      assert.ok(
        result.stdout.startsWith(`Usage: agentlane ${command}\n\n  ${command} `),
        `${command} ${flag}:\n${result.stdout}`,
      );
      assert.doesNotMatch(result.stdout, /^Usage: agentlane <command>$/m, `${command} ${flag} printed the whole help`);
      assert.equal(result.stderr, '');
    }
  }
});

test('device --help lists reset-app for simulators and emulators, and says not to run it beside a test run or a flow started outside the driver', () => {
  const result = cli(['device', '--help']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^ {15}device reset-app {2,}a clean start for the app: on a simulator /m);
  assert.doesNotMatch(result.stdout, /reset-app[^\n]*simulator only/);
  assert.match(result.stdout, /on an emulator it clears the app's\s+data\./);
  assert.match(result.stdout, /launches the app and runs the signin hook as up does\./);
  assert.match(
    result.stdout,
    /Refuses while the driver\s+runs a flow; don't run it beside a test run or a flow started any other way\./,
  );
});

test("--help after other options still prints the command's usage", () => {
  const result = cli(['up', '--platform', 'android', '--help']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^Usage: agentlane up\n/);
});

test("an unknown option still exits 2 with that command's usage, for every command", () => {
  for (const command of listedCommands()) {
    const result = cli([command, '--no-such-option']);
    assert.equal(result.code, 2, `${command}: ${result.stderr}`);
    assert.equal(result.stdout, '', command);
  }
  const up = cli(['up', '--no-such-option']);
  assert.match(up.stderr, /Unknown option '--no-such-option'/);
  assert.match(up.stderr, /^ {2}up {9}Take this worktree/m);
  assert.doesNotMatch(up.stderr, /^ {2}schema /m);
});

test('exec hands --help after its command to that command, not to exec', () => {
  for (const args of [
    ['ls', '--help'],
    ['--', 'ls', '--help'],
    ['--no-app', '--', 'ls', '-h'],
  ]) {
    const result = cli(['exec', ...args]);
    assert.equal(result.code, 3, `${args.join(' ')}: ${result.stderr}`);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /holds no lane/);
  }
});

test("--help among exec's own options prints exec's usage", () => {
  const result = cli(['exec', '--platform', 'web', '--help', '--', 'ls']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^Usage: agentlane exec\n/);
  assert.match(result.stdout, /--no-app/);
});

test('schema prints the JSON Schema the package ships', () => {
  const result = cli(['schema']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, fs.readFileSync(path.join(ROOT, 'schema', 'agentlane.schema.json'), 'utf8'));
});

test('schema leaves the state folder alone: a 0.5.1 registry there is neither opened nor upgraded', () => {
  const stateDir = path.join(tempDir('cli-schema'), 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const old = new DatabaseSync(databasePath(stateDir));
  old.exec(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'registry-0.5.1.sql'), 'utf8'));
  old.exec('PRAGMA user_version = 1');
  old.close();
  const snapshot = () =>
    fs
      .readdirSync(stateDir)
      .sort()
      .map(name => `${name} ${fs.readFileSync(path.join(stateDir, name)).toString('base64')}`);
  const before = snapshot();
  const result = cli(['schema'], { AGENTLANE_STATE_DIR: stateDir });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(snapshot(), before);
});

test('up with an invalid config exits 2 naming the field and the schema rule, before claiming anything', () => {
  const dir = tempDir('cli-bad-config');
  fs.writeFileSync(
    path.join(dir, 'agentlane.json'),
    JSON.stringify({
      app: { platform: 'ios', bundleId: 'com.example.app', launch: 'dev-client' },
      services: { metro: { type: 'metro', start: 'x', ready: { kind: 'http', path: 'status' } } },
    }),
  );
  const env = registryEnv();
  const result = cli(['up'], { ...env, AGENTLANE_OWNER_PID: String(process.pid) }, dir);
  assert.equal(result.code, 2, result.stderr);
  assert.match(
    result.stderr,
    /is not a valid agentlane\.json:\n {2}\/services\/metro\/ready\/path "status" must match \^\/\n {4}\(schema: #\/\$defs\/httpReady\/properties\/path\/pattern\)/,
  );
  assert.equal(fs.existsSync(path.join(env.AGENTLANE_STATE_DIR, 'registry.sqlite')), false);
});

test('up with no config anywhere above exits 2 and says how to get the schema', () => {
  const dir = tempDir('cli-no-config');
  const result = cli(['up'], { AGENTLANE_OWNER_PID: String(process.pid) }, dir);
  assert.equal(result.code, 2);
  assert.match(result.stderr, new RegExp(`no agentlane\\.json in .* or the folders above it[^]*${RUN} schema`));
});

test('exec without a lane in a folder with no config refuses with exit 3, naming up and the config to write', () => {
  const dir = tempDir('cli-exec');
  const env = { ...registryEnv(), AGENTLANE_OWNER_PID: String(process.pid) };
  const none = 'holds no lane in .*, and there is no agentlane\\.json in .* or the folders above it to bring one up from';
  for (const [options, says] of [
    [
      [],
      `there is no package\\.json .*\nto recover: run ${RUN} up in the folder of a web or Expo app; .* write agentlane\\.json`,
    ],
    [
      ['--no-app'],
      `up works a config out only for a web app or an Expo app on iOS\nto recover: write agentlane\\.json .*; then run ${RUN} up --no-app\n$`,
    ],
  ] as const) {
    const result = cli(['exec', ...options, '--', 'env'], env, dir);
    assert.equal(result.code, 3, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, new RegExp(`${none}: ${says}`));
    assert.doesNotMatch(result.stderr, /\bclaim\b/);
  }
});

test('status works on a Mac with no registry yet and creates nothing', () => {
  const env = { AGENTLANE_STATE_DIR: path.join(tempDir('cli-empty'), 'state') };
  const result = cli(['status'], env);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^no lanes$/m);
  assert.equal(fs.existsSync(env.AGENTLANE_STATE_DIR), false);
  const json = cli(['lanes', '--json'], env);
  assert.equal(json.code, 0, json.stderr);
  assert.deepEqual((JSON.parse(json.stdout) as { lanes: unknown[] }).lanes, []);
});

test('claim prints shell exports, lanes --json lists it without its token, and release frees it', () => {
  const owner = sleeper();
  try {
    const env = { ...registryEnv(), AGENTLANE_OWNER_PID: String(owner.pid) };
    const folder = tempDir('cli-folder');
    const claimed = cli(['claim', '--no-device', '--worktree', folder], env);
    assert.equal(claimed.code, 0, claimed.stderr);
    const exports: Record<string, string | undefined> = Object.fromEntries(
      [...claimed.stdout.matchAll(/^export (\w+)=(.*)$/gm)].map(m => [m[1] ?? '', m[2] ?? '']),
    );
    assert.equal(exports.AGENTLANE_METRO_PORT, String(PORTS));
    assert.equal(exports.AGENTLANE_API_PORT, String(PORTS + 10));
    assert.equal(exports.AGENTLANE_WEB_PORT, String(PORTS + 20));
    assert.equal(exports.AGENTLANE_WORKTREE, fs.realpathSync(folder));
    const token = exports.AGENTLANE_LANE_TOKEN ?? '';
    assert.ok(token.length > 20);

    const listed = cli(['lanes', '--json'], env);
    assert.equal(listed.code, 0, listed.stderr);
    assert.equal(listed.stdout.includes(token), false);
    const report = JSON.parse(listed.stdout) as { lanes: { id: string; ownerState: string; worktree: string }[] };
    assert.deepEqual(
      report.lanes.map(c => [c.id, c.ownerState, c.worktree]),
      [[exports.AGENTLANE_LANE, 'alive', fs.realpathSync(folder)]],
    );

    const status = cli(['status'], env);
    assert.match(status.stdout, new RegExp(`${exports.AGENTLANE_LANE ?? ''}  process ${String(owner.pid)}  \\[alive\\]`));
    assert.match(status.stdout, /last action: claim/);

    const released = cli(['release', '--worktree', folder], env);
    assert.equal(released.code, 0, released.stderr);
    assert.match(released.stderr, /released lane/);
    assert.match(cli(['status'], env).stdout, /^no lanes$/m);
  } finally {
    owner.kill('SIGKILL');
  }
});

test("releasing another live session's lane is refused with exit 3, naming the holder and the recovery command", () => {
  const holder = sleeper();
  const other = sleeper();
  try {
    const env = registryEnv();
    const folder = tempDir('cli-held');
    const claimed = cli(['claim', '--no-device', '--worktree', folder, '--json'], {
      ...env,
      AGENTLANE_OWNER_PID: String(holder.pid),
    });
    assert.equal(claimed.code, 0, claimed.stderr);
    const id = (JSON.parse(claimed.stdout) as { lane: { id: string } }).lane.id;
    const refused = cli(['release', '--lane', id], { ...env, AGENTLANE_OWNER_PID: String(other.pid) });
    assert.equal(refused.code, 3);
    assert.match(
      refused.stderr,
      new RegExp(`held by process ${String(holder.pid)} in ${fs.realpathSync(folder)}, since \\d{4}-`),
    );
    assert.match(refused.stderr, new RegExp(`${RUN} release --lane ${id} --force`));
  } finally {
    holder.kill('SIGKILL');
    other.kill('SIGKILL');
  }
});

test('release takes a bare lane id as --lane does, and refuses two different ids', () => {
  const owner = sleeper();
  try {
    const env = { ...registryEnv(), AGENTLANE_OWNER_PID: String(owner.pid) };
    const laneOne = () => {
      const claimed = cli(['claim', '--no-device', '--worktree', tempDir('cli-bare'), '--json'], env);
      assert.equal(claimed.code, 0, claimed.stderr);
      return (JSON.parse(claimed.stdout) as { lane: { id: string } }).lane.id;
    };
    const first = laneOne();
    const second = laneOne();
    const both = cli(['release', first, '--lane', second], env);
    assert.equal(both.code, 2);
    assert.match(both.stderr, new RegExp(`release ${first} and --lane ${second} name two lanes`));

    const bare = cli(['release', first], env);
    assert.equal(bare.code, 0, bare.stderr);
    assert.match(bare.stderr, new RegExp(`released lane ${first} `));
    const flagged = cli(['release', '--lane', second, second], env);
    assert.equal(flagged.code, 0, flagged.stderr);
    assert.match(flagged.stderr, new RegExp(`released lane ${second} `));
    assert.match(cli(['status'], env).stdout, /^no lanes$/m);
  } finally {
    owner.kill('SIGKILL');
  }
});

test('a lane whose owner process has exited is found gone by the next claim from another session, keeps its ports, and is parked by reap until its window ends', async () => {
  const doomed = sleeper();
  const next = sleeper();
  try {
    const env = registryEnv();
    const folder = tempDir('cli-dead');
    const first = cli(['claim', '--no-device', '--worktree', folder, '--json'], {
      ...env,
      AGENTLANE_OWNER_PID: String(doomed.pid),
    });
    assert.equal(first.code, 0, first.stderr);
    const id = (JSON.parse(first.stdout) as { lane: { id: string } }).lane.id;
    const exited = new Promise(resolve => doomed.once('exit', resolve));
    doomed.kill('SIGKILL');
    await exited;
    const second = cli(['claim', '--no-device', '--worktree', tempDir('cli-next')], {
      ...env,
      AGENTLANE_OWNER_PID: String(next.pid),
    });
    assert.equal(second.code, 0, second.stderr);
    assert.match(second.stdout, new RegExp(`^export AGENTLANE_METRO_PORT=${String(PORTS + 1)}$`, 'm'));
    const reaped = cli(['reap'], env);
    assert.equal(reaped.code, 0, reaped.stderr);
    const status = cli(['status'], env).stdout;
    assert.match(status, new RegExp(`${id}  process ${String(doomed.pid)}  \\[OWNER DEAD\\]`));
    assert.match(status, /owner gone {3}owner dead, found .*; the lane ends .* \(in \d+m\), and nothing can take it back/);
    assert.match(status, /parked {7}since /);
    const json = JSON.parse(cli(['reap', '--json'], env).stdout) as { reaps: unknown[]; found: unknown[] };
    assert.deepEqual([json.found, json.reaps], [[], []]);
  } finally {
    doomed.kill('SIGKILL');
    next.kill('SIGKILL');
  }
});

test(
  'the sweep a command starts as it begins leaves a template that is due to a later one, since the command may start a lane',
  { skip: process.platform !== 'darwin' && 'templates are made of iOS simulators' },
  async () => {
    const root = tempDir('cli-template');
    const calls = path.join(root, 'calls');
    const runtimes = JSON.stringify({ runtimes: CATALOG.map(r => ({ ...r, buildversion: '23F77' })) });
    const udid = randomUUID().toUpperCase();
    fs.writeFileSync(path.join(root, 'runtimes'), runtimes);
    fs.writeFileSync(path.join(root, 'devices'), '{"devices":{}}');
    fs.writeFileSync(path.join(root, 'plutil'), '#!/bin/sh\necho 1051.1\n', { mode: 0o755 });
    fs.writeFileSync(
      path.join(root, 'xcrun'),
      `#!/bin/sh
echo "$2 $3" >> '${calls}'
case "$2 $3 $4" in
  'list -j runtimes') cat '${root}/runtimes' ;;
  'list -j devices') cat '${root}/devices' ;;
  'create agentlane-pool-'*)
    echo '{"devices":{"com.apple.CoreSimulator.SimRuntime.iOS-26-5":[{"udid":"${udid}","name":"'"$3"'","state":"Shutdown"}]}}' > '${root}/devices'
    echo ${udid}
    ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o755 },
    );
    const env = { ...registryEnv(), PATH: `${root}:${process.env.PATH ?? ''}`, AGENTLANE_OWNER_PID: String(process.pid) };
    const claimed = cli(['claim', '--services', 'none', '--worktree', root], env);
    assert.equal(claimed.code, 0, claimed.stderr);
    const db = new DatabaseSync(databasePath(env.AGENTLANE_STATE_DIR));
    db.exec('UPDATE claims SET last_used_at = last_used_at - 86400000');
    db.close();
    fs.rmSync(path.join(env.AGENTLANE_STATE_DIR, 'lanes'), { recursive: true, force: true });
    const made = () => fs.readFileSync(calls, 'utf8').includes('create agentlane-template-');

    assert.equal(cli(['status'], env).code, 0);
    const mark = path.join(env.AGENTLANE_STATE_DIR, 'sweep.json');
    assert.equal(fs.existsSync(mark), true, 'the command started no sweep');
    await until(() => (JSON.parse(fs.readFileSync(mark, 'utf8')) as { finishedAt: number | null }).finishedAt !== null, 60_000);
    assert.equal(made(), false);
    assert.equal(cli(['sweep'], env).code, 0);
    assert.equal(made(), true, 'no template was due');
  },
);

test('lanes without --json points people at status', () => {
  const result = cli(['lanes'], registryEnv());
  assert.equal(result.code, 2);
  assert.match(result.stderr, new RegExp(`'${RUN} status' for people`));
});
