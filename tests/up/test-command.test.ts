import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { readCommand } from '../../src/up/test-command.ts';
import { tempDir } from '../support/fakes.ts';

const PLAYWRIGHT = 'Playwright';
const SESSION = 'a session';

/** What a command is read as: the runners it names, else what may run tests unseen, else null. */
function read(command: string, cwd: string): string | null {
  const { playwright, unreadable, opaque, session } = readCommand(command.split(' '), cwd);
  if (session) return SESSION;
  const names = [...(playwright ? [PLAYWRIGHT] : []), ...unreadable];
  return names.length > 0 ? names.join('+') : opaque;
}

test("a command is read as a test run by its runner, through the project's package scripts, shell scripts and wrappers", () => {
  const cwd = tempDir('commands');
  const scripts = {
    build: 'vite build',
    test: 'npm run build && npm run e2e',
    e2e: 'cross-env CI=1 playwright test',
    all: 'concurrently "npm run dev" "npm:component"',
    component: 'cypress run --component',
    check: 'node check.mjs',
    'test:api': 'node check.mjs',
    loop: 'npm run loop',
  };
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ scripts }));
  fs.mkdirSync(path.join(cwd, 'web'));
  fs.writeFileSync(path.join(cwd, 'web', 'package.json'), JSON.stringify({ scripts: { go: 'vitest run' } }));
  fs.writeFileSync(path.join(cwd, 'ci.sh'), '#!/bin/sh\n# npx cypress run\nnpx playwright test\n', { mode: 0o755 });
  fs.writeFileSync(path.join(cwd, 'seed.mjs'), '');
  const cases: Record<string, string | null> = {
    'npx playwright test --project=web': PLAYWRIGHT,
    'npx -y playwright@latest test': PLAYWRIGHT,
    'node node_modules/@playwright/test/cli.js test': PLAYWRIGHT,
    'npx playwright test --list': null,
    'npx playwright install chromium': null,
    'npm test': PLAYWRIGHT,
    'pnpm e2e': PLAYWRIGHT,
    'yarn playwright test': PLAYWRIGHT,
    'bun run test': PLAYWRIGHT,
    'npm run e2e -- --list': null,
    'npm run all': 'Cypress',
    'npm --prefix web run go': 'Vitest',
    'npm run build': null,
    'npm run check': null,
    'npm run test:api': 'the test:api script',
    'pnpm --filter web e2e': 'the e2e script',
    'npm run loop': null,
    './ci.sh': PLAYWRIGHT,
    'sh missing.sh': null,
    'agentlane exec -- npx cypress run': 'Cypress',
    'npx cypress@15 run': 'Cypress',
    'npx cypress install': null,
    'maestro test .maestro/home.yaml': 'Maestro',
    'npx turbo run test': 'turbo test',
    'node seed.mjs': null,
    'python3 -m pytest': 'pytest',
    'xcodebuild build': null,
    'uv run pytest': 'pytest',
    'uv run tests/e2e.py': 'uv tests/e2e.py',
    'bundle exec rspec': 'RSpec',
    'npx percy exec -- cypress run': 'Cypress',
    'docker compose run --rm e2e': 'docker e2e',
    'docker run --rm mcr.microsoft.com/playwright npx playwright test': PLAYWRIGHT,
    'docker compose run db': null,
    'docker exec my-test-db psql': null,
    'yarn workspace web go': 'Vitest',
    'yarn workspace web cypress run': 'Cypress',
    'pnpm --filter=web go': 'Vitest',
    'pnpm --filter other cy:run': 'the cy:run script',
    'npx ng e2e': 'the Angular CLI',
    'npx ng build': null,
    'npm install vitest': null,
    'git checkout -- jest': null,
    'gh workflow run e2e.yml': null,
    'ls tests': null,
    'curl http://localhost:3000/test': null,
    'playwright-cli goto http://localhost:3000': null,
    zsh: SESSION,
    'claude -p test': SESSION,
  };
  for (const [command, expected] of Object.entries(cases)) assert.equal(read(command, cwd), expected, command);
  assert.equal(readCommand(['sh', '-c', 'cd web && npm run go'], cwd).unreadable.join(), 'Vitest');
});
