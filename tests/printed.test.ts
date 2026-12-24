import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { machineFailure } from '../src/failure.ts';
import { BIN } from '../src/name.ts';
import { printCommandsFor, sameCallOn, upAgain } from '../src/printed.ts';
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

test('the call to make for one phone is the call as it was made, with the name among its options and no text a flow was given', () => {
  printCommandsFor({ cwd: folder(), script: SCRIPT, args: ['look'], env: {} });
  for (const [command, args, expected] of [
    ['look', ['--interactive'], 'look --interactive --on small'],
    ['look', ['--on', 'ios', '--depth', '2'], 'look --depth 2 --on small'],
    ['run', ['--on=ios', 'a flow.yaml'], "run 'a flow.yaml' --on small"],
    ['device', ['location', '--', '-33.8,151.2'], 'device location --on small -- -33.8,151.2'],
    ['run', ['login.yaml', '--env', 'PASSWORD=hunter2'], 'run --on small ...'],
  ] as const) {
    const again = sameCallOn(command, args, ['small']);
    assert.equal(again.replace(/, with the other arguments.*/, ''), `node ${shellQuote(SCRIPT)} ${expected}`);
  }
});

/** The folders `a` and `b` side by side, with a shell in `a`. */
function sideBySide(): { reader: string; other: string } {
  const root = folder();
  for (const name of ['a', 'b']) fs.mkdirSync(path.join(root, name));
  return { reader: path.join(root, 'a'), other: path.join(root, 'b') };
}

test('the restart to run for another folder sets its variable for the restart', () => {
  const { reader, other } = sideBySide();
  const refused = spawnSync(process.execPath, [SCRIPT, 'restart', '--worktree', '../b'], { cwd: reader, encoding: 'utf8' });
  const printed = /e\.g\. (.+)$/m.exec(refused.stderr)?.[1];
  assert.ok(printed, refused.stderr);
  const bin = folder('bin');
  program(path.join(bin, 'node'), 'shift; echo "$KEY: $* in $(pwd -P)"');
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}` };
  const ran = spawnSync('/bin/sh', ['-c', printed], { cwd: reader, env, encoding: 'utf8' });
  assert.equal(ran.stdout, `value: restart api in ${other}\n`, printed);
});

test('a flow run again as printed, for the lane of another folder, still finds its file', async () => {
  const { reader, other } = sideBySide();
  fs.writeFileSync(path.join(reader, 'flow.yaml'), '- back\n');
  const args = ['flow.yaml', '--worktree', '../b'];
  const env = { ...process.env, AGENTLANE_STATE_DIR: path.join(folder(), 'state') };
  printCommandsFor({ cwd: reader, script: SCRIPT, args: ['run', ...args], env: {} });
  const failed = await machineFailure(Object.assign(new Error('full'), { code: 'ENOSPC' }), { command: 'run', args, env });
  const printed = /hen run: (.+)$/.exec(failed?.text ?? '')?.[1];
  assert.ok(printed, failed?.text);
  const ran = spawnSync('/bin/sh', ['-c', printed], { cwd: reader, env, encoding: 'utf8' });
  assert.match(ran.stderr, /holds no lane/, printed);
  assert.ok(ran.stderr.includes(`cd ${other} && `), ran.stderr);
});

test('what to run again never repeats what a command under exec or a flow was given', async () => {
  const env = { ...process.env, AGENTLANE_STATE_DIR: path.join(folder(), 'state') };
  for (const [command, args, says] of [
    [
      'exec',
      ['--platform', 'web', '--', '/usr/bin/docker', 'login', '-p', 'hunter2'],
      /exec command again, the one that runs docker, with/,
    ],
    ['exec', ['--', 'TOKEN=hunter2 deploy'], /exec command again, with all its arguments/],
    ['run', ['login.yaml', '--env', 'PASSWORD=hunter2'], /run command again, with all its arguments/],
    ['run', ['--yaml=- inputText: hunter2'], /run command again, with all its arguments/],
  ] as const) {
    printCommandsFor({ cwd: folder(), script: SCRIPT, args: [command, ...args], env: {} });
    const failed = await machineFailure(Object.assign(new Error('full'), { code: 'ENOSPC' }), { command, args, env });
    assert.match(failed?.text ?? '', says);
    assert.doesNotMatch(failed?.text ?? '', /hunter2/);
  }
});

test('no file init writes in a project holds a path or a command of the machine it ran on', () => {
  const places = { project: folder('app'), reader: folder('shell'), home: folder('home'), state: folder('state') };
  const manifest = path.join(places.project, 'package.json');
  fs.writeFileSync(manifest, JSON.stringify({ devDependencies: { agentlane: '*' } }));
  const script = throughNpx('agentlane@next');
  const ran = spawnSync(process.execPath, [script, 'init', '--all'], {
    cwd: places.project,
    env: { PATH: process.env.PATH, HOME: places.home, AGENTLANE_STATE_DIR: places.state, INIT_CWD: places.reader },
    encoding: 'utf8',
  });
  assert.equal(ran.status, 0, ran.stderr);
  const unique = [...Object.values(places), path.resolve(script, '../../../..')].map(dir => path.basename(path.dirname(dir)));
  const ofThisMachine = [...unique, path.resolve(import.meta.dirname, '..'), process.execPath, 'agentlane@next'];
  const written = fs
    .readdirSync(places.project, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => path.join(entry.parentPath, entry.name));
  assert.ok(written.includes(path.join(places.project, '.mcp.json')), written.join('\n'));
  const leaks = written.flatMap(file => {
    const text = fs.readFileSync(file, 'utf8');
    return ofThisMachine.filter(mark => text.includes(mark)).map(mark => `${path.relative(places.project, file)}: ${mark}`);
  });
  assert.deepEqual(leaks, []);
});
