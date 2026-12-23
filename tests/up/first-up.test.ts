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
): Promise<{ code: number; text: string; out: string }> {
  const lines: string[] = [];
  const out: string[] = [];
  const deps = { ...w.deps(over), log: (line: string) => lines.push(line) };
  const code = await runUpCommand(command, args, deps, text => out.push(text));
  return { code, text: [...lines, ...out].join('\n'), out: out.join('') };
}

function lanes(w: World): string[] {
  return readRegistryStatus({ dir: w.state, processes: systemProcesses }).lanes.map(l => l.id);
}

const WARNING = /warn {2}database: open; this project's lanes may use one development database together/;

test(
  'up in a web project with no config starts it, writes only agentlane.json, keeps node_modules, and warns about the shared database every time, as doctor does, also once its mark is deleted',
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

    const { setup, ...unmarked } = JSON.parse(written) as Record<string, unknown>;
    assert.ok(setup);
    w.write(unmarked);
    const claimed = await run(w, 'doctor');
    assert.equal(claimed.code, 0, claimed.text);
    assert.match(
      claimed.text,
      /warn {2}database: open; agentlane\.json no longer has setup\.database, .* the lanes still share DATABASE_URL \(in web\.mjs\)/,
    );
    assert.match(claimed.text, /ok {4}sign-in: not needed; setup\.signin is "none"/);
    assert.match(claimed.text, /warn {2}verification skill: open; agentlane\.json no longer has setup\.guide, .* no run skill/);

    w.write({ ...unmarked, setup: { database: 'none' } });
    assert.match(
      (await run(w, 'doctor')).text,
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
      assert.match(announced.text, new RegExp(`agentlane up: database: ${says}[\\s\\S]*ok {4}database: ${status}; ${says}`));
    }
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
    /another dev server already runs in .*, at http:\/\/localhost:5199[\s\S]*leave it running[\s\S]*git worktree/,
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
