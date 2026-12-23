import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { systemClock } from '../../src/clock.ts';
import { systemProcesses } from '../../src/processes.ts';
import { RETURN_WINDOW_MS } from '../../src/registry/owner-checks.ts';
import { databasePath } from '../../src/registry/paths.ts';
import { tcpProbe } from '../../src/registry/ports.ts';
import { readRegistryStatus } from '../../src/registry/registry.ts';
import type { LaneStatus } from '../../src/registry/types.ts';
import { realServiceSystem } from '../../src/services/system.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import type { EnvDeps } from '../../src/up/deps.ts';
import { laneDir, lastCallFile } from '../../src/up/lane-files.ts';
import { runSweep } from '../../src/up/sweep.ts';
import { up } from '../../src/up/up.ts';
import type { ExecRunPlan } from '../support/exec-runner.ts';
import { FakeDevices, tempDir, untilGate } from '../support/fakes.ts';
import { LinkedSim } from '../support/linked-sim.ts';
import { signalGroupOf } from '../support/signals.ts';
import { clockAt, CONFIG, OPTIONS, sleeper, until, WEB, world, type World } from '../support/up-world.ts';

const CLI = path.resolve(import.meta.dirname, '..', '..', 'src', 'cli.ts');
const RUNNER = path.join(import.meta.dirname, '..', 'support', 'exec-runner.ts');
const LIMIT = { timeout: 60_000 };

function lanes(w: { state: string }): LaneStatus[] {
  return readRegistryStatus({ dir: w.state, processes: systemProcesses }).lanes;
}

function only(w: { state: string }): LaneStatus {
  const all = lanes(w);
  assert.equal(all.length, 1, JSON.stringify(all.map(l => l.id)));
  const [lane] = all;
  assert.ok(lane);
  return lane;
}

async function exec(w: World, args: string[], deps: EnvDeps = w.deps()): Promise<{ code: number; stdout: string }> {
  const out: string[] = [];
  const code = await runUpCommand('exec', args, deps, text => out.push(text));
  return { code, stdout: out.join('') };
}

function upSteps(w: World): string[] {
  return w.lines.flatMap(l => /^agentlane up: ([a-z ]+): .*\(\d+\.\d s(, [^)]*)?\)$/.exec(l)?.[1] ?? []);
}

function withData(trace: string): Record<string, unknown> {
  return {
    ...CONFIG,
    resources: {
      appdb: {
        create: `echo "create $AGENTLANE_LANE" >> '${trace}' && echo "DATABASE_URL=file:db-$AGENTLANE_LANE" >> "$AGENTLANE_EXPORTS"`,
        exports: ['DATABASE_URL'],
        teardown: 'true',
      },
    },
  };
}

test(
  "exec with no lane brings it up as up does, then runs the command: up's steps and doctor go to stderr, stdout gets none of it, exec exits with the command's code, and the lane stays",
  LIMIT,
  async t => {
    const w = world(t);
    const ran = await exec(w, ['--', 'sh', '-c', 'printf "%s %s" "$AGENTLANE_LANE" "$AGENTLANE_DEVICE" > exec.out; exit 7']);
    assert.equal(ran.code, 7, w.lines.join('\n'));
    assert.equal(ran.stdout, '', 'exec printed something of its own on stdout');
    const lane = only(w);
    assert.equal(w.read('exec.out'), `${lane.id} ${lane.device?.id ?? 'no device'}`);
    assert.deepEqual(upSteps(w).slice(0, 2), ['preflight', 'claim']);
    assert.ok(upSteps(w).includes('launch'), upSteps(w).join(', '));
    assert.match(w.lines.join('\n'), /^ok {4}device: agentlane-pool .* is Booted$/m);
    assert.match(w.lines.join('\n'), /^agentlane up: ready in /m);

    const doctor: string[] = [];
    assert.equal(await runUpCommand('doctor', [], w.deps(), text => doctor.push(text)), 0, doctor.join(''));
    w.lines.length = 0;
    const again = await exec(w, ['--', 'sh', '-c', 'printf "%s" "$AGENTLANE_LANE" > again.out']);
    assert.equal(again.code, 0, w.lines.join('\n'));
    assert.equal(w.read('again.out'), lane.id);
    assert.deepEqual(upSteps(w), [], 'a second exec brought the lane up again');
    assert.equal(only(w).id, lane.id);
  },
);

test(
  'exec with no lane whose up ends not ready runs nothing, prints doctor, and exits 1 as up does; the lane stays for the next up',
  LIMIT,
  async t => {
    const w = world(t);
    w.write({
      ...CONFIG,
      app: { ...CONFIG.app, launch: 'hook' },
      hooks: { ...CONFIG.hooks, launch: 'true' },
    });
    const ran = await exec(w, ['--', 'touch', 'ran']);
    assert.equal(ran.code, 1, w.lines.join('\n'));
    assert.equal(ran.stdout, '');
    assert.equal(fs.existsSync(path.join(w.project, 'ran')), false, 'the command ran in a lane that is not ready');
    assert.match(w.lines.join('\n'), /^FAIL {2}app running: com\.example\.fake is not running$/m);
    assert.match(w.lines.join('\n'), /^agentlane up: NOT ready in /m);
    only(w);
  },
);

test(
  'exec with no lane whose up fails runs nothing and says what up says: the lane stays, fix this and run up again',
  LIMIT,
  async t => {
    const w = world(t);
    w.write({ ...CONFIG, hooks: { ...CONFIG.hooks, setup: 'echo "no network" >&2; exit 4' } });
    const ran = await exec(w, ['--', 'touch', 'ran']);
    assert.equal(ran.code, 1, w.lines.join('\n'));
    assert.equal(fs.existsSync(path.join(w.project, 'ran')), false);
    assert.match(
      w.lines.join('\n'),
      /setup[\s\S]*exited 4[\s\S]*the lane stays: fix this and run node_modules\/\.bin\/agentlane up again/,
    );
  },
);

test(
  "exec --no-app with no lane brings up the project's data alone, claiming no device and building nothing, and the command gets the resource's value",
  LIMIT,
  async t => {
    const w = world(t);
    const trace = path.join(w.root, 'resources.trace');
    w.write(withData(trace));
    const ran = await exec(w, ['--no-app', '--', 'sh', '-c', 'printf "%s" "$DATABASE_URL" > url.out']);
    assert.equal(ran.code, 0, w.lines.join('\n'));
    const lane = only(w);
    assert.equal(w.read('url.out'), `file:db-${lane.id}`);
    assert.deepEqual(
      { device: lane.device, browser: lane.browser, ports: lane.ports },
      { device: null, browser: null, ports: [] },
    );
    assert.deepEqual(w.sim.calls, [], 'exec --no-app touched the simulator');
    assert.equal(fs.existsSync(path.join(w.project, 'build')), false, 'exec --no-app ran the build hook');
    assert.deepEqual(
      upSteps(w).filter(
        step => ['claim', 'boot', 'build', 'launch', 'resources', 'browser'].includes(step) || step.startsWith('service '),
      ),
      ['claim', 'resources'],
    );
  },
);

test(
  'exec --no-app in a folder whose lane has the app runs the command in that lane, resources included, where up --no-app refuses and names exec',
  LIMIT,
  async t => {
    const w = world(t);
    const trace = path.join(w.root, 'resources.trace');
    w.write(withData(trace));
    const first = await up(w.deps(), OPTIONS);
    assert.equal(first.doctor.ok, true, w.lines.join('\n'));
    w.lines.length = 0;
    const ran = await exec(w, ['--no-app', '--', 'sh', '-c', 'printf "%s %s" "$DATABASE_URL" "$AGENTLANE_DEVICE" > out']);
    assert.equal(ran.code, 0, w.lines.join('\n'));
    assert.equal(w.read('out'), `file:db-${first.lane.id} ${first.lane.device?.id ?? 'no device'}`);
    assert.deepEqual(upSteps(w), []);
    assert.equal(only(w).id, first.lane.id);
    assert.equal(fs.readFileSync(trace, 'utf8').trim(), `create ${first.lane.id}`);

    assert.equal(await runUpCommand('up', ['--no-app'], w.deps(), () => undefined), 2);
    assert.match(
      w.lines.join('\n'),
      /up --no-app brings up a lane with the project's data alone\nto fix: run the command under node_modules\/\.bin\/agentlane exec in this lane/,
    );
  },
);

function withWeb(w: World, base: Record<string, unknown> = CONFIG): Record<string, unknown> {
  fs.writeFileSync(
    path.join(w.project, 'site.mjs'),
    `import { createServer } from 'node:http';
createServer((req, res) => res.end(req.url === '/health' ? 'ok' : 'page ' + req.url)).listen(Number(process.env.AGENTLANE_SITE_PORT), '127.0.0.1');
`,
  );
  const login = JSON.stringify({
    cookies: [
      { name: 'sid', value: 'x', domain: 'localhost', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' },
    ],
    origins: [],
  });
  return {
    ...base,
    web: { service: 'site' },
    services: {
      ...CONFIG.services,
      site: { type: 'web', start: 'exec node site.mjs', ready: { kind: 'http', path: '/health' }, timeoutSeconds: 10 },
    },
    hooks: {
      ...(base.hooks as Record<string, string>),
      signin: `if [ "$AGENTLANE_PLATFORM" = web ]; then printf '%s' '${login}' > "$AGENTLANE_STORAGE_STATE"; else ${CONFIG.hooks.signin}; fi`,
    },
  };
}

const PRINT_PLATFORM = [
  'sh',
  '-c',
  'printf "%s %s %s" "$AGENTLANE_PLATFORM" "$AGENTLANE_WEB_URL" "$DATABASE_URL" > platform.out',
];

test(
  'exec --platform picks the platform as up --platform does; on a lane already up for it, the command runs at once',
  LIMIT,
  async t => {
    const w = world(t);
    w.write(withWeb(w));
    const ran = await exec(w, ['--platform', 'web', '--', ...PRINT_PLATFORM]);
    assert.equal(ran.code, 0, w.lines.join('\n'));
    assert.equal(w.read('platform.out'), `web http://localhost:${String(WEB)}/ `);
    const lane = only(w);
    assert.equal(lane.device, null);
    assert.ok(lane.browser, 'the web lane has no browser');
    assert.deepEqual(w.sim.calls, [], 'exec --platform web touched the simulator');

    w.lines.length = 0;
    fs.rmSync(path.join(w.project, 'platform.out'));
    assert.equal((await exec(w, ['--platform', 'web', '--', ...PRINT_PLATFORM])).code, 0, w.lines.join('\n'));
    assert.equal(w.read('platform.out'), `web http://localhost:${String(WEB)}/ `);
    assert.deepEqual(upSteps(w), [], 'exec --platform web brought up a lane already up for web');
  },
);

test(
  "exec --platform web on a data-only lane brings web up in it, as up --platform web does there, and the command gets web's variables and the lane's data",
  LIMIT,
  async t => {
    const w = world(t);
    const trace = path.join(w.root, 'resources.trace');
    w.write(withWeb(w, withData(trace)));
    assert.equal((await exec(w, ['--no-app', '--', 'true'])).code, 0, w.lines.join('\n'));
    const data = only(w);
    assert.equal(data.browser, null);

    w.lines.length = 0;
    const ran = await exec(w, ['--platform', 'web', '--', ...PRINT_PLATFORM]);
    assert.equal(ran.code, 0, w.lines.join('\n'));
    assert.equal(ran.stdout, '');
    assert.equal(w.read('platform.out'), `web http://localhost:${String(WEB)}/ file:db-${data.id}`);
    assert.ok(upSteps(w).includes('browser'), upSteps(w).join(', '));
    const lane = only(w);
    assert.equal(lane.id, data.id);
    assert.ok(lane.browser, 'exec --platform web left the lane with no browser');
    assert.equal(lane.device, null);
    assert.equal(fs.readFileSync(trace, 'utf8').trim(), `create ${data.id}`, 'the lane got a second database');
  },
);

test(
  'after an exec adding a platform to a lane is killed, exec --platform for that platform finishes the up before its command runs',
  LIMIT,
  async t => {
    const w = world(t);
    const trace = path.join(w.root, 'resources.trace');
    w.write(withWeb(w, withData(trace)));
    assert.equal((await exec(w, ['--no-app', '--', 'true'])).code, 0, w.lines.join('\n'));
    const data = only(w);

    const turns = path.join(w.state, 'exec-up');
    const [outcome] = fs.readdirSync(turns).filter(name => name.endsWith('.json'));
    assert.ok(outcome, fs.readdirSync(turns).join(', '));
    const killed = { pid: spawnSync('true').pid, start: 'gone' };
    fs.writeFileSync(path.join(turns, outcome), JSON.stringify({ by: killed, fresh: false, platform: 'web', end: null }));
    fs.writeFileSync(path.join(turns, outcome.replace(/\.json$/, '.lock')), JSON.stringify(killed));
    const record = path.join(laneDir(w.state, data.id), 'up.json');
    const claimed = JSON.parse(fs.readFileSync(record, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(record, JSON.stringify({ ...claimed, platform: 'web', platforms: ['web'] }));

    w.lines.length = 0;
    const ran = await exec(w, ['--platform', 'web', '--', ...PRINT_PLATFORM]);
    assert.equal(ran.code, 0, w.lines.join('\n'));
    assert.doesNotMatch(w.lines.join('\n'), /this call waited on the up|ended before its up did/);
    assert.ok(upSteps(w).includes('browser'), upSteps(w).join(', '));
    assert.equal(w.read('platform.out'), `web http://localhost:${String(WEB)}/ file:db-${data.id}`);
    const lane = only(w);
    assert.equal(lane.id, data.id);
    assert.ok(lane.browser, 'the killed up left the lane with no browser, and exec did not add one');
  },
);

test(
  'exec --platform on a lane that up --platform would refuse refuses with the same message and code, the command unrun',
  LIMIT,
  async t => {
    const w = world(t);
    w.write({ ...CONFIG, app: { ...CONFIG.app, android: { output: 'build/app.apk' } } });
    assert.equal((await up(w.deps(), OPTIONS)).doctor.ok, true, w.lines.join('\n'));
    const refusal = (lines: string[]) => lines.filter(l => l.includes('up is running for android'));

    w.lines.length = 0;
    const byUp = await runUpCommand('up', ['--platform', 'android'], w.deps(), () => undefined);
    const upSaid = refusal(w.lines);
    w.lines.length = 0;
    const byExec = await exec(w, ['--platform', 'android', '--', 'touch', 'ran']);
    const execSaid = refusal(w.lines);

    assert.equal(byUp, 2);
    assert.equal(byExec.code, byUp);
    assert.equal(upSaid.length, 1, upSaid.join('\n'));
    assert.deepEqual(execSaid, upSaid);
    assert.match(execSaid[0] ?? '', /to fix: .*agentlane up --platform ios/);
    assert.equal(fs.existsSync(path.join(w.project, 'ran')), false);

    w.lines.length = 0;
    assert.equal((await exec(w, ['--platform', 'ios', '--', 'sh', '-c', 'printf "%s" "$AGENTLANE_DEVICE" > ios.out'])).code, 0);
    assert.equal(w.read('ios.out'), only(w).device?.id);
    assert.deepEqual(upSteps(w), [], 'exec --platform ios brought up a lane already up for ios');
  },
);

test('two exec calls at once with no lane bring up one lane, once, and both commands run in it', LIMIT, async t => {
  const w = world(t);
  const both = await Promise.all(
    [1, 2].map(n => exec(w, ['--', 'sh', '-c', `printf "%s" "$AGENTLANE_LANE" > lane-${String(n)}.out`])),
  );
  assert.deepEqual(
    both.map(r => r.code),
    [0, 0],
    w.lines.join('\n'),
  );
  const lane = only(w);
  assert.deepEqual([w.read('lane-1.out'), w.read('lane-2.out')], [lane.id, lane.id]);
  assert.equal(upSteps(w).filter(s => s === 'claim').length, 1, upSteps(w).join(', '));
  assert.equal(w.read('trace.log').match(/^setup /gm)?.length, 1, w.read('trace.log'));
});

test('exec in a lane another exec is still bringing up waits for that up to end before its command runs', LIMIT, async t => {
  const w = world(t);
  const gate = path.join(w.root, 'gate');
  w.write({ ...CONFIG, hooks: { ...CONFIG.hooks, setup: `${untilGate(gate)}; ${CONFIG.hooks.setup}` } });
  const first = exec(w, ['--', 'sh', '-c', 'printf "%s" "$AGENTLANE_LANE" > first.out']);
  await until(() => lanes(w).length === 1, 20_000);
  let secondDone = false;
  const second = exec(w, ['--', 'sh', '-c', 'printf "%s" "$AGENTLANE_LANE" > second.out']).finally(() => {
    secondDone = true;
  });
  await new Promise(resolve => setTimeout(resolve, 1000));
  assert.equal(secondDone, false, 'the second exec ended while the first was still bringing the lane up');
  assert.equal(fs.existsSync(path.join(w.project, 'second.out')), false, 'the second command ran in a lane still coming up');
  fs.writeFileSync(gate, '');
  const codes = [(await first).code, (await second).code];
  assert.deepEqual(codes, [0, 0], w.lines.join('\n'));
  const lane = only(w);
  assert.deepEqual([w.read('first.out'), w.read('second.out')], [lane.id, lane.id]);
  assert.equal(upSteps(w).filter(s => s === 'claim').length, 1, upSteps(w).join(', '));
});

const WAITED_ON =
  /^agentlane exec: this call waited on the up that pid \d+ ran for this folder's lane, which ended with exit 1, so the command did not run:$/m;

test(
  'exec in a lane another exec is bringing up from nothing ends as that up ends when it fails: the command does not run, and exec says why',
  LIMIT,
  async t => {
    const w = world(t);
    const gate = path.join(w.root, 'gate');
    w.write({ ...CONFIG, hooks: { ...CONFIG.hooks, setup: `${untilGate(gate)}; echo "no network" >&2; exit 4` } });
    const first = exec(w, ['--', 'touch', 'first-ran']);
    await until(() => lanes(w).length === 1, 20_000);
    const second = exec(w, ['--', 'touch', 'second-ran']);
    await new Promise(resolve => setTimeout(resolve, 500));
    fs.writeFileSync(gate, '');
    const codes = [(await first).code, (await second).code];
    assert.deepEqual(codes, [1, 1], w.lines.join('\n'));
    assert.equal(fs.existsSync(path.join(w.project, 'first-ran')), false);
    assert.equal(
      fs.existsSync(path.join(w.project, 'second-ran')),
      false,
      'the second command ran after the up it waited on failed',
    );
    const said = w.lines.join('\n');
    assert.match(said, WAITED_ON);
    assert.equal(said.match(/setup.*exited 4/g)?.length, 2, said);
    assert.equal(said.match(/the lane stays: fix this and run node_modules\/\.bin\/agentlane up again/g)?.length, 2, said);
  },
);

test(
  "two exec calls at once with no lane whose up ends not ready: neither command runs, both print doctor's table, both exit 1",
  LIMIT,
  async t => {
    const w = world(t);
    w.write({ ...CONFIG, app: { ...CONFIG.app, launch: 'hook' }, hooks: { ...CONFIG.hooks, launch: 'true' } });
    const both = await Promise.all([exec(w, ['--', 'touch', 'a-ran']), exec(w, ['--', 'touch', 'b-ran'])]);
    assert.deepEqual(
      both.map(r => r.code),
      [1, 1],
      w.lines.join('\n'),
    );
    assert.deepEqual(
      both.map(r => r.stdout),
      ['', ''],
    );
    assert.equal(fs.existsSync(path.join(w.project, 'a-ran')), false);
    assert.equal(fs.existsSync(path.join(w.project, 'b-ran')), false);
    const said = w.lines.join('\n');
    assert.match(said, WAITED_ON);
    assert.equal(said.match(/^FAIL {2}app running: com\.example\.fake is not running$/gm)?.length, 2, said);
    assert.equal(said.match(/^agentlane up: NOT ready in /gm)?.length, 2, said);
    assert.equal(upSteps(w).filter(s => s === 'claim').length, 1, upSteps(w).join(', '));
  },
);

test(
  'agentlane exec run by the hooks and resources of the up an exec runs goes straight into the lane instead of waiting on that up',
  LIMIT,
  async t => {
    const w = world(t);
    const inner = (out: string) =>
      `'${process.execPath}' '${CLI}' exec -- sh -c 'printf "%s" "$AGENTLANE_LANE" > ${out}' 2>> inner.err`;
    w.write({
      ...CONFIG,
      hooks: { ...CONFIG.hooks, setup: `${inner('setup.out')} && ${CONFIG.hooks.setup}` },
      resources: {
        appdb: {
          create: `${inner('resource.out')} && echo "DATABASE_URL=file:db-$AGENTLANE_LANE" >> "$AGENTLANE_EXPORTS"`,
          exports: ['DATABASE_URL'],
          teardown: 'true',
        },
      },
    });
    const started = Date.now();
    const ran = await exec(w, ['--', 'sh', '-c', 'printf "%s" "$DATABASE_URL" > outer.out']);
    assert.equal(
      ran.code,
      0,
      `${w.lines.join('\n')}\n${fs.existsSync(path.join(w.project, 'inner.err')) ? w.read('inner.err') : ''}`,
    );
    const lane = only(w);
    assert.deepEqual(
      [w.read('setup.out'), w.read('resource.out'), w.read('outer.out')],
      [lane.id, lane.id, `file:db-${lane.id}`],
    );
    assert.doesNotMatch(w.read('inner.err'), /waiting for it/);
    assert.ok(Date.now() - started < 30_000, `took ${String(Date.now() - started)} ms`);

    w.lines.length = 0;
    const turn = fs.readdirSync(path.join(w.state, 'exec-up')).filter(name => name.endsWith('.lock'));
    assert.deepEqual(turn, [], 'the bring-up left its turn taken');
  },
);

test(
  'exec refuses options of its own it does not know, and an unknown platform, before claiming anything; --help after the command reaches the command',
  LIMIT,
  async t => {
    const w = world(t);
    for (const args of [
      ['--bogus', '--', 'true'],
      ['--platform', 'tv', '--', 'true'],
      ['--no-app', '--platform', 'ios', '--', 'true'],
      ['--platform'],
    ]) {
      w.lines.length = 0;
      assert.equal((await exec(w, args)).code, 2, `${args.join(' ')}\n${w.lines.join('\n')}`);
    }
    assert.deepEqual(lanes(w), []);
    assert.equal((await exec(w, ['--no-app'])).code, 2);
    assert.match(w.lines.join('\n'), /exec needs a command/);
    assert.deepEqual(lanes(w), []);

    const passed = await exec(w, ['--', 'sh', '-c', 'printf "%s" "$1" > args.out', 'sh', '--help']);
    assert.equal(passed.code, 0, w.lines.join('\n'));
    assert.equal(w.read('args.out'), '--help');
  },
);

function dataProject(): { project: string; state: string; trace: string } {
  const root = fs.realpathSync(tempDir('exec-up'));
  const project = path.join(root, 'repo');
  const state = path.join(root, 'state');
  fs.mkdirSync(project);
  fs.mkdirSync(state);
  assert.equal(spawnSync('git', ['init', '-q', project]).status, 0);
  const trace = path.join(root, 'resources.trace');
  fs.writeFileSync(
    path.join(project, 'agentlane.json'),
    JSON.stringify({
      web: {},
      services: { site: { type: 'web', start: 'exit 1', ready: { kind: 'http', path: '/' } } },
      resources: {
        appdb: {
          create: `sleep 1 && echo "create $AGENTLANE_LANE" >> '${trace}' && echo "DATABASE_URL=file:db-$AGENTLANE_LANE" >> "$AGENTLANE_EXPORTS"`,
          exports: ['DATABASE_URL'],
          teardown: 'true',
        },
      },
    }),
  );
  return { project, state, trace };
}

function cliEnv(state: string): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH, HOME: process.env.HOME, AGENTLANE_STATE_DIR: state, AGENTLANE_OWNER_PID: String(process.pid) };
}

function cliRun(cwd: string, state: string, args: string[]) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd, env: cliEnv(state), encoding: 'utf8' });
}

interface CliRun {
  /** What it has written on stderr so far. */
  stderr: () => string;
  ended: Promise<{ code: number | null; stdout: string; stderr: string }>;
}

function startCliExec(cwd: string, state: string, args: string[]): CliRun {
  const child = spawn(process.execPath, [CLI, 'exec', ...args], { cwd, env: cliEnv(state), stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  return {
    stderr: () => stderr,
    ended: new Promise(resolve => {
      child.once('close', code => {
        resolve({ code, stdout, stderr });
      });
    }),
  };
}

function cliExec(cwd: string, state: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return startCliExec(cwd, state, args).ended;
}

test(
  "two agentlane exec processes at once with no lane bring up one lane, once; each prints only its command's output on stdout",
  LIMIT,
  async () => {
    const { project, state, trace } = dataProject();
    const command = [
      '--no-app',
      '--',
      process.execPath,
      '-e',
      'console.log(process.env.AGENTLANE_LANE + " " + process.env.DATABASE_URL)',
    ];
    const both = await Promise.all([cliExec(project, state, command), cliExec(project, state, command)]);
    for (const r of both) assert.equal(r.code, 0, r.stderr);
    const lane = only({ state });
    for (const r of both) assert.equal(r.stdout, `${lane.id} file:db-${lane.id}\n`, r.stderr);
    assert.equal(fs.readFileSync(trace, 'utf8'), `create ${lane.id}\n`);
    const [first, second] = both.map(r => r.stderr);
    assert.ok(
      [first, second].filter(text => text?.includes('agentlane up: claim: claimed lane')).length === 1,
      `${first ?? ''}\n---\n${second ?? ''}`,
    );
    assert.ok(
      [first, second].some(text => text?.includes("is bringing up this folder's lane; waiting for it")),
      `${first ?? ''}\n---\n${second ?? ''}`,
    );
    for (const command of ['doctor', 'release']) {
      const after = cliRun(project, state, [command]);
      assert.equal(after.status, 0, `${command}: ${after.stdout}${after.stderr}`);
    }
  },
);

/** A project whose data needs a shared service, whose ready check notes the lane and value an `agentlane exec` gives its command. */
function checkedProject(): { project: string; state: string; started: string; seen: () => string[]; torn: () => string[] } {
  const root = fs.realpathSync(tempDir('exec-up'));
  const project = path.join(root, 'repo');
  const state = path.join(root, 'state');
  fs.mkdirSync(project);
  fs.mkdirSync(state);
  assert.equal(spawnSync('git', ['init', '-q', project]).status, 0);
  const running = path.join(root, 'db-running');
  const started = path.join(root, 'start.env');
  const noted = path.join(root, 'ready.out');
  const torn = path.join(root, 'torn.out');
  const hooked = path.join(root, 'hooked.out');
  const ends = (out: string) =>
    `'${process.execPath}' '${CLI}' exec --no-app -- sh -c 'printf "%s %s" "$AGENTLANE_LANE" "$DATABASE_URL" > "${out}"'`;
  const nested = `'${process.execPath}' '${CLI}' exec --no-app -- sh -c 'printf "%s %s\\n" "$AGENTLANE_LANE" "$DATABASE_URL" >> "${noted}"'`;
  fs.writeFileSync(
    path.join(project, 'agentlane.json'),
    JSON.stringify({
      web: {},
      services: { site: { type: 'web', start: 'exit 1', ready: { kind: 'http', path: '/' } } },
      hooks: { teardown: ends(hooked) },
      shared: {
        db: {
          start: `env > '${started}'; touch '${running}'`,
          stop: `rm -f '${running}'`,
          ready: `test -f '${running}' && ${nested}`,
          timeoutSeconds: 8,
        },
      },
      resources: {
        appdb: {
          create: 'echo "DATABASE_URL=file:db" >> "$AGENTLANE_EXPORTS"',
          exports: ['DATABASE_URL'],
          teardown: ends(torn),
          needs: ['db'],
        },
      },
    }),
  );
  const seen = () => {
    const lines = fs.existsSync(noted) ? fs.readFileSync(noted, 'utf8').trim().split('\n') : [];
    fs.rmSync(noted, { force: true });
    return lines;
  };
  return { project, state, started, seen, torn: () => [torn, hooked].map(file => fs.readFileSync(file, 'utf8')) };
}

test(
  "a shared service's ready check that runs agentlane exec goes straight into the lane an exec brings up from nothing, at the start and in doctor; in its release it and the teardown get that lane's variables, and no lane is left",
  LIMIT,
  async () => {
    const { project, state, started, seen, torn } = checkedProject();
    const ran = await cliExec(project, state, ['--no-app', '--', 'sh', '-c', 'printf %s "$AGENTLANE_LANE" > lane.out']);
    assert.equal(ran.code, 0, ran.stderr);
    const lane = only({ state });
    assert.equal(fs.readFileSync(path.join(project, 'lane.out'), 'utf8'), lane.id);
    const lines = seen();
    assert.ok(lines.length >= 2, `the ready check ran at the start and in doctor: ${lines.join(', ')}`);
    assert.deepEqual(new Set(lines.map(line => line.split(' ')[0])), new Set([lane.id]));
    assert.doesNotMatch(
      fs.readFileSync(started, 'utf8'),
      /^AGENTLANE_(BRINGING_UP|OWNER_PROCESS)=/m,
      'the shared server keeps the mark',
    );
    const release = cliRun(project, state, ['release']);
    assert.equal(release.status, 0, `${release.stdout}${release.stderr}`);
    assert.deepEqual(
      lanes({ state }).map(l => l.id),
      [],
      `the release of ${lane.id} left a lane`,
    );
    assert.deepEqual(new Set(seen()), new Set([`${lane.id} file:db`]));
    assert.deepEqual(torn(), [`${lane.id} file:db`, `${lane.id} file:db`]);
  },
);

test(
  "a shared service's ready check that runs agentlane exec lets its parked lane wake, and leaves no lane once the sweep ends the lane of an owner that is gone",
  LIMIT,
  async t => {
    const { project, state, seen, torn } = checkedProject();
    const owner = sleeper();
    t.after(() => owner.kill('SIGKILL'));
    const env = { ...cliEnv(state), AGENTLANE_OWNER_PID: String(owner.pid) };
    const run = (args: string[]) => spawnSync(process.execPath, [CLI, ...args], { cwd: project, env, encoding: 'utf8' });
    const sweep = (clock = systemClock) =>
      runSweep({
        dir: state,
        env: { PATH: process.env.PATH, HOME: process.env.HOME, AGENTLANE_STATE_DIR: state },
        processes: systemProcesses,
        system: realServiceSystem,
        clock,
        devices: {},
        ports: tcpProbe,
      });
    const brought = run(['up', '--no-app']);
    assert.equal(brought.status, 0, brought.stderr);
    const lane = only({ state });

    const idle = await sweep(clockAt(Date.now() + 31 * 60_000));
    assert.deepEqual(
      idle.outcomes.map(o => [o.kind, o.lane]),
      [['parked', lane.id]],
      JSON.stringify(idle),
    );
    seen();
    const woken = run(['exec', '--no-app', '--', 'true']);
    assert.equal(woken.status, 0, woken.stderr);
    assert.equal(only({ state }).park, null);
    assert.deepEqual(new Set(seen()), new Set([`${lane.id} file:db`]));

    const gone = new Promise(resolve => owner.once('exit', resolve));
    owner.kill('SIGKILL');
    await gone;
    const found = Date.now() + 62 * 60_000;
    assert.deepEqual(
      (await sweep(clockAt(found))).found.map(f => f.lane),
      [lane.id],
    );
    const ended = await sweep(clockAt(found + RETURN_WINDOW_MS));
    assert.deepEqual(
      ended.reaps.map(r => [r.kind, r.lane]),
      [['ended', lane.id]],
      JSON.stringify(ended),
    );
    assert.deepEqual(ended.problems, []);
    assert.deepEqual(
      lanes({ state }).map(l => l.id),
      [],
      `the end of ${lane.id} left a lane`,
    );
    assert.deepEqual(new Set(seen()), new Set([`${lane.id} file:db`]));
    assert.deepEqual(torn(), [`${lane.id} file:db`, `${lane.id} file:db`]);
  },
);

test(
  'two agentlane exec processes at once with no lane whose up ends not ready: neither command runs, both exit 1, and the one that waited prints the doctor table it waited on',
  LIMIT,
  async () => {
    const root = fs.realpathSync(tempDir('exec-up'));
    const project = path.join(root, 'repo');
    const state = path.join(root, 'state');
    fs.mkdirSync(project);
    fs.mkdirSync(state);
    assert.equal(spawnSync('git', ['init', '-q', project]).status, 0);
    const flag = path.join(root, 'db-up');
    fs.writeFileSync(
      path.join(project, 'agentlane.json'),
      JSON.stringify({
        web: {},
        services: { site: { type: 'web', start: 'exit 1', ready: { kind: 'http', path: '/' } } },
        shared: { db: { start: `touch '${flag}'`, stop: `rm -f '${flag}'`, ready: `test -f '${flag}'`, timeoutSeconds: 5 } },
        resources: {
          appdb: {
            create: `sleep 1 && rm -f '${flag}' && echo "DATABASE_URL=file:db-$AGENTLANE_LANE" >> "$AGENTLANE_EXPORTS"`,
            exports: ['DATABASE_URL'],
            teardown: 'true',
            needs: ['db'],
          },
        },
      }),
    );
    const command = ['--no-app', '--', 'touch', 'ran'];
    const both = await Promise.all([cliExec(project, state, command), cliExec(project, state, command)]);
    const stderr = both.map(r => r.stderr).join('\n---\n');
    assert.deepEqual(
      both.map(r => r.code),
      [1, 1],
      stderr,
    );
    assert.deepEqual(
      both.map(r => r.stdout),
      ['', ''],
    );
    assert.equal(fs.existsSync(path.join(project, 'ran')), false, 'a command ran in a lane that is not ready');
    only({ state });
    for (const r of both) assert.match(r.stderr, /^FAIL {2}shared db: /m, stderr);
    for (const r of both) assert.match(r.stderr, /^agentlane up: NOT ready in /m, stderr);
    assert.equal(both.filter(r => r.stderr.includes('agentlane up: claim: claimed lane')).length, 1, stderr);
    assert.equal(both.filter(r => WAITED_ON.test(r.stderr)).length, 1, stderr);
    const release = cliRun(project, state, ['release']);
    assert.equal(release.status, 0, `${release.stdout}${release.stderr}`);
  },
);

function gatedDataProject(): { project: string; state: string; gate: string } {
  const root = fs.realpathSync(tempDir('exec-up'));
  const project = path.join(root, 'repo');
  const state = path.join(root, 'state');
  fs.mkdirSync(project);
  fs.mkdirSync(state);
  assert.equal(spawnSync('git', ['init', '-q', project]).status, 0);
  const gate = path.join(root, 'gate');
  fs.writeFileSync(
    path.join(project, 'agentlane.json'),
    JSON.stringify({
      web: {},
      services: { site: { type: 'web', start: 'exit 1', ready: { kind: 'http', path: '/' } } },
      resources: {
        appdb: {
          create: `${untilGate(gate)}; echo "DATABASE_URL=file:db-$AGENTLANE_LANE" >> "$AGENTLANE_EXPORTS"`,
          exports: ['DATABASE_URL'],
          teardown: 'true',
        },
      },
    }),
  );
  return { project, state, gate };
}

const PRINT_DATA = ['--no-app', '--', 'sh', '-c', 'printf "%s" "$DATABASE_URL" > data.out'];

async function startExec(project: string, state: string, command: string[]) {
  const first = spawn(process.execPath, [CLI, 'exec', ...command], { cwd: project, env: cliEnv(state), stdio: 'ignore' });
  const ended = new Promise(resolve => first.once('close', resolve));
  await until(() => lanes({ state }).length === 1, 20_000);
  return { first, ended };
}

test(
  'an agentlane exec waiting on a bring-up whose process is killed runs nothing and says to finish the bring-up with up',
  LIMIT,
  async () => {
    const { project, state, gate } = gatedDataProject();
    const command = ['--no-app', '--', 'touch', 'ran'];
    const { first, ended: firstEnded } = await startExec(project, state, command);
    const second = startCliExec(project, state, command);
    await until(() => second.stderr().includes("is bringing up this folder's lane; waiting for it"), 30_000).catch(() =>
      assert.fail(`the second exec never waited on the first:\n${second.stderr()}`),
    );
    first.kill('SIGKILL');
    await firstEnded;
    const waited = await second.ended;
    fs.writeFileSync(gate, '');
    assert.equal(waited.code, 1, waited.stderr);
    assert.equal(waited.stdout, '');
    assert.equal(fs.existsSync(path.join(project, 'ran')), false, 'the command ran in a lane whose bring-up was cut short');
    assert.match(waited.stderr, /waiting for it/);
    assert.match(
      waited.stderr,
      new RegExp(
        `which ended with exit 1, so the command did not run:\\nagentlane: pid ${String(first.pid)} ended before its up did, and the lane may be partly up\\nto fix: node ${CLI} up`,
      ),
    );

    const next = await cliExec(project, state, PRINT_DATA);
    assert.equal(next.code, 0, next.stderr);
    assert.doesNotMatch(next.stderr, /this call waited on the up/);
    assert.equal(fs.readFileSync(path.join(project, 'data.out'), 'utf8'), `file:db-${only({ state }).id}`);
    const release = cliRun(project, state, ['release']);
    assert.equal(release.status, 0, `${release.stdout}${release.stderr}`);
  },
);

async function killedBringUp(signal: NodeJS.Signals): Promise<{ project: string; state: string }> {
  const { project, state, gate } = gatedDataProject();
  const { first, ended } = await startExec(project, state, ['--no-app', '--', 'touch', 'first-ran']);
  await new Promise(resolve => setTimeout(resolve, 500));
  first.kill(signal);
  await ended;
  fs.writeFileSync(gate, '');
  assert.equal(fs.existsSync(path.join(project, 'first-ran')), false);
  return { project, state };
}

function assertNoWaitClaimed(stderr: string): void {
  assert.doesNotMatch(stderr, /this call waited on the up/);
  assert.doesNotMatch(stderr, /ended before its up did/);
  assert.doesNotMatch(stderr, /waiting for it/);
}

for (const signal of ['SIGINT', 'SIGKILL'] as const) {
  test(
    `after an agentlane exec is killed (${signal}) while it brings the lane up, the next exec alone finishes the bring-up and runs its command`,
    LIMIT,
    async () => {
      const { project, state } = await killedBringUp(signal);
      const next = await cliExec(project, state, PRINT_DATA);
      assert.equal(next.code, 0, next.stderr);
      assertNoWaitClaimed(next.stderr);
      assert.match(next.stderr, /^agentlane up: resources: /m, 'the next exec ran its command without bringing the lane up');
      const lane = only({ state });
      assert.equal(fs.readFileSync(path.join(project, 'data.out'), 'utf8'), `file:db-${lane.id}`);

      fs.rmSync(path.join(project, 'data.out'));
      const after = await cliExec(project, state, PRINT_DATA);
      assert.equal(after.code, 0, after.stderr);
      assert.doesNotMatch(after.stderr, /^agentlane up: /m, 'a lane already up was brought up again');
      assert.equal(fs.readFileSync(path.join(project, 'data.out'), 'utf8'), `file:db-${lane.id}`);
      const release = cliRun(project, state, ['release']);
      assert.equal(release.status, 0, `${release.stdout}${release.stderr}`);
    },
  );
}

test(
  'after an agentlane exec is killed while it brings the lane up and up then finishes it, the next exec runs its command',
  LIMIT,
  async () => {
    const { project, state } = await killedBringUp('SIGKILL');
    const byHand = cliRun(project, state, ['up', '--no-app']);
    assert.equal(byHand.status, 0, `${byHand.stdout}${byHand.stderr}`);
    const next = await cliExec(project, state, PRINT_DATA);
    assert.equal(next.code, 0, next.stderr);
    assertNoWaitClaimed(next.stderr);
    const lane = only({ state });
    assert.equal(fs.readFileSync(path.join(project, 'data.out'), 'utf8'), `file:db-${lane.id}`);
    const release = cliRun(project, state, ['release']);
    assert.equal(release.status, 0, `${release.stdout}${release.stderr}`);
  },
);

/** A folder whose config has the project's data alone, its resource made by `create`, with `scripts` written beside it. */
function shellProject(create: string, scripts: Record<string, string> = {}): { project: string; state: string } {
  const root = fs.realpathSync(tempDir('shell-owner'));
  const project = path.join(root, 'repo');
  const state = path.join(root, 'state');
  fs.mkdirSync(project);
  fs.mkdirSync(state);
  assert.equal(spawnSync('git', ['init', '-q', project]).status, 0);
  fs.writeFileSync(
    path.join(project, 'agentlane.json'),
    JSON.stringify({
      web: {},
      services: { site: { type: 'web', start: 'exit 1', ready: { kind: 'http', path: '/' } } },
      resources: {
        appdb: {
          create: `${create} && echo "DATABASE_URL=file:db-$AGENTLANE_LANE" >> "$AGENTLANE_EXPORTS"`,
          exports: ['DATABASE_URL'],
          teardown: 'true',
        },
      },
    }),
  );
  for (const [name, body] of Object.entries(scripts)) fs.writeFileSync(path.join(project, name), body, { mode: 0o755 });
  return { project, state };
}

/**
 * Runs `script` with sh as a terminal, CI job or cron would, with no agent above it: in a shell left behind by one that
 * has exited, so it hangs from launchd, and with no agent's variable or AGENTLANE_OWNER_PID in its environment. `$CLI`
 * runs agentlane there. Resolves with its exit code and what it wrote on stdout and stderr.
 */
async function asShell(project: string, state: string, script: string): Promise<{ code: number; out: string }> {
  const dir = tempDir('shell-run');
  const out = path.join(dir, 'out');
  const done = path.join(dir, 'done');
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    AGENTLANE_STATE_DIR: state,
    CLI: `${process.execPath} ${CLI}`,
  };
  const left = `parent=$$; ( while kill -0 "$parent" 2>/dev/null; do sleep 0.05; done; sh -c "$0" > '${out}' 2>&1; echo $? > '${done}' ) &`;
  const starter = spawn('/bin/sh', ['-c', left, script], { cwd: project, env, stdio: 'ignore' });
  await new Promise(resolve => starter.once('close', resolve));
  await until(() => fs.existsSync(done) && fs.readFileSync(done, 'utf8').endsWith('\n'), 50_000);
  return { code: Number(fs.readFileSync(done, 'utf8')), out: fs.readFileSync(out, 'utf8') };
}

test(
  'with no agent above it, an exec its command runs, as a script under exec does, runs in the same lane instead of bringing up another',
  LIMIT,
  async () => {
    const { project, state } = shellProject('true', {
      'nested.sh': `#!/bin/sh\nprintf %s "$AGENTLANE_LANE" > outer.out\n$CLI exec --no-app -- sh -c 'printf %s "$AGENTLANE_LANE" > inner.out'\n`,
    });
    const ran = await asShell(project, state, '$CLI exec --no-app -- ./nested.sh');
    assert.equal(ran.code, 0, ran.out);
    const lane = only({ state });
    assert.equal(lane.owner.kind, 'process', ran.out);
    assert.deepEqual(
      ['outer.out', 'inner.out'].map(file => fs.readFileSync(path.join(project, file), 'utf8')),
      [lane.id, lane.id],
    );
    assert.equal(ran.out.match(/^agentlane up: claim: /gm)?.length, 1, ran.out);
  },
);

test(
  'with no agent above them, an exec run by the resource of the up an exec runs, and by the resource of a plain up, goes straight into the lane being brought up',
  LIMIT,
  async () => {
    const inner = `$CLI exec --no-app -- sh -c 'printf "%s\\n" "$AGENTLANE_LANE" >> resource.out'`;
    for (const outer of ['$CLI exec --no-app -- sh -c \'printf %s "$DATABASE_URL" > outer.out\'', '$CLI up --no-app']) {
      const { project, state } = shellProject(inner);
      const ran = await asShell(project, state, outer);
      assert.equal(ran.code, 0, `${outer}\n${ran.out}`);
      const lane = only({ state });
      assert.equal(lane.owner.kind, 'process', ran.out);
      assert.equal(fs.readFileSync(path.join(project, 'resource.out'), 'utf8'), `${lane.id}\n`, outer);
      if (outer.includes('outer.out'))
        assert.equal(fs.readFileSync(path.join(project, 'outer.out'), 'utf8'), `file:db-${lane.id}`);
      assert.equal(ran.out.match(/^agentlane up: claim: /gm)?.length, 1, `${outer}\n${ran.out}`);
      assert.doesNotMatch(ran.out, /waiting for it/, outer);
    }
  },
);

test(
  "an agent started under a shell's exec gets a lane of its own, and its session end releases that lane alone",
  LIMIT,
  async () => {
    const agent = [
      '#!/bin/sh',
      'printf %s "$AGENTLANE_LANE" > shell.out',
      `$CLI exec --no-app -- sh -c 'printf %s "$AGENTLANE_LANE" > agent.out'`,
      `echo '{"session_id":"session-1","reason":"other"}' | $CLI hook session-end 2> session-end.err`,
      '',
    ].join('\n');
    const { project, state } = shellProject('true', { claude: agent });
    const ran = await asShell(project, state, '$CLI exec --no-app -- ./claude');
    assert.equal(ran.code, 0, ran.out);
    const [shellLane, agentLane] = ['shell.out', 'agent.out'].map(file => fs.readFileSync(path.join(project, file), 'utf8'));
    assert.notEqual(agentLane, shellLane, "the agent ran in the shell's lane");
    const said = fs.readFileSync(path.join(project, 'session-end.err'), 'utf8');
    assert.match(said, new RegExp(`releasing 1 lane\\(s\\) of claude pid \\d+ in the background: ${agentLane ?? ''} `), said);
    await until(() => !lanes({ state }).some(l => l.id === agentLane), 30_000).catch(() =>
      assert.fail(`the agent's lane was not released:\n${said}`),
    );
    const left = only({ state });
    assert.equal(left.id, shellLane);
    assert.equal(left.owner.kind, 'process');
  },
);

test(
  'exec --platform ios on a lane whose up for iOS failed brings it up again before its command runs, until an up for it ends ready',
  LIMIT,
  async t => {
    const w = world(t);
    w.write({ ...CONFIG, hooks: { ...CONFIG.hooks, build: 'echo "build broke" >&2; exit 3' } });
    for (const attempt of [1, 2]) {
      w.lines.length = 0;
      const ran = await exec(w, ['--platform', 'ios', '--', 'touch', 'ran']);
      assert.equal(ran.code, 1, `attempt ${String(attempt)}\n${w.lines.join('\n')}`);
      assert.ok(upSteps(w).includes('setup'), `attempt ${String(attempt)} did not bring the lane up\n${w.lines.join('\n')}`);
      assert.match(w.lines.join('\n'), /the build hook exited 3/);
      assert.equal(fs.existsSync(path.join(w.project, 'ran')), false, `attempt ${String(attempt)} ran the command`);
    }
    const lane = only(w);

    w.write(CONFIG);
    assert.equal((await up(w.deps(), OPTIONS)).doctor.ok, true, w.lines.join('\n'));
    w.lines.length = 0;
    const ready = await exec(w, ['--platform', 'ios', '--', 'touch', 'ran']);
    assert.equal(ready.code, 0, w.lines.join('\n'));
    assert.deepEqual(upSteps(w), [], 'exec brought up a lane an up had just brought up ready');
    assert.equal(fs.existsSync(path.join(w.project, 'ran')), true);
    assert.equal(only(w).id, lane.id);
  },
);

test(
  'exec --platform ios after an up for iOS that failed before its claim brings the lane up again before its command runs',
  LIMIT,
  async t => {
    const w = world(t);
    w.write(CONFIG);
    assert.equal((await up(w.deps(), OPTIONS)).doctor.ok, true, w.lines.join('\n'));
    const gate = { name: 'the gate is open', run: 'test -f open', fix: 'touch open', before: 'claim' };
    w.write({ ...CONFIG, preconditions: [...CONFIG.preconditions, gate] });
    await assert.rejects(up(w.deps(), OPTIONS), /the gate is open/);
    fs.writeFileSync(path.join(w.project, 'open'), '');
    w.lines.length = 0;
    const ran = await exec(w, ['--platform', 'ios', '--', 'touch', 'ran']);
    assert.equal(ran.code, 0, w.lines.join('\n'));
    assert.ok(upSteps(w).includes('claim'), `exec ran the command without bringing the lane up again\n${w.lines.join('\n')}`);
    assert.equal(fs.existsSync(path.join(w.project, 'ran')), true);

    w.lines.length = 0;
    assert.equal((await exec(w, ['--platform', 'ios', '--', 'true'])).code, 0, w.lines.join('\n'));
    assert.deepEqual(upSteps(w), [], 'exec brought up a lane whose last up ended ready');
  },
);

test(
  'an exec --platform that a hook of a plain up runs goes straight into the lane that up is bringing up for that platform',
  LIMIT,
  async t => {
    const w = world(t);
    const inner = `'${process.execPath}' '${CLI}' exec --platform ios -- sh -c 'printf "%s" "$AGENTLANE_LANE" > setup.out' 2>> inner.err`;
    w.write({ ...CONFIG, hooks: { ...CONFIG.hooks, setup: `${inner} && ${CONFIG.hooks.setup}` } });
    const result = await up(w.deps(), OPTIONS);
    assert.equal(
      result.doctor.ok,
      true,
      `${w.lines.join('\n')}\n${fs.existsSync(path.join(w.project, 'inner.err')) ? w.read('inner.err') : ''}`,
    );
    assert.equal(w.read('setup.out'), result.lane.id);
    assert.doesNotMatch(w.read('inner.err'), /agentlane up: /, 'the hook brought the lane up again');
    assert.equal(only(w).id, result.lane.id);
  },
);

/** Runs `agentlane exec <args>` in a process group of its own on the world's fake devices, killed with its group after the test. */
function execApart(t: TestContext, w: World, args: string[]): { stderr: () => string; ended: Promise<number | null> } {
  const ios = w.deps().devices.ios;
  assert.ok(ios instanceof FakeDevices);
  const plan: ExecRunPlan = { env: w.deps().env, cwd: w.project, devices: ios.dir, avds: path.join(w.root, 'avds'), args };
  const file = path.join(w.root, `plan-${String(Date.now())}-${String(Math.random()).slice(2)}.json`);
  fs.writeFileSync(file, JSON.stringify(plan));
  const child = spawn(process.execPath, [RUNNER, file], {
    env: process.env,
    detached: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  t.after(() => {
    signalGroupOf(child.pid, 'SIGKILL');
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  return { stderr: () => stderr, ended: new Promise(resolve => child.once('close', resolve)) };
}

test(
  'an exec --platform ios arriving while another exec wakes the parked lane waits for the wake, then runs its command, bringing up nothing again',
  LIMIT,
  async t => {
    const w = world(t);
    const signin =
      'echo signin >> signin.log; if [ -f hold ]; then touch signin-held; while [ ! -f gate ]; do sleep 0.05; done; fi';
    w.write({ ...CONFIG, hooks: { ...CONFIG.hooks, setup: 'mkdir -p node_modules && echo setup >> setup.log', signin } });
    const ios = w.deps().devices.ios;
    assert.ok(ios instanceof FakeDevices);
    const sim = new LinkedSim(ios);
    const result = await up(w.deps({ sim }), OPTIONS);
    assert.equal(result.doctor.ok, true, w.lines.join('\n'));
    const { lane } = result;
    const db = new DatabaseSync(databasePath(w.state), { timeout: 5000 });
    try {
      db.prepare("UPDATE claims SET last_used_at = ?, last_action = 'aged' WHERE id = ?").run(Date.now() - 31 * 60_000, lane.id);
    } finally {
      db.close();
    }
    const called = lastCallFile(laneDir(w.state, lane.id));
    fs.rmSync(called, { force: true });
    const report = await runSweep({
      dir: w.state,
      env: w.deps().env,
      processes: systemProcesses,
      system: realServiceSystem,
      clock: systemClock,
      devices: w.deps().devices,
      ports: tcpProbe,
      browser: w.browser,
      sim,
    });
    assert.deepEqual(
      report.outcomes.map(o => [o.kind, o.lane]),
      [['parked', lane.id]],
    );

    fs.writeFileSync(path.join(w.project, 'hold'), '');
    const waking = execApart(t, w, ['--', 'touch', 'a.out']);
    await until(() => fs.existsSync(path.join(w.project, 'signin-held')), 30_000).catch(() =>
      assert.fail(`the wake never reached its signin hook:\n${waking.stderr()}`),
    );
    const byWake = fs.readFileSync(called, 'utf8');
    const second = execApart(t, w, ['--platform', 'ios', '--', 'touch', 'b.out']);
    await until(() => fs.readFileSync(called, 'utf8') !== byWake, 30_000).catch(() =>
      assert.fail(`the second exec never called on the lane:\n${second.stderr()}`),
    );
    await new Promise(resolve => setTimeout(resolve, 1500));
    const beforeGate = second.stderr();
    fs.writeFileSync(path.join(w.project, 'gate'), '');
    assert.deepEqual(await Promise.all([waking.ended, second.ended]), [0, 0], `${waking.stderr()}\n---\n${second.stderr()}`);
    assert.doesNotMatch(beforeGate, /agentlane up: /, 'the second exec brought the lane up during the wake');
    assert.doesNotMatch(second.stderr(), /agentlane up: /, 'the second exec brought the lane up after the wake');
    assert.equal(only(w).id, lane.id);
    assert.deepEqual(
      ['signin.log', 'setup.log'].map(file => w.read(file).trim().split('\n').length),
      [2, 1],
      'signin hook runs, setup hook runs',
    );
    for (const file of ['a.out', 'b.out']) assert.ok(fs.existsSync(path.join(w.project, file)), `${file} is missing`);
  },
);
