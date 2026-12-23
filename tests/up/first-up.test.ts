import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { systemClock, type Clock } from '../../src/clock.ts';
import { systemProcesses } from '../../src/processes.ts';
import { resolveOwner } from '../../src/registry/owner.ts';
import { readRegistryStatus, Registry } from '../../src/registry/registry.ts';
import { realServiceSystem } from '../../src/services/system.ts';
import { tearDownLane } from '../../src/up/release.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import { alive, until, WEB, world, type World } from '../support/up-world.ts';

const LIMIT = { timeout: 60_000 };
const FAST = 20;

const SERVER = `import { createServer } from 'node:http';
const served = process.env.DATABASE_URL ? 'with a database' : 'without one';
createServer((req, res) => { res.statusCode = Number(process.env.STATUS ?? 200); res.end(served); }).listen(process.env.PORT);
`;

/** A clock that runs ahead, so what waits out a server that never answers takes seconds. */
function fastClock(): Clock {
  const from = systemClock.now();
  return { now: () => from + (systemClock.now() - from) * FAST, sleep: ms => systemClock.sleep(ms / FAST) };
}

function bare(t: TestContext, server = SERVER): World {
  const w = world(t);
  fs.rmSync(path.join(w.project, 'agentlane.json'));
  const files = {
    'package.json': JSON.stringify({ type: 'module', scripts: { dev: 'node web.mjs' }, dependencies: { left: '1' } }),
    'package-lock.json': '{}',
    'web.mjs': server,
    'node_modules/kept': '',
  };
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(w.project, name)), { recursive: true });
    fs.writeFileSync(path.join(w.project, name), content);
  }
  return w;
}

function selfSign(dir: string): void {
  const files = ['-keyout', 'key.pem', '-out', 'cert.pem', '-days', '2', '-subj', '/CN=localhost'];
  const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', ...files], { cwd: dir, encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
}

function filesOf(w: World): string[] {
  const list = spawnSync('git', ['-C', w.project, 'ls-files', '--others', '--ignored', '--exclude=*'], { encoding: 'utf8' });
  return list.stdout.trim().split('\n').sort();
}

async function run(
  w: World,
  command: string,
  args: string[] = [],
  over: Parameters<World['deps']>[0] = {},
): Promise<{ code: number; text: string; said: string; out: string }> {
  const lines: string[] = [];
  const out: string[] = [];
  const deps = { ...w.deps(over), log: (line: string) => lines.push(line) };
  const code = await runUpCommand(command, args, deps, text => out.push(text));
  return { code, text: [...lines, ...out].join('\n'), said: lines.join('\n'), out: out.join('') };
}

function lanes(w: World): string[] {
  return readRegistryStatus({ dir: w.state, processes: systemProcesses }).lanes.map(l => l.id);
}

/** Stops what runs in the session's lane here and ends the lane, as its release does. */
function endLane(w: World): void {
  for (const { pid } of w.processes()) realServiceSystem.signalGroup(pid, 'SIGKILL');
  const { env, processes, ports } = w.deps();
  const registry = Registry.open({ dir: w.state, processes, ports, devices: {} });
  registry.releaseOwn(resolveOwner(env, processes), w.project);
  registry.close();
}

const WARNING = /warn {2}database: open; this project's lanes may use one development database together/;

test(
  'up in a web project with no config starts it, writes only agentlane.json, keeps node_modules, ends on what is left to set up until nothing is, and warns about the shared database every time, as doctor does, also once its mark is deleted',
  LIMIT,
  async t => {
    const w = bare(t);
    const before = filesOf(w);
    const first = await run(w, 'up');
    assert.equal(first.code, 0, first.text);
    assert.equal(await (await fetch(`http://127.0.0.1:${String(WEB)}/`)).text(), 'without one');
    assert.deepEqual(filesOf(w), ['agentlane.json', ...before].sort());
    assert.match(
      first.text,
      /start: PORT="\$AGENTLANE_WEB_PORT" exec npm run dev {3}\(the dev script in package\.json: node web\.mjs\)/,
    );
    assert.match(first.text, /database: lanes may share one {3}\(DATABASE_URL in web\.mjs\)/);
    assert.match(first.text, /this does what `npm install` and `npm run dev` would do here, and nothing worse\n/);
    assert.match(first.text, WARNING);
    assert.deepEqual(JSON.parse(w.read('agentlane.json')), {
      web: { service: 'web' },
      services: {
        web: {
          type: 'web',
          start: 'PORT="$AGENTLANE_WEB_PORT" exec npm run dev',
          ready: { kind: 'http', path: '/' },
          timeoutSeconds: 120,
        },
      },
      hooks: { setup: '[ -d node_modules ] || npm ci --no-audit --no-fund || { rm -rf node_modules; exit 1; }' },
      setup: { database: 'open', signin: 'none', guide: 'open' },
    });

    const written = w.read('agentlane.json');
    const second = await run(w, 'up');
    assert.equal(second.code, 0, second.text);
    assert.match(second.text, /service web: already running/);
    assert.match(second.text, WARNING);
    assert.equal(w.read('agentlane.json'), written);
    assert.match((await run(w, 'doctor')).text, WARNING);

    const asks =
      /\nagentlane up: database: this project's lanes may use one .*\nagentlane up: not set up yet: a database for each lane and a guide to checking this app\nagentlane up: ask the person you work for: "[^"]+"\nagentlane up: after a yes, run: node_modules\/\.bin\/agentlane init --all\nagentlane up: after a no, set "database" and "guide" to "later" .*carry on with your task\nagentlane up: when your task is done, end this lane: node_modules\/\.bin\/agentlane release {3}\(agentlane also ends it once your session ends\)$/;
    for (const { said } of [first, second]) assert.match(said, asks);
    const { next } = JSON.parse((await run(w, 'up', ['--json'])).out) as { next: { open: string[]; afterYes: string } };
    assert.deepEqual([next.open, next.afterYes], [['database', 'guide'], 'node_modules/.bin/agentlane init --all']);
    assert.match(
      second.text,
      /warn {2}wiring: no agent's .*\n {8}fix: ask the person you work for first\. After a yes, run node_modules\/\.bin\/agentlane init --all,/,
    );

    const { setup, ...unmarked } = JSON.parse(written) as Record<string, unknown>;
    assert.ok(setup);
    w.write(unmarked);
    const claimed = await run(w, 'doctor');
    assert.equal(claimed.code, 0, claimed.text);
    assert.match(
      claimed.text,
      /warn {2}database: open; agentlane\.json has no setup\.database, .* the lanes still share DATABASE_URL \(in web\.mjs\)/,
    );
    assert.match(claimed.text, /ok {4}sign-in: not needed; setup\.signin is "none"/);
    assert.match(claimed.text, /warn {2}verification skill: open; agentlane\.json has no setup\.guide, .* no run skill/);

    w.write({ ...unmarked, setup: { database: 'none', signin: 'none', guide: 'none' } });
    const finished = await run(w, 'up');
    assert.match(
      finished.said,
      /\nagentlane up: the web app is at http:\S+\nagentlane up: when your task is done, .* release .*$/,
    );
    assert.match(
      finished.text,
      /warn {2}database: in doubt; setup\.database is "none", though the lanes still share DATABASE_URL \(in web\.mjs\)/,
    );

    for (const [mark, status, says] of [
      [['DATABASE_URL'], 'shared', "this project's lanes use DATABASE_URL together"],
      ['shared', 'shared', "this project's lanes use one database together"],
      ['later', 'put off', "this project's lanes may use one development database together"],
    ] as const) {
      w.write({ ...unmarked, setup: { database: mark } });
      const announced = await run(w, 'up');
      assert.equal(announced.code, 0, announced.text);
      assert.match(announced.text, new RegExp(`ok {4}database: ${status}; ${says}[\\s\\S]*\nagentlane up: database: ${says}`));
    }
  },
);

test(
  "a first up that finds no shared data says once how to say the lanes share some, doctor and the next up go by that, and neither asks again after the person's no",
  LIMIT,
  async t => {
    const w = bare(t, SERVER.replace('process.env.DATABASE_URL', 'false'));
    const first = await run(w, 'up');
    assert.equal(first.code, 0, first.text);
    const [advice, ...more] = first.said.match(/if the lanes do share data, .*/g) ?? [];
    assert.deepEqual(more, []);
    const mark = /set setup\.database to "(\w+)" in agentlane\.json/.exec(advice ?? '')?.[1];
    const config = JSON.parse(w.read('agentlane.json')) as { setup: object };
    w.write({ ...config, setup: { ...config.setup, database: mark, guide: 'later' } });

    const second = await run(w, 'up');
    const says = "this project's lanes use one database together, as agentlane.json says";
    assert.ok(second.said.includes(`\nagentlane up: database: ${says}`), second.said);
    assert.doesNotMatch(second.said, /if the lanes do share data|ask the person/);
    const { text } = await run(w, 'doctor');
    assert.ok(text.includes(`ok    database: shared; ${says}`), text);
    assert.match(text, /ok {4}wiring: put off; no agent's/);
  },
);

test("up's config expects the status the first page answers with, so the next up finds the app healthy", LIMIT, async t => {
  const w = bare(t);
  const over = { env: { ...w.deps().env, STATUS: '404' } };
  const first = await run(w, 'up', [], over);
  assert.equal(first.code, 0, first.text);
  const config = JSON.parse(w.read('agentlane.json')) as { services: { web: { ready: unknown } } };
  assert.deepEqual(config.services.web.ready, { kind: 'http', path: '/', status: 404 });
  assert.match((await run(w, 'up', [], over)).text, /service web: already running/);
});

test(
  'up --json that ends not ready prints the whole result with the error and asks nothing, and one that refuses prints only the error',
  LIMIT,
  async t => {
    const w = bare(t);
    w.write({
      web: { service: 'web' },
      services: { web: { type: 'web', start: 'PORT="$AGENTLANE_WEB_PORT" exec node web.mjs', ready: { kind: 'tcp' } } },
      setup: { guide: 'open' },
    });
    const ready = await run(w, 'up', ['--json']);
    assert.equal(ready.code, 0, ready.text);
    const broken = await run(w, 'restart', ['web'], { env: { ...w.deps().env, STATUS: '500' } });
    assert.equal(broken.code, 0, broken.text);
    const failing = await run(w, 'up', ['--json']);
    const unknown = await run(w, 'up', ['--json', '--nope']);
    assert.deepEqual([failing.code, unknown.code], [1, 2], failing.text);
    const [ended, refused, whole] = [failing, unknown, ready].map(({ out }) => JSON.parse(out) as Record<string, unknown>);
    assert.deepEqual(Object.keys(ended ?? {}), [...Object.keys(whole ?? {}), 'error']);
    assert.equal((ended?.doctor as { ok: boolean }).ok, false);
    assert.equal((ended?.env as Record<string, string>).AGENTLANE_WEB_PORT, String(WEB));
    assert.equal(ended?.next, null);
    assert.ok(whole?.next, 'the guide is still open');
    assert.match(String(ended.error), /web app: [\s\S]*NOT ready/);
    assert.equal('token' in (ended.lane as object), false);
    assert.deepEqual(Object.keys(refused ?? {}), ['error']);
    assert.match(String(refused?.error), /--nope/);
    assert.doesNotMatch(failing.text, /up: ask the person/);
  },
);

test(
  "up opens the page an app's address of its own leads to on the lane's server, whatever that address has on it",
  LIMIT,
  async t => {
    const own = `http://localhost:${String(WEB + 42)}`;
    const w = bare(
      t,
      `import { createServer } from 'node:http';
createServer((req, res) => {
  if (req.url === '/') res.writeHead(307, { location: '${own}/login?from=hidden-value' });
  res.end('page');
}).listen(process.env.PORT);
`,
    );
    const first = await run(w, 'up');
    assert.equal(first.code, 0, first.text);
    assert.ok(first.text.includes(`sends the browser to ${own}/login, which isn't this lane's address`), first.text);
    assert.doesNotMatch(first.text, /hidden-value/);
    const config = JSON.parse(w.read('agentlane.json')) as { web: unknown; services: { web: { ready: unknown } } };
    assert.deepEqual(config.web, { service: 'web', path: '/login' });
    assert.deepEqual(config.services.web.ready, { kind: 'http', path: '/login' });
    assert.match((await run(w, 'up')).text, /service web: already running/);
  },
);

function accepts(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.connect(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => {
      resolve(false);
    });
  });
}

test("up waits for a slow server whose debugger answers meanwhile, and doesn't take that for the app's port", LIMIT, async t => {
  const debuggerPort = WEB + 41;
  const w = bare(
    t,
    `import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
const waiting = setInterval(() => {
  if (!existsSync('connected.log')) return;
  clearInterval(waiting);
  createServer((req, res) => res.end('slow')).listen(process.env.PORT);
}, 20);
`,
  );
  const dev = `node --inspect=127.0.0.1:${String(debuggerPort)} web.mjs`;
  fs.writeFileSync(path.join(w.project, 'package.json'), JSON.stringify({ type: 'module', scripts: { dev } }));
  const from = systemClock.now();
  let now = from;
  const clock: Clock = {
    now: () => now,
    sleep: async ms => {
      const end = now + ms;
      await systemClock.sleep(20);
      if (now - from >= 20_000) fs.writeFileSync(path.join(w.project, 'connected.log'), '');
      else if (await accepts(debuggerPort)) now = Math.max(now, end);
    },
  };
  const ran = await run(w, 'up', [], { clock });
  assert.equal(ran.code, 0, ran.text);
  assert.equal(await (await fetch(`http://127.0.0.1:${String(WEB)}/`)).text(), 'slow');
});

test(
  'a first up whose port another program took meanwhile says to run up again, and that one takes another port',
  LIMIT,
  async t => {
    const w = bare(t);
    const stranger = net.createServer().listen(WEB, '127.0.0.1');
    await once(stranger, 'listening');
    t.after(() => stranger.close());
    const beforeItTookIt = { listening: () => Promise.resolve(new Set<number>()) };
    const taken = await run(w, 'up', [], { ports: beforeItTookIt });
    assert.equal(taken.code, 1, taken.text);
    assert.match(taken.said, new RegExp(`${String(WEB)} is held by a process the toolkit did not start`));
    assert.match(taken.said, /to fix: run \S+ up again, which takes another port for the lane\n?/);
    assert.doesNotMatch(taken.said, /make .* work in/);
    assert.deepEqual(lanes(w), []);

    const again = await run(w, 'up');
    assert.equal(again.code, 0, again.text);
    assert.equal(await (await fetch(`http://127.0.0.1:${String(WEB + 1)}/`)).text(), 'without one');
  },
);

/** A nodemon whose server is down from when the config appears in its folder until `up` has waited for it a while. */
const NODEMON = `#!/usr/bin/env node
const { existsSync } = require('node:fs');
const { createServer } = require('node:http');
const listen = () => createServer((req, res) => res.end('watched')).listen(process.env.PORT);
let server = listen();
let closed = false;
setInterval(() => {
  if (!closed && existsSync('agentlane.json')) {
    closed = true;
    server.closeAllConnections();
    server.close(() => require('node:fs').writeFileSync('closed.log', ''));
  }
  if (closed && existsSync('open.log') && !server.listening) server = listen();
}, 10);
`;

test('up waits for a server that starts again because its folder got the config', LIMIT, async t => {
  const w = bare(t);
  fs.writeFileSync(path.join(w.project, 'package.json'), JSON.stringify({ type: 'module', scripts: { dev: 'nodemon web.mjs' } }));
  fs.mkdirSync(path.join(w.project, 'node_modules/.bin'));
  fs.writeFileSync(path.join(w.project, 'node_modules/.bin/nodemon'), NODEMON, { mode: 0o755 });
  const has = (file: string) => fs.existsSync(path.join(w.project, file));
  let now = systemClock.now();
  let waits = 0;
  const clock: Clock = {
    now: () => now,
    sleep: async ms => {
      await systemClock.sleep(20);
      if (!has('agentlane.json') || has('closed.log')) now += ms;
      if (has('closed.log') && ++waits === 3) fs.writeFileSync(path.join(w.project, 'open.log'), '');
    },
  };
  const ran = await run(w, 'up', [], { clock });
  assert.equal(ran.code, 0, ran.text);
  assert.equal(await (await fetch(`http://127.0.0.1:${String(WEB)}/`)).text(), 'watched');
});

const PORT_OF_ITS_OWN = `http://localhost:${String(WEB + 42)}`;

const FAILS: [string, string, RegExp][] = [
  [
    'sends the browser to a page of an address of its own that a token opens',
    `import { createServer } from 'node:http';\ncreateServer((q, r) => { if (q.url === '/') r.writeHead(307, { location: '${PORT_OF_ITS_OWN}/login/8f3kQzT1' }); r.end('page'); }).listen(process.env.PORT);\n`,
    new RegExp(`the app sends the browser to ${PORT_OF_ITS_OWN}/… and not to port \\d+(?![\\s\\S]*8f3kQzT1)`),
  ],
  [
    'sends every page to an address of its own',
    `import { createServer } from 'node:http';\ncreateServer((q, r) => { r.writeHead(308, { location: '${PORT_OF_ITS_OWN}' + q.url }); r.end(); }).listen(process.env.PORT);\n`,
    new RegExp(`the app sends the browser to ${PORT_OF_ITS_OWN}/ and not to port \\d+[\\s\\S]*AGENTLANE_WEB_URL`),
  ],
  [
    'speaks only HTTPS',
    `import { readFileSync } from 'node:fs';\nimport { createServer } from 'node:https';\ncreateServer({ key: readFileSync('key.pem'), cert: readFileSync('cert.pem') }, (q, r) => r.end('x')).listen(process.env.PORT);\n`,
    /serves only HTTPS on port \d+[\s\S]*add a dev script that serves plain http/,
  ],
  [
    'exits',
    `console.error('no such table'); process.exit(3); // createServer(`,
    /exited before it was ready[\s\S]*no such table/,
  ],
  [
    'listens on a port of its own',
    `import { port } from './port.mjs';\nimport { createServer } from 'node:http';\ncreateServer((q, r) => r.end('x')).listen(port);\n`,
    /the server uses port \d+ although it was given \d+[\s\S]*make web\.mjs or a file it loads take the port from the environment/,
  ],
  [
    'finds another dev server in its folder',
    `console.error('Another dev server is already running.\\n  URL: http://localhost:5199'); process.exit(1); // createServer(`,
    /another dev server already runs in .*, at http:\/\/localhost:5199[\s\S]*leave it running[\s\S]*git -C \S+ worktree add (\S+repo-2) && cd \1 && \S.* up\nor ask/,
  ],
];

for (const [what, server, says] of FAILS) {
  test(`a worked-out server that ${what} leaves no config, no lane and no process, and up says why`, LIMIT, async t => {
    const w = bare(t, server);
    fs.writeFileSync(path.join(w.project, 'port.mjs'), `export const port = ${String(WEB + 40)};\n`);
    if (server.includes('key.pem')) selfSign(w.project);
    const pids: number[] = [];
    const system = {
      ...w.deps().system,
      spawnGroup: (command: string, options: Parameters<ReturnType<World['deps']>['system']['spawnGroup']>[1]) => {
        const pid = w.deps().system.spawnGroup(command, options);
        pids.push(pid);
        return pid;
      },
    };
    const before = filesOf(w);
    const ran = await run(w, 'up', [], { system, clock: fastClock() });
    assert.equal(ran.code, 1, ran.text);
    assert.match(ran.text, says);
    assert.match(ran.text, /wrote no agentlane\.json[\s\S]*released lane/);
    assert.deepEqual(filesOf(w), before);
    assert.deepEqual(lanes(w), []);
    assert.equal(pids.length, 1);
    await until(() => !pids.some(alive));
  });
}

test(
  "a first up that fails, once or twice, keeps the lane its folder had before, and never prints a credential from the script or the server's output",
  LIMIT,
  async t => {
    const w = bare(t);
    assert.equal((await run(w, 'up')).code, 0);
    const held = lanes(w);
    for (const { pid } of w.processes()) realServiceSystem.signalGroup(pid, 'SIGKILL');
    fs.rmSync(path.join(w.project, 'agentlane.json'));
    const dev = 'API_TOKEN=hidden-value node web.mjs';
    fs.writeFileSync(path.join(w.project, 'package.json'), JSON.stringify({ type: 'module', scripts: { dev } }));
    const server = `console.error('refused', process.env.API_TOKEN); process.exit(1); // createServer(`;
    fs.writeFileSync(path.join(w.project, 'web.mjs'), server);

    const failed = await run(w, 'up', [], { clock: fastClock() });
    assert.equal(failed.code, 1, failed.text);
    assert.match(failed.text, /refused …/);
    assert.doesNotMatch(failed.text, /hidden-value/);
    assert.match(failed.text, /kept lane \w+: this folder had it before this run/);
    assert.deepEqual(lanes(w), held);
    assert.deepEqual(w.processes(), []);

    const again = await run(w, 'up', [], { clock: fastClock() });
    assert.equal(again.code, 1, again.text);
    assert.match(again.text, /kept lane \w+: this folder had it before this run/);
    assert.deepEqual(lanes(w), held);
  },
);

/** An npm whose first install is a long one, and which starts the server for `npm run dev`. */
const NPM = `#!/bin/sh
if [ "$1" = ci ]; then
  mkdir node_modules || exit 1
  if [ ! -e ../installed ]; then
    touch ../installed node_modules/half
    sleep 60
  fi
  touch node_modules/whole
  exit
fi
exec node web.mjs
`;

/** Starts a command as a process of its own, and returns what kills it with all it runs, as an agent's time limit may. */
function startApart(t: TestContext, w: World, command: string, env = w.deps().env): () => Promise<void> {
  const cli = path.resolve(import.meta.dirname, '../../src/cli.ts');
  const child = spawn(process.execPath, [cli, command], { cwd: w.project, env, detached: true, stdio: 'ignore' });
  const pid = child.pid ?? 0;
  t.after(() => {
    if (alive(pid)) process.kill(-pid, 'SIGKILL');
  });
  return async () => {
    process.kill(-pid, 'SIGKILL');
    await until(() => !alive(pid), 30_000);
  };
}

/** Starts a command under a parent that never collects it, as in a container without an init, and returns what kills it. */
function startUncollected(t: TestContext, w: World, command: string): () => Promise<void> {
  const cli = path.resolve(import.meta.dirname, '../../src/cli.ts');
  const script = '"$0" "$@" & echo $! > ../started; exec sleep 600';
  const argv = ['-c', script, process.execPath, cli, command];
  const parent = spawn('/bin/sh', argv, { cwd: w.project, env: w.deps().env, detached: true, stdio: 'ignore' });
  t.after(() => process.kill(-(parent.pid ?? 0), 'SIGKILL'));
  return async () => {
    const pid = Number(fs.readFileSync(path.join(w.root, 'started'), 'utf8'));
    process.kill(pid, 'SIGKILL');
    await until(() => !alive(pid), 30_000);
  };
}

for (const command of ['up', 'setup'] as const) {
  test(`an install that ${command} was killed in is made good by the next ${command}`, LIMIT, async t => {
    const w = bare(t);
    if (command === 'setup') {
      const start = 'PORT="$AGENTLANE_WEB_PORT" exec npm run dev';
      w.write({
        web: { service: 'web' },
        services: { web: { type: 'web', start, ready: { kind: 'http', path: '/' } } },
        hooks: { setup: '[ -d node_modules ] || npm ci --no-audit --no-fund || { rm -rf node_modules; exit 1; }' },
      });
    }
    const modules = path.join(w.project, 'node_modules');
    fs.rmSync(modules, { recursive: true });
    const bin = path.join(w.root, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'npm'), NPM, { mode: 0o755 });
    const env = { ...w.deps().env, PATH: `${bin}:${process.env.PATH ?? ''}` };
    const kill = startApart(t, w, command, env);
    const notes = path.join(w.state, 'installs');
    const seen = () => fs.readdirSync(notes).some(note => fs.readFileSync(path.join(notes, note), 'utf8').includes('"made":[{'));
    await until(() => fs.existsSync(path.join(modules, 'half')) && seen(), 30_000);
    await kill();

    const next = await run(w, command, [], { env });
    assert.equal(next.code, 0, next.text);
    assert.match(next.text, new RegExp(`agentlane ${command}: an earlier install was cut off`));
    assert.deepEqual(fs.readdirSync(modules), ['whole']);
  });
}

const SILENT = `import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
if (existsSync('open.log')) createServer((req, res) => res.end('open')).listen(process.env.PORT);
else setInterval(() => {}, 1000); // createServer(
`;

test(
  'after a first up is killed, restart and exec do nothing and say to run up again; while it runs, they say to wait for it',
  LIMIT,
  async t => {
    const w = bare(t, SILENT);
    const kill = startUncollected(t, w, 'up');
    await until(() => w.processes().length === 1, 30_000);
    const refused = async (says: RegExp) => {
      for (const [command, args] of [
        ['restart', ['web']],
        ['exec', ['--', 'touch', 'ran.log']],
      ] as const) {
        const ran = await run(w, command, [...args]);
        assert.equal(ran.code, 3, ran.text);
        assert.match(ran.text, says);
      }
      assert.equal(fs.existsSync(path.join(w.project, 'ran.log')), false);
    };
    await refused(/up is still starting the app in lane \w+[\s\S]*to recover: wait for that up to end/);
    await kill();
    await refused(/the last up in lane \w+ ended before the app ran[\s\S]*to recover: .* up --platform web {3}\(starts the app/);

    fs.writeFileSync(path.join(w.project, 'open.log'), '');
    const again = await run(w, 'up');
    assert.equal(again.code, 0, again.text);
    assert.equal((await run(w, 'exec', ['--', 'touch', 'ran.log'])).code, 0);
    assert.equal((await run(w, 'restart', ['web'])).code, 0);
  },
);

test(
  "a first up whose lane was released meanwhile leaves the session's next lane alone, and says that the lane ended",
  LIMIT,
  async t => {
    const w = bare(t, SILENT);
    let released = false;
    let done: () => void = () => undefined;
    const nextIsUp = new Promise<void>(resolve => (done = resolve));
    const clock: Clock = { now: () => systemClock.now(), sleep: ms => (released ? nextIsUp : systemClock.sleep(ms)) };
    const first = run(w, 'up', [], { clock });
    await until(() => w.processes().length === 1, 30_000);
    const [ended = ''] = lanes(w);
    released = true;
    endLane(w);
    fs.writeFileSync(path.join(w.project, 'open.log'), '');
    const next = await run(w, 'up');
    assert.equal(next.code, 0, next.text);
    const held = lanes(w);
    done();
    const { code, text } = await first;
    assert.equal(code, 3, text);
    assert.match(
      text,
      new RegExp(`because lane ${ended} ended while up was starting[\\s\\S]*lane ${ended} has ended[\\s\\S]* up `),
    );
    assert.doesNotMatch(text, /didn't start with what up worked out/);
    assert.deepEqual(lanes(w), held);
    assert.equal(await (await fetch(`http://127.0.0.1:${String(WEB)}/`)).text(), 'open');
    assert.equal((await run(w, 'doctor')).code, 0);
  },
);

test(
  "a first up whose server a release has just stopped says that its lane ended, and doesn't blame its start command",
  LIMIT,
  async t => {
    const w = bare(t, SILENT);
    let looks = 0;
    let stopped = false;
    const sleep = (ms: number) => {
      if (!stopped) return systemClock.sleep(ms);
      looks += 1;
      return systemClock.sleep(5);
    };
    let over = false;
    const first = run(w, 'up', [], { clock: { now: () => systemClock.now(), sleep } }).finally(() => (over = true));
    await until(() => w.processes().length === 1, 30_000);
    const [lane] = readRegistryStatus({ dir: w.state, processes: systemProcesses }).lanes;
    assert.ok(lane);
    await tearDownLane(w.deps(), w.state, lane);
    stopped = true;
    await until(() => over || looks > 40, 30_000);
    endLane(w);
    const { code, text } = await first;
    assert.equal(code, 3, text);
    assert.match(text, new RegExp(`lane ${lane.id} has ended`));
    assert.doesNotMatch(text, /didn't start with what up worked out|to fix: make/);
  },
);

test('an up whose lane is released once its app is open says who released it', LIMIT, async t => {
  const w = bare(t);
  assert.equal((await run(w, 'up')).code, 0);
  const said: string[] = [];
  const log = (line: string) => {
    said.push(line);
    if (/^agentlane up: browser: .* s\)$/.test(line)) endLane(w);
  };
  assert.equal(await runUpCommand('up', [], { ...w.deps(), log }, () => undefined), 3, said.join('\n'));
  assert.match(said.join('\n'), /lane \w+ has ended\n {2}held by .*released it/);
});

test('a server that was just started when its lane is released is stopped', LIMIT, async t => {
  const w = bare(t);
  const { system } = w.deps();
  const pids: number[] = [];
  t.after(() => {
    for (const pid of pids) system.signalGroup(pid, 'SIGKILL');
  });
  const spawnGroup: typeof system.spawnGroup = (command, options) => {
    const pid = system.spawnGroup(command, options);
    pids.push(pid);
    endLane(w);
    return pid;
  };
  const ran = await run(w, 'up', [], { system: { ...system, spawnGroup } });
  assert.equal(ran.code, 3, ran.text);
  assert.equal(pids.length, 1);
  await until(() => !pids.some(alive));
});

test("an up that fails before its claim doesn't count against a lane the session has made since", LIMIT, async t => {
  const w = bare(t);
  assert.equal((await run(w, 'up')).code, 0);
  const localeCharmap = async () => {
    endLane(w);
    assert.equal((await run(w, 'up')).code, 0);
    return 'US-ASCII';
  };
  const failed = await run(w, 'up', [], { toolchain: { ...w.deps().toolchain, localeCharmap } });
  assert.equal(failed.code, 3, failed.text);
  const ran = await run(w, 'exec', ['--platform', 'web', '--', 'true']);
  assert.equal(ran.code, 0, ran.text);
  assert.doesNotMatch(ran.text, /agentlane up: claim/);
});

test(
  'a config up works out is there whole or not at all when the disk fills up, and never in place of one that came meanwhile',
  LIMIT,
  async t => {
    const w = bare(t);
    const file = path.join(w.project, 'agentlane.json');
    const { writeFileSync } = fs;
    const during: ((target: string) => void)[] = [
      target => {
        writeFileSync(target, '{ "web"');
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      },
      () => {
        writeFileSync(file, '{"web":{"service":"theirs"}}');
      },
    ];
    const mocked = t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof writeFileSync>) => {
      const [target] = args;
      if (typeof target === 'string' && target.startsWith(file)) during.shift()?.(target);
      writeFileSync(...args);
    });
    const before = filesOf(w);
    const full = await run(w, 'up');
    assert.equal(full.code, 1, full.text);
    assert.match(full.text, /the disk is full/);
    assert.deepEqual(filesOf(w), before);

    const met = await run(w, 'up');
    mocked.mock.restore();
    assert.match(met.text, /agentlane\.json appeared meanwhile, so up left that file as it is/);
    assert.equal(w.read('agentlane.json'), '{"web":{"service":"theirs"}}');
    assert.deepEqual(filesOf(w), ['agentlane.json', ...before].sort());
  },
);

test('exec in a web project with no config brings it up first and then runs its command', LIMIT, async t => {
  const w = bare(t);
  const ran = await run(w, 'exec', ['--', 'sh', '-c', 'curl -s "$AGENTLANE_WEB_URL" > page.out']);
  assert.equal(ran.code, 0, ran.text);
  assert.equal(w.read('page.out'), 'without one');
  assert.equal(fs.existsSync(path.join(w.project, 'agentlane.json')), true);
});
