import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { parseProjectConfig } from '../../src/project/config.ts';
import { describeNext, whatsNext } from '../../src/up/next.ts';
import { tempDir } from '../support/fakes.ts';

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
      top,
      path.join(top, cwd),
      'lanes share it',
      ['a note'],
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

test('with nothing left to ask, up still warns about a database lanes share, beside the tests that may write to it', () => {
  const top = fs.realpathSync(tempDir('next'));
  fs.writeFileSync(path.join(top, 'package.json'), JSON.stringify({ scripts: { test: 'x' } }));
  const service = { type: 'web', start: 'x', ready: { kind: 'tcp' } };
  const raw = { web: { service: 'web' }, services: { web: service }, setup: { guide: 'none' } };
  const config = parseProjectConfig(raw, path.join(top, 'agentlane.json'));
  const next = whatsNext(config, top, top, 'lanes share it', []);
  assert.ok(next);
  assert.deepEqual(describeNext(next), [`run the project's tests in this lane: ${RUN}npm test`, 'database: lanes share it']);
  assert.equal(whatsNext(config, top, top, null, []), null);
});
