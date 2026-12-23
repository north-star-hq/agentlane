import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { setupStatus } from '../../src/agents/setup-status.ts';
import { loadProjectConfig } from '../../src/project/config.ts';
import { tempDir } from '../support/fakes.ts';

const RUN = '.agents/skills/run';
const SKILL = '---\nname: run\ndescription: Run the app\n---\n\nRun `node_modules/.bin/agentlane up`.\n';
const PAGE = '# Places\n\nHow to add one.\n';
const resource = (name: string, ...exports: string[]) => ({ [name]: { create: 'node db.mjs', exports, teardown: 'true' } });
const DB = resource('db', 'DATABASE_URL');
const SCHEMA = 'datasource db {\n  url = env("DATABASE_URL")\n  directUrl = env("DIRECT_URL")\n}\n';
const READS = { 'src/data.ts': 'connect(process.env.DATABASE_URL);\n' };
const HOME_FILE = "const dir = path.join(os.homedir(), '.notes');\nnew Database(path.join(dir, 'app.db'));\n";
const wrangler = (binding: string) => `{\n  "d1_databases": [\n    ${binding}\n  ]\n}\n`;
const SHARED = 'so what one lane writes can change what another sees';
const SECRET = 'app:hunter2@db.internal';

interface Case {
  what: string;
  config: { setup: object; resources?: object; hooks?: object; cwd?: string; start?: string };
  files?: Record<string, string>;
  part: 'database' | 'signin' | 'guide';
  expected: [string, RegExp];
}

const CASES: Case[] = [
  {
    what: 'a database marked open',
    config: { setup: { database: 'open' } },
    files: READS,
    part: 'database',
    expected: [
      'open',
      new RegExp(`^this project's lanes may use one .*, ${SHARED}: the lanes still share DATABASE_URL \\(in src/data\\.ts\\)$`),
    ],
  },
  {
    what: 'a database whose mark was deleted without a resource',
    config: { setup: {} },
    files: { '.env': `DATABASE_URL=postgres://${SECRET}/dev\n` },
    part: 'database',
    expected: ['open', /^agentlane\.json has no setup\.database, .* still share DATABASE_URL \(in \.env\)$/],
  },
  {
    what: 'an uploads folder, and a database all lanes share',
    config: { setup: {}, resources: resource('uploads', 'UPLOADS_DIR') },
    files: READS,
    part: 'database',
    expected: ['open', /the lanes still share DATABASE_URL \(in src\/data\.ts\)$/],
  },
  {
    what: 'a database of its own for the tests, beside one the app shares',
    config: { setup: { database: 'open' }, resources: resource('testdb', 'TEST_DATABASE_URL') },
    files: { ...READS, '.env': 'TEST_DATABASE_URL=postgres://localhost/test\n' },
    part: 'database',
    expected: ['open', new RegExp(`${SHARED}: the lanes still share DATABASE_URL \\(in src/data\\.ts\\)$`)],
  },
  {
    what: 'a second store all lanes share',
    config: { setup: {}, resources: DB },
    files: { ...READS, 'src/cache.py': "redis = connect(os.environ['REDIS_URL'])\n" },
    part: 'database',
    expected: [
      'open',
      /the lanes still share REDIS_URL \(in src\/cache\.py\), though each lane gets its own DATABASE_URL \(resource db\)$/,
    ],
  },
  {
    what: 'a direct address the migrations use, which leads all lanes to one database',
    config: { setup: {}, resources: DB },
    files: {
      'prisma/schema.prisma': SCHEMA,
      'prisma.config.ts': "export default defineConfig({ datasource: { url: env<Env>('MIGRATE_URL') } });\n",
    },
    part: 'database',
    expected: [
      'open',
      /still share MIGRATE_URL \(in prisma\.config\.ts\) and DIRECT_URL \(in prisma\/schema\.prisma\), though each/,
    ],
  },
  {
    what: 'a schema that the resource’s own command names, with env files beside it',
    config: {
      setup: {},
      resources: { db: { ...DB.db, create: 'npx prisma migrate deploy --schema packages/db/prisma/schema.prisma' } },
    },
    files: {
      ...READS,
      'packages/db/prisma/schema.prisma': SCHEMA,
      'packages/db/prisma/.env': `JOBS=amqp://${SECRET}\n`,
      'packages/db/.env': `EVENTS=redis://${SECRET}\n`,
    },
    part: 'database',
    expected: [
      'open',
      /still share DIRECT_URL \(in packages\/db\/prisma\/schema\.prisma\), (?=.*JOBS \(in packages\/db\/prisma\/\.env\))(?=.*EVENTS \(in packages\/db\/\.env\))/,
    ],
  },
  {
    what: 'a queue and a cache all lanes share, under names that don’t say so',
    config: { setup: {}, resources: DB },
    files: { ...READS, '.env': `JOBS="amqp://${SECRET}"\nFAST_API=https://eu1-${SECRET.slice(4, 11)}.upstash.io\n` },
    part: 'database',
    expected: ['open', /the lanes still share JOBS \(in \.env\) and FAST_API \(in \.env\), though/],
  },
  {
    what: 'a cache whose host the app looks up by name, through a config library',
    config: { setup: {}, resources: DB },
    files: { ...READS, 'src/cache.ts': "connect(config.get('REDIS_HOST'));\n", '.env': 'REDIS_HOST=localhost\n' },
    part: 'database',
    expected: ['open', /the lanes still share REDIS_HOST \(in \.env\), though/],
  },
  {
    what: 'a database read by a package of the repository with a server of its own, which goes into the app',
    config: { setup: {}, resources: DB, cwd: 'apps/web' },
    files: {
      'apps/web/package.json': '{"name": "web", "scripts": {"dev": "next dev"}, "dependencies": {"@acme/api": "workspace:*"}}',
      'apps/web/data.ts': 'connect(process.env.DATABASE_URL);\n',
      'packages/api/package.json':
        '{"name": "@acme/api", "scripts": {"dev": "tsx watch index.ts"}, "dependencies": {"express": "5"}}',
      'packages/api/data.ts': 'connect(process.env.REPORTS_DATABASE_URL);\n',
    },
    part: 'database',
    expected: ['open', /the lanes still share REPORTS_DATABASE_URL \(in packages\/api\/data\.ts\), though/],
  },
  {
    what: 'a resource in a project that never names the variable its app reads',
    config: { setup: {}, resources: DB },
    files: { 'db.mjs': "const { DATABASE_URL } = process.env;\nenv('POSTGRES_URL');\n" },
    part: 'database',
    expected: [
      'open',
      /agentlane can't tell which variable the app reads for its data, so not whether db \(DATABASE_URL\) is it/,
    ],
  },
  {
    what: 'a database each lane has its own of',
    config: { setup: {}, resources: { ...DB, ...resource('uploads', 'UPLOADS_DIR') } },
    files: {
      'src/db.mjs': 'connect(process.env.DATABASE_URL);\n',
      '.env': 'DATABASE_POOL_SIZE=5\nPOSTGRES_DB=app\nPOSTGRES_PASSWORD=x\n',
    },
    part: 'database',
    expected: [
      'finished',
      /^each lane gets its own DATABASE_URL \(resource db\); agentlane found no other data the lanes share$/,
    ],
  },
  {
    what: 'a database of its own by name, on a server all lanes use',
    config: { setup: {}, resources: resource('db', 'DB_NAME') },
    files: { 'src/data.ts': 'const { DB_HOST, DB_NAME, DB_USER } = process.env;\n' },
    part: 'database',
    expected: ['finished', /^each lane gets its own DB_NAME \(resource db\); agentlane found no other data/],
  },
  {
    what: 'a database of its own, beside error codes and settings named after databases',
    config: { setup: {}, resources: DB },
    files: {
      'src/data.ts': "connect(process.env.DATABASE_URL) ?? fail(new AppError('DATABASE_ERROR', codes['DB_NAME']));\n",
      '.env': 'DB_SYNCHRONIZE=true\nDB_SSL_REJECT_UNAUTHORIZED=0\nDB_CONNECTION=mysql\n',
    },
    part: 'database',
    expected: [
      'finished',
      /^each lane gets its own DATABASE_URL \(resource db\); agentlane found no other data the lanes share$/,
    ],
  },
  {
    what: 'a database of its own, read from a copy of the environment',
    config: { setup: {}, resources: DB },
    files: { 'src/data.ts': 'const config = schema.parse(process.env);\nconnect(config.DATABASE_URL);\n' },
    part: 'database',
    expected: [
      'finished',
      /^each lane gets its own DATABASE_URL \(resource db\); agentlane found no other data the lanes share$/,
    ],
  },
  {
    what: 'a database of its own, beside the pieces of the address a hosting provider writes out again',
    config: { setup: {}, resources: DB },
    files: { ...READS, '.env': `DATABASE_URL=postgres://${SECRET}/dev\nPGHOST=db.internal\nPGDATABASE=dev\nPGPORT=5432\n` },
    part: 'database',
    expected: [
      'finished',
      /^each lane gets its own DATABASE_URL \(resource db\); agentlane found no other data the lanes share$/,
    ],
  },
  {
    what: 'a SQLite file inside each worktree',
    config: { setup: {} },
    files: { ...READS, '.env': 'DATABASE_URL="file:./hunter2.db"\n' },
    part: 'database',
    expected: [
      'finished',
      /^each worktree has its own SQLite file for DATABASE_URL \(in src\/data\.ts\); agentlane found no other data/,
    ],
  },
  {
    what: 'a SQLite file outside the worktree',
    config: { setup: {} },
    files: { ...READS, '.env': 'DATABASE_URL="file:../hunter2.db"\n' },
    part: 'database',
    expected: ['open', /the lanes still share DATABASE_URL \(in src\/data\.ts\)$/],
  },
  {
    what: 'a SQLite file the code opens by its path',
    config: { setup: {} },
    files: { 'src/data.ts': "new Database('./data/app.db');\n", 'package.json': '{"dependencies": {"better-sqlite3": "12"}}' },
    part: 'database',
    expected: ['finished', /^each worktree has its own app\.db \(in src\/data\.ts\); agentlane found no other data/],
  },
  {
    what: 'a SQLite file in the home folder',
    config: { setup: {} },
    files: { 'src/data.ts': HOME_FILE },
    part: 'database',
    expected: ['open', /but agentlane can't tell whether the lanes share app\.db \(in src\/data\.ts\)$/],
  },
  {
    what: 'a SQLite file named in the env, in a folder another value names',
    config: { setup: {} },
    files: {
      'src/data.ts': 'new Database(path.join(process.env.DATA_DIR, process.env.DB_FILE));\n',
      '.env': 'DB_FILE=hunter2.db\nDATABASE_URL=file:${DATA_DIR}/hunter2.db\n',
    },
    part: 'database',
    expected: ['open', /can't tell whether the lanes share DB_FILE \(in src\/data\.ts\) and DATABASE_URL \(in \.env\)$/],
  },
  {
    what: 'a SQLite file that a resource’s variable replaces',
    config: { setup: {}, resources: resource('db', 'DATABASE_PATH') },
    files: { 'src/data.ts': "new Database(process.env.DATABASE_PATH ?? path.join(os.homedir(), 'app.db'));\n" },
    part: 'database',
    expected: ['finished', /^each lane gets its own DATABASE_PATH \(resource db\); agentlane found no other data/],
  },
  {
    what: 'a Worker’s D1 database, which wrangler keeps in the worktree',
    config: { setup: {} },
    files: {
      'src/index.ts': 'await c.env.DB.prepare(sql).all();\n',
      'wrangler.jsonc': wrangler('{"binding": "DB"} // , "remote": true'),
    },
    part: 'database',
    expected: [
      'finished',
      /^each worktree has its own DB \(a Cloudflare binding in wrangler\.jsonc\); agentlane found no other data/,
    ],
  },
  {
    what: 'a Worker’s D1 database set to remote, beside a resource that exports its name',
    config: { setup: {}, resources: resource('db', 'DB') },
    files: {
      'src/index.ts': 'await c.env.DB.prepare(sql).all();\n',
      'wrangler.toml': '[[d1_databases]]\nbinding = "DB"\nremote = true\n\n[[kv_namespaces]]\nbinding = "KV"\n',
    },
    part: 'database',
    expected: [
      'open',
      /the lanes still share DB \(a Cloudflare binding in wrangler\.toml\), though each worktree has its own KV/,
    ],
  },
  {
    what: 'no sign of data',
    config: { setup: {} },
    part: 'database',
    expected: ['finished', /^agentlane found no data the lanes share$/],
  },
  {
    what: 'an env file written with colons, which dotenv reads too',
    config: { setup: {} },
    files: { '.env': `JOBS: redis://${SECRET}\n` },
    part: 'database',
    expected: ['open', /the lanes still share JOBS \(in \.env\)$/],
  },
  {
    what: 'a database that only its package tells of',
    config: { setup: {} },
    files: { 'package.json': '{"dependencies": {"pg": "8"}}' },
    part: 'database',
    expected: ['open', /has no setup\.database, but agentlane can't tell whether .* the data behind pg in package\.json$/],
  },
  {
    what: 'a SQLite file of each worktree’s own, beside an address in the code',
    config: { setup: {} },
    files: { 'src/data.ts': `new Database('./app.db');\nconnect('redis://${SECRET}');\n` },
    part: 'database',
    expected: [
      'open',
      /can't tell whether .* the data behind redis:\/\/ in src\/data\.ts, though each worktree has its own app\.db/,
    ],
  },
  {
    what: 'a database of each lane’s own, beside a server that every lane’s requests go to',
    config: { setup: {}, resources: DB },
    files: { ...READS, 'vite.config.ts': `proxy: { '/api': { target: 'https://user:hunter2@api.example.org/v1' } }` },
    part: 'database',
    expected: [
      'open',
      /can't tell whether the lanes share what api\.example\.org keeps \(vite\.config\.ts sends requests there\), though each/,
    ],
  },
  {
    what: 'a database of each lane’s own, beside a proxy whose server the start command names',
    config: { setup: {}, resources: DB, start: 'API="http://localhost:$AGENTLANE_WEB_PORT" exec node web.mjs' },
    files: { ...READS, 'vite.config.ts': `proxy: { '/api': { target: process.env.API ?? 'http://localhost:4000' } }` },
    part: 'database',
    expected: ['finished', /found no other data the lanes share$/],
  },
  {
    what: 'an env file outside the app’s folder that its start script loads',
    config: { setup: {}, start: 'exec npm run dev' },
    files: { 'package.json': '{"scripts": {"dev": "dotenv -e ../shared/.env -- node web.mjs"}}' },
    part: 'database',
    expected: ['open', /can't tell whether the lanes share what \.\.\/shared\/\.env sets \(agentlane hasn't read it\)$/],
  },
  {
    what: 'an env file of any name in the app’s own folder that its start script loads, beside a SQLite file',
    config: { setup: {}, start: 'exec npm run dev' },
    files: {
      'package.json': '{"scripts": {"dev": "env-cmd -f dev-vars node web.mjs"}}',
      'dev-vars': `STORE=postgres://${SECRET}/dev\n`,
      'src/data.ts': "new Database('./data/app.db');\nopen(process.env.STORE);\n",
    },
    part: 'database',
    expected: ['open', /the lanes still share STORE \(in src\/data\.ts\), though each worktree has its own app\.db/],
  },
  {
    what: 'an env file of JSON that its start script loads',
    config: { setup: {}, start: 'exec npm run dev' },
    files: {
      'package.json': '{"scripts": {"dev": "env-cmd -r ./.env-cmdrc -e dev node web.mjs"}}',
      '.env-cmdrc': `{"dev": {"STORE": "postgres://${SECRET}/dev"}}\n`,
    },
    part: 'database',
    expected: ['open', /can't tell whether the lanes share what \.env-cmdrc sets \(agentlane hasn't read it\)$/],
  },
  {
    what: 'dotenv preloaded by Node, which loads no file by a name of its own',
    config: { setup: {}, start: 'exec nodemon -e ts -r dotenv/config web.mjs' },
    part: 'database',
    expected: ['finished', /^agentlane found no data the lanes share$/],
  },
  {
    what: 'the same file, whose data the lanes share on purpose',
    config: { setup: { database: ['.env'] }, start: 'exec npm run dev' },
    files: { 'package.json': '{"scripts": {"dev": "dotenv -e ../shared/.env -- node web.mjs"}}' },
    part: 'database',
    expected: ['shared', /^this project's lanes use \.env together/],
  },
  {
    what: 'a database of each lane’s own, still marked open',
    config: { setup: { database: 'open' }, resources: DB },
    files: READS,
    part: 'database',
    expected: ['open', /^setup\.database is still "open" in agentlane\.json, though each lane gets its own/],
  },
  {
    what: 'a database the lanes share on purpose',
    config: { setup: { database: 'shared' } },
    files: READS,
    part: 'database',
    expected: ['shared', new RegExp(`^this project's lanes use one database together, .*${SHARED}`)],
  },
  {
    what: 'a cache the lanes share on purpose, beside a database of each lane’s own',
    config: { setup: { database: ['REDIS_URL'] }, resources: DB },
    files: { ...READS, '.env': `REDIS_URL=redis://${SECRET}\n` },
    part: 'database',
    expected: [
      'shared',
      new RegExp(
        `^each lane gets its own DATABASE_URL \\(resource db\\); this project's lanes use REDIS_URL together, .*${SHARED}$`,
      ),
    ],
  },
  {
    what: 'a SQLite file the lanes share on purpose',
    config: { setup: { database: ['app.db'] } },
    files: { 'src/data.ts': HOME_FILE },
    part: 'database',
    expected: ['shared', new RegExp(`^this project's lanes use app\\.db together, .*${SHARED}$`)],
  },
  {
    what: 'a database the lanes share on purpose, where agentlane sees only what each has its own of',
    config: { setup: { database: 'shared' }, resources: DB },
    files: READS,
    part: 'database',
    expected: ['shared', /^this project's lanes use one database together, .*, though each lane gets its own DATABASE_URL/],
  },
  {
    what: 'a database nobody agreed to share, beside a cache the lanes share on purpose',
    config: { setup: { database: ['REDIS_URL'] } },
    files: { ...READS, '.env': `REDIS_URL=redis://${SECRET}\n` },
    part: 'database',
    expected: [
      'open',
      new RegExp(`lanes use REDIS_URL together, .*${SHARED}: the lanes still share DATABASE_URL \\(in \\S+\\)$`),
    ],
  },
  {
    what: 'a database listed as shared that each lane has since got its own of',
    config: { setup: { database: ['DATABASE_URL'] }, resources: DB },
    files: READS,
    part: 'database',
    expected: ['open', /^setup\.database still lists DATABASE_URL in agentlane\.json, though each lane gets its own/],
  },
  {
    what: 'a database the person put off',
    config: { setup: { database: 'later' } },
    files: READS,
    part: 'database',
    expected: ['put off', new RegExp(`^this project's lanes may use one .*${SHARED}`)],
  },
  {
    what: 'a database marked none where agentlane can’t tell',
    config: { setup: { database: 'none' } },
    files: { 'src/data.ts': HOME_FILE, 'package.json': '{"dependencies": {"pg": "8"}}' },
    part: 'database',
    expected: [
      'not needed',
      /^the lanes share no data, as agentlane\.json says .* though it found pg in package\.json, app\.db \(in src\/data\.ts\)$/,
    ],
  },
  {
    what: 'a database marked none that the lanes are seen to share',
    config: { setup: { database: 'none' } },
    files: READS,
    part: 'database',
    expected: ['in doubt', /^setup\.database is "none", though the lanes still share DATABASE_URL \(in src\/data\.ts\)$/],
  },
  {
    what: 'no database, in an app beside another that has one',
    config: { setup: { database: 'none' } },
    files: {
      'package.json': '{"name": "site", "scripts": {"dev": "vite"}}',
      'apps/api/package.json': '{"name": "api", "scripts": {"dev": "next dev"}, "dependencies": {"pg": "8"}}',
      'apps/api/data.ts': 'connect(process.env.DATABASE_URL);\n',
      'tests/data.ts': 'connect(process.env.DATABASE_URL);\n',
    },
    part: 'database',
    expected: ['not needed', /^setup\.database is "none"$/],
  },
  {
    what: 'a sign-in whose mark was deleted without a hook',
    config: { setup: {} },
    part: 'signin',
    expected: ['open', /^agentlane\.json has no setup\.signin, .* no signin hook signs a lane in$/],
  },
  {
    what: 'a sign-in with its hook',
    config: { setup: {}, hooks: { signin: 'node signin.mjs' } },
    part: 'signin',
    expected: ['finished', /signin hook/],
  },
  {
    what: 'a sign-in the person put off',
    config: { setup: { signin: 'later' } },
    part: 'signin',
    expected: ['put off', /no signin hook signs a lane in$/],
  },
  {
    what: 'a sign-in marked none in a project that has one',
    config: { setup: { signin: 'none' } },
    files: { 'package.json': '{"dependencies": {"next-auth": "5"}}' },
    part: 'signin',
    expected: ['in doubt', /though the project has next-auth in package\.json$/],
  },
  {
    what: 'a verification skill nobody wrote',
    config: { setup: {} },
    files: { '.agents/skills/setup/SKILL.md': SKILL },
    part: 'guide',
    expected: ['open', /^agentlane\.json has no setup\.guide, .* no run skill says how to check the app$/],
  },
  {
    what: 'the run skill the project had before agentlane',
    config: { setup: {} },
    files: { '.claude/skills/run/SKILL.md': SKILL.replace('node_modules/.bin/agentlane up', 'npm start') },
    part: 'guide',
    expected: ['open', /\.claude\/skills\/run\/SKILL\.md never mentions agentlane/],
  },
  {
    what: 'a run skill with an index and no page',
    config: { setup: {} },
    files: { [`${RUN}/SKILL.md`]: SKILL, [`${RUN}/features/README.md`]: PAGE },
    part: 'guide',
    expected: ['open', /features\/ has no page on a feature/],
  },
  {
    what: 'a run skill with a feature page',
    config: { setup: {} },
    files: { [`${RUN}/SKILL.md`]: SKILL.replaceAll('\n', '\r\n'), [`${RUN}/features/places.md`]: PAGE },
    part: 'guide',
    expected: ['finished', /^\.agents\/skills\/run\/SKILL\.md says how to check the app$/],
  },
];

test('setup is judged by the project’s files and hooks, not by its marks alone, and says nothing of a variable’s value', t => {
  const root = fs.realpathSync(tempDir('setup-status'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const [i, { what, config: written, files, part, expected }] of CASES.entries()) {
    const dir = path.join(root, String(i));
    const { cwd, start = 'node web.mjs', ...config } = written;
    const web = { type: 'web', start, ready: { kind: 'tcp' }, ...(cwd === undefined ? {} : { cwd }) };
    const all = {
      'agentlane.json': JSON.stringify({ web: { service: 'web' }, services: { web }, ...config }),
      'package.json': '{}',
      ...files,
    };
    for (const [name, text] of Object.entries(all)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), text);
    }
    spawnSync('git', ['init', '-q', dir]);
    const status = setupStatus(loadProjectConfig(path.join(dir, 'agentlane.json')), path.join(root, 'state'));
    assert.doesNotMatch(JSON.stringify(status), /hunter2|db\.internal/, what);
    const judged = status.find(s => s.part === part);
    assert.equal(judged?.status, expected[0], `${what}: ${judged?.detail ?? 'missing'}`);
    assert.match(judged.detail, expected[1], what);
    assert.equal(judged.fix !== '', ['open', 'in doubt'].includes(judged.status), what);
    if (judged.fix !== '' && !judged.stale)
      assert.match(
        judged.fix,
        new RegExp(`^ask the person you work for first\\. .* After a no, set setup\\.${part} to "later"`),
        what,
      );
  }
});
