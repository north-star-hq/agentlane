import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { runAgentCommand } from '../../src/agents/cli.ts';
import { NOTE } from '../../src/agents/note.ts';
import { agentWiringChecks } from '../../src/agents/wiring-check.ts';
import { tempDir } from '../support/fakes.ts';
import { recordingInstaller } from '../support/installer.ts';

const OWN = '# My project\n\nMy own rules.';
const CLI = path.join(import.meta.dirname, '..', '..', 'src', 'cli.ts');

interface Project {
  dir: string;
  env: NodeJS.ProcessEnv;
  read: (file: string) => string;
  has: (file: string) => boolean;
  init: (...args: string[]) => Promise<{ code: number; out: string }>;
}

/** A repository with these files, where `{ link }` is a symbolic link; `at` is the project's folder in it. */
function project(t: TestContext, files: Record<string, string | { link: string }>, at = '.'): Project {
  const root = fs.realpathSync(tempDir('init-note'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  const top = path.join(root, 'app');
  const dir = path.join(top, at);
  fs.mkdirSync(dir, { recursive: true });
  spawnSync('git', ['init', '-q', top]);
  for (const [name, content] of Object.entries({ [path.join(at, 'package.json')]: '{"private": true}\n', ...files })) {
    const file = path.join(top, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (typeof content === 'string') fs.writeFileSync(file, content);
    else fs.symlinkSync(content.link, file);
  }
  const env = {
    HOME: root,
    CODEX_HOME: path.join(root, 'codex-home'),
    AGENTLANE_STATE_DIR: path.join(root, 'state'),
    CLAUDE_CONFIG_DIR: path.join(root, 'claude-config'),
  };
  return {
    dir,
    env,
    read: file => fs.readFileSync(path.join(dir, file), 'utf8'),
    has: file => fs.existsSync(path.join(dir, file)),
    init: async (...args) => {
      let out = '';
      const say = (text: string) => (out += text);
      const { install } = recordingInstaller();
      const code = await runAgentCommand('init', ['--dir', dir, ...args], { env, cwd: dir, install, stdout: say, stderr: say });
      return { code, out };
    },
  };
}

function notes(text: string): number {
  return text.split(NOTE).length - 1;
}

interface Case {
  what: string;
  files: Record<string, string | { link: string }>;
  agents: string;
  /** Every instructions file there is afterwards, by whether it holds the note. */
  after: Record<string, boolean>;
  /** The agents init says get no note. */
  without?: RegExp;
}

const CASES: Case[] = [
  { what: 'no instructions file', files: {}, agents: 'claude,codex', after: { 'AGENTS.md': true } },
  {
    what: 'AGENTS.md alone, which a new CLAUDE.md would hide from Claude Code',
    files: { 'AGENTS.md': OWN },
    agents: 'claude',
    after: { 'AGENTS.md': true },
  },
  {
    what: 'CLAUDE.md importing AGENTS.md',
    files: { 'AGENTS.md': OWN, 'CLAUDE.md': '@AGENTS.md\n' },
    agents: 'claude,codex',
    after: { 'AGENTS.md': true, 'CLAUDE.md': false },
  },
  {
    what: '.claude/CLAUDE.md importing AGENTS.md',
    files: { 'AGENTS.md': OWN, '.claude/CLAUDE.md': 'Read @../AGENTS.md first.\n' },
    agents: 'claude',
    after: { 'AGENTS.md': true, '.claude/CLAUDE.md': false },
  },
  {
    what: 'CLAUDE.md that only shows the import in a code block',
    files: { 'AGENTS.md': OWN, 'CLAUDE.md': 'To share rules, write:\n\n```\n@AGENTS.md\n```\n' },
    agents: 'claude,codex',
    after: { 'AGENTS.md': true, 'CLAUDE.md': true },
  },
  {
    what: 'CLAUDE.md that is a link to AGENTS.md',
    files: { 'AGENTS.md': OWN, 'CLAUDE.md': { link: 'AGENTS.md' } },
    agents: 'claude,codex',
    after: { 'AGENTS.md': true, 'CLAUDE.md': true },
  },
  {
    what: 'CLAUDE.md that took up the import after it got the note',
    files: { 'AGENTS.md': OWN, 'CLAUDE.md': `@AGENTS.md\n\n${NOTE}\n` },
    agents: 'claude',
    after: { 'AGENTS.md': true, 'CLAUDE.md': false },
  },
  {
    what: 'CLAUDE.md alone, which a new AGENTS.md would hide from agents that read one of the two',
    files: { 'CLAUDE.md': OWN },
    agents: 'claude,codex,copilot,cursor',
    after: { 'CLAUDE.md': true },
    without:
      /Codex doesn't read the project's CLAUDE\.md, .* Codex gets the skills and no note, .* ln -s CLAUDE\.md \S+\/AGENTS\.md\nGrok Build's .* its app .* no note/i,
  },
  {
    what: 'GEMINI.md alone, which Zed reads only while there is neither AGENTS.md nor CLAUDE.md',
    files: { 'GEMINI.md': OWN },
    agents: 'claude,copilot,antigravity',
    after: { 'GEMINI.md': true },
    without:
      /Claude Code doesn't read the project's GEMINI\.md, .* Claude Code gets the skills and no note, .* ln -s GEMINI\.md /,
  },
  {
    what: 'a CLAUDE.md that holds the note and nothing else',
    files: { 'CLAUDE.md': `${NOTE}\n` },
    agents: 'codex',
    after: { 'AGENTS.md': true, 'CLAUDE.md': true },
  },
  {
    what: 'a file only Codex reads, where Claude Code gets a CLAUDE.md',
    files: { 'TEAM.md': OWN, '.codex/config.toml': 'project_doc_fallback_filenames = ["TEAM.md"]\n' },
    agents: 'claude',
    after: { 'CLAUDE.md': true },
  },
  {
    what: 'a CLAUDE.md Codex falls back to, which a new AGENTS.md would hide from it',
    files: { 'CLAUDE.md': OWN, '.codex/config.toml': 'project_doc_fallback_filenames = ["TEAM.md", "CLAUDE.md"]\n' },
    agents: 'codex',
    after: { 'CLAUDE.md': true },
  },
  {
    what: 'Gemini CLI, which reads GEMINI.md',
    files: { 'AGENTS.md': OWN },
    agents: 'gemini,codex',
    after: { 'AGENTS.md': true, 'GEMINI.md': true },
  },
  {
    what: 'Gemini CLI set to read AGENTS.md',
    files: { 'AGENTS.md': OWN, '.gemini/settings.json': '{"context": {"fileName": ["AGENTS.md"]}}\n' },
    agents: 'gemini',
    after: { 'AGENTS.md': true },
  },
];

for (const { what, files, agents, after, without } of CASES) {
  test(`init writes one note where each agent reads it, and a second run changes nothing: ${what}`, async t => {
    const p = project(t, files);
    const first = await p.init('--agents', agents);
    assert.equal(first.code, 0, first.out);
    if (without) assert.match(first.out, without);
    else assert.doesNotMatch(first.out, /no note/);
    const present = ['AGENTS.md', 'CLAUDE.md', '.claude/CLAUDE.md', 'GEMINI.md'].filter(p.has);
    assert.deepEqual(Object.fromEntries(present.map(file => [file, notes(p.read(file)) === 1])), after, first.out);
    for (const file of present) assert.ok(notes(p.read(file)) <= 1, file);
    const written = present.map(p.read);
    assert.equal((await p.init('--agents', agents, '--check')).code, 0);
    assert.match((await p.init('--agents', agents)).out, /Nothing to change\./);
    assert.deepEqual(present.map(p.read), written);
  });
}

test('in a folder below one with a CLAUDE.md, where Claude Code reads no AGENTS.md, the note goes into a CLAUDE.md of its own', async t => {
  const p = project(t, { 'CLAUDE.md': OWN }, 'apps/web');
  assert.equal((await p.init('--agents', 'claude')).code, 0);
  assert.equal(notes(p.read('CLAUDE.md')), 1);
  assert.equal(p.has('AGENTS.md'), false);
});

test('init creates no CLAUDE.md in a package that would hide the AGENTS.md above it from Claude Code', async t => {
  const team = { 'AGENTS.md': OWN, 'apps/web/TEAM.md': OWN };
  const p = project(t, { ...team, 'apps/web/.codex/config.toml': 'project_doc_fallback_filenames = ["TEAM.md"]\n' }, 'apps/web');
  const run = await p.init('--agents', 'claude');
  assert.equal(run.code, 0, run.out);
  assert.match(run.out, /Claude Code gets the skills and no note/);
  assert.equal(p.has('CLAUDE.md') || p.has('AGENTS.md'), false);
});

const OLD = '<!-- agentlane:start (an older wording) -->\nOld text.\n<!-- agentlane:end -->';

test('init leaves every byte of the person’s own text, and puts a changed or repeated note right where the first one stands', async t => {
  const cases: [string, string][] = [
    [OWN, `${OWN}\n\n${NOTE}\n`],
    [`${OWN}\n`, `${OWN}\n\n${NOTE}\n`],
    [`${OWN}  \r\nMore.\r\n`, `${OWN}  \r\nMore.\r\n\r\n${NOTE.replaceAll('\n', '\r\n')}\r\n`],
    [`Before.\n\n${OLD}\n\nAfter.\n\n\n`, `Before.\n\n${NOTE}\n\nAfter.\n\n\n`],
    [`Before.\n\n${OLD}\n\nBetween.\n\n${NOTE}\n`, `Before.\n\n${NOTE}\n\nBetween.\n\n`],
    [`A\n${OLD}\nB\n${OLD}\nC`, `A\n${NOTE}\nB\nC`],
    [`A\r\n${OLD}\r\nB\r\n${OLD}\r\nC`, `A\r\n${NOTE.replaceAll('\n', '\r\n')}\r\nB\r\nC`],
  ];
  for (const [before, after] of cases) {
    const p = project(t, { 'AGENTS.md': before });
    const run = await p.init('--agents', 'codex');
    assert.equal(run.code, 0, run.out);
    assert.equal(p.read('AGENTS.md'), after);
  }
});

test('a write that fails halfway leaves the person’s file whole, and one that works keeps its link and its mode', async t => {
  const p = project(t, { 'docs/rules.md': OWN, 'AGENTS.md': { link: 'docs/rules.md' } });
  assert.equal((await p.init('--agents', 'codex')).code, 0);
  const rules = `${OWN}\n`.padEnd(4090, 'Never push to main.\n');
  const file = path.join(p.dir, 'docs', 'rules.md');
  fs.writeFileSync(file, rules);
  fs.chmodSync(file, 0o640);

  const blockBytes = process.platform === 'darwin' ? 1024 : 512;
  const upTo4096Bytes = ['-c', `ulimit -f ${String(4096 / blockBytes)}; exec "$@"`, 'sh'];
  const run = spawnSync('sh', [...upTo4096Bytes, process.execPath, CLI, 'init', '--dir', p.dir, '--agents', 'codex'], {
    encoding: 'utf8',
    env: { ...p.env, PATH: process.env.PATH },
  });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /couldn't write docs\/rules\.md \(EFBIG.*that file is as it was/);
  assert.match(run.stderr, /backed up in \S+init-backups/);
  assert.doesNotMatch(run.stdout, /updated/);
  assert.equal(p.read('AGENTS.md'), rules);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['rules.md']);

  const again = await p.init('--agents', 'codex');
  assert.equal(again.code, 0, again.out);
  assert.equal(p.read('docs/rules.md').startsWith(rules), true);
  assert.equal(notes(p.read('AGENTS.md')), 1);
  assert.ok(fs.lstatSync(path.join(p.dir, 'AGENTS.md')).isSymbolicLink());
  assert.equal(fs.statSync(file).mode & 0o777, 0o640);
});

test('a note init takes out leaves every line around it whole', async t => {
  const cases: [string, string][] = [
    [`@AGENTS.md\n${OLD}\nNever push to main.\n`, '@AGENTS.md\nNever push to main.\n'],
    [`@AGENTS.md\r\n${OLD}\r\n\r\nNever push.`, '@AGENTS.md\r\n\r\nNever push.'],
    [`${OLD}\n@AGENTS.md`, '@AGENTS.md'],
    [`@AGENTS.md\n${OLD}`, '@AGENTS.md\n'],
    [`@AGENTS.md and ${OLD}\nNever push.\n`, '@AGENTS.md and \nNever push.\n'],
  ];
  for (const [before, after] of cases) {
    const p = project(t, { 'AGENTS.md': OWN, 'CLAUDE.md': before });
    const run = await p.init('--agents', 'claude');
    assert.equal(run.code, 0, run.out);
    assert.equal(p.read('CLAUDE.md'), after);
  }
});

test('init writes nothing where a marker of the note lost its other half, since the note’s end can’t be told', async t => {
  for (const text of [
    `<!-- agentlane:start -->\n${OWN}\n`,
    `${OWN}\n<!-- agentlane:end -->\n`,
    `<!-- agentlane:start -->\n${OWN}\n${OLD}\n`,
  ]) {
    const p = project(t, { 'AGENTS.md': text });
    const run = await p.init('--agents', 'codex');
    assert.equal(run.code, 1, run.out);
    assert.match(run.out, /AGENTS\.md: it holds only one of the two <!-- agentlane:start --> and <!-- agentlane:end --> lines/);
    assert.equal(p.read('AGENTS.md'), text);
    assert.equal(p.has('.codex'), false);
  }
});

test('init leaves an instructions file that links out of the project alone, and says so', async t => {
  const p = project(t, { 'AGENTS.md': OWN, 'apps/web/AGENTS.md': { link: '../../AGENTS.md' } }, 'apps/web');
  const run = await p.init('--agents', 'codex');
  assert.equal(run.code, 0, run.out);
  assert.match(
    run.out,
    /AGENTS\.md leads to .+app\/AGENTS\.md, outside .+apps\/web, so agentlane's note isn't in it, and a new session .+ until that file says so\./,
  );
  assert.equal(p.read('AGENTS.md'), OWN);
});

test('init creates no instructions file through a folder that links out of the project, and says so', async t => {
  const p = project(t, {
    '.gemini/settings.json': '{"context": {"fileName": "docs/GEMINI.md"}}\n',
    docs: { link: '../elsewhere' },
  });
  const elsewhere = path.join(path.dirname(p.dir), 'elsewhere');
  const run = async () => {
    const { code, out } = await p.init('--agents', 'gemini');
    assert.equal(code, 0, out);
    return out;
  };
  assert.match(await run(), /docs is a link to a folder that doesn't exist, so agentlane's note isn't in it/);
  fs.mkdirSync(elsewhere);
  assert.match(await run(), /docs\/GEMINI\.md leads to \S+\/elsewhere\/GEMINI\.md, outside .*, so agentlane's note isn't in it/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

test('the command init prints for an agent without the note gives it one from any folder, and replaces no file', async t => {
  const settings = { '.gemini/settings.json': '{"context": {"fileName": "docs/GEMINI.md"}}\n' };
  const fallback = { '.codex/config.toml': 'project_doc_fallback_filenames = ["docs/GEMINI.md", "TEAM.md"]\n' };
  const cases: [string, string, string, Record<string, string>][] = [
    ['codex', 'CLAUDE.md', 'AGENTS.md', {}],
    ['gemini', 'TEAM.md', 'docs/GEMINI.md', { ...settings, ...fallback }],
  ];
  for (const [agent, own, link, more] of cases) {
    const at = "omer's app";
    const files = Object.fromEntries(Object.entries({ [own]: OWN, ...more }).map(([file, text]) => [path.join(at, file), text]));
    const p = project(t, files, at);
    const above = path.dirname(p.dir);
    for (const file of [own, link]) {
      fs.mkdirSync(path.dirname(path.join(above, file)), { recursive: true });
      fs.writeFileSync(path.join(above, file), 'Above.');
    }
    const first = await p.init('--agents', agent);
    const printed = /run this and then init again: (.+)$/m.exec(first.out)?.[1];
    assert.ok(printed, first.out);
    const ran = spawnSync('/bin/sh', ['-c', printed], { cwd: above, encoding: 'utf8' });
    assert.equal(ran.status, 0, `${printed}\n${ran.stderr}`);
    const again = await p.init('--agents', agent);
    assert.equal(again.code, 0, again.out);
    assert.doesNotMatch(again.out, /no note/);
    assert.equal(p.read(link), `${OWN}\n\n${NOTE}\n`);
    assert.equal(p.read(own), p.read(link));
    for (const file of [own, link]) assert.equal(fs.readFileSync(path.join(above, file), 'utf8'), 'Above.');

    fs.rmSync(path.join(p.dir, link));
    fs.writeFileSync(path.join(p.dir, link), 'Mine.');
    assert.notEqual(spawnSync('/bin/sh', ['-c', printed], { cwd: above }).status, 0);
    assert.equal(p.read(link), 'Mine.');
  }
});

test('a project wired before there was a note gets it from init, init --check names it, and doctor doesn’t complain', async t => {
  const p = project(t, { 'AGENTS.md': OWN });
  await p.init('--agents', 'codex');
  fs.writeFileSync(path.join(p.dir, 'AGENTS.md'), OWN);
  const check = await p.init('--agents', 'codex', '--check');
  assert.equal(check.code, 1);
  assert.match(check.out, /would update +AGENTS\.md +how to run the app \(codex\)/);
  assert.deepEqual(
    agentWiringChecks(p.dir, p.env).filter(c => c.warning),
    [],
  );
});
