import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { newRunId, readRuns, RUNS_KEPT, runsDir, withoutSecrets, writeRun, type RunRecord } from '../../src/up/runs.ts';
import { tempDir } from '../support/fakes.ts';

test('a run record holds no secret given on the command line, by option, assignment, URL, header, variable or shape', () => {
  const env = { STRIPE_SECRET_KEY: 'plain-looking-value', HOME: '/home/ada' };
  const cases: [string[], string[]][] = [
    [
      ['npx', 'playwright', 'test', '--grep', 'sign in'],
      ['npx', 'playwright', 'test', '--grep', 'sign in'],
    ],
    [
      ['seed', '--password', 'hunter2', '--user', 'ada'],
      ['seed', '--password', '[secret]', '--user', 'ada'],
    ],
    [
      ['seed', '--api-key=abc123'],
      ['seed', '--api-key=[secret]'],
    ],
    [
      ['env', 'AUTH_TOKEN=abc123', 'PORT=3000', 'npm', 'test'],
      ['env', 'AUTH_TOKEN=[secret]', 'PORT=3000', 'npm', 'test'],
    ],
    [
      ['psql', 'postgres://ada:hunter2@db:5432/app'],
      ['psql', 'postgres://ada:[secret]@db:5432/app'],
    ],
    [
      ['curl', '-H', 'Authorization: Bearer abc.def-123'],
      ['curl', '-H', 'Authorization: [secret] [secret]'],
    ],
    [
      ['run', 'plain-looking-value/1'],
      ['run', '[secret]/1'],
    ],
    [
      ['gh', 'ghp_0123456789abcdefghij'],
      ['gh', '[secret]'],
    ],
    [
      ['sh', '-c', 'DB_PASSWORD="a b" npm run e2e -- --token t0ps3cret'],
      ['sh', '-c', 'DB_PASSWORD=[secret] npm run e2e -- --token [secret]'],
    ],
    [
      ['git', 'checkout', '92cc58bc1ecb794e5bd8dc9fb1b61237ed8a266e'],
      ['git', 'checkout', '92cc58bc1ecb794e5bd8dc9fb1b61237ed8a266e'],
    ],
  ];
  for (const [argv, kept] of cases) assert.deepEqual(withoutSecrets(argv, env), kept);
});

test("a lane's folder keeps the newest runs and drops the rest, and other commands don't push out a test run", () => {
  const dir = tempDir('runs');
  const tree = { commit: null, dirty: null };
  for (let i = 0; i <= RUNS_KEPT + 3; i++) {
    const at = 1_700_000_000_000 + i;
    writeRun(dir, {
      ...{ version: 1, id: newRunId(at), lane: '0a1b2c3d', worktree: dir, cwd: dir, command: ['true'], commandExit: 0, exit: i },
      ...{
        startedAt: at,
        endedAt: at,
        tests: i === 0 ? 'Playwright' : null,
        verdict: 'unverified',
        reason: '',
        before: tree,
        after: tree,
      },
    } satisfies RunRecord);
  }
  const exits = readRuns(dir).map(run => run.exit);
  assert.deepEqual([exits.length, exits[0], exits.at(-2), exits.at(-1)], [RUNS_KEPT + 1, RUNS_KEPT + 3, 4, 0]);
  assert.equal(fs.readdirSync(runsDir(dir)).length, RUNS_KEPT + 1);
});
