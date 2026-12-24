import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Clock } from '../../src/clock.ts';
import { systemClock } from '../../src/clock.ts';
import { systemProcesses } from '../../src/processes.ts';
import { tcpProbe } from '../../src/registry/ports.ts';
import { runRegistryCommand } from '../../src/registry-cli.ts';
import { ServiceFailed } from '../../src/services/services.ts';
import { realServiceSystem as system, type ServiceSystem } from '../../src/services/system.ts';
import { tearDownLane } from '../../src/up/release.ts';
import { restart } from '../../src/up/restart.ts';
import { runSweep } from '../../src/up/sweep.ts';
import { up } from '../../src/up/up.ts';
import { alive, failures, listener, OPTIONS, sleeper, until, WEB, world, type World } from '../support/up-world.ts';

const SITE = `import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
writeFileSync('site.pid', String(process.pid));
createServer((req, res) => res.end('ok', () => writeFileSync('asked', '')))
  .listen(Number(process.env.AGENTLANE_SITE_PORT), '127.0.0.1');
`;

/** Starts the server in a process group of its own and exits with status 0 once it has answered, as pg_ctl start does. */
const LAUNCH = `import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
spawn(process.execPath, ['site.mjs'], { detached: true, stdio: 'ignore' }).unref();
setInterval(() => existsSync('asked') && process.exit(0), 20);
`;

const FOREGROUND = 'exec node site.mjs';
const PG_CTL_LIKE = 'exec node launch.mjs';

function use(w: World, start: string): void {
  fs.rmSync(path.join(w.project, 'asked'), { force: true });
  w.write({
    web: { service: 'site' },
    services: { site: { type: 'web', start, ready: { kind: 'http', path: '/' }, timeoutSeconds: 60 } },
  });
}

const serverOf = (w: World) => Number(w.read('site.pid'));

function site(t: TestContext, start: string): World {
  const w = world(t);
  t.after(() => {
    for (const pid of system.listeners(WEB) ?? []) system.signal(pid, 'SIGKILL');
  });
  fs.writeFileSync(path.join(w.project, 'site.mjs'), SITE);
  fs.writeFileSync(path.join(w.project, 'launch.mjs'), LAUNCH);
  use(w, start);
  return w;
}

/** A clock whose sleeps last until the start command has exited, once its server has answered. */
function pastTheLauncher(w: World): Clock {
  return {
    now: () => Date.now(),
    sleep: async ms => {
      await systemClock.sleep(ms);
      const launcher = w.processes()[0]?.pid;
      if (launcher !== undefined && fs.existsSync(path.join(w.project, 'asked'))) await until(() => !alive(launcher), 60_000);
    },
  };
}

async function registry(w: World, args: string[], on: ServiceSystem = system): Promise<{ code: number; out: string }> {
  const { env, devices } = w.deps();
  const out: string[] = [];
  const write = (text: string) => out.push(text);
  const code = await runRegistryCommand(args[0] ?? '', args.slice(1), {
    env,
    cwd: w.project,
    stdout: write,
    stderr: write,
    processes: systemProcesses,
    ports: tcpProbe,
    devices,
    system: on,
    browser: w.browser,
  });
  return { code, out: out.join('') };
}

const release = (w: World, on?: ServiceSystem) => registry(w, ['release'], on);

/** The problems of a sweep that parks the world's lane as idle. */
async function park(w: World, on: ServiceSystem = system): Promise<string> {
  const { env, devices } = w.deps();
  const report = await runSweep({
    dir: w.state,
    env,
    processes: systemProcesses,
    system: on,
    clock: { now: () => Date.now() + 31 * 60_000, sleep: ms => systemClock.sleep(ms) },
    devices,
    ports: tcpProbe,
    browser: w.browser,
  });
  assert.deepEqual(
    report.outcomes.map(o => o.kind),
    ['parked'],
  );
  return report.problems.join('\n');
}

/** Says who listens on the port, that it was left alone, and nothing about stopping it. */
function namedOnly(said: string, pid: number | undefined, port: number, service: string): void {
  assert.match(
    said,
    new RegExp(
      `pid ${String(pid)} \\(.*still listens on ${String(port)}, the port of ${service}, and agentlane did not stop it, since nothing shows that it is this lane's`,
    ),
  );
  assert.doesNotMatch(said, /PROBLEM|\bkill\b|stop it with|Stop it/);
}

const named = (w: World, pid: number) =>
  new RegExp(
    `pid ${String(pid)} \\(.*site\\.mjs.*\\), running in ${w.project}, still listens on ${String(WEB)}, the port of site, and agentlane did not stop it.*kill ${String(pid)}\\b.*make services\\.site\\.start run its server in the foreground`,
  );

const failed = (message: RegExp) => (error: unknown) => {
  assert.ok(error instanceof ServiceFailed, String(error));
  assert.match(error.message, message);
  return true;
};

test('a server that outlives its start command is never signalled: the up, the park and the release each fail and name it', async t => {
  const w = site(t, PG_CTL_LIKE);
  await assert.rejects(up(w.deps({ clock: pastTheLauncher(w) }), OPTIONS), (error: unknown) =>
    failed(named(w, serverOf(w)))(error),
  );
  const server = serverOf(w);

  assert.match(await park(w), named(w, server));

  const ended = await release(w);
  assert.equal(ended.code, 1, ended.out);
  assert.match(ended.out, named(w, server));
  assert.equal(alive(server), true, 'a process outside the start command was signalled');
});

test('a restart whose new start command leaves its server behind fails and names it, and a server left in the group is stopped', async t => {
  const w = site(t, FOREGROUND);
  const result = await up(w.deps(), OPTIONS);
  assert.equal(result.doctor.ok, true, failures(result));

  use(w, PG_CTL_LIKE);
  await assert.rejects(restart(w.deps({ clock: pastTheLauncher(w) }), ['site']), (error: unknown) =>
    failed(named(w, serverOf(w)))(error),
  );
  const left = serverOf(w);
  await assert.rejects(
    up(w.deps(), OPTIONS),
    failed(new RegExp(`held by a process the toolkit did not start: pid ${String(left)} .*in the foreground`)),
  );
  assert.equal(alive(left), true);
  system.signal(left, 'SIGKILL');
  await until(() => !alive(left));

  use(w, 'node site.mjs & exit 0');
  await assert.rejects(
    up(w.deps(), OPTIONS),
    failed(
      /exits and leaves its server in the background: pid \d+ .*site\.mjs.*, which is stopped now; make services\.site\.start/,
    ),
  );
  assert.equal(alive(serverOf(w)), false);
  const ended = await release(w);
  assert.equal(ended.code, 0, ended.out);
});

test("a container's published port: up fails and points at shared, nothing says to stop the engine that holds it, and park and release succeed", async t => {
  const w = site(t, 'echo container-id');
  const engine = sleeper();
  t.after(() => engine.kill('SIGKILL'));
  const pid = engine.pid ?? 0;
  let started = false;
  const docker: ServiceSystem = {
    ...system,
    processes: {
      ...systemProcesses,
      info: asked => {
        const seen = systemProcesses.info(asked);
        return seen && asked === pid
          ? { ...seen, command: '/Applications/Docker.app/Contents/MacOS/com.docker.backend services' }
          : seen;
      },
    },
    spawnGroup: (command, options) => {
      started = true;
      return system.spawnGroup(command, options);
    },
    listeners: port => (started && port === WEB ? [pid] : system.listeners(port)),
  };
  await assert.rejects(up(w.deps({ system: docker }), OPTIONS), (error: unknown) => {
    assert.ok(error instanceof ServiceFailed, String(error));
    namedOnly(error.message, pid, WEB, 'site');
    assert.match(error.message, /for a database or another data server, .*declare it under "shared" in agentlane\.json/);
    return true;
  });
  assert.equal(await park(w, docker), '');
  const ended = await release(w, docker);
  assert.equal(ended.code, 0, ended.out);
  namedOnly(ended.out, pid, WEB, 'site');
  assert.equal(alive(pid), true);
});

test("release succeeds beside a stranger on a stopped service's port and the agent's own server on a port it claimed, and the next up is ready", async t => {
  const w = site(t, FOREGROUND);
  await up(w.deps(), OPTIONS);
  system.signalGroup(w.processes()[0]?.pid ?? 0, 'SIGKILL');
  await until(() => (system.listeners(WEB) ?? []).length === 0);
  const stranger = await listener(WEB);
  t.after(() => stranger.kill('SIGKILL'));
  await assert.rejects(
    up(w.deps(), OPTIONS),
    failed(/\. If it may be stopped, stop it and run \S+agentlane up again; if it has to stay, \S+agentlane release and then/),
  );

  const claimed = await registry(w, ['claim', '--no-device', '--services', 'docs:api']);
  const docs = Number(/AGENTLANE_DOCS_PORT=(\d+)/.exec(claimed.out)?.[1]);
  const own = await listener(docs, w.project);
  t.after(() => own.kill('SIGKILL'));

  const ended = await release(w);
  assert.equal(ended.code, 0, ended.out);
  namedOnly(ended.out, stranger.pid, WEB, 'site');
  namedOnly(ended.out, own.pid, docs, 'docs');
  assert.doesNotMatch(ended.out, /services\.docs/);
  const again = await up(w.deps(), OPTIONS);
  assert.equal(again.doctor.ok, true, failures(again));
});

test("a release that outlasts its lane doesn't say to stop the server of the lane that has its port now", async t => {
  const w = site(t, FOREGROUND);
  const { lane } = await up(w.deps(), OPTIONS);
  assert.equal((await release(w)).code, 0);
  const next = await listener(WEB, w.project);
  t.after(() => next.kill('SIGKILL'));
  const late = await tearDownLane(w.deps(), w.state, lane);
  assert.deepEqual(late.problems, []);
  namedOnly(late.notes.join('\n'), next.pid, WEB, 'site');
});
