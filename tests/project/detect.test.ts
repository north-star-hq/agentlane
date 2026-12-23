import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  CantWorkOut,
  readProject,
  workOutIos,
  workOutWeb,
  type WorkedOut,
  type WorkedOutIos,
} from '../../src/project/detect.ts';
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
  const workOut = (at = dir) => workOutWeb(readProject(at, env, state));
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
    'a package-lock.json whose workspaces may have a node_modules, which npm ci would delete',
    { 'package.json': { ...VITE, workspaces: ['packages/*'] }, 'package-lock.json': '{}' },
    `exec npm run dev -- ${FLAGS}`,
    'npm install --no-save --no-audit --no-fund',
  ],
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

test('up installs a Yarn 4 project with no lockfile by a command it has, and takes back both things a failed one leaves', t => {
  const p = project(t, { 'package.json': { ...VITE, packageManager: 'yarn@4.9.2' } });
  assert.equal(
    configOf(p.workOut()).setup,
    '[ -d node_modules ] || [ -f .pnp.cjs ] || yarn install --no-immutable || { rm -rf node_modules .pnp.cjs; exit 1; }',
  );
});

test('a script whose name has a space is the one that runs, and not the one its first word names', t => {
  const scripts = { dev: 'npm run "web local"', 'web local': 'vite', web: 'prisma db push' };
  const plan = project(t, { 'package.json': { ...VITE, scripts } }).workOut();
  assert.equal(configOf(plan).start, `exec npm run 'web local' -- ${FLAGS}`);
  assert.equal(plan.runs, "npm run 'web local'");
});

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

  p.write({
    'apps/api/package.json': { scripts: { dev: 'tsx watch src/index.ts' } },
    'apps/api/src/index.ts': 'app.listen(4000)',
  });
  const refused = p.refusal();
  assert.match(
    refused.found,
    /several things to start: apps\/api \(dev: `tsx watch src\/index\.ts`, and apps\/api\/src\/index\.ts listens on port 4000[^)]*\), apps\/web \(dev: `vite`\)/,
  );
  assert.ok(refused.fix.includes(`up --worktree ${p.dir}/apps/web`), refused.fix);
  assert.doesNotMatch(refused.fix, /up --worktree \S+apps\/api/, 'up names no step that it refuses again');
  const web = p.workOut(path.join(p.dir, 'apps/web'));
  assert.equal(web.file, path.join(p.dir, 'apps/web/agentlane.json'));
  assert.equal(configOf(web).setup, `cd ../.. && { ${guarded('pnpm install --frozen-lockfile')}; }`);
  assert.match(web.notes.join('\n'), /up starts only this server\. The project also has apps\/api/);
});

test("where an install up can't vouch for stops every app, up names it once and no app to start", t => {
  const p = project(t, {
    'package.json': { private: true, workspaces: ['apps/*'], scripts: { dev: 'turbo run dev', postinstall: 'sh setup.sh' } },
    'apps/admin/package.json': VITE,
    'apps/web/package.json': VITE,
  });
  const refused = p.refusal();
  assert.match(refused.found, /apps\/web \(dev: `vite`\); and installing the packages may run `sh setup\.sh`[^;]*$/);
  assert.doesNotMatch(refused.fix, /up --worktree/);
});

test("up doesn't ask for a change to the start script alone where it would then refuse the install", t => {
  const p = project(t, { 'package.json': { ...VITE, scripts: { dev: 'astro dev --port 3000' } } });
  assert.match(p.refusal().fix, /take the port out of that script.* and run \S+ up again/);
  p.write({ 'package.json': { ...VITE, scripts: { dev: 'astro dev --port 3000', postinstall: 'sh setup.sh' } } });
  const refused = p.refusal();
  assert.match(refused.found, /sets port 3000 itself.*; and installing the packages may run `sh setup\.sh`/);
  assert.doesNotMatch(refused.fix, /run \S+ up again/);
});

test("up refuses a script that an install would run in a repository inside this one, whose files git doesn't list", t => {
  const p = project(t, { 'package.json': { ...VITE, workspaces: ['packages/*'] } });
  const db = path.join(path.dirname(p.dir), 'db');
  p.write({ 'package.json': { scripts: { postinstall: 'prisma migrate deploy' } } }, db);
  p.git('-C', db, 'init', '-q');
  p.git('-C', db, 'add', '-A');
  p.git('-C', db, 'commit', '-qm', 'db');
  p.workOut();
  const unsafe = /`prisma migrate deploy` \(the postinstall script\) in packages\/db\/package\.json/;
  p.git('clone', '-q', db, path.join(p.dir, 'packages/db'));
  assert.match(p.refusal().found, unsafe);
  p.git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', db, 'packages/db');
  assert.match(p.refusal().found, unsafe);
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
  [
    'a job in it and a server package',
    { 'package.json': { scripts: { start: 'node digest.js' }, dependencies: { express: '5' } }, 'digest.js': 'mail.sendAll()' },
    /nothing in digest\.js or the files it loads .* serves a web app/,
  ],
  [
    'a launcher that runs other programs',
    {
      'package.json': { scripts: { dev: 'node dev.js' }, dependencies: { next: '16' } },
      'dev.js': "import { execSync } from 'node:child_process';\nexecSync('prisma migrate reset --force');\nserver.listen(port);",
    },
    /dev\.js can run other programs/,
  ],
  [
    "a file loaded first by a name in package.json's imports, which runs other programs",
    {
      'package.json': {
        ...VITE,
        scripts: { dev: "node --import '#first' node_modules/vite/bin/vite.js" },
        imports: { '#first': './migrate.mjs' },
      },
      'migrate.mjs': "import 'node:child_process'",
    },
    /migrate\.mjs can run other programs/,
  ],
  [
    "a file loaded first that isn't there to read",
    { 'package.json': { ...VITE, scripts: { dev: "node --import '#first' node_modules/vite/bin/vite.js" } } },
    /up can't find #first, which it runs before the server/,
  ],
  [
    'a file its dev server loads first that runs other programs',
    {
      'package.json': { ...VITE, scripts: { dev: 'node -r ./migrate.cjs node_modules/vite/bin/vite.js' } },
      'migrate.cjs': "require('node:child_process').execSync('prisma db push')",
    },
    /migrate\.cjs can run other programs/,
  ],
  [
    'a migration in the wrangler config its script names',
    {
      'package.json': { scripts: { dev: 'wrangler dev -c cloudflare/wrangler.toml' } },
      'cloudflare/wrangler.toml': '[build]\ncommand = "echo \\"tables\\" && prisma db push"\n',
    },
    /whose cloudflare\/wrangler\.toml runs `prisma db push` first/,
  ],
  [
    "a migration in the wrangler config above its app's folder",
    {
      'apps/api/package.json': { scripts: { dev: 'wrangler dev src/index.ts' } },
      'wrangler.toml': 'command = "tsc"\n[env.dev.build]\ncommand = "prisma db push"\n',
    },
    /whose \.\.\/\.\.\/wrangler\.toml runs `prisma db push` first/,
  ],
  [
    'a migration in its install',
    { 'package.json': { ...VITE, scripts: { dev: 'vite', postinstall: 'prisma generate && prisma migrate deploy' } } },
    /installing the packages may run `prisma migrate deploy` \(the postinstall script\) in package\.json/,
  ],
  [
    'a migration in a script that npm still runs on an install, though its name says publish',
    { 'package.json': { ...VITE, scripts: { dev: 'vite', prepublish: 'prisma migrate deploy' } }, 'package-lock.json': '{}' },
    /`prisma migrate deploy` \(the prepublish script\) in package\.json/,
  ],
  [
    'a migration in a manifest that starts with a byte order mark, which npm reads past',
    { 'package.json': `\uFEFF${JSON.stringify({ ...VITE, scripts: { dev: 'vite', postinstall: 'prisma migrate deploy' } })}` },
    /`prisma migrate deploy` \(the postinstall script\) in package\.json/,
  ],
  [
    'a migration in a manifest with a comment, which Bun reads',
    { 'package.json': VITE, 'packages/db/package.json': '{ // tables\n"scripts": { "postinstall": "prisma migrate deploy" }, }' },
    /`prisma migrate deploy` \(the postinstall script\) in packages\/db\/package\.json/,
  ],
  [
    "a migration in a workspace's install",
    {
      'package.json': { ...VITE, workspaces: ['packages/*'] },
      'packages/db/package.json': { scripts: { prepare: 'npm run push', push: 'prisma db push' } },
    },
    /installing the packages may run `prisma db push` \(the push script\) in packages\/db\/package\.json/,
  ],
  [
    "a migration in a pnpm workspace's install",
    {
      'package.json': VITE,
      'pnpm-lock.yaml': '',
      'pnpm-workspace.yaml': "packages: ['packages/*']\n",
      'packages/db/package.json': { scripts: { postinstall: 'prisma migrate deploy' } },
    },
    /`prisma migrate deploy` \(the postinstall script\) in packages\/db\/package\.json/,
  ],
  [
    'a manifest that only pnpm reads',
    {
      'package.json': VITE,
      'pnpm-lock.yaml': '',
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'packages/db/package.yaml': 'scripts:\n  postinstall: prisma migrate deploy\n',
    },
    /may run scripts in packages\/db\/package\.yaml, which up can't read/,
  ],
  [
    'an install script in a package that may not be one of its workspaces',
    { 'package.json': { ...VITE, workspaces: ['apps/*'] }, 'tools/x/package.json': { scripts: { postinstall: 'sh x.sh' } } },
    /`sh x\.sh` \(the postinstall script\) in tools\/x\/package\.json/,
  ],
  ['a PHP app beside Vite', { 'package.json': VITE, artisan: '' }, /artisan says this folder's app is in PHP/],
  ['a Go app beside Vite', { 'package.json': VITE, 'go.mod': '' }, /go\.mod says this folder's app is in Go/],
  ['no script', { 'package.json': { scripts: { test: 'jest' } } }, /no dev, develop, start or serve script/],
  ['another language', { 'manage.py': '' }, /no package\.json .* only manage\.py \(Python\)/],
];

for (const [what, files, found] of OWN_SERVERS) {
  test(`up refuses a project with ${what} and says so`, t => {
    assert.match(project(t, files).refusal().message, found);
  });
}

const STARTS: [string, Record<string, unknown>][] = [
  [
    'a wrangler config its script names, which only compiles',
    {
      'package.json': { scripts: { dev: 'wrangler dev --config cloudflare/wrangler.jsonc' } },
      'cloudflare/wrangler.jsonc': '{ // "command": "prisma db push"\n "build": { "command": "tsc" } }',
    },
  ],
  [
    'an install that generates code and wires up git hooks',
    {
      'package.json': {
        ...VITE,
        scripts: { dev: 'vite', postinstall: 'prisma generate', prepare: "svelte-kit sync || echo ''", preprepare: 'husky' },
      },
    },
  ],
  [
    'an install that writes its types under a variable of its own',
    {
      'package.json': {
        ...VITE,
        scripts: { dev: 'vite', postinstall: 'WRANGLER_LOG=warn npm run --silent types', types: 'wrangler types' },
      },
    },
  ],
  [
    'a list of Python packages beside a server of its own',
    { 'package.json': { scripts: { dev: 'next dev' }, dependencies: { next: '16' } }, 'requirements.txt': '' },
  ],
  [
    'its server in a file the script loads',
    {
      'package.json': { scripts: { dev: 'node index.js' } },
      'index.js': "import './src/app.js'",
      'src/app.ts': 'app.listen(port)',
    },
  ],
  [
    'its server behind a path alias of a tsconfig its own extends',
    {
      'package.json': { scripts: { dev: 'tsx watch src/index.ts' } },
      'tsconfig.json': '{\n  // shared\n  "extends": "./config/base.json",\n}',
      'config/base.json': { compilerOptions: { baseUrl: '..', paths: { '@/*': ['./src/*'] } } },
      'src/index.ts': "import { start } from '@/server';\nstart();",
      'src/server.ts': 'export const start = () => app.listen(process.env.PORT);',
    },
  ],
  [
    "its server behind an alias in package.json's imports",
    {
      'package.json': { scripts: { dev: 'node index.js' }, imports: { '#app/*': './src/*.js' } },
      'index.js': "import '#app/server'",
      'src/server.js': 'app.listen(process.env.PORT)',
    },
  ],
  [
    'a nodemon that runs index.js when nothing names another file',
    { 'package.json': { scripts: { dev: 'nodemon' } }, 'index.js': 'app.listen(process.env.PORT)' },
  ],
  [
    "a file named to nodemon that its config's own command only gets as an argument",
    {
      'package.json': { scripts: { dev: 'nodemon index.js' } },
      'nodemon.json': { exec: 'ts-node ./src/server.ts' },
      'index.js': "require('./build/server')",
      'src/server.ts': 'app.listen(process.env.PORT)',
    },
  ],
];

for (const [what, files] of STARTS) {
  test(`up starts a project with ${what}`, t => {
    assert.match(configOf(project(t, files).workOut()).start, /exec npm run dev/);
  });
}

const AROUND: [string, Record<string, unknown>][] = [
  ['loads env files for', { 'package.json': { scripts: { dev: 'dotenv -e .env -- turbo run dev' } } }],
  ['generates code before', { 'package.json': { scripts: { dev: 'turbo run codegen && turbo run dev' } } }],
  ['comes with another script beside', { 'package.json': { scripts: { dev: 'turbo run dev', predev: 'tsc' } } }],
  ['names another app than', { 'package.json': { scripts: { dev: 'turbo run dev --filter=api' } } }],
  [
    'runs a task that builds packages before',
    { 'package.json': { scripts: { dev: 'nx dev web' } }, 'nx.json': { targetDefaults: { dev: { dependsOn: ['^build'] } } } },
  ],
];

for (const [what, files] of AROUND) {
  test(`up doesn't drop what a repository's root script does: one that ${what} its one app is refused by name`, t => {
    const p = project(t, { ...files, 'apps/web/package.json': VITE });
    const refused = p.refusal();
    const { dev = '' } = (files['package.json'] as { scripts: Record<string, string> }).scripts;
    assert.ok(refused.found.includes(`\`${dev}\``), refused.found);
    assert.ok(refused.fix.includes(`up --worktree ${p.dir}/apps/web`), refused.fix);
  });
}

test('up reads a nodemon config named by its whole path, and what that runs', t => {
  const p = project(t, { 'server.js': 'app.listen(process.env.PORT)' });
  const config = path.join(path.dirname(p.dir), 'nodemon.json');
  p.write({ 'package.json': { scripts: { dev: `nodemon --config ${config} server.js` } } });
  fs.writeFileSync(config, '{"watch": ["src"]}');
  p.workOut();
  fs.writeFileSync(config, '{"events": {"start": "prisma db push"}}');
  assert.match(p.refusal().found, /nodemon config runs `prisma db push` on start/);
});

test('up starts nothing from a shell set to production, which the app would run with', t => {
  const p = project(t, { 'package.json': VITE });
  p.workOut();
  assert.throws(() => readProject(p.dir, { ...p.env, NODE_ENV: 'production' }, p.state), /this shell sets NODE_ENV=production/);
});

test("what up says and refuses never has a credential from the project's scripts, nor does a server's output it repeats", t => {
  const dev = 'DATABASE_URL=postgres://app:hidden-value@db.example.com/app node server.js';
  const p = project(t, { 'package.json': { scripts: { dev } }, 'server.js': 'app.listen(process.env.PORT)' });
  const plan = p.workOut();
  assert.equal(configOf(plan).open.database, 'open');
  assert.doesNotMatch(JSON.stringify([plan.guesses, plan.notes]), /hidden-value/);
  assert.doesNotMatch(plan.scrub(`> ${dev}\nrefused hidden-value`), /hidden-value/);
  p.write({ 'server.js': 'app.listen(3000)' });
  assert.doesNotMatch(p.refusal().message, /hidden-value/);
});

test("a server that reads its port from a variable of its own gets the lane's port in that one", t => {
  const p = project(t, {
    'package.json': { scripts: { dev: 'node server.js' } },
    'server.js': 'createServer().listen(process.env.API_PORT ?? 3000)',
  });
  assert.equal(configOf(p.workOut()).start, 'API_PORT="$AGENTLANE_WEB_PORT" exec npm run dev');
});

const USES_DATA: [string, Record<string, unknown>][] = [
  ['a package', { 'package.json': { ...VITE, dependencies: { 'drizzle-orm': '1' } } }],
  ['a package up has never heard of', { 'package.json': { ...VITE, dependencies: { '@acme/db': '1' } } }],
  [
    "a variable in the script's command",
    { 'package.json': { ...VITE, scripts: { dev: 'DATABASE_URL=postgres://localhost/app vite' } } },
  ],
  ['a tool in another script', { 'package.json': { ...VITE, scripts: { dev: 'vite', 'db:push': 'drizzle-kit push' } } }],
  ["Node's own database", { 'package.json': VITE, 'src/db.ts': "import { DatabaseSync } from 'node:sqlite'" }],
  ['a connection string of any name', { 'package.json': VITE, 'src/db.ts': 'connect(process.env.CONNECTION_STRING)' }],
  ['an address in code', { 'package.json': VITE, 'src/db.ts': "connect('mongodb+srv://db.example.com/app')" }],
  ['an env file for production alone', { 'package.json': VITE, '.env.production': 'MONGO_URL=x' }],
  ['a schema', { 'package.json': VITE, 'prisma/schema.prisma': '' }],
  ['code that reads its URL', { 'package.json': VITE, 'src/db.ts': 'connect(process.env.DATABASE_URL)' }],
  ['a compose file', { 'package.json': VITE, 'compose.yaml': 'services:\n  db:\n    image: "postgres:17"\n' }],
  ['a server the app sends its requests to', { 'package.json': VITE, 'vite.config.ts': 'target: "http://localhost:8080"' }],
  [
    'a server on this machine that nothing in the lane replaces',
    { 'package.json': VITE, 'vite.config.ts': 'proxy: { "/api": { target: process.env.API ?? "http://localhost:4000" } }' },
  ],
  ['a variable its env example writes with a colon', { 'package.json': VITE, '.env.example': 'DATABASE_URL: \n' }],
  [
    'an env file in a folder of the app that its script names',
    { 'package.json': { ...VITE, scripts: { dev: 'dotenv -e config/.env -- vite' } }, 'config/.env': 'JOBS=redis://localhost' },
  ],
  [
    'an env file of any name beside the app that its script names',
    { 'package.json': { ...VITE, scripts: { dev: 'dotenv -e dev -- vite' } }, dev: 'JOBS=redis://localhost' },
  ],
  [
    "an env file outside the app's folder that its script names",
    { 'package.json': { ...VITE, scripts: { dev: 'dotenv -e ../shared/.env -- vite' } } },
  ],
  [
    'a server on another machine that its proxy sends requests to',
    { 'package.json': VITE, 'vite.config.ts': "export default { server: { proxy: { '/api': 'https://api.example.org' } } }" },
  ],
  [
    'a server on another machine that its rewrites name by a constant',
    {
      'package.json': VITE,
      'next.config.js':
        "const API = 'https://api.example.org';\nconst rewrites = () => [{ source: '/api/:path*', destination: API }];",
    },
  ],
  ['an API whose address it reads', { 'package.json': VITE, 'src/api.ts': 'fetch(import.meta.env.VITE_API_URL)' }],
];

for (const [what, files] of USES_DATA) {
  test(`a project shows that lanes may share its data: ${what}`, t => {
    assert.equal(configOf(project(t, files).workOut()).open.database, 'open');
  });
}

test("a name in the code that is only a word, such as a type's, is no sign of a database", t => {
  const p = project(t, { 'package.json': VITE, 'worker.d.ts': 'type SQL = string;\ninterface Env { DB: D1Database }' });
  assert.equal(configOf(p.workOut()).open.database, undefined);
});

test('up reads the code of an app in a folder of examples, and not the examples beside an app', t => {
  const p = project(t, { 'examples/web/package.json': VITE, 'examples/web/db.ts': 'connect(process.env.DATABASE_URL)' });
  assert.equal(configOf(p.workOut(path.join(p.dir, 'examples/web'))).open.database, 'open');
  p.write({ 'package.json': VITE });
  assert.equal(configOf(p.workOut()).open.database, undefined);
});

test("an env file that can't be read counts as a database that lanes may share, and a redirect to the project's docs doesn't", t => {
  const p = project(t, {
    'package.json': VITE,
    'next.config.js': "const redirects = () => [{ source: '/docs', destination: 'https://docs.example.org' }];",
  });
  assert.equal(configOf(p.workOut()).open.database, undefined);
  fs.symlinkSync('not/mounted', path.join(p.dir, '.env'));
  assert.equal(configOf(p.workOut()).open.database, 'open');
});

test('an env file is read for its names and never its values, also the one only the main checkout has, which up names and leaves there', t => {
  const p = project(t, { 'package.json': VITE });
  const bare = p.workOut();
  assert.deepEqual(configOf(bare).open, { signin: 'none', guide: 'open' });
  assert.equal(bare.guesses.find(({ what }) => what === 'database')?.value, 'agentlane found no data the lanes share');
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

/** A repository whose default branch, develop, has a config that its feature branch lacks, and a way to clone it. */
function shared(t: TestContext): { p: Project; clone: (name: string, ...args: string[]) => string } {
  const p = project(t, { 'package.json': VITE });
  p.git('branch', '-m', 'develop');
  p.git('branch', 'feature');
  p.write({ 'agentlane.json': '{}' });
  p.git('add', '-A');
  p.git('commit', '-qm', 'config');
  const clone = (name: string, ...args: string[]) => {
    const at = path.join(path.dirname(p.dir), name);
    p.git('clone', '-q', ...args, `file://${p.dir}`, at);
    return at;
  };
  return { p, clone };
}

test("up finds a config on a default branch that only the remote's copy or a bare clone's HEAD names", t => {
  const { p, clone } = shared(t);
  const full = clone('full');
  p.git('-C', full, 'checkout', '-q', 'feature');
  p.git('-C', full, 'branch', '-q', '-D', 'develop');
  assert.match(p.refusal(full).found, /the origin\/develop branch has agentlane\.json/);
  p.git('-C', full, 'remote', 'set-head', 'origin', '-d');
  assert.match(
    p.refusal(full).found,
    /the origin\/develop branch has agentlane\.json/,
    'git no longer says which is the default',
  );

  const worktree = path.join(path.dirname(p.dir), 'worktree');
  p.git('-C', clone('bare.git', '--bare'), 'worktree', 'add', '-q', worktree, 'feature');
  assert.match(p.refusal(worktree).found, /the develop branch has agentlane\.json/);
});

test("up starts in a clone without the default branch, and the check it gives finds that branch's config", t => {
  const { p, clone } = shared(t);
  const shallow = clone('shallow', '--depth', '1', '-b', 'feature');
  const note = p.workOut(shallow).notes.find(n => n.includes('default branch')) ?? '';
  const command = /To check: (.*?) {3}\(/.exec(note)?.[1] ?? '';
  assert.equal(spawnSync('sh', ['-c', command], { encoding: 'utf8' }).stdout.trim(), 'agentlane.json', note);

  p.git('rm', '-q', 'agentlane.json');
  p.git('commit', '-qm', 'no config');
  assert.doesNotMatch(p.workOut(clone('whole', '-b', 'feature')).notes.join('\n'), /default branch/);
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

test('up works out a project in no repository, its database and the install scripts far down in it included', t => {
  const p = project(t, { 'package.json': VITE, 'src/db.ts': 'connect(process.env.DATABASE_URL)' });
  fs.rmSync(path.join(p.dir, '.git'), { recursive: true });
  assert.equal(configOf(p.workOut()).open.database, 'open');
  p.write({ 'a/b/c/d/e/f/g/h/package.json': { scripts: { postinstall: 'prisma migrate deploy' } } });
  assert.match(p.refusal().found, /`prisma migrate deploy` .* in a\/b\/c\/d\/e\/f\/g\/h\/package\.json/);
});

test("a search of the code that git doesn't finish counts as a database that lanes may share", t => {
  const p = project(t, { 'package.json': VITE });
  assert.equal(configOf(p.workOut()).open.database, undefined);
  p.git('config', 'grep.threads', 'not a number');
  assert.equal(configOf(p.workOut()).open.database, 'open');
});

const EXPO = {
  scripts: { start: 'cross-env APP_VARIANT=development expo start' },
  dependencies: { expo: '~58.1.5', 'expo-dev-client': '~58.0.1', 'expo-sqlite': '~58.0.1' },
};

const iosOf = (p: Project): WorkedOutIos => workOutIos(readProject(p.dir, p.env, p.state));

test('an Expo app in a workspace builds and starts in its own folder, with its id, scheme and development client', t => {
  const p = project(t, {
    'package.json': { private: true, scripts: { dev: 'turbo run start' }, devDependencies: { turbo: '2' } },
    'pnpm-lock.yaml': '',
    'apps/mobile/package.json': EXPO,
    'apps/mobile/app.json': { expo: { scheme: ['shop', 'shop2'], ios: { bundleIdentifier: 'com.example.shop' } } },
  });
  p.write({ '.gitignore': 'node_modules\n.expo\n' });
  const plan = iosOf(p);
  assert.equal(plan.bundleId, 'com.example.shop');
  const config = plan.config('com.example.built') as Record<string, Record<string, unknown>>;
  assert.deepEqual(config.app, {
    platform: 'ios',
    bundleId: 'com.example.built',
    scheme: 'shop',
    launch: 'dev-client',
  });
  assert.equal(config.web, undefined);
  assert.equal(config.hooks?.build, 'cd apps/mobile && sh "$AGENTLANE_EXPO_IOS" build "$AGENTLANE_LOGS"');
  const { metro } = config.services as { metro: { start: string; cwd: string } };
  assert.equal(metro.cwd, 'apps/mobile');
  assert.equal(metro.start, 'EXPO_NO_TYPESCRIPT_SETUP=1 exec pnpm run start --port "$AGENTLANE_METRO_PORT"');
  assert.deepEqual(config.setup, { signin: 'none', guide: 'open' });
});

test('of several Expo apps, up names a step for the one it starts and what stops the other', t => {
  const p = project(t, {
    'apps/phone/package.json': EXPO,
    'apps/tablet/package.json': EXPO,
    'apps/tablet/ios/Podfile': '',
  });
  p.write({ '.gitignore': 'node_modules\n.expo\n' });
  const refused = p.refusal();
  assert.ok(refused.fix.includes(`up --worktree ${p.dir}/apps/phone`), refused.fix);
  assert.doesNotMatch(refused.fix, /up --worktree \S+apps\/tablet/, 'up names no step that it refuses again');
  assert.match(refused.found, /apps\/tablet \(start: [^)]*ios is the project's own native code/);
});

const NOT_ON_IOS: [string, Record<string, unknown>, RegExp][] = [
  [
    'has an ios folder of its own',
    { 'package.json': EXPO, 'ios/Podfile': '' },
    /ios is the project's own native code, and up builds only an iOS app that Expo generates/,
  ],
  [
    'loads variables the build may need',
    { 'package.json': { ...EXPO, scripts: { start: 'dotenv -e .env.development -- expo start' } } },
    /the start script gets its variables through dotenv, and the iOS build may need them too/,
  ],
  [
    'asks for an Expo with no fingerprint',
    { 'package.json': { ...EXPO, dependencies: { expo: '~51.0.39' } } },
    /Expo 51 has no fingerprint[\s\S]*to fix: upgrade the project to Expo 52 or later/,
  ],
  [
    'has an Expo with no fingerprint installed',
    { 'package.json': { ...EXPO, dependencies: { expo: 'latest' } }, 'node_modules/expo/package.json': { version: '50.0.2' } },
    /Expo 50 has no fingerprint/,
  ],
  [
    'leaves iOS out of its platforms',
    { 'package.json': EXPO, 'app.json': { expo: { platforms: ['web'] } } },
    /app\.json leaves iOS out of its platforms\nto fix: add ios to platforms in app\.json/,
  ],
  ["isn't Expo's", { 'package.json': VITE }, /up works out a mobile app only from Expo's dev server/],
];

for (const [what, files, says] of NOT_ON_IOS) {
  test(`up doesn't build a project for iOS that ${what}`, t => {
    const p = project(t, files);
    p.write({ '.gitignore': 'node_modules\n.expo\n' });
    assert.throws(() => iosOf(p), says);
  });
}

test("up doesn't start an Expo project whose .expo folder git would show as new, on iOS or in the browser", t => {
  const web = { 'react-dom': '19', 'react-native-web': '0.21' };
  const p = project(t, { 'package.json': { ...EXPO, dependencies: { ...EXPO.dependencies, ...web } } });
  const says =
    /Expo keeps its working files in \.expo, and git here doesn't ignore that folder\nto fix: add \.expo\/ to \.gitignore/;
  assert.throws(() => iosOf(p), says);
  assert.match(p.refusal().message, says);
  p.write({ '.gitignore': '.expo\n' });
  p.workOut();
});
