import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { systemProcesses } from '../../src/processes.ts';
import { readRegistryStatus } from '../../src/registry/registry.ts';
import type { LaneStatus } from '../../src/registry/types.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import type { EnvDeps } from '../../src/up/deps.ts';
import { up } from '../../src/up/up.ts';
import { tempDir, untilGate } from '../support/fakes.ts';
import { CONFIG, OPTIONS, until, WEB, world, type World } from '../support/up-world.ts';

const CLI = path.resolve(import.meta.dirname, '..', '..', 'src', 'cli.ts');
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

test(
  'exec --platform picks the platform as up --platform does, and on a lane up for another platform refuses, naming up --platform',
  LIMIT,
  async t => {
    const w = world(t);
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
    w.write({
      ...CONFIG,
      web: { service: 'site' },
      services: {
        ...CONFIG.services,
        site: { type: 'web', start: 'exec node site.mjs', ready: { kind: 'http', path: '/health' }, timeoutSeconds: 10 },
      },
      hooks: {
        ...CONFIG.hooks,
        signin: `if [ "$AGENTLANE_PLATFORM" = web ]; then printf '%s' '${login}' > "$AGENTLANE_STORAGE_STATE"; else ${CONFIG.hooks.signin}; fi`,
      },
    });
    const ran = await exec(w, [
      '--platform',
      'web',
      '--',
      'sh',
      '-c',
      'printf "%s %s" "$AGENTLANE_PLATFORM" "$AGENTLANE_WEB_URL" > web.out',
    ]);
    assert.equal(ran.code, 0, w.lines.join('\n'));
    assert.equal(w.read('web.out'), `web http://localhost:${String(WEB)}/`);
    const lane = only(w);
    assert.equal(lane.device, null);
    assert.ok(lane.browser, 'the web lane has no browser');
    assert.deepEqual(w.sim.calls, [], 'exec --platform web touched the simulator');

    w.lines.length = 0;
    assert.equal((await exec(w, ['--platform', 'ios', '--', 'touch', 'ran'])).code, 2);
    assert.equal(fs.existsSync(path.join(w.project, 'ran')), false);
    assert.match(
      w.lines.join('\n'),
      new RegExp(
        `lane ${lane.id} was brought up for web, and exec --platform ios asks for ios\\nto fix: node_modules/\\.bin/agentlane up --platform ios here`,
      ),
    );
    assert.equal((await exec(w, ['--', 'sh', '-c', 'printf "%s" "$AGENTLANE_PLATFORM" > plain.out'])).code, 0);
    assert.equal(w.read('plain.out'), 'web');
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

function cliExec(cwd: string, state: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [CLI, 'exec', ...args], { cwd, env: cliEnv(state), stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  return new Promise(resolve => {
    child.once('close', code => {
      resolve({ code, stdout, stderr });
    });
  });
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
