import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { Refusal } from '../../src/registry/refusal.ts';
import { realServiceSystem, type ServiceSystem } from '../../src/services/system.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import type { EnvDeps } from '../../src/up/deps.ts';
import { execInLane } from '../../src/up/exec.ts';
import { laneDir } from '../../src/up/lane-files.ts';
import { readRuns, type RunRecord } from '../../src/up/runs.ts';
import { up } from '../../src/up/up.ts';
import { failures, OPTIONS, until, WEB, world, type World } from '../support/up-world.ts';

const FIXED = WEB + 5;
const LIMIT = { timeout: 60_000 };
const SITE_SERVER = `import { createServer } from 'node:http';
createServer((req, res) => res.end('page')).listen(Number(process.env.AGENTLANE_SITE_PORT ?? process.argv[2]), '127.0.0.1');
`;
const CONFIG = {
  web: { service: 'site' },
  services: { site: { type: 'web', start: 'exec node site.mjs', ready: { kind: 'http', path: '/' }, timeoutSeconds: 10 } },
};

/** Plays Playwright Test's part: it reads the config, gives it to the reporter the environment names, and then runs its tests. */
const PLAYWRIGHT = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const configFile = path.join(process.cwd(), 'playwright.config.ts');
const baseURL = new Function('process', 'return ' + /baseURL: (.*),/.exec(fs.readFileSync(configFile, 'utf8'))[1])(process);
const Reporter = require(process.env.PW_TEST_REPORTER);
const reporter = new Reporter({});
const project = { name: '', use: { baseURL } };
const file = path.join(process.cwd(), 'tests', 'a.spec.ts');
reporter.onConfigure({ version: '1.64.0', configFile, projects: [project], webServer: null });
reporter.onBegin({ suites: [{ project: () => project }], allTests: () => [{ location: { file } }] });
fs.appendFileSync('tests-ran', baseURL + '\\n');
fs.readFileSync(file, 'utf8').split('\\n').forEach((text, i) => {
  if (text.includes('goto(')) reporter.onStepBegin({}, {}, { category: 'pw:api', title: 'Navigate', location: { file, line: i + 1 } });
});
reporter.onEnd({ status: 'passed' });
console.log('1 passed');
`;

interface Site {
  w: World;
  /** The port the lane claimed for its server. */
  port: number;
  /** Another worktree of the same repository. */
  other: string;
  exec: (argv: readonly string[], over?: Partial<EnvDeps>) => Promise<{ code: number; said: string[] }>;
  runs: () => RunRecord[];
  foreign: (port: number) => Promise<number>;
}

function executable(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode: 0o755 });
}

function playwrightConfig(dir: string, baseURL: string): void {
  fs.writeFileSync(
    path.join(dir, 'playwright.config.ts'),
    `export default defineConfig({\n  use: {\n    baseURL: ${baseURL},\n  },\n});\n`,
  );
}

async function site(t: TestContext): Promise<Site> {
  const w = world(t);
  fs.writeFileSync(path.join(w.project, 'site.mjs'), SITE_SERVER);
  w.write(CONFIG);
  executable(path.join(w.project, 'node_modules', '.bin', 'playwright'), PLAYWRIGHT);
  executable(path.join(w.project, 'node_modules', '@playwright', 'test', 'cli.js'), PLAYWRIGHT);
  fs.writeFileSync(path.join(w.project, 'package.json'), JSON.stringify({ scripts: { e2e: 'playwright test' } }));
  fs.mkdirSync(path.join(w.project, 'tests'));
  fs.writeFileSync(path.join(w.project, 'tests', 'a.spec.ts'), "test('a', async ({ page }) => {\n  await page.goto('/');\n});\n");
  const git = (...args: string[]) => {
    const ran = spawnSync('git', ['-C', w.project, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args]);
    assert.equal(ran.status, 0, String(ran.stderr));
  };
  git('add', '-A');
  git('commit', '-qm', 'app');
  const other = path.join(w.root, 'other');
  git('worktree', 'add', '-q', other);
  const result = await up(w.deps(), OPTIONS);
  assert.equal(result.doctor.ok, true, failures(result));
  const port = result.lane.ports.find(p => p.service === 'site')?.port ?? 0;
  return {
    w,
    port,
    other,
    exec: async (argv, over = {}) => {
      const said: string[] = [];
      const code = await execInLane({ ...w.deps(), log: line => said.push(line), ...over }, argv);
      return { code, said };
    },
    runs: () => readRuns(laneDir(w.state, result.lane.id)),
    foreign: async port => {
      const child = spawn(process.execPath, ['site.mjs', String(port)], { cwd: other, stdio: 'ignore' });
      t.after(() => child.kill('SIGKILL'));
      await until(() => (realServiceSystem.listeners(port) ?? []).includes(child.pid ?? 0), 15_000);
      return child.pid ?? 0;
    },
  };
}

async function stopServer(s: Site): Promise<void> {
  for (const p of s.w.processes()) realServiceSystem.signalGroup(p.pid, 'SIGKILL');
  await until(() => realServiceSystem.listeners(s.port)?.length === 0, 15_000);
}

test("exec refuses to run anything while another worktree's server answers on the lane's port, and names it", LIMIT, async t => {
  const s = await site(t);
  await stopServer(s);
  const pid = await s.foreign(s.port);
  await assert.rejects(s.exec(['touch', 'command-ran']), (error: unknown) => {
    assert.ok(error instanceof Refusal);
    assert.equal(error.code, 'wrong-code');
    assert.match(error.message, new RegExp(`site's port ${String(s.port)} is answered by pid ${String(pid)} `));
    assert.ok(error.message.includes(s.other) && error.message.includes('agentlane release'), error.message);
    return true;
  });
  assert.equal(fs.existsSync(path.join(s.w.project, 'command-ran')), false);
  const [run] = s.runs();
  assert.deepEqual([run?.verdict, run?.commandExit, run?.exit], ['wrong-code', null, 3]);
});

test("a command that exits 0 fails when another worktree's server took the lane's port while it ran", LIMIT, async t => {
  const s = await site(t);
  const [server] = s.w.processes();
  assert.ok(server);
  const swap = `kill ${String(server.pid)}; while kill -0 ${String(server.pid)} 2>/dev/null; do sleep 0.1; done
cd '${s.other}'; node site.mjs ${String(s.port)} >/dev/null 2>&1 & echo $! > '${s.w.root}/pid'
until curl -s -o /dev/null http://127.0.0.1:${String(s.port)}/; do sleep 0.1; done`;
  t.after(() => realServiceSystem.listeners(s.port)?.forEach(pid => realServiceSystem.signal(pid, 'SIGKILL')));
  const { code, said } = await s.exec(['sh', '-c', swap]);
  assert.equal(code, 3);
  assert.match(said.join('\n'), /wrong code: as the command ended, site's port \d+ is answered by pid \d+/);
  assert.deepEqual([s.runs()[0]?.commandExit, s.runs()[0]?.exit], [0, 3]);
});

test(
  "Playwright is stopped before its first test when its config's fixed address is another worktree's server, however it is run",
  LIMIT,
  async t => {
    const s = await site(t);
    playwrightConfig(s.w.project, `'http://localhost:${String(FIXED)}'`);
    const pid = await s.foreign(FIXED);
    const env = { ...s.w.deps().env, PATH: `${s.w.project}/node_modules/.bin:${process.env.PATH ?? ''}` };
    for (const argv of [
      ['node_modules/.bin/playwright', 'test'],
      ['npm', 'run', '--silent', 'e2e'],
    ]) {
      const { code, said } = await s.exec(argv, { env });
      const text = said.join('\n');
      assert.equal(code, 3, text);
      assert.match(
        text,
        new RegExp(`stopped before any test ran: playwright\\.config\\.ts:3 sets baseURL .*pid ${String(pid)} `),
      );
      assert.ok(text.includes(s.other), text);
      assert.match(text, /to fix: change playwright\.config\.ts:3 to baseURL: process\.env\.PLAYWRIGHT_TEST_BASE_URL \?\? 'http/);
      assert.equal(fs.existsSync(path.join(s.w.project, 'tests-ran')), false);
      assert.equal(s.runs()[0]?.verdict, 'wrong-code');
    }
    const doctor: string[] = [];
    assert.equal(await runUpCommand('doctor', [], s.w.deps(), text => doctor.push(text)), 1);
    assert.match(doctor.join(''), new RegExp(`FAIL {2}tests playwright\\.config\\.ts: .*:3 sets baseURL .*pid ${String(pid)} `));
  },
);

test(
  'Playwright tests that open the lane run with nothing said, and are recorded as verified with the tree they ran on',
  LIMIT,
  async t => {
    const s = await site(t);
    playwrightConfig(s.w.project, 'process.env.PLAYWRIGHT_TEST_BASE_URL');
    const { code, said } = await s.exec(['node_modules/.bin/playwright', 'test', '--token', 'hunter2hunter2']);
    assert.deepEqual([code, said], [0, []]);
    assert.match(s.w.read('tests-ran'), new RegExp(`:${String(s.port)}/\n$`));
    const [run] = s.runs();
    assert.deepEqual([run?.verdict, run?.tests, run?.exit], ['verified', 'Playwright', 0]);
    assert.deepEqual(run?.command, ['node_modules/.bin/playwright', 'test', '--token', '[secret]']);
    assert.equal(
      run.before.commit,
      spawnSync('git', ['-C', s.w.project, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim(),
    );
    assert.deepEqual([run.before.dirty, run.after.dirty], [true, true]);
    const doctor: string[] = [];
    assert.equal(await runUpCommand('doctor', [], s.w.deps(), text => doctor.push(text)), 0, doctor.join(''));
    assert.match(doctor.join(''), /^ok {4}tests playwright\.config\.ts: /m);
  },
);

test(
  "a test that opens another worktree's server by its full address fails the run, though its config points at the lane",
  LIMIT,
  async t => {
    const s = await site(t);
    playwrightConfig(s.w.project, 'process.env.PLAYWRIGHT_TEST_BASE_URL');
    const spec = path.join(s.w.project, 'tests', 'a.spec.ts');
    fs.writeFileSync(spec, `test('a', async ({ page }) => {\n  await page.goto('http://localhost:${String(FIXED)}/');\n});\n`);
    await s.foreign(FIXED);
    const { code, said } = await s.exec(['node_modules/.bin/playwright', 'test']);
    assert.equal(code, 3);
    assert.match(said.join('\n'), /wrong code: tests\/a\.spec\.ts:2 names http:\/\/localhost:\d+/);
  },
);

test(
  'a runner that says nothing of where it tests keeps its exit code and gets one line, and another command gets none',
  LIMIT,
  async t => {
    const s = await site(t);
    executable(path.join(s.w.project, 'node_modules', '.bin', 'cypress'), '#!/bin/sh\nexit 4\n');
    fs.writeFileSync(path.join(s.w.project, 'check.sh'), 'exit 0\n');
    for (const [argv, exit, name] of [
      [['node_modules/.bin/cypress', 'run'], 4, 'Cypress'],
      [['sh', 'check.sh'], 0, 'check.sh (a shell script)'],
    ] as const) {
      const { code, said } = await s.exec(argv);
      assert.equal(code, exit);
      const lines = said.filter(line => line.includes('unverified'));
      assert.equal(lines.length, 1, said.join('\n'));
      assert.ok(lines[0]?.includes(`can't see which server ${name} used`), lines[0]);
      assert.equal(s.runs()[0]?.verdict, 'unverified');
    }
    assert.deepEqual(await s.exec(['ls', '-d', '.']), { code: 0, said: [] });
    assert.equal(s.runs()[0]?.tests, null);
  },
);

test("a server whose folder can't be read stops nothing, and leaves the tests against it unverified", LIMIT, async t => {
  const s = await site(t);
  playwrightConfig(s.w.project, 'process.env.PLAYWRIGHT_TEST_BASE_URL');
  const blind: ServiceSystem = {
    ...realServiceSystem,
    processes: { ...realServiceSystem.processes, cwd: () => undefined },
    foldersTogether: () => Promise.resolve(new Map()),
  };
  assert.deepEqual(await s.exec(['ls', '-d', '.'], { system: blind }), { code: 0, said: [] });
  const { code, said } = await s.exec(['node_modules/.bin/playwright', 'test'], { system: blind });
  assert.equal(code, 0);
  assert.match(said.join('\n'), /unverified: the folder of what answers on site's port \d+ can't be read/);
});

test("an exec inside another's command is neither refused nor recorded as a run of its own", LIMIT, async t => {
  const s = await site(t);
  const waiting = `printf %s "$AGENTLANE_RUN" > run.tmp; mv run.tmp run; until [ -e go ]; do sleep 0.1; done`;
  const outer = s.exec(['sh', '-c', waiting]);
  await until(() => fs.existsSync(path.join(s.w.project, 'run')), 20_000);
  await stopServer(s);
  await s.foreign(s.port);
  const env = { ...s.w.deps().env, AGENTLANE_RUN: s.w.read('run') };
  assert.deepEqual(await s.exec(['sh', '-c', 'exit 0'], { env }), { code: 0, said: [] });
  assert.equal(s.runs().length, 0);
  fs.writeFileSync(path.join(s.w.project, 'go'), '');
  assert.equal((await outer).code, 3, 'the outer run judges what the port served');
  assert.equal(s.runs().length, 1);
  await assert.rejects(s.exec(['true'], { env }), Refusal, 'once the outer run ended, an exec is a run of its own again');
});
