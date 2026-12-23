import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { PartStatus } from '../../src/agents/setup-status.ts';
import { parseProjectConfig } from '../../src/project/config.ts';
import { describeNext, type Ready, whatsNext } from '../../src/up/next.ts';
import { tempDir } from '../support/fakes.ts';

const SHARED: PartStatus = { part: 'database', name: 'database', status: 'open', detail: 'lanes share it', fix: '' };
const GUIDE: PartStatus = { part: 'guide', name: 'guide', status: 'open', detail: 'none yet', fix: '' };

const ready = (top: string, setup: PartStatus[], over: Partial<Ready> = {}): Ready => ({
  top,
  cwd: top,
  env: {},
  setup,
  advice: null,
  notes: [],
  ...over,
});

const RUN = 'node_modules/.bin/agentlane exec -- ';

/** The files of a repository, where its app is, where the agent is, and the tests it is told to run. */
const CASES: [string, Record<string, unknown>, string, string, string | null][] = [
  ['npm', { 'package.json': { scripts: { test: 'node --test' } } }, '.', '.', 'npm test'],
  ['pnpm', { 'package.json': { scripts: { test: 'vitest' } }, 'pnpm-lock.yaml': '' }, '.', '.', 'pnpm test'],
  ['from below', { 'package.json': { scripts: { test: 'x' } }, 'yarn.lock': '' }, '.', 'src/lib', 'yarn --cwd ../.. test'],
  [
    'an app of a monorepo, whose top has tests of its own',
    {
      'package.json': { scripts: { test: 'all' } },
      'package-lock.json': '',
      'apps/web/package.json': { scripts: { test: 'x' } },
    },
    'apps/web',
    '.',
    'npm --prefix apps/web test',
  ],
  [
    'a database reset, a watcher and an install before the tests',
    {
      'package.json': {
        scripts: {
          'test:db:reset': 'prisma migrate reset --force',
          'test:watch': 'vitest',
          'e2e:install': 'x',
          'test:unit': 'x',
        },
      },
    },
    '.',
    '.',
    'npm run test:unit',
  ],
  ['no script known to run the tests once', { 'package.json': { scripts: { 'test:db:reset': 'x' } } }, '.', '.', null],
  [
    'tests that watch',
    { 'package.json': { scripts: { test: 'jest --watch', 'test:ci': 'jest --ci' } } },
    '.',
    '.',
    'npm run test:ci',
  ],
  ['only end-to-end tests', { 'package.json': { scripts: { 'test:e2e': 'playwright test' } } }, '.', '.', 'npm run test:e2e'],
  [
    "npm init's placeholder",
    { 'package.json': { scripts: { test: 'echo "Error: no test specified" && exit 1' } } },
    '.',
    '.',
    null,
  ],
];

test('up names the command that runs the tests of the app it started, from the folder the agent is in', () => {
  for (const [name, files, app, cwd, expected] of CASES) {
    const top = fs.realpathSync(tempDir('next'));
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(top, file)), { recursive: true });
      fs.writeFileSync(path.join(top, file), typeof content === 'string' ? content : JSON.stringify(content));
    }
    fs.mkdirSync(path.join(top, cwd), { recursive: true });
    const service = { type: 'web', start: 'x', cwd: app, ready: { kind: 'tcp' } };
    const config = { web: { service: 'web' }, services: { web: service }, setup: { guide: 'open' } };
    const next = whatsNext(
      parseProjectConfig(config, path.join(top, 'agentlane.json')),
      ready(top, [SHARED, GUIDE], { cwd: path.join(top, cwd), notes: ['a note'] }),
    );
    assert.ok(next, name);
    assert.equal(next.tests, expected === null ? null : `${RUN}${expected}`, name);
    assert.deepEqual(
      describeNext(next).slice(0, 3 - (expected === null ? 1 : 0)),
      [
        ...(expected === null ? [] : [`run the project's tests in this lane: ${RUN}${expected}`]),
        'database: lanes share it',
        'a note',
      ],
      name,
    );
  }
});

test('with nothing left to ask, up still warns about a database lanes share, until only its mark is left', () => {
  const top = fs.realpathSync(tempDir('next'));
  fs.writeFileSync(path.join(top, 'package.json'), JSON.stringify({ scripts: { test: 'x' } }));
  const service = { type: 'web', start: 'x', ready: { kind: 'tcp' } };
  const raw = { web: { service: 'web' }, services: { web: service }, setup: { database: ['KV_URL'] } };
  const config = parseProjectConfig(raw, path.join(top, 'agentlane.json'));
  const next = whatsNext(config, ready(top, [{ ...SHARED, status: 'shared' }]));
  assert.ok(next);
  const [tests, database, ...more] = describeNext(next);
  assert.equal(tests, `run the project's tests in this lane: ${RUN}npm test`);
  assert.match(database ?? '', /^database: this project's lanes use KV_URL together/);
  assert.deepEqual(more, []);
  assert.equal(whatsNext(config, ready(top, [{ ...SHARED, stale: true }])), null);
});

test('once an agent is connected, a yes to finishing the setup leads to the setup skill and not to init', () => {
  const top = fs.realpathSync(tempDir('next'));
  const service = { type: 'web', start: 'x', ready: { kind: 'tcp' } };
  const config = parseProjectConfig(
    { web: { service: 'web' }, services: { web: service }, setup: { guide: 'open' } },
    path.join(top, 'agentlane.json'),
  );
  const yes = () => whatsNext(config, ready(top, [GUIDE]))?.afterYes;
  assert.equal(yes(), 'node_modules/.bin/agentlane init --all');
  fs.mkdirSync(path.join(top, '.codex'));
  fs.writeFileSync(path.join(top, '.codex/config.toml'), '[mcp_servers.agentlane]\ncommand = "sh"\n');
  assert.equal(yes(), 'node_modules/.bin/agentlane skills get setup');
});
