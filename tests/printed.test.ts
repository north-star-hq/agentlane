import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { CLI } from '../src/name.ts';
import { printer, type Call } from '../src/printed.ts';
import { tempDir } from './support/fakes.ts';

const SCRIPT = path.resolve(import.meta.dirname, '..', 'src', 'cli.ts');

function program(file: string, script: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return file;
}

function folder(...names: string[]): string {
  const dir = path.join(fs.realpathSync(tempDir('printed')), ...names);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** The same file under the path npx runs it from, beside what npx was asked for. */
function throughNpx(spec: string): string {
  const cache = folder('_npx', '0123456789abcdef');
  fs.writeFileSync(path.join(cache, 'package.json'), JSON.stringify({ _npx: { packages: [spec] } }));
  const link = path.join(cache, 'node_modules', '.bin', 'agentlane');
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(SCRIPT, link);
  return link;
}

const HOW: [string, () => { cwd: string; script: string; path?: string }][] = [
  [
    'installed in the project',
    () => {
      const cwd = folder('a project');
      program(path.join(cwd, CLI), `exec node '${SCRIPT}' "$@"`);
      return { cwd, script: SCRIPT };
    },
  ],
  [
    'installed above the folder it runs in, whose path has a space',
    () => {
      const cwd = folder('a project', 'src');
      program(path.join(path.dirname(cwd), CLI), `exec node '${SCRIPT}' "$@"`);
      return { cwd, script: SCRIPT };
    },
  ],
  [
    'through npx, at the version it was asked for',
    () => {
      const bin = folder('bin');
      program(path.join(bin, 'npx'), `[ "$1 $2" = "-y agentlane@next" ] || exit 64; shift 2; exec node '${SCRIPT}' "$@"`);
      return { cwd: folder('project'), script: throughNpx('agentlane@next'), path: bin };
    },
  ],
  [
    'installed for the whole machine',
    () => {
      const bin = folder('bin');
      fs.symlinkSync(SCRIPT, path.join(bin, 'agentlane'));
      return { cwd: folder('project'), script: path.join(bin, 'agentlane'), path: bin };
    },
  ],
  ['from a checkout', () => ({ cwd: folder('project'), script: SCRIPT })],
];

for (const [how, place] of HOW) {
  test(`a command that up prints runs as printed: ${how}`, () => {
    const { cwd, script, path: first } = place();
    const env = { ...process.env, PATH: [...(first === undefined ? [] : [first]), process.env.PATH ?? ''].join(path.delimiter) };
    const refused = spawnSync(process.execPath, [script, 'up'], { cwd, env, encoding: 'utf8' });
    assert.equal(refused.status, 2, refused.stderr);
    const printed = /\('(.+? schema)' prints its JSON Schema\)/.exec(refused.stderr)?.[1];
    assert.ok(printed, refused.stderr);
    const ran = spawnSync('/bin/sh', ['-c', printed], { cwd, env, encoding: 'utf8' });
    assert.equal(ran.status, 0, `${printed}\n${ran.stderr}`);
    assert.match(ran.stdout, /"title": "agentlane\.json"/);
  });
}

const TEXTS: [string[], string, string][] = [
  [['up', '--worktree', 'apps/web'], `run ${CLI} up, or ${CLI} release`, 'run X up --worktree apps/web, or X release'],
  [['up', '--worktree=apps/web'], `${CLI} up --platform ios`, 'X up --worktree=apps/web --platform ios'],
  [
    ['up', '--worktree', '.'],
    `${CLI} up --worktree a, or ${CLI} up --worktree b\nor ${CLI} up`,
    'X up --worktree a, or X up --worktree b\nor X up --worktree .',
  ],
  [['up', '--platform', 'android'], `run ${CLI} up again`, 'run X up --platform android again'],
  [['doctor'], `${CLI} up again`, 'X up again'],
  [['doctor'], `so ${CLI} exists, or "$d/${CLI}" hook guard`, `so ${CLI} exists, or "$d/${CLI}" hook guard`],
];

test('a printed up keeps the folder and, to run again, the options this one was given; a path stays a path', () => {
  const script = '/opt/agentlane/cli.js';
  for (const [args, text, expected] of TEXTS) {
    const call: Call = { cwd: folder(), script, args, env: {} };
    assert.equal(printer(['up', 'release', 'hook'], call)(text).replaceAll(`node ${script}`, 'X'), expected);
  }
});
