import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { systemClock, type Clock } from '../../src/clock.ts';
import { systemProcesses } from '../../src/processes.ts';
import { readRegistryStatus } from '../../src/registry/registry.ts';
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

const WARNING = /warn {2}database: this project's lanes may use one development database together/;

test(
  'up in a web project with no config starts it, writes only agentlane.json, keeps node_modules, warns about the shared database every time, as doctor does, and ends on what is left to set up until nothing is',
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
      /\nagentlane up: database: this project's lanes may use one .*\nagentlane up: not set up yet: a database for each lane and a guide to checking this app\nagentlane up: ask the person you work for: "[^"]+"\nagentlane up: after a yes, run: node_modules\/\.bin\/agentlane init\nagentlane up: after a no, set "database" and "guide" to "later" .*carry on with your task$/;
    for (const { said } of [first, second]) assert.match(said, asks);
    const { next } = JSON.parse((await run(w, 'up', ['--json'])).out) as { next: { open: string[]; afterYes: string } };
    assert.deepEqual([next.open, next.afterYes], [['database', 'guide'], 'node_modules/.bin/agentlane init']);

    w.write({ ...(JSON.parse(written) as object), setup: { database: 'none' } });
    assert.doesNotMatch((await run(w, 'doctor')).text, WARNING);
    const finished = await run(w, 'up');
    assert.match(finished.said, /\nagentlane up: the web app is at http:\S+$/);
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
    assert.doesNotMatch(failing.text, /ask the person/);
  },
);

const FAILS: [string, string, RegExp][] = [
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

test('exec in a web project with no config brings it up first and then runs its command', LIMIT, async t => {
  const w = bare(t);
  const ran = await run(w, 'exec', ['--', 'sh', '-c', 'curl -s "$AGENTLANE_WEB_URL" > page.out']);
  assert.equal(ran.code, 0, ran.text);
  assert.equal(w.read('page.out'), 'without one');
  assert.equal(fs.existsSync(path.join(w.project, 'agentlane.json')), true);
});
