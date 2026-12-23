import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  CantWorkOut,
  readProject,
  workOutConfig,
  workOutIos,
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
    'a migration in its install',
    { 'package.json': { ...VITE, scripts: { dev: 'vite', postinstall: 'prisma generate && prisma migrate deploy' } } },
    /installing the packages runs `prisma migrate deploy` \(the postinstall script\) in package\.json/,
  ],
  [
    "a migration in a workspace's install",
    {
      'package.json': { ...VITE, workspaces: ['packages/*'] },
      'packages/db/package.json': { scripts: { prepare: 'npm run push', push: 'prisma db push' } },
    },
    /installing the packages runs `prisma db push` \(the push script\) in packages\/db\/package\.json/,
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
    'an install that generates code and wires up git hooks',
    {
      'package.json': {
        ...VITE,
        scripts: { dev: 'vite', postinstall: 'prisma generate', prepare: "svelte-kit sync || echo ''", preprepare: 'husky' },
      },
    },
  ],
  [
    'an install script of a package outside its workspaces',
    { 'package.json': { ...VITE, workspaces: ['apps/*'] }, 'templates/x/package.json': { scripts: { postinstall: 'sh x.sh' } } },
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

test('up starts nothing from a shell set to production, which the app would run with', t => {
  const p = project(t, { 'package.json': VITE });
  p.workOut();
  assert.throws(() => workOutConfig(p.dir, { ...p.env, NODE_ENV: 'production' }, p.state), /this shell sets NODE_ENV=production/);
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
  ['an API whose address it reads', { 'package.json': VITE, 'src/api.ts': 'fetch(import.meta.env.VITE_API_URL)' }],
];

for (const [what, files] of USES_DATA) {
  test(`a project shows that lanes may share its data: ${what}`, t => {
    assert.equal(configOf(project(t, files).workOut()).open.database, 'open');
  });
}

test('an env file is read for its names and never its values, also the one only the main checkout has, which up names and leaves there', t => {
  const p = project(t, { 'package.json': VITE });
  const bare = p.workOut();
  assert.deepEqual(configOf(bare).open, { database: 'none', signin: 'none', guide: 'open' });
  assert.match(bare.notes.join('\n'), /found none\. If the project has one, set setup\.database to "open" in agentlane\.json/);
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

test('up works out a project in no repository, its database included', t => {
  const p = project(t, { 'package.json': VITE, 'src/db.ts': 'connect(process.env.DATABASE_URL)' });
  fs.rmSync(path.join(p.dir, '.git'), { recursive: true });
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
  assert.deepEqual(config.setup, { database: 'none', signin: 'none', guide: 'open' });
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
