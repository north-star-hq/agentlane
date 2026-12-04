import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { systemProcesses } from '../../src/processes.ts';
import { tcpProbe } from '../../src/registry/ports.ts';
import { readRegistryStatus, Registry } from '../../src/registry/registry.ts';
import { SHARED_IDLE_MS } from '../../src/registry/shared.ts';
import { renderStatus, runRegistryCommand, type CliDeps } from '../../src/registry-cli.ts';
import { realServiceSystem } from '../../src/services/system.ts';
import { runSweep } from '../../src/up/sweep.ts';
import { up } from '../../src/up/up.ts';
import { clockAt, failures, OPTIONS, world, type World } from '../support/up-world.ts';

const SITE_SERVER = `import { createServer } from 'node:http';
createServer((req, res) => res.end('ok')).listen(Number(process.env.AGENTLANE_SITE_PORT), '127.0.0.1');
`;

/** One server for the machine: its commands log what ran, and it runs while its `up` file exists. */
interface Db {
  up: string;
  lines: () => string[];
}

function db(w: World): Db {
  const dir = path.join(w.root, 'db');
  fs.mkdirSync(dir, { recursive: true });
  const log = path.join(dir, 'log');
  return { up: path.join(dir, 'up'), lines: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []) };
}

function config(w: World, d: Db): Record<string, unknown> {
  const log = path.join(path.dirname(d.up), 'log');
  return {
    web: { path: '/' },
    services: {
      site: { type: 'web', start: 'exec node site.mjs', ready: { kind: 'http', path: '/' }, timeoutSeconds: 10 },
    },
    shared: {
      db: {
        start: `echo start >> '${log}' && touch '${d.up}'`,
        stop: `echo stop >> '${log}' && rm -f '${d.up}'`,
        ready: `test -f '${d.up}'`,
        timeoutSeconds: 5,
      },
    },
    resources: {
      appdb: {
        create: `test -f '${d.up}' && echo "create $AGENTLANE_LANE" >> '${log}' && echo "DATABASE_URL=db-$AGENTLANE_LANE" >> "$AGENTLANE_EXPORTS"`,
        exports: ['DATABASE_URL'],
        teardown: `test -f '${d.up}' && echo "teardown $AGENTLANE_LANE" >> '${log}'`,
        needs: ['db'],
      },
    },
  };
}

function git(cwd: string, ...args: string[]): void {
  const run = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
}

/** The world's repository with the config committed, and a second `git clone` of it beside it. */
function checkouts(w: World, d: Db): { a: string; b: string } {
  fs.writeFileSync(path.join(w.project, 'site.mjs'), SITE_SERVER);
  w.write(config(w, d));
  git(w.project, 'add', '-A');
  git(w.project, 'commit', '-q', '-m', 'project');
  const b = path.join(w.root, 'clone');
  git(w.root, 'clone', '-q', w.project, b);
  return { a: w.project, b };
}

function cli(w: World, out: string[], cwd: string): CliDeps {
  const deps = w.deps();
  return {
    env: deps.env,
    cwd,
    stdout: text => out.push(text),
    stderr: text => out.push(text),
    processes: systemProcesses,
    ports: tcpProbe,
    devices: deps.devices,
    sim: w.sim,
    system: realServiceSystem,
    browser: w.browser,
  };
}

async function sweep(w: World, at: number, said: string[] = []) {
  const deps = w.deps();
  return runSweep({
    dir: w.state,
    env: deps.env,
    processes: systemProcesses,
    system: realServiceSystem,
    clock: clockAt(at),
    devices: deps.devices,
    ports: tcpProbe,
    browser: w.browser,
    log: line => said.push(line),
  });
}

function records(w: World) {
  const registry = Registry.open({ dir: w.state, processes: systemProcesses, ports: tcpProbe, devices: w.deps().devices });
  try {
    return registry.sharedServices();
  } finally {
    registry.close();
  }
}

function recordOf(w: World, repository: string) {
  const found = records(w).find(s => s.repository === repository);
  assert.ok(found, `no shared service is recorded for ${repository}`);
  return found;
}

/** The lines of `status` that describe the shared service recorded for `repository`. */
function statusOf(w: World, repository: string): string {
  const text = renderStatus(readRegistryStatus({ dir: w.state, processes: systemProcesses }));
  const blocks = text.split('\n\n').flatMap(b => b.split(/\n(?=shared service )/));
  const found = blocks.find(b => b.startsWith('shared service db:') && b.includes(`(${repository})`));
  assert.ok(found, `status shows no shared service for ${repository}:\n${text}`);
  return found;
}

async function release(w: World, worktree: string): Promise<number> {
  const out: string[] = [];
  assert.equal(await runRegistryCommand('release', ['--worktree', worktree], cli(w, out, worktree)), 0, out.join(''));
  return Date.now();
}

test('two clones of one repository share its shared service: it stops once, 5 minutes after the last lane in either is done with it, and up in either starts it again', async t => {
  const w = world(t);
  const d = db(w);
  const { a, b } = checkouts(w, d);

  const first = await up(w.deps({ cwd: a }), OPTIONS);
  assert.equal(first.doctor.ok, true, failures(first));
  const second = await up(w.deps({ cwd: b }), OPTIONS);
  assert.equal(second.doctor.ok, true, failures(second));
  const [inA, inB] = [first.lane.id, second.lane.id];
  assert.deepEqual(d.lines(), ['start', `create ${inA}`, `create ${inB}`], 'the clone found the server running');
  assert.deepEqual(
    records(w)
      .map(s => [s.repository, s.state])
      .sort(),
    [
      [a, 'running'],
      [b, 'running'],
    ].sort(),
  );

  const doneInB = await release(w, b);
  assert.deepEqual(d.lines().slice(-1), [`teardown ${inB}`]);
  const said: string[] = [];
  const kept = await sweep(w, doneInB + SHARED_IDLE_MS + 60_000, said);
  assert.deepEqual(
    kept.shared.map(s => s.outcome),
    [],
    'the clone has no lane left, but a lane in the first checkout still uses the server',
  );
  assert.equal(d.lines().includes('stop'), false, `the stop ran while lane ${inA} used the server`);
  assert.ok(fs.existsSync(d.up));
  const why = said.find(line => line.includes('shared service db') && line.includes(b));
  assert.ok(why, `the sweep did not say why it left the clone's server running:\n${said.join('\n')}`);
  assert.ok(why.includes(inA) && why.includes(a), `it names the lane and the checkout that need it: ${why}`);

  assert.ok(
    statusOf(w, b).startsWith(`shared service db: running, used by 1 lane (${inA}) in ${a}\n`),
    `status of the clone's record names the lane in the first checkout: ${statusOf(w, b)}`,
  );
  assert.doesNotMatch(statusOf(w, b), /stops /);
  assert.deepEqual([recordOf(w, b).stopsAt, recordOf(w, a).stopsAt], [null, null]);

  const doneInA = await release(w, a);
  for (const repository of [a, b]) {
    const record = recordOf(w, repository);
    assert.equal(record.stopsAt, record.unneededSince === null ? null : record.unneededSince + SHARED_IDLE_MS);
    assert.ok(record.unneededSince !== null && record.unneededSince >= doneInB, 'it counts from the last lane in either');
    assert.match(statusOf(w, repository), /^shared service db: running, used by no lane; stops /);
  }
  const since = recordOf(w, a).unneededSince ?? 0;
  assert.ok(since >= doneInA - 5000, 'the 5 minutes count from when the last lane, in the first checkout, was done');
  assert.deepEqual((await sweep(w, since + SHARED_IDLE_MS - 1)).shared, [], 'the sweep stopped it before 5 minutes');
  const stopped = await sweep(w, since + SHARED_IDLE_MS);
  assert.deepEqual(
    stopped.shared.map(s => s.outcome),
    ['stopped'],
  );
  assert.deepEqual(
    d.lines().filter(l => l === 'stop'),
    ['stop'],
    'the stop ran once for the one server',
  );
  assert.equal(fs.existsSync(d.up), false);
  assert.deepEqual(
    records(w).map(s => s.state),
    ['stopped', 'stopped'],
    'neither record reads as running',
  );
  assert.deepEqual((await sweep(w, since + 3 * SHARED_IDLE_MS)).shared, []);

  const again = await up(w.deps({ cwd: b }), OPTIONS);
  assert.equal(again.doctor.ok, true, failures(again));
  assert.deepEqual(d.lines().slice(-2), ['start', `create ${again.lane.id}`]);
  assert.ok(fs.existsSync(d.up), 'its ready passed');
  assert.deepEqual(
    records(w).map(s => s.state),
    ['running', 'running'],
  );
});
