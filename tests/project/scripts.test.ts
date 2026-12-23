import assert from 'node:assert/strict';
import { test } from 'node:test';
import { portInCode, portVariableIn } from '../../src/project/detect.ts';
import { otherServerScript, startScript } from '../../src/project/scripts.ts';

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
  ['dev before start, which runs a production build', { start: 'next start', dev: 'vite dev' }, { script: 'dev' }],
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
  ['elsewhere', { dev: 'turbo run dev' }],
  ['elsewhere', { dev: 'pnpm --filter web dev' }],
  ['elsewhere', { dev: 'cd client && npm start' }],
  ['fixed-port', { dev: 'astro dev --port 3000' }],
  ['fixed-port', { dev: 'PORT=3000 node server.js' }],
  ['mobile', { start: 'expo start' }],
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
