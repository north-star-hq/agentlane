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
const READS = { 'src/data.ts': 'connect(process.env.DATABASE_URL);\n' };
const SHARED = 'so what one lane writes can change what another sees';

interface Case {
  what: string;
  config: { setup: object; resources?: object; hooks?: object };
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
      new RegExp(
        `^this project's lanes may use one .*, ${SHARED}: no resource gives a lane its own DATABASE_URL \\(in src/data\\.ts\\)$`,
      ),
    ],
  },
  {
    what: 'a database whose mark was deleted without a resource',
    config: { setup: {} },
    files: { '.env': 'DATABASE_URL=postgres://localhost/dev\n' },
    part: 'database',
    expected: ['open', /^agentlane\.json no longer has setup\.database, .* its own DATABASE_URL \(in \.env\)$/],
  },
  {
    what: 'an uploads folder, and a database all lanes share',
    config: { setup: {}, resources: resource('uploads', 'UPLOADS_DIR') },
    files: READS,
    part: 'database',
    expected: ['open', /no resource gives a lane its own DATABASE_URL/],
  },
  {
    what: 'a database of its own for the tests, beside one the app shares',
    config: { setup: { database: 'open' }, resources: resource('testdb', 'TEST_DATABASE_URL') },
    files: { ...READS, '.env': 'TEST_DATABASE_URL=postgres://localhost/test\n' },
    part: 'database',
    expected: ['open', new RegExp(`${SHARED}: no resource gives a lane its own DATABASE_URL`)],
  },
  {
    what: 'a second store all lanes share',
    config: { setup: {}, resources: DB },
    files: { ...READS, 'src/cache.py': "redis = connect(os.environ['REDIS_URL'])\n" },
    part: 'database',
    expected: ['open', /no resource gives a lane its own REDIS_URL \(in src\/cache\.py\)$/],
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
    expected: ['done', /^each lane gets its own resource db \(DATABASE_URL\)$/],
  },
  {
    what: 'a database of its own by name, on a server all lanes use',
    config: { setup: {}, resources: resource('db', 'DB_NAME') },
    files: { 'src/data.ts': 'const { DB_HOST, DB_NAME, DB_USER } = process.env;\n' },
    part: 'database',
    expected: ['done', /^each lane gets its own resource db \(DB_NAME\)$/],
  },
  {
    what: 'a database done and still marked open',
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
    what: 'a database the person put off',
    config: { setup: { database: 'later' } },
    files: READS,
    part: 'database',
    expected: ['put off', new RegExp(`^this project's lanes may use one .*${SHARED}`)],
  },
  {
    what: 'a database marked none in a project that has one',
    config: { setup: { database: 'none' } },
    files: { 'package.json': '{"dependencies": {"pg": "8"}}' },
    part: 'database',
    expected: ['in doubt', /^setup\.database is "none", though the project has pg in package\.json$/],
  },
  {
    what: 'a database marked none that only the code names',
    config: { setup: { database: 'none' } },
    files: READS,
    part: 'database',
    expected: ['in doubt', /^setup\.database is "none", though the project has DATABASE_URL in src\/data\.ts$/],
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
    expected: ['open', /^agentlane\.json no longer has setup\.signin, .* no signin hook signs a lane in$/],
  },
  {
    what: 'a sign-in with its hook',
    config: { setup: {}, hooks: { signin: 'node signin.mjs' } },
    part: 'signin',
    expected: ['done', /signin hook/],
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
    expected: ['open', /^agentlane\.json no longer has setup\.guide, .* no run skill says how to check the app$/],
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
    expected: ['done', /^\.agents\/skills\/run\/SKILL\.md says how to check the app$/],
  },
];

test('setup is judged by the project’s files and hooks, not by its marks alone', t => {
  const root = fs.realpathSync(tempDir('setup-status'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const [i, { what, config, files, part, expected }] of CASES.entries()) {
    const dir = path.join(root, String(i));
    const web = { type: 'web', start: 'node web.mjs', ready: { kind: 'tcp' } };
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
    const judged = status.find(s => s.part === part);
    assert.equal(judged?.status, expected[0], `${what}: ${judged?.detail ?? 'missing'}`);
    assert.match(judged.detail, expected[1], what);
    assert.equal(judged.fix !== '', ['open', 'in doubt'].includes(judged.status), what);
  }
});
