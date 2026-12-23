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
    const next = whatsNext(parseProjectConfig(config, path.join(top, 'agentlane.json')), top, path.join(top, cwd), ['a note']);
    assert.ok(next, name);
    assert.equal(next.tests, expected === null ? null : `${RUN}${expected}`, name);
    assert.ok(describeNext(next).includes('a note'), name);
  }
});
