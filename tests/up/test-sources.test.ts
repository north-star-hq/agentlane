import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { ServiceSystem } from '../../src/services/system.ts';
import { realServiceSystem } from '../../src/services/system.ts';
import { judgeAddress } from '../../src/up/right-code.ts';
import { readMentions } from '../../src/up/test-sources.ts';
import { tempDir } from '../support/fakes.ts';

const LANE = 'http://localhost:41300/';

test("the addresses a test's files name are read as the run resolves them, through the files they import", () => {
  const dir = tempDir('sources');
  fs.mkdirSync(path.join(dir, 'pages'));
  const write = (name: string, lines: string[]) => {
    fs.writeFileSync(path.join(dir, name), `${lines.join('\n')}\n`);
  };
  write('playwright.config.ts', ["export default { use: { baseURL: 'http://localhost:1' } };"]);
  write('a.spec.ts', [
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
  write('pages/login.ts', ["export const login = 'http://localhost:6/login';"]);
  write('unrelated.ts', ["export const other = 'http://localhost:7';"]);
  const found = readMentions([path.join(dir, 'a.spec.ts')], path.join(dir, 'playwright.config.ts'), [dir], {
    PLAYWRIGHT_TEST_BASE_URL: LANE,
    OLD_URL: 'http://localhost:8/',
  });
  assert.deepEqual(
    found.map(m => [path.relative(dir, m.file), m.line, m.url, m.base]),
    [
      ['a.spec.ts', 4, LANE, false],
      ['a.spec.ts', 5, 'http://localhost:4', false],
      ['a.spec.ts', 5, 'http://localhost:4', true],
      ['a.spec.ts', 6, 'https://api.example.com', false],
      ['a.spec.ts', 7, 'http://127.0.0.1:5', false],
      ['a.spec.ts', 9, null, false],
      ['a.spec.ts', 10, 'http://localhost:8/', false],
      ['pages/login.ts', 1, 'http://localhost:6', false],
    ],
  );
});

test("an address served by a container engine, a proxy or a system folder is never called another folder's code", async () => {
  const worktree = tempDir('mine');
  const other = tempDir('other');
  const judge = async (command: string, folder: string) => {
    const system: ServiceSystem = {
      ...realServiceSystem,
      listeningTogether: () => Promise.resolve(new Map([[3000, [7]]])),
      foldersTogether: () => Promise.resolve(new Map([[7, folder]])),
      listeners: () => [7],
      processes: {
        startTimes: () => new Map(),
        info: pid => ({ pid, ppid: 1, start: 'Mon Oct 12 08:00:00 2026', command }),
        cwd: () => folder,
      },
    };
    return (await judgeAddress(system, { worktree, services: [] }, 'http://localhost:3000')).kind;
  };
  assert.equal(await judge('node node_modules/.bin/vite', other), 'elsewhere');
  assert.equal(await judge('node node_modules/.bin/vite', worktree), 'here');
  assert.equal(await judge('/Applications/Docker.app/Contents/MacOS/com.docker.backend services', other), 'cant-tell');
  assert.equal(await judge('caddy run', other), 'cant-tell');
  assert.equal(await judge('python3 server.py', '/'), 'cant-tell');
  assert.equal(await judge('ruby app.rb', os.homedir()), 'cant-tell');
});
