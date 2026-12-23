import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { ServiceSystem } from '../../src/services/system.ts';
import { realServiceSystem } from '../../src/services/system.ts';
import { judgeAddress } from '../../src/up/right-code.ts';
import { readSources } from '../../src/up/test-sources.ts';
import { tempDir } from '../support/fakes.ts';

const LANE = 'http://localhost:41300';

/** Writes `lines` into the file `name` of `dir`, with the folders above it. */
function write(dir: string, name: string, lines: readonly string[]): void {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), `${lines.join('\n')}\n`);
}

test("the addresses a test's files name are read as the run resolves them, through the files they import", () => {
  const dir = tempDir('sources');
  write(dir, 'tsconfig.json', ['{ "extends": "./tsconfig.base.json" }']);
  write(dir, 'tsconfig.base.json', [
    '{ "compilerOptions": { // the aliases',
    '  "paths": { "@/*": ["./*"], "@pages/*": ["./e2e/pages/*"], },',
    '} }',
  ]);
  write(dir, 'playwright.config.ts', ["export default { use: { baseURL: 'http://localhost:1' } };"]);
  write(dir, 'a.spec.ts', [
    "import config from './playwright.config';",
    "import { login } from '@/pages/login.js';",
    '// http://localhost:2',
    "const base = process.env.PLAYWRIGHT_TEST_BASE_URL ?? 'http://localhost:3';",
    "test.use({ baseURL: 'http://localhost:4' });",
    "const api = await request.newContext({ baseURL: 'https://api.example.com' });",
    "test('t', async ({ page, baseURL }) => { await page.goto(`http://127.0.0.1:${PORT}/x`); });",
    'const PORT = 5;',
    'await page.goto(`http://localhost:${server.port}/`);',
    'await page.goto(process.env.OLD_URL);',
  ]);
  write(dir, 'pages/login.ts', ["export const login = 'http://localhost:6/login';", "export { home } from '@pages/home';"]);
  write(dir, 'e2e/pages/home.ts', ["export const home = 'http://localhost:7/';"]);
  write(dir, 'unrelated.ts', ["export const other = 'http://localhost:8';"]);
  const { mentions, unfollowed } = readSources([path.join(dir, 'a.spec.ts')], path.join(dir, 'playwright.config.ts'), {
    PLAYWRIGHT_TEST_BASE_URL: LANE,
    OLD_URL: 'http://localhost:9/',
  });
  assert.deepEqual(
    mentions.map(m => [path.relative(dir, m.file), m.line, m.url, m.base]),
    [
      ['a.spec.ts', 4, LANE, false],
      ['a.spec.ts', 5, 'http://localhost:4', false],
      ['a.spec.ts', 5, 'http://localhost:4', true],
      ['a.spec.ts', 6, 'https://api.example.com', false],
      ['a.spec.ts', 6, 'https://api.example.com', true],
      ['a.spec.ts', 7, 'http://127.0.0.1:5', false],
      ['a.spec.ts', 9, null, false],
      ['a.spec.ts', 10, 'http://localhost:9', false],
      ['pages/login.ts', 1, 'http://localhost:6', false],
      ['e2e/pages/home.ts', 1, 'http://localhost:7', false],
    ],
  );
  assert.deepEqual(unfollowed, []);
});

test('an address a source builds is read or reported as unreadable, and tests that only use baseURL name none', () => {
  const dir = tempDir('built');
  write(dir, 'package.json', ['{ "devDependencies": { "dayjs": "1" } }']);
  const read = (line: string) => {
    write(dir, 'a.spec.ts', [line]);
    const env = { APP_URL: 'http://localhost:9/', PLAYWRIGHT_TEST_BASE_URL: LANE };
    const { mentions, unfollowed } = readSources([path.join(dir, 'a.spec.ts')], null, env);
    return [...mentions.filter(m => !m.away).map(m => m.url), ...unfollowed.map(u => u.name)];
  };
  const cases: Record<string, (string | null)[]> = {
    'const { APP_URL } = process.env;': ['http://localhost:9'],
    "const { APP_URL = 'http://localhost:3' } = process.env;": ['http://localhost:9'],
    'const env = process.env;': ['http://localhost:9', LANE],
    "const PORT = 5; go('http://localhost:' + PORT);": ['http://localhost:5'],
    "go('http://localhost:' + (await port()));": [null],
    "go('http://' + host);": [null],
    "go(['http://localhost', port].join(':'));": [null],
    'const host = "localhost", port = 5; go(`http://${host}:${port}/`);': [null],
    "let port = 5; go('http://localhost:' + port);": [null],
    'http.get({ port: 5 }, done);': [null],
    'test.use({ baseURL: await start() });': [null],
    'const baseURL = await start();': [null],
    'test.use({ "baseURL": link });': [null],
    "test.use({ ['baseURL']: link });": [null],
    "const name = 'baseURL'; test.use({ [name]: link });": [null],
    'const own = {}; own.baseURL = link; test.use(own);': [null],
    'base.extend({ baseURL: [async ({}, use) => { await use(link); }, { option: true }] });': [null],
    'await page.goto(baseURL ? baseURL : link); expect(baseURL).toBe(link);': [],
    "test.use({ 'baseURL': process.env.PLAYWRIGHT_TEST_BASE_URL });": [LANE, LANE],
    "import { home } from '@pages/home';": ['@pages/home'],
    "import type { Home } from '@pages/home';": [],
    "import dayjs from 'dayjs'; import { randomUUID } from 'node:crypto';": [],
    "await page.goto('/'); await expect(link).toHaveAttribute('href', 'https://example.com/a');": [],
    'const make = (baseURL: string) => request.newContext({ baseURL });': [null],
    'const urls = read(); const api = await request.newContext({ baseURL: urls.baseURL });': [null],
    "test.use({ baseURL: 'http://localhost:5' }); request.newContext({ baseURL: config.baseURL });": [
      'http://localhost:5',
      'http://localhost:5',
      null,
    ],
    'request.newContext({ baseURL: test.info().project.use.baseURL });': [],
    "const urls = { baseURL: 'http://localhost:5' }; request.newContext({ baseURL: urls.baseURL });": [
      'http://localhost:5',
      'http://localhost:5',
    ],
    "test('t', async ({ baseURL }) => { const api = await request.newContext({ baseURL }); await api.get(`/items/${id}`); });":
      [],
    "expect(url.startsWith('https://')).toBe(true);": [],
  };
  for (const [line, expected] of Object.entries(cases)) assert.deepEqual(read(line), expected, line);
});

test("a baseURL is the tests' own only where Playwright may be given it, and is settled only by the one it stands for", () => {
  const read = (spec: string, env = '') => {
    const dir = tempDir('given');
    write(dir, 'a.spec.ts', [spec]);
    write(dir, 'env.ts', [env]);
    const { mentions } = readSources([path.join(dir, 'a.spec.ts')], null, { PLAYWRIGHT_TEST_BASE_URL: LANE });
    return mentions.filter(m => m.base).map(m => m.url);
  };
  const lane = 'process.env.PLAYWRIGHT_TEST_BASE_URL';
  const cases: [string, (string | null)[], string?][] = [
    ["axios.create({ baseURL: 'https://api.example.com' });", []],
    ['const ai = new OpenAI({ apiKey, baseURL: config.baseURL });', []],
    ['const baseURL = await start(); const api = axios.create({ baseURL });', []],
    ['const options = { baseURL: link }; const api = axios.create(options);', []],
    ['base.extend({ api: async ({}, use) => { await use(axios.create({ baseURL: link })); } });', []],
    ['axios.defaults.baseURL = link;', []],
    ["export const options = { baseURL: '/api' };", []],
    ["import { api } from './env';", [], 'export const baseURL = link; export const api = axios.create({ baseURL });'],
    ['const options = { baseURL: link }; const context = await browser.newContext({ ...options });', [null]],
    ['const context = await chromium.launchPersistentContext(dir, { baseURL: link });', [null]],
    ['const baseURL = await start(); axios.create({ baseURL }); test.use({ baseURL });', [null]],
    ['const baseURL = await start(); await page.goto(baseURL);', [null]],
    ["import { options } from './env';", [null], 'export const options = { baseURL: link };'],
    [`const baseURL = ${lane};\nrequest.newContext({ baseURL });`, [LANE]],
    [`const baseURL = ${lane};\nrequest.newContext({ baseURL });\nrequest.newContext({ baseURL: cfg.baseURL });`, [LANE, null]],
    [`let cfg = { baseURL: ${lane} };\ncfg = load();\nrequest.newContext({ baseURL: cfg.baseURL });`, [LANE, null]],
    ["import { baseURL } from './env'; request.newContext({ baseURL });", [LANE], `export const baseURL = ${lane};`],
    [
      "import env from './env'; request.newContext({ baseURL: env.baseURL });",
      [LANE],
      `const baseURL = ${lane};\nexport default { baseURL };`,
    ],
    [
      "import { remote } from './env'; request.newContext({ baseURL: remote.baseURL });",
      [null, LANE],
      `export const local = { baseURL: ${lane} };\nexport const remote = load();`,
    ],
  ];
  for (const [spec, expected, env] of cases) assert.deepEqual(read(spec, env), expected, `${spec} ${env ?? ''}`);
});

test('a path is known to open baseURL only where a call writes it out, at the place Playwright gives that call', () => {
  const dir = tempDir('opened');
  const file = path.join(dir, 'a.spec.ts');
  const read = (source: string) => {
    fs.writeFileSync(file, source);
    return readSources([file], null, {}).opens.map(o => [o.path, o.at.replace(`${file}:`, ''), o.column]);
  };
  const cases: Record<string, (string | number | null)[][]> = {
    "page.goto('/'); request.post(`/a?b=1#c`, { data });": [
      ['/', '1', 6],
      ['/a?b=1#c', '1', 25],
    ],
    '\n  await request\n    .get(\n      "items",\n    );': [['items', '3', 6]],
    "page.addScriptTag({ path: 'a.js' });": [[null, '1', 6]],
    "page.goto(link.href); // was page.goto('/')": [['/', '1', 35]],
    "page.goto('/' + page1);": [],
    'page.goto(`/items/${id}`);': [],
    'page.goto(LOGIN);': [],
    "page.goto(old ? '/' : link.href);": [],
    "page.goto('//localhost:3000/');": [],
    "page.goto('localhost:3000/');": [],
    "page.goto('http://localhost:3000/');": [],
    "page.addScriptTag({ url: link.href, type: 'module' });": [],
  };
  for (const [source, expected] of Object.entries(cases)) assert.deepEqual(read(source), expected, source);
});

test('a large file on one line is read at once, and reading stops at a file past the limit and names it', () => {
  const json = path.join(tempDir('large'), 'icons.json');
  const icons = Array.from({ length: 9000 }, (_, i) => `https://cdn.example.com/icons/${String(i)}.svg?width=64`);
  fs.writeFileSync(json, JSON.stringify(icons));
  const from = process.cpuUsage();
  assert.equal(readSources([json], null, {}).cutAt, null);
  assert.ok(process.cpuUsage(from).user < 4_000_000);
  fs.writeFileSync(json, JSON.stringify('x'.repeat(5_000_000)));
  assert.equal(readSources([json], null, {}).cutAt, json);
});

test("only another worktree's copy of what the lane serves is called wrong, and any other server can't be told", async () => {
  const root = fs.realpathSync(tempDir('servers'));
  const git = (dir: string, ...args: string[]) => {
    const who = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];
    assert.equal(spawnSync('git', ['-C', dir, ...who, ...args]).status, 0);
  };
  const [main, mine, api] = ['main', 'mine', 'api'].map(name => path.join(root, name)) as [string, string, string];
  for (const dir of [main, api]) {
    fs.mkdirSync(path.join(dir, 'web'), { recursive: true });
    git(dir, 'init', '-q');
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'app');
  }
  git(main, 'worktree', 'add', '-q', mine);
  const LANE_PORT = 41300;
  const judge = async (command: string, folder: string, ppid = 1, own = 'vite', beside = 0, answers = true) => {
    const servers: Record<number, { port: number; folder: string; command: string; ppid: number }> = {
      6: { port: beside, folder: mine, command: 'node site.mjs', ppid: 1 },
      7: { port: 3000, folder, command, ppid },
      8: {
        port: LANE_PORT,
        folder: mine,
        command: `/usr/bin/node ${mine}/node_modules/.bin/${own} --port 41300 --host 127.0.0.1`,
        ppid: 1,
      },
      9: { port: 0, folder: mine, command: 'node playwright test', ppid: 1 },
    };
    const on = (port: number) => [6, 7, 8].filter(pid => servers[pid]?.port === port);
    const system: ServiceSystem = {
      ...realServiceSystem,
      listeningTogether: ports => Promise.resolve(new Map(ports.map(port => [port, on(port)]))),
      foldersTogether: pids => Promise.resolve(new Map(pids.map(pid => [pid, servers[pid]?.folder ?? '/']))),
      listeners: on,
      processes: {
        startTimes: () => new Map(),
        info: pid => servers[pid] && { pid, start: 'Mon Oct 12 08:00:00 2026', ...servers[pid] },
        cwd: pid => servers[pid]?.folder,
      },
    };
    const site = { worktree: mine, runner: 9, services: [{ name: 'web', port: LANE_PORT }] };
    return (await judgeAddress(system, site, 'http://localhost:3000', () => Promise.resolve(answers))).kind;
  };
  assert.equal(await judge('node node_modules/.bin/vite', main), 'elsewhere');
  const vite = path.join(main, 'node_modules', 'vite', 'bin', 'vite.js');
  write(path.dirname(vite), 'vite.js', ['']);
  fs.mkdirSync(path.join(main, 'node_modules', '.bin'));
  fs.symlinkSync(vite, path.join(main, 'node_modules', '.bin', 'vite'));
  fs.symlinkSync(path.join(main, 'node_modules'), path.join(mine, 'node_modules'));
  assert.equal(
    await judge('node node_modules/.bin/vite', main),
    'elsewhere',
    "with this worktree's node_modules linked to main's",
  );
  assert.equal(await judge('node node_modules/.bin/vite', mine), 'here');
  assert.equal(await judge('node mail.mjs 3000', main), 'cant-tell', 'a server the worktrees share');
  const real = 'vite --mode real';
  assert.equal(await judge('node node_modules/.bin/vite --mode=real -p 3000 --strictPort', main, 1, real), 'elsewhere');
  assert.equal(await judge('node node_modules/.bin/vite --mode mock', main, 1, real), 'cant-tell', 'another mode');
  assert.equal(await judge('node node_modules/.bin/vite --https', main), 'cant-tell', 'an option the lane has not');
  assert.equal(await judge('node node_modules/.bin/vite', main, 1, 'vite', 3000), 'cant-tell', "beside this worktree's own");
  assert.equal(await judge('node node_modules/.bin/vite', main, 1, 'vite', 0, false), 'silent', 'on another host of the port');
  assert.equal(await judge('node node_modules/.bin/vite', path.join(main, 'web')), 'cant-tell', 'another app of the repository');
  assert.equal(await judge('node node_modules/.bin/vite', api), 'cant-tell', "another repository's");
  assert.equal(await judge('node node_modules/.bin/vite', main, 9), 'cant-tell', 'started by the run itself');
  assert.equal(await judge('/Applications/Docker.app/Contents/MacOS/com.docker.backend services', main), 'cant-tell');
  assert.equal(await judge('caddy run', main), 'cant-tell');
  assert.equal(await judge('python3 server.py', '/'), 'cant-tell');
  assert.equal(await judge('ruby app.rb', os.homedir()), 'cant-tell');
});
