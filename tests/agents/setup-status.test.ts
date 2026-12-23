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
const DB = { db: { create: 'node db.mjs', exports: ['DATABASE_URL'], teardown: 'true' } };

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
    part: 'database',
    expected: ['open', /^this project's lanes may use one development database/],
  },
  {
    what: 'a database whose mark was deleted without a resource',
    config: { setup: {} },
    part: 'database',
    expected: ['open', /^setup\.database is gone from agentlane\.json, but this project's lanes may use one/],
  },
  {
    what: 'a resource that exports nothing, so the app never learns of it',
    config: { setup: {}, resources: { db: { create: 'true', teardown: 'true' } } },
    part: 'database',
    expected: ['open', /^setup\.database is gone/],
  },
  {
    what: 'a database each lane has its own of',
    config: { setup: {}, resources: DB },
    part: 'database',
    expected: ['done', /^each lane gets its own resource db \(DATABASE_URL\)$/],
  },
  {
    what: 'a database done and still marked open',
    config: { setup: { database: 'open' }, resources: DB },
    part: 'database',
    expected: ['open', /^setup\.database is still "open" in agentlane\.json, though each lane gets its own/],
  },
  {
    what: 'a database marked none in a project that has one',
    config: { setup: { database: 'none' } },
    part: 'database',
    expected: ['not needed', /"none" in agentlane\.json, though the project shows pg in package\.json/],
  },
  {
    what: 'a sign-in whose mark was deleted without a hook',
    config: { setup: {} },
    files: { 'app/login.tsx': '' },
    part: 'signin',
    expected: ['open', /^setup\.signin is gone from agentlane\.json, but .* no signin hook/],
  },
  {
    what: 'a sign-in with its hook',
    config: { setup: {}, hooks: { signin: 'node signin.mjs' } },
    files: { 'app/login.tsx': '' },
    part: 'signin',
    expected: ['done', /signin hook/],
  },
  {
    what: 'no sign-in anywhere',
    config: { setup: {} },
    part: 'signin',
    expected: ['not needed', /nothing in the project shows one/],
  },
  {
    what: 'a verification skill nobody wrote',
    config: { setup: {} },
    files: { '.agents/skills/setup/SKILL.md': SKILL },
    part: 'guide',
    expected: ['open', /^setup\.guide is gone from agentlane\.json, but no run skill/],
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
    files: { [`${RUN}/SKILL.md`]: SKILL, [`${RUN}/features/places.md`]: PAGE },
    part: 'guide',
    expected: ['done', /^\.agents\/skills\/run\/SKILL\.md says how to check the app$/],
  },
];

test('setup is judged by the project’s files and hooks: a part whose mark went without the work is open again', t => {
  const root = fs.realpathSync(tempDir('setup-status'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const [i, { what, config, files, part, expected }] of CASES.entries()) {
    const dir = path.join(root, String(i));
    const web = { type: 'web', start: 'node web.mjs', ready: { kind: 'tcp' } };
    const all = {
      'agentlane.json': JSON.stringify({ web: { service: 'web' }, services: { web }, ...config }),
      'package.json': '{"dependencies": {"pg": "8"}}',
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
    assert.equal(judged.fix === '', judged.status !== 'open', what);
  }
});
