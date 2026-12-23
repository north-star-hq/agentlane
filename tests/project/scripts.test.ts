import assert from 'node:assert/strict';
import { test } from 'node:test';
import { portInCode, portVariableIn } from '../../src/project/detect.ts';
import { otherServerScript, startScript } from '../../src/project/scripts.ts';
import { scrubbed } from '../../src/project/shell.ts';

const PORT = '"$AGENTLANE_WEB_PORT"';

function read(scripts: Record<string, string>): Record<string, unknown> {
  const start = startScript({ scripts });
  if (start === null) return { kind: null };
  return start.kind === 'server'
    ? { script: start.script, args: start.args, env: start.env, entry: start.entry }
    : { kind: start.kind };
}

const SERVERS: [string, Record<string, string>, { script?: string; args?: string; env?: string; entry?: string | null }][] = [
  ['Next takes its own flags', { dev: 'next dev' }, { args: `-p ${PORT} -H 127.0.0.1` }],
  [
    "Vite's last port flag wins, and its host stays as the script has it",
    { dev: 'vite --port 5173 --host' },
    { args: `--port ${PORT} --strictPort` },
  ],
  ['a loader of env files in front', { dev: 'dotenv -e .env.local -- next dev' }, { args: `-p ${PORT} -H 127.0.0.1` }],
  [
    'variables and a package runner in front',
    { dev: 'cross-env A=1 npx astro dev' },
    { args: `--port ${PORT} --host 127.0.0.1` },
  ],
  ['a step that only generates code', { dev: 'prisma generate && nuxt dev' }, { args: `--port ${PORT} --host 127.0.0.1` }],
  [
    'a script that only runs another, whose flags npm would swallow',
    { dev: 'npm run web', web: 'react-router dev' },
    { script: 'web', args: `--port ${PORT} --host 127.0.0.1` },
  ],
  [
    'a server that takes PORT and would open a browser of its own',
    { start: 'react-scripts start' },
    { script: 'start', args: '', env: `PORT=${PORT} HOST=127.0.0.1 BROWSER=none` },
  ],
  [
    "the project's own server, behind a preloaded module",
    { dev: 'node -r ./env.js --watch src/server.js' },
    { env: `PORT=${PORT}`, entry: 'src/server.js' },
  ],
  [
    'Expo, past a script that would open the app on any simulator',
    { dev: 'expo start --ios', start: 'npx expo start --clear --port 8081' },
    { script: 'start', args: `--port ${PORT}`, env: 'EXPO_NO_TYPESCRIPT_SETUP=1' },
  ],
  ['dev before start, which runs a production build', { start: 'next start', dev: 'vite dev' }, { script: 'dev' }],
  [
    'start:dev before the start that production runs',
    { start: 'NODE_ENV=production node server.js', 'start:dev': 'node --watch server.js' },
    { script: 'start:dev', entry: 'server.js' },
  ],
  [
    "what nodemon runs, whose globs aren't the file",
    { dev: "nodemon --watch 'src/**/*.ts' --ignore 'src/**/*.spec.ts' --exec ts-node src/index.ts" },
    { env: `PORT=${PORT}`, entry: 'src/index.ts' },
  ],
  [
    'a server behind a step that only generates code, whose own script stays the one that starts it',
    { dev: 'prisma generate && npm run serve', serve: 'node server.js' },
    { script: 'dev', entry: 'server.js' },
  ],
  [
    'a line that a wrapper hands to a shell',
    { dev: 'cross-env-shell NODE_ENV=development "prisma generate && next dev"' },
    { args: `-p ${PORT} -H 127.0.0.1` },
  ],
  [
    'options for Node that set a limit and load a package',
    { dev: 'NODE_OPTIONS="$NODE_OPTIONS --max-old-space-size=4096 --import tsx --require @acme/env/register" next dev' },
    { script: 'dev' },
  ],
  ['folders a build writes removed first', { predev: 'rimraf .next dist', dev: 'next dev' }, { script: 'dev' }],
  ['any mode but production', { dev: 'vite --mode ssr' }, { script: 'dev' }],
  [
    "the shell's own NODE_ENV and a port from the shell",
    { dev: 'NODE_ENV=${NODE_ENV:-development} vite --mode $NODE_ENV --port $PORT' },
    { script: 'dev' },
  ],
  ['an HTTPS flag that turns it off', { dev: 'webpack serve --https=false' }, { script: 'dev' }],
  ['VitePress with no command', { dev: 'vitepress' }, { args: `--port ${PORT} --host 127.0.0.1` }],
  ['Fastify by its own CLI', { dev: 'fastify start -w -l info -P app.js' }, { args: `--port ${PORT} --address 127.0.0.1` }],
  ['AdonisJS by its own CLI', { dev: 'node ace serve --hmr' }, { args: '', env: `PORT=${PORT} HOST=127.0.0.1`, entry: null }],
  ['Medusa by its own CLI', { dev: 'medusa develop' }, { args: `--port ${PORT} --host 127.0.0.1` }],
  ["Nuxt's UI alone", { dev: 'nuxt dev --ui-only' }, { script: 'dev' }],
  ["webpack-dev-server's old flags", { start: 'webpack-dev-server --inline --hot' }, { script: 'start' }],
  ["ts-node-dev's old flags", { dev: 'ts-node-dev --respawn --pretty src/index.ts' }, { entry: 'src/index.ts' }],
  [
    'one app of a Nest repository, with flags after its name and nothing for the app after the dashes',
    { 'start:dev': 'nest start api --watch --' },
    { env: `PORT=${PORT}`, entry: 'apps/api/src/main.ts' },
  ],
  [
    'a script that sets a variable and runs another, which up keeps as it is',
    { dev: 'cross-env DEBUG=app npm run serve', serve: 'node server.js' },
    { script: 'dev', env: `PORT=${PORT}`, entry: 'server.js' },
  ],
];

for (const [what, scripts, expected] of SERVERS) {
  test(`up starts ${JSON.stringify(scripts)}: ${what}`, () => {
    const found = read(scripts);
    assert.deepEqual(Object.fromEntries(Object.keys(expected).map(key => [key, found[key]])), expected);
  });
}

const REFUSED: [string, Record<string, string>][] = [
  ['several', { dev: 'concurrently "vite" "node api.js"' }],
  ['several', { dev: 'next dev & tsc -w' }],
  ['several', { dev: 'next dev | pino-pretty' }],
  ['several', { dev: 'prisma migrate deploy && next dev' }],
  ['several', { predev: 'prisma db push', dev: 'next dev' }],
  ['several', { dev: 'npm run db && next dev', db: 'prisma db push' }],
  ['several', { dev: 'npm run generate && next dev', pregenerate: 'prisma migrate reset --force', generate: 'prisma generate' }],
  ['several', { dev: 'next dev', postdev: 'prisma migrate reset --force' }],
  ['several', { dev: 'npm run web', web: 'next dev', predev: 'prisma db push' }],
  ['several', { dev: 'nodemon --exec "prisma migrate reset --force && node server.js"' }],
  ['several', { dev: 'nodemon server.js --exec "prisma db push && node"' }],
  ['several', { dev: 'nodemon', start: 'prisma db push && node server.js' }],
  ['several', { dev: 'rm -f data/dev.db && node server.js' }],
  ['several', { dev: 'rimraf dist/../data && node server.js' }],
  ['several', { predev: 'rm -rf .cache/db.sqlite', dev: 'vite' }],
  ['several', { dev: 'rimraf dist .cache/appDb && next dev' }],
  ['several', { dev: 'rm -rf dist/$OLD && next dev' }],
  ['several', { dev: 'npm ci && next dev' }],
  ['several', { predev: 'cross-env-shell APP_ENV=dev "prisma generate && prisma db push"', dev: 'next dev' }],
  ['several', { dev: 'cross-env-shell prisma db push "&&" next dev' }],
  ['several', { dev: 'env-cmd -f .env.local --use-shell "prisma db push && next dev"' }],
  ['elsewhere', { dev: 'turbo run dev' }],
  ['elsewhere', { dev: 'pnpm --filter web dev' }],
  ['elsewhere', { dev: 'cd client && npm start' }],
  ['production', { start: 'NODE_ENV=production node server.js' }],
  ['production', { dev: 'cross-env APP_ENV=prod next dev' }],
  ['production', { dev: 'npm run start:prod', 'start:prod': 'node server.js' }],
  ['production', { dev: 'node --env-file=.env.production server.js' }],
  ['production', { dev: 'env-cmd -f .env.production node server.js' }],
  ['production', { dev: 'dotenv -e .env.production -- next dev' }],
  ['production', { dev: 'doppler run --config prd -- next dev' }],
  ['production', { dev: 'vite --mode production' }],
  ['production', { dev: 'webpack serve --config webpack.prod.js' }],
  ['unknown', { dev: 'dotenv -e .env.staging -- next dev' }],
  ['unknown', { dev: 'doppler run -- next dev' }],
  ['unknown', { dev: 'APP_ENV=staging next dev' }],
  ['production', { dev: 'vite --mode live' }],
  ['unknown', { dev: 'vite --mode "$APP_MODE"' }],
  ['unknown', { dev: 'vite --mode=${APP_MODE:-development}' }],
  ['unknown', { dev: 'vite $VITE_FLAGS' }],
  ['unknown', { dev: 'vite --config "$VITE_CONFIG"' }],
  ['unknown', { dev: 'dotenv -e .env.$ENV -- next dev' }],
  ['unknown', { dev: 'APP_ENV=$DEV_ENV next dev' }],
  ['unknown', { dev: 'nodemon --config ./nodemon.dev.json server.js' }],
  ['unknown', { dev: 'wrangler dev --remote' }],
  ['unknown', { dev: 'node -e "require(\'./reset\')" server.js' }],
  ['unknown', { dev: 'node server.js --reset-db' }],
  ['unknown', { dev: 'bun --env-file=.env.live run web', web: 'next dev' }],
  ['unknown', { dev: 'PATH=./bin:$PATH next dev' }],
  ['unknown', { dev: 'NODE_OPTIONS=--require=./migrate.cjs vite' }],
  ['unknown', { dev: `cross-env NODE_OPTIONS='$NODE_OPTIONS --import "./migrate.mjs"' vite` }],
  ['unknown', { dev: 'NODE_OPTIONS="--require $PWD/migrate.cjs" vite' }],
  ['unknown', { dev: 'NODE_OPTIONS="--inspect $PRELOADS" vite' }],
  ['unknown', { dev: 'node -r $PWD/migrate.cjs node_modules/vite/bin/vite.js' }],
  ['unknown', { dev: 'tsx --import ~/migrate.mjs src/index.ts' }],
  ['unknown', { dev: `node --import 'data:text/javascript,import "./migrate.mjs"' server.js` }],
  ['unknown', { dev: 'node -r dotenv/../../migrate.cjs server.js' }],
  ['unknown', { dev: 'nodemon -r $PWD/migrate.cjs server.js' }],
  ['unknown', { dev: 'wrangler dev -c cloudflare/wrangler.toml' }],
  ['unknown', { dev: './scripts/next dev' }],
  ['fixed-port', { dev: 'astro dev --port 3000' }],
  ['fixed-port', { dev: 'PORT=3000 node server.js' }],
  ['mobile', { start: 'react-native start' }],
  ['expo', { start: 'expo run:ios' }],
  ['expo', { start: 'expo start --ios' }],
  ['expo', { start: 'expo start --tunnel' }],
  ['expo', { start: 'expo start --host tunnel' }],
  ['production', { start: 'expo start --no-dev' }],
  ['production', { start: 'APP_VARIANT=production expo start' }],
  ['fixed-port', { dev: 'PORT=3000 npm run serve', serve: 'node server.js' }],
  ['several', { dev: 'DEBUG=app npm run web', web: 'vite' }],
  ['https', { dev: 'next dev --experimental-https' }],
  ['https', { dev: 'webpack serve --server-type https' }],
  ['https', { start: 'HTTPS=true react-scripts start' }],
  ['unknown', { dev: 'tsup --watch' }],
  ['unknown', { dev: 'vite build --watch' }],
  ['unknown', { dev: 'docker compose up' }],
  ['unknown', { dev: 'next dev $(node flags.js)' }],
  ['unknown', { dev: 'npm run dev' }],
];

for (const [kind, scripts] of REFUSED) {
  test(`up doesn't start ${JSON.stringify(scripts)}: ${kind}`, () => {
    assert.deepEqual(read(scripts), { kind });
  });
}

const BESIDE: [string, string, string, unknown, string][] = [
  ['nodemon.json runs on an event', 'nodemon server.js', 'nodemon.json', { events: { start: 'prisma db push' } }, 'unknown'],
  ['nodemon.json runs in place of node', 'nodemon server.js', 'nodemon.json', { exec: 'prisma db push && node' }, 'several'],
  [
    "a secret manager's config names",
    'infisical run -- next dev',
    '.infisical.json',
    { defaultEnvironment: 'prod' },
    'production',
  ],
  ['nodemon.json sets', 'nodemon server.js', 'nodemon.json', { env: { NODE_ENV: 'production' } }, 'production'],
  ["Cloudflare's config builds first", 'wrangler dev', 'wrangler.json', { build: { command: 'sh migrate.sh' } }, 'unknown'],
  ["Cloudflare's config connects to", 'wrangler dev', 'wrangler.json', { d1_databases: [{ remote: true }] }, 'unknown'],
  ["Cloudflare's config builds first by a dotted key", 'wrangler dev', 'wrangler.toml', 'build.command = "sh m.sh"', 'unknown'],
  [
    "Cloudflare's config builds first by a command that looks like a comment",
    'wrangler dev',
    'wrangler.toml',
    '# command = "tsc"\n[build]\ncommand = "echo // && sh m.sh"',
    'unknown',
  ],
  ["Cloudflare's config connects to by a dotted key", 'wrangler dev', 'wrangler.toml', 'ai.remote = true', 'unknown'],
];

for (const [what, dev, file, config, kind] of BESIDE) {
  test(`up accounts for what ${what}`, () => {
    const text = typeof config === 'string' ? config : JSON.stringify(config);
    const read = (asked: string) => (asked === file ? text : '');
    assert.equal(startScript({ scripts: { dev } }, read)?.kind, kind);
    assert.equal(startScript({ scripts: { dev } })?.kind, 'server');
  });
}

const SECRETS: string[] = [
  'DATABASE_URL=postgres://app:hidden-value@db.example.com/app node server.js',
  "API_KEY='hidden-value two' next dev",
  'concurrently "STRIPE_KEY=\\"hidden-value\\" vite" "node api.js"',
  'curl -H "Authorization: Bearer hidden-value" https://example.com && next dev',
  'mysql -uroot -phidden-value app < seed.sql && next dev',
  'psql postgres://app:hidden-value@localhost/app -f seed.sql && next dev',
  'wrangler dev --var API_KEY:hidden-value',
  'doppler run --token hidden-value -- next dev',
  'node server.js --db-password=hidden-value',
];

for (const dev of SECRETS) {
  test(`up never prints the credential in ${dev}`, () => {
    const start = startScript({ scripts: { dev } });
    assert.doesNotMatch(JSON.stringify(start), /hidden-value/);
    assert.doesNotMatch(scrubbed(`> app@1.0.0 dev\n> ${dev}\n`, [dev]), /hidden-value/);
  });
}

test("a server's output is printed without a password one of the project's scripts has", () => {
  const scripts = ['DATABASE_URL=postgres://app:hidden-value@db.example.com/app node server.js', 'vite'];
  const output = 'password hidden-value refused by postgres://app:hidden-value@db.example.com/app, port 5432';
  assert.equal(scrubbed(output, scripts), 'password … refused by …, port 5432');
});

test('what up prints of a script keeps the words that hold no credential', () => {
  const dev = 'cross-env NODE_ENV=development PORT=3000 dotenv -e .env.local -- pnpm --filter @acme/web dev';
  assert.equal(startScript({ scripts: { dev } })?.command, dev);
});

test('an API script beside the web app is named, and a build of one is not', () => {
  const scripts = { dev: 'vite', 'build:server': 'tsx build.ts', 'dev:api': 'tsx watch api/index.ts' };
  assert.equal(otherServerScript({ scripts }, 'dev')?.script, 'dev:api');
  assert.equal(otherServerScript({ scripts: { dev: 'vite', 'build:server': 'tsx build.ts' } }, 'dev'), null);
});

const PORTS: [string, string | null][] = [
  ['app.listen(3000)', '3000'],
  ['app.listen({ host: "0.0.0.0", port: 4000 })', '4000'],
  ['const port: number = 5000;\napp.listen(port, () => {})', '5000'],
  ['const port = 5001\nserver.listen({ port })', '5001'],
  ['Bun.serve({ port: 6000, fetch })', '6000'],
  ['const port = process.env.PORT || 3000;\napp.listen(port)', null],
  ['app.listen(process.env.PORT ?? 3000)', null],
  ['// app.listen(3000)\napp.listen(config.port)', null],
  ['/* old:\n app.listen(3000)\n*/\napp.listen(config.port)', null],
  ['let port = 3000;\nif (process.env.PORT) port = Number(process.env.PORT);\napp.listen(port)', null],
  ['const db = { port: 5432 };\napp.listen(config.port)', null],
];

for (const [code, port] of PORTS) {
  test(`the port in ${JSON.stringify(code)} is ${port ?? 'not a number in the code'}`, () => {
    assert.equal(portInCode(code), port);
  });
}

test("a server's port variable is the one it listens on, not another service's", () => {
  assert.equal(portVariableIn('const port = Number(process.env.API_PORT ?? 3000);\nserver.listen(port)'), 'API_PORT');
  assert.equal(portVariableIn('new Pool({ port: process.env.DB_PORT });\nserver.listen(config.port)'), null);
});
