import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { readCommand } from '../../src/up/test-command.ts';
import { tempDir } from '../support/fakes.ts';

const PLAYWRIGHT = 'Playwright';
const SESSION = 'a session';

/** What a command is read as: the runners it names, else what may run tests unseen, else null. */
function read(command: readonly string[], cwd: string): string | null {
  const { playwright, unreadable, opaque, session } = readCommand(command, cwd);
  if (session) return SESSION;
  const names = [...(playwright ? [PLAYWRIGHT] : []), ...unreadable, ...(opaque === null ? [] : [opaque])];
  return names.length > 0 ? names.join('+') : null;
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
    'check:web': 'npm --prefix web run check',
    'test:api': 'node check.mjs',
    loop: 'npm run loop',
    'build:e2e': 'node check.mjs',
    'db:test:reset': 'node check.mjs',
    'test:up': 'docker compose up -d',
    'seed:e2e': 'playwright test seed.spec.ts',
  };
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ scripts }));
  fs.mkdirSync(path.join(cwd, 'web'));
  fs.writeFileSync(
    path.join(cwd, 'web', 'package.json'),
    JSON.stringify({ scripts: { go: 'vitest run', check: 'playwright test' } }),
  );
  fs.writeFileSync(path.join(cwd, 'ci.sh'), '#!/bin/sh\n# npx cypress run\nnpx playwright test\n', { mode: 0o755 });
  fs.writeFileSync(path.join(cwd, 'seed.mjs'), '');
  fs.writeFileSync(path.join(cwd, 'smoke.mjs'), '');
  for (const file of ['tests/seed.mjs', 'tests/globalSetup.mjs', 'dev/tests/smoke.mjs']) {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), '');
  }
  fs.writeFileSync(path.join(cwd, 'setup.sh'), 'npm run build\n');
  fs.writeFileSync(path.join(cwd, 'pnpm-workspace.yaml'), 'packages: [web]\n');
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
    'npm run check:web': PLAYWRIGHT,
    'npm run test:api': 'the test:api script',
    'npm run build:e2e': null,
    'npm run db:test:reset': null,
    'npm run test:up': null,
    'npm run seed:e2e': PLAYWRIGHT,
    'node tests/seed.mjs': null,
    'node tests/globalSetup.mjs': null,
    'node dev/tests/smoke.mjs': 'dev/tests/smoke.mjs',
    'make seed-test': null,
    'make e2e': 'make e2e',
    'npx nx e2e web': 'nx e2e',
    'npx nx run dev-portal:e2e': 'nx dev-portal:e2e',
    'pnpm --filter other test:setup': null,
    'pnpm --filter web e2e': 'the e2e script',
    'pnpm -r e2e': `${PLAYWRIGHT}+the e2e script`,
    'npm run e2e --workspaces': `${PLAYWRIGHT}+the e2e script`,
    'pnpm -w test': PLAYWRIGHT,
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
    'docker run --rm mcr.microsoft.com/playwright npx playwright test': 'Playwright in a container',
    'docker run --rm img --password my-test': null,
    'docker compose run db': null,
    'docker exec my-test-db psql': null,
    'yarn workspace web go': 'Vitest',
    'yarn workspace web cypress run': 'Cypress',
    'yarn workspace other cypress run': 'Cypress',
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
  for (const [command, expected] of Object.entries(cases)) assert.equal(read(command.split(' '), cwd), expected, command);
  const inShell: Record<string, string | null> = {
    'cd web && npm run go': 'Vitest',
    'cd web && pnpm -w test': PLAYWRIGHT,
    'npx playwright test && node smoke.mjs': `${PLAYWRIGHT}+smoke.mjs`,
    'npx playwright test && docker compose run e2e': `${PLAYWRIGHT}+docker e2e`,
    './setup.sh && npx playwright test': PLAYWRIGHT,
    './setup.sh': './setup.sh (a shell script)',
  };
  for (const [script, expected] of Object.entries(inShell)) assert.equal(read(['sh', '-c', script], cwd), expected, script);
});
