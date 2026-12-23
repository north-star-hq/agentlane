import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { BIN } from '../src/name.ts';
import { printCommandsFor, upAgain } from '../src/printed.ts';
import { shellQuote } from '../src/registry/format.ts';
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

function install(project: string): void {
  program(path.join(project, BIN), `exec node '${SCRIPT}' "$@"`);
}

function linked(file: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.symlinkSync(SCRIPT, file);
  return file;
}

/** A folder for PATH whose npx runs this checkout, and only for the package it is asked for here. */
function npx(spec: string): string {
  const bin = folder('bin');
  program(path.join(bin, 'npx'), `[ "$1 $2" = "-y ${spec}" ] || exit 64; shift 2; exec node '${SCRIPT}' "$@"`);
  return bin;
}

/** The same file under the path npx runs it from, beside what npx was asked for. */
function throughNpx(spec: string): string {
  const cache = folder('_npx', '0123456789abcdef');
  fs.writeFileSync(path.join(cache, 'package.json'), JSON.stringify({ _npx: { packages: [spec] } }));
  return linked(path.join(cache, BIN));
}

interface Place {
  /** Where the agent's shell is. */
  reader: string;
  /** Where the toolkit runs, when a wrapper changed folder. */
  cwd?: string;
  /** The folder the printed command is for, when it isn't the agent's. */
  target?: string;
  script?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  path?: string;
  /** Takes away what only the wrapper could see. */
  after?: () => void;
}

const HOW: [string, () => Place][] = [
  [
    'installed in the project',
    () => {
      const reader = folder('a project');
      install(reader);
      return { reader };
    },
  ],
  [
    'below an install, in a path with a space, an apostrophe and quotes',
    () => {
      const reader = folder(`omer's "own" app`, 'src');
      install(path.dirname(reader));
      return { reader };
    },
  ],
  [
    'through npx, at the version it was asked for',
    () => ({ reader: folder('project'), script: throughNpx('agentlane@next'), path: npx('agentlane@next') }),
  ],
  [
    'installed for the whole machine',
    () => {
      const bin = folder('bin');
      return { reader: folder('project'), script: linked(path.join(bin, 'agentlane')), path: bin };
    },
  ],
  ['from a checkout', () => ({ reader: folder('project') })],
  [
    'for another folder, which has no install',
    () => {
      const reader = folder('a project');
      install(reader);
      const target = path.join(path.dirname(reader), "omer's worktree");
      fs.mkdirSync(target);
      return { reader, target, args: ['--worktree', "../omer's worktree"] };
    },
  ],
  [
    "by a package manager's script, which runs in the project's folder and not the agent's",
    () => {
      const reader = folder('a project', 'src');
      const cwd = path.dirname(reader);
      install(cwd);
      return { reader, cwd, target: cwd, env: { INIT_CWD: reader } };
    },
  ],
  [
    'by pnpm exec, from the folder above the package',
    () => {
      const reader = folder('monorepo');
      const cwd = path.join(reader, 'apps', 'web');
      install(cwd);
      return { reader, cwd, target: cwd, env: { PNPM_PACKAGE_NAME: 'web' } };
    },
  ],
  [
    "from Yarn's archive, which only Yarn can read",
    () => {
      const reader = folder('project');
      const script = linked(path.join(reader, '.yarn/cache/agentlane.zip/node_modules/agentlane/dist/cli.js'));
      const after = () => {
        fs.rmSync(script);
      };
      return { reader, script, path: npx('agentlane'), after };
    },
  ],
];

for (const [how, place] of HOW) {
  test(`a command that up prints runs as printed, on the folder it is for: ${how}`, () => {
    const { reader, cwd = reader, target = reader, script = SCRIPT, args = [], env: more, path: first, after } = place();
    const env = { ...process.env, PATH: [...(first === undefined ? [] : [first]), process.env.PATH ?? ''].join(path.delimiter) };
    const refused = spawnSync(process.execPath, [script, 'up', ...args], { cwd, env: { ...env, ...more }, encoding: 'utf8' });
    assert.equal(refused.status, 2, refused.stderr);
    after?.();
    const printed = /\('(.+) schema' prints its JSON Schema\)/.exec(refused.stderr)?.[1];
    assert.ok(printed, refused.stderr);
    const ran = spawnSync('/bin/sh', ['-c', `${printed} doctor`], { cwd: reader, env, encoding: 'utf8' });
    assert.ok(ran.stdout.includes(`no agentlane.json in ${target} or above it`), `${printed}\n${ran.stdout}${ran.stderr}`);
  });
}

const AGAIN: [string[], string][] = [
  [['up', '--platform', 'android', '--worktree', 'apps/web', '--no-setup'], 'up --platform android --no-setup'],
  [['exec', '--no-app', '--', 'test', '--platform', 'ios'], 'up --no-app'],
  [['exec', '--platform=web', '--devices', '2', '--', 'test'], 'up --platform=web'],
  [['doctor', '--platform', 'ios'], 'up'],
];

test('the up to run again has the options of the one that failed, and none of the command exec was given', () => {
  for (const [args, expected] of AGAIN) {
    printCommandsFor({ cwd: folder(), script: SCRIPT, args, env: {} });
    assert.equal(upAgain(), `node ${shellQuote(SCRIPT)} ${expected}`);
  }
});
