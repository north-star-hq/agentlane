import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { newRunId, readRuns, RUNS_KEPT, runsDir, withoutSecrets, writeRun, type RunRecord } from '../../src/up/runs.ts';
import { tempDir } from '../support/fakes.ts';

test('a run record shows which tests a command ran, and hides every word that may hold a secret', () => {
  const cwd = tempDir('command');
  fs.writeFileSync(
    path.join(cwd, 'package.json'),
    JSON.stringify({ scripts: { e2e: 'playwright test', seed: 'node seed.mjs' } }),
  );
  fs.writeFileSync(path.join(cwd, 'a.spec.ts'), '');
  fs.writeFileSync(path.join(cwd, 'login.sh'), 'npx playwright test\n');
  const env = { STRIPE_SECRET_KEY: 'plain-looking-value', HOME: '/home/ada' };
  const cases: [string[], string][] = [
    [['npx', 'playwright', 'test', 'a.spec.ts:12', '--grep', 'sign in', '--project=web', '--headed', 'login'], ''],
    [['npm', 'run', 'e2e', '--', '--shard=1/3', '-g', 'sign in'], ''],
    [['xcodebuild', 'test', '-scheme', 'App', '-destination', 'platform=iOS Simulator,name=iPhone 17'], ''],
    [['env', 'PORT=3000', 'CI=1', 'NODE_ENV=test', 'npx', 'cypress', 'run'], ''],
    [['sh', '-c', 'npx playwright test --reporter=line | tail -3'], ''],
    [['npm', 'run', 'seed', '--', 'admin', 'hunter2'], 'npm run seed -- [secret] [secret]'],
    [['seed', '--password', 'hunter2', '--user', 'ada'], 'seed --password [secret] --user [secret]'],
    [['env', 'DB_PASS=hunter2', 'E2E_USER=ada', 'npm', 'test'], 'env DB_PASS=[secret] E2E_USER=[secret] npm test'],
    [['psql', 'postgres://ada:p@ss@db:5432/app'], 'psql postgres://[secret]@db:5432/[secret]'],
    [['curl', '-u', 'admin:hunter2', 'http://localhost:1/a?key=x'], 'curl -u [secret] http://localhost:1/a?[secret]'],
    [['curl', '-H', 'Cookie: theme=dark; session=abc', '-d', '{"password":"x"}'], 'curl -H Cookie: [secret] -d [secret]'],
    [['mysql', '-uroot', '-phunter2', 'shop'], 'mysql -u[secret] -p[secret] [secret]'],
    [
      ['npx', 'cypress', 'run', '--env', 'user=ada,password=x', '--key', 'a-b'],
      'npx cypress run --env user=[secret] --key [secret]',
    ],
    [['npx', 'cypress', 'run', '-b', 'chrome', '--config', 'viewportWidth=1280,viewportHeight=720'], ''],
    [['npx', 'cypress', 'run', '--record', '-k', 'a-b'], 'npx cypress run --record -k [secret]'],
    [['npx', 'cypress', 'run', '-c', 'retries=1,env.login=hunter2'], 'npx cypress run -c retries=[secret]'],
    [['npx', 'cypress', 'run', '--config', '{"env":{"login":"hunter2"}}'], 'npx cypress run --config [secret]'],
    [
      ['npx', 'percy', 'exec', '-t', 'hunter2', '--', 'vitest', '-t', 'adds a row'],
      'npx [secret] exec -t [secret] -- vitest -t adds a row',
    ],
    [['npx', 'playwright', 'test', '--grep', '{"login":"hunter2"}'], 'npx playwright test --grep [secret]'],
    [['docker', 'login', '-u', 'ada', '-p', 'test'], 'docker [secret] -u [secret] -p [secret]'],
    [['mysql', '-ppw', '-p1234'], 'mysql -p[secret] -p[secret]'],
    [['curl', '--basic', 'YWRhOmh1bnRlcjI=', '-u', 'ada=x'], 'curl --basic [secret] -u [secret]'],
    [['sh', 'login.sh', 'hunter2', '-g', 'hunter2'], 'sh login.sh [secret] -g [secret]'],
    [['pnpm', '-r', 'test'], ''],
    [['npm', 'run', 'e2e', '--', '--password', 'production'], 'npm run e2e -- --password [secret]'],
    [['npm', 'run', 'e2e', '--', '--password', '--hunter2'], 'npm run e2e -- --password [secret]'],
    [
      ['npx', 'playwright', 'test', '--clientKey', 'login', '--passWithNoTests', 'login'],
      'npx playwright test --clientKey [secret] --passWithNoTests login',
    ],
    [['curl', 'https://example.com/reset/huntertwo'], 'curl https://example.com/[secret]'],
    [['curl', 'http://localhost:3000/login', 'https://example.com/'], ''],
    [
      ['npx', 'playwright', 'test', '-g', 'opens https://h.example/reset/hunter2'],
      'npx playwright test -g opens https://h.example/[secret]',
    ],
    [
      ['docker', 'run', '--rm', 'img', '--password', 'my-test', 'my-test'],
      'docker run --rm [secret] --password [secret] [secret]',
    ],
    [['make', '-j4', 'e2e'], ''],
    [
      ['sh', '-c', 'curl -d @- http://h/a <<EOF\n{"login":"hunter2"}\nEOF\nnpm test'],
      'sh -c curl -d [secret] http://h/[secret] <<[secret]\n[secret]\nEOF\nnpm test',
    ],
    [['npx', 'playwright', 'test', 'plain-looking-value/1'], 'npx playwright test [secret]/1'],
    [['npx', 'playwright', 'test', '--grep', 'ghp_0123456789abcdefghij'], 'npx playwright test --grep [secret]'],
    [
      ['sh', '-c', 'DB_PASSWORD="a b" npm run e2e -- --token t0ps3cret && curl -u "a:b" http://localhost:1'],
      'sh -c DB_PASSWORD=[secret] npm run e2e -- --token [secret] && curl -u [secret] http://localhost:1',
    ],
  ];
  for (const [argv, shown] of cases)
    assert.equal(withoutSecrets(argv, env, cwd).join(' '), shown === '' ? argv.join(' ') : shown);
  const text = "tests/a.spec.ts:2 opened http://ada:hunter2@localhost:3000, and pid 7 answers there, and it isn't secret";
  assert.deepEqual(withoutSecrets([text], env), [text.replace('ada:hunter2', '[secret]')]);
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
