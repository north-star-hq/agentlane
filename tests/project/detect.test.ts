import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { CantWorkOut, workOutConfig, type WorkedOut } from '../../src/project/detect.ts';
import { rememberWorkedOut } from '../../src/project/other-configs.ts';
import { tempDir } from '../support/fakes.ts';

interface Project {
  dir: string;
  state: string;
  env: NodeJS.ProcessEnv;
  write: (files: Record<string, unknown>, at?: string) => void;
  git: (...args: string[]) => void;
  workOut: (at?: string) => WorkedOut;
  refusal: (at?: string) => CantWorkOut;
}

const VITE = { scripts: { dev: 'vite' }, devDependencies: { vite: '^8' } };

function project(t: TestContext, files: Record<string, unknown>): Project {
  const root = fs.realpathSync(tempDir('detect'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  const dir = path.join(root, 'repo');
  const bin = path.join(root, 'bin');
  const state = path.join(root, 'state');
  fs.mkdirSync(bin);
  for (const manager of ['npm', 'pnpm', 'yarn']) fs.writeFileSync(path.join(bin, manager), '#!/bin/sh\n', { mode: 0o755 });
  const env = { PATH: bin };
  const write = (given: Record<string, unknown>, at = dir) => {
    for (const [name, content] of Object.entries(given)) {
      fs.mkdirSync(path.dirname(path.join(at, name)), { recursive: true });
      fs.writeFileSync(path.join(at, name), typeof content === 'string' ? content : JSON.stringify(content));
    }
  };
  write({ ...files, '.gitignore': 'node_modules\n.env*\n!.env.example\n' });
  const git = (...args: string[]) => {
    const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];
    const run = spawnSync('git', ['-C', dir, ...identity, ...args], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
  };
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'start');
  const workOut = (at = dir) => workOutConfig(at, env, state);
  const refusal = (at = dir): CantWorkOut => {
    try {
      workOut(at);
    } catch (error) {
      assert.ok(error instanceof CantWorkOut, String(error));
      return error;
    }
    assert.fail(`up worked out a config in ${at}`);
  };
  return { dir, state, env, write, git, workOut, refusal };
}

function configOf(plan: WorkedOut): { start: string; cwd?: string; setup?: string; open: Record<string, string> } {
  const raw = plan.config({ path: '/', status: 200, host: null, again: true }) as {
    services: { web: { start: string; cwd?: string } };
    hooks?: { setup: string };
    setup: Record<string, string>;
  };
  const { start, cwd } = raw.services.web;
  return { start, ...(cwd === undefined ? {} : { cwd }), ...(raw.hooks ? { setup: raw.hooks.setup } : {}), open: raw.setup };
}

const FLAGS = '--port "$AGENTLANE_WEB_PORT" --strictPort --host 127.0.0.1';
const guarded = (install: string) => `[ -d node_modules ] || ${install} || { rm -rf node_modules; exit 1; }`;

const MANAGERS: [string, Record<string, unknown>, string, string][] = [
  ['package-lock.json', { 'package-lock.json': '{}' }, `exec npm run dev -- ${FLAGS}`, 'npm ci --no-audit --no-fund'],
  ['pnpm-lock.yaml', { 'pnpm-lock.yaml': '' }, `exec pnpm run dev ${FLAGS}`, 'pnpm install --frozen-lockfile'],
  ["Yarn 1's yarn.lock", { 'yarn.lock': '# yarn lockfile v1\n' }, `exec yarn run dev ${FLAGS}`, 'yarn install --frozen-lockfile'],
  [
    'no lockfile, which the install must not write',
    {},
    `exec npm run dev -- ${FLAGS}`,
    'npm install --no-package-lock --no-audit --no-fund',
  ],
];

for (const [what, lock, start, install] of MANAGERS) {
  test(`up runs and installs a project with the manager its lockfile names: ${what}`, t => {
    const found = configOf(project(t, { 'package.json': VITE, ...lock }).workOut());
    assert.equal(found.start, start);
    assert.equal(found.setup, guarded(install));
  });
}

test("up refuses two managers' lockfiles, and a manager that isn't installed, before anything runs", t => {
  const both = project(t, { 'package.json': VITE, 'package-lock.json': '{}', 'yarn.lock': '' });
  assert.match(both.refusal().message, /has yarn\.lock and package-lock\.json, which belong to different package managers/);
  const bun = project(t, { 'package.json': VITE, 'bun.lock': '' });
  assert.match(bun.refusal().message, /uses bun \(bun\.lock is its lockfile\), and there is no bun on the PATH/);
});

test("one app in a workspace starts from the root, and of several each is named and starts from its own folder, with the root's lockfile", t => {
  const p = project(t, {
    'package.json': { private: true, scripts: { dev: 'turbo run dev' }, devDependencies: { turbo: '2' } },
    'pnpm-lock.yaml': '',
    'apps/web/package.json': VITE,
    'packages/ui/package.json': { name: 'ui' },
  });
  const one = p.workOut();
  assert.equal(one.file, path.join(p.dir, 'agentlane.json'));
  assert.equal(configOf(one).cwd, 'apps/web');
  assert.equal(configOf(one).setup, guarded('pnpm install --frozen-lockfile'));

  p.write({ 'turbo.json': { tasks: { dev: { dependsOn: ['^build'] } } } });
  assert.match(p.refusal().found, /turbo run dev/, "turbo builds the app's packages first, which up would skip");
  fs.rmSync(path.join(p.dir, 'turbo.json'));

  p.write({ 'apps/api/package.json': { scripts: { dev: 'tsx watch src/index.ts' } } });
  const refused = p.refusal();
  assert.match(
    refused.found,
    /several things to start: apps\/api \(dev: `tsx watch src\/index\.ts`\), apps\/web \(dev: `vite`\)/,
  );
  assert.ok(refused.fix.includes(`up --worktree ${p.dir}/apps/web`), refused.fix);
  const web = p.workOut(path.join(p.dir, 'apps/web'));
  assert.equal(web.file, path.join(p.dir, 'apps/web/agentlane.json'));
  assert.equal(configOf(web).setup, `cd ../.. && { ${guarded('pnpm install --frozen-lockfile')}; }`);
  assert.match(web.notes.join('\n'), /up starts only this server\. The project also has apps\/api/);
});

const OWN_SERVERS: [string, Record<string, unknown>, RegExp][] = [
  [
    'a port in its code',
    { 'package.json': { scripts: { dev: 'node server.js' } }, 'server.js': 'app.listen(3000)' },
    /server\.js listens on port 3000/,
  ],
  [
    'built output',
    { 'package.json': { scripts: { start: 'node dist/main.js' }, dependencies: { express: '5' } } },
    /dist\/main\.js isn't here/,
  ],
  [
    'no sign of a server',
    { 'package.json': { scripts: { start: 'node bot.js' } }, 'bot.js': 'client.login()' },
    /nothing in bot\.js .* serves a web app/,
  ],
  ['no script', { 'package.json': { scripts: { test: 'jest' } } }, /no dev, develop, start or serve script/],
  ['another language', { 'manage.py': '' }, /no package\.json .* only manage\.py \(Python\)/],
];

for (const [what, files, found] of OWN_SERVERS) {
  test(`up refuses a project with ${what} and says so`, t => {
    assert.match(project(t, files).refusal().message, found);
  });
}

test("a server that reads its port from a variable of its own gets the lane's port in that one", t => {
  const p = project(t, {
    'package.json': { scripts: { dev: 'node server.js' } },
    'server.js': 'createServer().listen(process.env.API_PORT ?? 3000)',
  });
  assert.equal(configOf(p.workOut()).start, 'API_PORT="$AGENTLANE_WEB_PORT" exec npm run dev');
});

const USES_DATA: [string, Record<string, unknown>][] = [
  ['a package', { 'package.json': { ...VITE, dependencies: { 'drizzle-orm': '1' } } }],
  ['a schema', { 'package.json': VITE, 'prisma/schema.prisma': '' }],
  ['code that reads its URL', { 'package.json': VITE, 'src/db.ts': 'connect(process.env.DATABASE_URL)' }],
  ['a compose file', { 'package.json': VITE, 'compose.yaml': 'services:\n  db:\n    image: "postgres:17"\n' }],
  ['a server the app sends its requests to', { 'package.json': VITE, 'vite.config.ts': 'target: "http://localhost:8080"' }],
  ['an API whose address it reads', { 'package.json': VITE, 'src/api.ts': 'fetch(import.meta.env.VITE_API_URL)' }],
];

for (const [what, files] of USES_DATA) {
  test(`a project shows that lanes may share its data: ${what}`, t => {
    assert.equal(configOf(project(t, files).workOut()).open.database, 'open');
  });
}

test('an env file is read for its names and never its values, also the one only the main checkout has, which up names and leaves there', t => {
  const p = project(t, { 'package.json': VITE });
  assert.deepEqual(configOf(p.workOut()).open, { database: 'none', signin: 'none', guide: 'open' });
  p.write({
    '.env.local': 'POSTGRES_URL=postgres://hidden-value\nexport AUTH_SECRET="hidden-value"\n',
    '.env.production': 'A=1',
  });
  const branch = path.join(path.dirname(p.dir), 'branch');
  p.git('worktree', 'add', '-q', branch, '-b', 'branch');
  const plan = p.workOut(branch);
  assert.deepEqual(configOf(plan).open, { database: 'open', signin: 'open', guide: 'open' });
  assert.deepEqual(plan.missingEnv, [
    { file: path.join(branch, '.env.local'), from: path.join(p.dir, '.env.local'), example: false },
  ]);
  assert.match(plan.notes.join('\n'), /branch\/\.env\.local is missing here[\s\S]*cp /);
  assert.doesNotMatch(JSON.stringify([plan, plan.config({ path: '/', status: 200, host: null, again: true })]), /hidden-value/);
  assert.equal(fs.existsSync(path.join(branch, '.env.local')), false);
  fs.copyFileSync(path.join(p.dir, '.env.local'), path.join(branch, '.env.local'));
  assert.deepEqual(p.workOut(branch).missingEnv, []);
});

test("up never guesses when the default branch or another worktree has a config, and an unchanged guess of up's there doesn't count", t => {
  const p = project(t, { 'package.json': VITE });
  const branch = path.join(path.dirname(p.dir), 'branch');
  p.git('worktree', 'add', '-q', branch, '-b', 'branch');
  const file = path.join(p.dir, 'agentlane.json');

  const guess = { web: { service: 'web' }, services: {} };
  p.write({ 'agentlane.json': guess });
  rememberWorkedOut(p.state, file, guess);
  p.workOut(branch);
  p.write({ 'agentlane.json': { ...guess, resources: {} } });
  const changed = p.refusal(branch);
  assert.ok(changed.found.includes(file), changed.found);
  assert.ok(changed.fix.startsWith(`cp ${file} ${branch}/agentlane.json`), changed.fix);

  p.git('add', '-A');
  p.git('commit', '-qm', 'config');
  const committed = p.refusal(branch);
  assert.match(committed.found, /the main branch has agentlane\.json/);
  const [command = ''] = committed.fix.split('   ');
  assert.equal(spawnSync('sh', ['-c', command]).status, 0, command);
  assert.equal(fs.existsSync(path.join(branch, 'agentlane.json')), true, 'the command up gives brings the config here');
});

test('up names a config elsewhere in this worktree rather than write a second one for its one lane', t => {
  const p = project(t, { 'apps/a/package.json': VITE, 'apps/a/agentlane.json': '{}', 'apps/b/package.json': VITE });
  const refused = p.refusal(path.join(p.dir, 'apps/b'));
  assert.match(refused.found, /this worktree has apps\/a\/agentlane\.json/);
  assert.ok(refused.fix.includes(`up --worktree ${p.dir}/apps/a`), refused.fix);
});

test("up doesn't guess where git can't read the repository, since a config elsewhere would go unseen", t => {
  const p = project(t, { 'package.json': VITE });
  fs.rmSync(path.join(p.dir, '.git', 'HEAD'));
  assert.match(p.refusal().found, /git can't read the repository at .*repo/);
});

test('up works out a project in no repository, its database included', t => {
  const p = project(t, { 'package.json': VITE, 'src/db.ts': 'connect(process.env.DATABASE_URL)' });
  fs.rmSync(path.join(p.dir, '.git'), { recursive: true });
  assert.equal(configOf(p.workOut()).open.database, 'open');
});
