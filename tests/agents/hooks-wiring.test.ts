import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { execFile, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { runAgentCommand } from '../../src/agents/cli.ts';
import { agentHookChecks, hookExit, MARK_MAX_AGE_MS } from '../../src/agents/hook-check.ts';
import { GUARDED_WORDS, hookCommand, UNSPLIT_SED } from '../../src/agents/launcher.ts';
import { toolVersion } from '../../src/agents/package.ts';
import { aimsOf } from '../../src/plugin/aims.ts';
import { readHookInput } from '../../src/plugin/conventions.ts';
import { runHookCommand } from '../../src/plugin/hook-cli.ts';
import { readHookMark, writeHookMark } from '../../src/plugin/hook-mark.ts';
import { systemProcesses } from '../../src/processes.ts';
import type { Agent } from '../../src/registry/owner.ts';
import { AGENTS } from '../../src/registry/owner.ts';
import { tcpProbe } from '../../src/registry/ports.ts';
import { readRegistryStatus } from '../../src/registry/registry.ts';
import { runRegistryCommand } from '../../src/registry-cli.ts';
import { tempDir } from '../support/fakes.ts';
import { hermeticEnv } from '../support/hermetic.ts';
import type { HookInputShape } from '../support/hook-input.ts';
import { DOCUMENTED_INPUT, formatsOf } from '../support/hook-input.ts';
import { recordingInstaller } from '../support/installer.ts';
import { toolkitEntry, writeToolkit } from '../support/toolkit.ts';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, '..', '..');
const HOOK_SH = path.join(ROOT, 'plugin', 'scripts', 'hook.sh');
const GIT_ENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

interface Fixture {
  root: string;
  state: string;
  env: (extra?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
  repo: (name: string) => string;
  cleanup: () => void;
}

function fixture(label: string): Fixture {
  const root = fs.realpathSync(tempDir(label));
  const env = (extra: NodeJS.ProcessEnv = {}) => hermeticEnv(root, { ...GIT_ENV, ...extra });
  return {
    root,
    state: path.join(root, 'state'),
    env,
    repo: name => {
      const dir = path.join(root, name);
      fs.mkdirSync(dir, { recursive: true });
      git(dir, env(), 'init', '-q');
      return dir;
    },
    cleanup: () => {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function git(dir: string, env: NodeJS.ProcessEnv, ...args: string[]): void {
  const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** A toolkit at `dir` that writes each call's arguments to `log`, then runs the real CLI. */
function installToolkit(dir: string, log: string, run = `exec "${process.execPath}" "${toolkitEntry(dir)}" "$@"`): string {
  return writeToolkit(dir, `printf '%s\\n' "$*" >> "${log}"\n${run}`);
}

function calls(log: string): string[] {
  return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [];
}

async function init(dir: string, env: NodeJS.ProcessEnv, ...args: string[]): Promise<string> {
  let out = '';
  const code = await runAgentCommand('init', args, {
    env,
    cwd: dir,
    install: recordingInstaller().install,
    stdout: text => (out += text),
    stderr: text => (out += text),
    now: () => Date.UTC(2026, 10, 10, 9, 0, 0),
  });
  assert.equal(code, 0, out);
  return out;
}

function json(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function commandsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(commandsIn);
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap(commandsIn);
  return [];
}

const HOOK_FILES: Record<Agent, string> = {
  claude: '.claude/settings.json',
  codex: '.codex/hooks.json',
  cursor: '.cursor/hooks.json',
  copilot: '.github/hooks/agentlane.json',
  gemini: '.gemini/settings.json',
  antigravity: '.agents/hooks.json',
};

function hookCommandsOf(dir: string, agent: Agent, event: 'pre-tool-use' | 'session-end'): string[] {
  return commandsIn(json(path.join(dir, HOOK_FILES[agent]))).filter(c => c.includes(` hook ${event} --agent ${agent}`));
}

function sleeper(): ChildProcess {
  return spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });
}

async function claim(f: Fixture, owner: number, worktree: string): Promise<string> {
  const out: string[] = [];
  const code = await runRegistryCommand('claim', ['--worktree', worktree, '--json', '--no-device', '--services', 'none'], {
    env: f.env({ AGENTLANE_OWNER_PID: String(owner) }),
    cwd: worktree,
    stdout: text => out.push(text),
    stderr: text => out.push(text),
    processes: systemProcesses,
    ports: tcpProbe,
    devices: {},
  });
  assert.equal(code, 0, out.join(''));
  return (JSON.parse(out.join('')) as { lane: { id: string } }).lane.id;
}

function held(f: Fixture): string[] {
  return readRegistryStatus({ dir: f.state, processes: systemProcesses, devices: {} }).lanes.map(l => l.id);
}

async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!done() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
}

function sh(command: string, cwd: string, env: NodeJS.ProcessEnv, input: string) {
  return spawnSync('/bin/sh', ['-c', command], { cwd, env, input, encoding: 'utf8' });
}

for (const plugin of [false, true]) {
  test(`init writes every agent's guard hook, and the session-end hook where the agent has one, ${plugin ? 'with' : 'without'} the Claude plugin enabled`, async () => {
    const f = fixture('hooks-every-agent');
    try {
      const dir = f.repo('app');
      if (plugin)
        write(path.join(dir, '.claude/settings.json'), JSON.stringify({ enabledPlugins: { 'agentlane@agentlane': true } }));
      await init(dir, f.env(), '--all');
      for (const agent of AGENTS) {
        assert.equal(hookCommandsOf(dir, agent, 'pre-tool-use').length, 1, `${agent} guard`);
        assert.equal(hookCommandsOf(dir, agent, 'session-end').length, agent === 'antigravity' ? 0 : 1, `${agent} release`);
      }
      const claude = json(path.join(dir, '.claude/settings.json')) as { hooks: Record<string, unknown> };
      assert.deepEqual(Object.keys(claude.hooks).sort(), ['PreToolUse', 'SessionEnd']);
    } finally {
      f.cleanup();
    }
  });
}

const SPLIT_NAMES = [
  "xcrun 'sim'ctl boot booted",
  'xcrun sim\\ctl boot booted',
  "a''db shell",
  'a\\db shell',
  "emu''lator -avd x",
  "agent-''browser --session x open",
  'playwright\\-cli kill-all',
  "npx @play''wright/cli kill-all",
  `sh -c 'xcrun sim""ctl boot booted'`,
  "a$''db shell",
  "xcrun sim$'c'tl boot booted",
  'xcrun sim\\\nctl boot booted',
  'a\\\ndb shell',
  `bash -c "a\\\ndb shell"`,
  'a$"db" shell',
  'xcrun sim$"ctl" boot booted',
  `bash -c 'a$"db" shell'`,
  'a{d,}b shell',
  'a{d..d}b shell',
  'xcrun sim{c,}tl boot booted',
  'e{nv,mulator} -avd x',
  "do''cker run -d postgres",
  'sh -c \'pod""man-compose up -d\'',
];

const PLAIN = [
  'git status && pnpm test',
  `printf 'a\\nb\\n' | grep -c "$HOME"`,
  'cd src\ngit diff -- "it\'s.ts"',
  "echo $'tab\\there' \\\n  && ls",
  'mkdir -p src/{api,web}',
  "jq '{name,version}' package.json",
  'cp app.json{,.bak}',
  "awk '{print $1, $2}' list.txt",
  'node -e "console.log({a: 1, b: 2})"',
  'echo {1..3}',
  'ls -la',
  'nohup pnpm dev > dev.log 2>&1 &',
];

test('the guard hooks init writes start no node process for a command with no device or browser tool in it', async () => {
  const f = fixture('hooks-no-node');
  try {
    const dir = f.repo('app');
    await init(dir, f.env(), '--all');
    const log = path.join(f.root, 'calls.log');
    const bin = path.join(f.root, 'bin');
    write(path.join(bin, 'node'), `#!/bin/sh\nprintf 'node %s\\n' "$*" >> "${log}"\nexit 0\n`);
    fs.chmodSync(path.join(bin, 'node'), 0o755);
    const toolkit = path.join(dir, 'node_modules/.bin/agentlane');
    write(toolkit, `#!/bin/sh\nprintf 'toolkit %s\\n' "$*" >> "${log}"\nexec node "$@"\n`);
    fs.chmodSync(toolkit, 0o755);
    const env = f.env({
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
      CLAUDE_PROJECT_DIR: dir,
      CURSOR_PROJECT_DIR: dir,
    });
    for (const shell of SPLIT_NAMES) assert.notDeepEqual(aimsOf(shell, {}, dir), [], `the guard judges ${shell}`);
    const routes = [
      ...AGENTS.map(agent => ({
        agent,
        command: hookCommandsOf(dir, agent, 'pre-tool-use')[0] ?? '',
        args: ` --agent ${agent}`,
        formats: formatsOf(agent),
      })),
      { agent: 'plugin', command: `"${HOOK_SH}" pre-tool-use`, args: '', formats: formatsOf('claude') },
    ];
    for (const { agent, command, args, formats } of routes) {
      assert.ok(command, agent);
      for (const [format, shape] of formats) {
        const input = (shell: string) => JSON.stringify(shape(shell, dir));
        for (const plain of PLAIN) {
          const quiet = sh(command, dir, env, input(plain));
          assert.equal(quiet.status, 0, `${agent}, ${format}: ${quiet.stderr}`);
          assert.equal(quiet.stdout, agent === 'cursor' ? '{"permission":"allow"}\n' : '', agent);
          assert.deepEqual(calls(log), [], `${agent}, ${format}: started the toolkit or node for ${plain}`);
        }
        for (const shell of ['xcrun simctl boot booted', 'docker run -d postgres', ...SPLIT_NAMES]) {
          const device = sh(command, dir, env, input(shell));
          assert.equal(device.status, 0, `${agent}, ${format}: ${device.stderr}`);
          assert.deepEqual(
            calls(log),
            [`toolkit hook pre-tool-use${args}`, `node hook pre-tool-use${args}`],
            `${agent}, ${format}: ${shell} reaches the guard`,
          );
          fs.rmSync(log);
        }
      }
    }
  } finally {
    f.cleanup();
  }
});

const GUARDED_COMMANDS: Record<(typeof GUARDED_WORDS)[number], (name: string) => string> = {
  simctl: name => `xcrun ${name} boot booted`,
  adb: name => `${name} shell`,
  emulator: name => `${name} -avd x`,
  avdmanager: name => `${name} delete avd -n x`,
  'playwright-cli': name => `${name} kill-all`,
  '@playwright/cli': name => `npx ${name} kill-all`,
  'agent-browser': name => `${name} --session x open`,
  docker: name => `${name} run -d postgres`,
  podman: name => `${name} compose up -d`,
};

function splitsOf(word: string): string[] {
  const cuts = ["''", '""', "$''", '$""', '\\', '\\\n', '{,}'];
  const at = Array.from({ length: word.length }, (_, i) => i);
  const between = at.slice(1).flatMap(i => cuts.map(cut => word.slice(0, i) + cut + word.slice(i)));
  const around = at.flatMap(i => {
    const [before, c, after] = [word.slice(0, i), word.slice(i, i + 1), word.slice(i + 1)];
    return [
      `${before}$'${c}'${after}`,
      `${before}$"${c}"${after}`,
      `${before}{${c},}${after}`,
      ...(/[A-Za-z0-9]/.test(c) ? [`${before}{${c}..${c}}${after}`] : []),
    ];
  });
  const firstOfTwo = at.slice(2).map(i => `{${word.slice(0, i)},}${word.slice(i)}`);
  return [...between, ...around, ...firstOfTwo];
}

/** The `case` statement that decides whether a guard hook starts the toolkit, and the variable it reads the input from. */
function filterOf(route: Agent | 'plugin'): { variable: string; filter: string } {
  if (route === 'plugin') {
    const script = /^ {2}case .*?\n {2}esac$/ms.exec(fs.readFileSync(HOOK_SH, 'utf8'));
    assert.ok(script, 'hook.sh has its filter');
    return { variable: 'input', filter: script[0] };
  }
  const settings = /^i=\$\(cat\); (case .*? esac);/s.exec(hookCommand(route, 'pre-tool-use'));
  assert.ok(settings?.[1], `${route}'s hook has its filter`);
  return { variable: 'i', filter: settings[1] };
}

function encodingOf(shape: HookInputShape, cwd: string): (command: string) => string {
  const [before = '', after = '', ...rest] = JSON.stringify(shape('COMMAND', cwd)).split('COMMAND');
  assert.deepEqual(rest, [], 'the shape names the command once');
  return command => JSON.stringify(shape(command, cwd)).slice(before.length, -after.length || undefined);
}

test('every way of splitting a guarded tool name with quotes, backslashes, line continuations or brace expansion passes all seven guard filters, in every input shape the agents send, under /bin/sh and /bin/dash', async () => {
  const f = fixture('hooks-split-names');
  try {
    const bare = GUARDED_WORDS.flatMap(word => splitsOf(word).map(split => GUARDED_COMMANDS[word](split)));
    for (const command of bare) assert.notDeepEqual(aimsOf(command, {}, f.root), [], `the guard judges ${command}`);
    const cases = bare.flatMap(command => [command, `sh -c '${command}'`, `bash -c "${command}"`]);
    const runs = new Map<string, { variable: string; filter: string; format: string; shape: HookInputShape }>();
    for (const route of [...AGENTS, 'plugin' as const]) {
      const { variable, filter } = filterOf(route);
      for (const [format, shape] of formatsOf(route === 'plugin' ? 'claude' : route)) {
        for (const command of cases) assert.equal(readHookInput(JSON.stringify(shape(command, f.root))).command, command, format);
        const encoded = cases.map(encodingOf(shape, f.root)).join('\n');
        const key = `${variable}\0${filter}\0${encoded}`;
        if (!runs.has(key)) runs.set(key, { variable, filter, format, shape });
      }
    }
    assert.ok(runs.size >= 3, 'Copilot’s toolArgs and the plugin’s variable each make a run of their own');
    const checks = [...runs.values()].flatMap(({ variable, filter, format, shape }, at) => {
      const inputs = path.join(f.root, `inputs-${String(at)}`);
      fs.writeFileSync(inputs, cases.map(command => `${JSON.stringify(shape(command, f.root))}\n`).join(''));
      const driver = `n=0; while IFS= read -r line; do n=$((n + 1)); ${variable}=$line; (\n${filter}\necho "$n"\n); done < "${inputs}"`;
      return ['/bin/sh', '/bin/dash'].map(async shell => {
        const { stdout } = await execFileAsync(shell, ['-c', driver], { encoding: 'utf8', env: f.env() });
        const passed = new Set(stdout.split('\n').filter(line => /^\d+$/.test(line)));
        const skipped = cases.filter((_, n) => !passed.has(String(n + 1)));
        assert.deepEqual(skipped, [], `under ${shell}, in ${format}'s input, the filter skips these:\n${filter}`);
      });
    });
    await Promise.all(checks);
  } finally {
    f.cleanup();
  }
});

test('Copilot’s hook judges a tool name split by a line continuation inside its toolArgs', async () => {
  const f = fixture('hooks-copilot-split');
  try {
    const dir = f.repo('app');
    await init(dir, f.env(), '--agents', 'copilot');
    const log = path.join(f.root, 'calls.log');
    installToolkit(dir, log);
    const unreadable = path.join(f.root, 'state-is-a-file');
    fs.writeFileSync(unreadable, '');
    const env = f.env({ AGENTLANE_STATE_DIR: unreadable });
    const command = hookCommandsOf(dir, 'copilot', 'pre-tool-use')[0] ?? '';
    const reply = sh(command, dir, env, JSON.stringify(DOCUMENTED_INPUT.copilot('a\\\ndb shell', dir)));
    assert.equal(reply.status, 0, reply.stderr);
    assert.deepEqual(calls(log), ['hook pre-tool-use --agent copilot']);
    assert.match(reply.stderr, /the device guard failed, so this command runs unguarded/);
  } finally {
    f.cleanup();
  }
});

test('the one command the guard filters let through and the guard judges is a guarded command held whole in a variable of the agent host’s environment', () => {
  const f = fixture('hooks-env-command');
  try {
    const host = { X: 'adb shell', Y: 'adb' };
    const whole = ['sh -c "$X"', 'bash -c $X', 'sh -c "${X}"'];
    for (const command of whole) assert.notDeepEqual(aimsOf(command, host, f.root), [], `the guard judges ${command}`);
    for (const command of ['sh -c "$Y shell"', 'eval "$X"', 'sh -c "x$X"'])
      assert.deepEqual(aimsOf(command, host, f.root), [], `the guard reads no part of a variable in ${command}`);
    for (const route of [...AGENTS, 'plugin' as const]) {
      const { variable, filter } = filterOf(route);
      for (const command of whole) {
        const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: f.root });
        const run = spawnSync('/bin/sh', ['-c', `${filter}\necho passed`], {
          encoding: 'utf8',
          env: { ...f.env(host), [variable]: input },
        });
        assert.equal(run.stdout.includes('passed'), false, `${route} lets ${command} through`);
      }
    }
  } finally {
    f.cleanup();
  }
});

test('the plugin’s hook script checks the same words as the hooks init writes', () => {
  const text = fs.readFileSync(HOOK_SH, 'utf8');
  assert.ok(text.includes(`case $(printf '%s' "$input" | ${UNSPLIT_SED}) in`), 'hook.sh rejoins split names the same way');
  const pattern = /^\s*(\*simctl\*.*)\) ;;$/m.exec(text)?.[1] ?? '';
  assert.deepEqual(
    pattern.split('|').map(word => word.trim()),
    GUARDED_WORDS.map(word => `*${word}*`),
  );
});

test('a session-end hook run from a main checkout with no toolkit releases the lane held in its worktree that has one', async () => {
  const f = fixture('hooks-worktree');
  const owner = sleeper();
  try {
    const main = f.repo('main');
    write(path.join(main, 'README.md'), 'main\n');
    git(main, f.env(), 'add', '-A');
    git(main, f.env(), 'commit', '-q', '-m', 'main');
    const worktree = path.join(f.root, 'main-worktrees', 'feature');
    git(main, f.env(), 'worktree', 'add', '-q', worktree);
    const log = path.join(f.root, 'calls.log');
    installToolkit(worktree, log);
    const env = f.env({ AGENTLANE_OWNER_PID: String(owner.pid), CLAUDE_PROJECT_DIR: main });
    for (const [route, command] of [
      ['settings', hookCommand('claude', 'session-end')],
      ['plugin', `"${HOOK_SH}" session-end`],
    ] as const) {
      const lane = await claim(f, owner.pid ?? 0, worktree);
      const end = JSON.stringify({ hook_event_name: 'SessionEnd', session_id: route, reason: 'other', cwd: main });
      const result = sh(command, main, env, end);
      assert.equal(result.status, 0, `${route}: ${result.stderr}`);
      assert.match(result.stderr, new RegExp(`releasing 1 lane\\(s\\) .*: ${lane}`), route);
      await until(() => held(f).length === 0);
      assert.deepEqual(held(f), [], `${route}: the worktree's lane is released`);
    }
    assert.deepEqual(calls(log), ['hook session-end --agent claude', 'hook session-end']);
  } finally {
    owner.kill('SIGKILL');
    f.cleanup();
  }
});

function shAsync(command: string, cwd: string, env: NodeJS.ProcessEnv, input: string): Promise<Reply> {
  return new Promise(resolve => {
    const child = spawn('/bin/sh', ['-c', command], { cwd, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('close', status => {
      resolve({ status, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

interface Reply {
  status: number | null;
  stdout: string;
  stderr: string;
}

test('with the plugin enabled and the hooks in the settings, both copies of the guard give one answer, and two session-end hooks racing release the lane once', async () => {
  const f = fixture('hooks-once');
  const owner = sleeper();
  try {
    const dir = f.repo('app');
    write(path.join(dir, '.claude/settings.json'), JSON.stringify({ enabledPlugins: { 'agentlane@agentlane': true } }));
    await init(dir, f.env(), '--agents', 'claude');
    const log = path.join(f.root, 'calls.log');
    installToolkit(dir, log);
    const env = f.env({
      AGENTLANE_OWNER_PID: String(owner.pid),
      CLAUDE_PROJECT_DIR: dir,
      CLAUDE_PLUGIN_ROOT: path.dirname(HOOK_SH),
    });
    const settings = (event: 'pre-tool-use' | 'session-end') => hookCommandsOf(dir, 'claude', event)[0] ?? '';
    const plugin = (event: string) => `"${HOOK_SH}" ${event}`;

    const guarded = JSON.stringify({
      session_id: 's',
      tool_name: 'Bash',
      tool_input: { command: 'xcrun simctl list' },
      cwd: dir,
    });
    const answers = [settings('pre-tool-use'), plugin('pre-tool-use')].map(command => sh(command, dir, env, guarded));
    assert.deepEqual(
      answers.map(r => [r.status, r.stdout, r.stderr]),
      [
        [0, '', ''],
        [0, '', ''],
      ],
    );
    assert.deepEqual(calls(log), ['hook pre-tool-use --agent claude', 'hook pre-tool-use']);

    await claim(f, owner.pid ?? 0, dir);
    const end = JSON.stringify({ hook_event_name: 'SessionEnd', session_id: 's', reason: 'other', cwd: dir });
    const replies = await Promise.all([settings('session-end'), plugin('session-end')].map(c => shAsync(c, dir, env, end)));
    assert.ok(
      replies.every(r => r.status === 0),
      replies.map(r => r.stderr).join(''),
    );
    assert.equal(replies.filter(r => r.stderr.includes('releasing 1 lane')).length, 2);
    await until(() => held(f).length === 0);
    assert.deepEqual(held(f), []);
    const workerLog = () => fs.readFileSync(path.join(f.state, 'session-end.log'), 'utf8');
    await until(() => workerLog().includes('released lane ') && workerLog().includes('already releasing'));
    assert.equal(workerLog().match(/releasing every lane of /g)?.length, 1, workerLog());
    assert.equal(workerLog().match(/another copy of this hook is already releasing the lanes of /g)?.length, 1, workerLog());
  } finally {
    owner.kill('SIGKILL');
    f.cleanup();
  }
});

test('a session-end copy that dies before its release starts leaves the other copy to release the lane', async () => {
  const f = fixture('hooks-once-dies');
  const owner = sleeper();
  try {
    const dir = f.repo('app');
    write(path.join(dir, '.claude/settings.json'), JSON.stringify({ enabledPlugins: { 'agentlane@agentlane': true } }));
    await init(dir, f.env(), '--agents', 'claude');
    installToolkit(dir, path.join(f.root, 'calls.log'));
    const env = f.env({
      AGENTLANE_OWNER_PID: String(owner.pid),
      CLAUDE_PROJECT_DIR: dir,
      CLAUDE_PLUGIN_ROOT: path.dirname(HOOK_SH),
    });
    const lane = await claim(f, owner.pid ?? 0, dir);
    const end = JSON.stringify({ hook_event_name: 'SessionEnd', session_id: 's', reason: 'other', cwd: dir });
    const killed = runHookCommand(['session-end'], {
      env,
      cwd: dir,
      stdout: () => undefined,
      stderr: () => undefined,
      processes: systemProcesses,
      ports: tcpProbe,
      devices: {},
      stdin: end,
      startWorker: () => {
        throw new Error('killed before the release started');
      },
    });
    await assert.rejects(killed, /killed before the release started/);
    const other = sh(`"${HOOK_SH}" session-end`, dir, env, end);
    assert.equal(other.status, 0, other.stderr);
    assert.match(other.stderr, new RegExp(`releasing 1 lane\\(s\\) .*: ${lane}`));
    await until(() => held(f).length === 0);
    assert.deepEqual(held(f), []);
  } finally {
    owner.kill('SIGKILL');
    f.cleanup();
  }
});

test('with the plugin enabled and a settings file Claude Code cannot load, the plugin’s hooks still judge a guarded command and release the lane', async () => {
  const f = fixture('hooks-unloaded-settings');
  const owner = sleeper();
  try {
    const dir = f.repo('app');
    write(path.join(dir, '.claude/settings.json'), JSON.stringify({ enabledPlugins: { 'agentlane@agentlane': true } }));
    await init(dir, f.env(), '--agents', 'claude');
    const settings = path.join(dir, '.claude/settings.json');
    const good = fs.readFileSync(settings, 'utf8');
    fs.writeFileSync(settings, `<<<<<<< HEAD\n${good}=======\n{}\n>>>>>>> other\n`);
    const log = path.join(f.root, 'calls.log');
    installToolkit(dir, log);
    const env = f.env({
      AGENTLANE_OWNER_PID: String(owner.pid),
      CLAUDE_PROJECT_DIR: dir,
      CLAUDE_PLUGIN_ROOT: path.dirname(HOOK_SH),
    });

    const guarded = JSON.stringify({
      session_id: 's',
      tool_name: 'Bash',
      tool_input: { command: 'xcrun simctl boot booted' },
      cwd: dir,
    });
    assert.equal(sh(`"${HOOK_SH}" pre-tool-use`, dir, env, guarded).status, 0);
    assert.deepEqual(calls(log), ['hook pre-tool-use'], 'the guard judged the command');

    const lane = await claim(f, owner.pid ?? 0, dir);
    const end = JSON.stringify({ hook_event_name: 'SessionEnd', session_id: 's', reason: 'other', cwd: dir });
    const reply = sh(`"${HOOK_SH}" session-end`, dir, env, end);
    assert.equal(reply.status, 0, reply.stderr);
    assert.match(reply.stderr, new RegExp(`releasing 1 lane\\(s\\) .*: ${lane}`));
    await until(() => held(f).length === 0);
    assert.deepEqual(held(f), []);
  } finally {
    owner.kill('SIGKILL');
    f.cleanup();
  }
});

test('doctor fails a hook that points at a missing toolkit, naming the fix, and passes once the toolkit is back', async () => {
  const f = fixture('hooks-doctor');
  try {
    const dir = f.repo('app');
    await init(dir, f.env(), '--agents', 'codex,claude');
    const missing = agentHookChecks(dir, ['claude', 'codex'], f.env());
    for (const line of missing) {
      assert.equal(line.ok, false, line.name);
      assert.match(
        line.detail,
        /^the hooks in \S+ find no node_modules\/\.bin\/agentlane in .*\/app, the folders above it or this repository's other worktrees, so they never run agentlane$/,
      );
      assert.match(
        line.fix,
        /^install the project's dependencies, so node_modules\/\.bin\/agentlane exists \(package\.json lists agentlane/,
      );
    }

    const bin = path.join(dir, 'node_modules/.bin/agentlane');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.symlinkSync('../agentlane/dist/cli.js', bin);
    assert.ok(
      agentHookChecks(dir, ['codex'], f.env()).every(line => !line.ok),
      'a link to a removed package',
    );
    fs.rmSync(bin);

    installToolkit(dir, path.join(f.root, 'calls.log'));
    const probed = agentHookChecks(dir, ['claude', 'codex'], f.env());
    for (const line of probed) {
      assert.equal(line.ok, true, `${line.name}: ${line.detail}`);
      assert.match(
        line.detail,
        /^doctor ran the guard hook in \S+ on a command it allows, and it reached .*node_modules\/agentlane\/dist\/cli\.js/,
      );
    }
    assert.deepEqual(calls(path.join(f.root, 'calls.log')), [
      'hook pre-tool-use --agent claude',
      'hook pre-tool-use --agent codex',
    ]);
    const marked = agentHookChecks(dir, ['codex'], f.env());
    assert.match(marked[0]?.detail ?? '', /^the pre-tool-use hook in \.codex\/hooks\.json reached /);
    assert.equal(calls(path.join(f.root, 'calls.log')).length, 2, 'a mark spares doctor the run');

    const file = path.join(dir, '.codex/hooks.json');
    const elsewhere = path.join(f.root, 'gone', 'node_modules/.bin/agentlane');
    const hooks = JSON.stringify(json(file)).replaceAll(
      JSON.stringify('"$d/node_modules/.bin/agentlane" hook pre-tool-use').slice(1, -1),
      JSON.stringify(`"${elsewhere}" hook pre-tool-use`).slice(1, -1),
    );
    fs.writeFileSync(file, hooks);
    const broken = agentHookChecks(dir, ['codex'], f.env())[0];
    assert.equal(broken?.ok, false, 'a hook changed since its mark is run again');
    assert.match(
      broken.detail,
      /^doctor ran the guard hook in \.codex\/hooks\.json on a command it allows, and it never reached the toolkit: it exited 127: .*gone/,
    );
    assert.equal(broken.fix, 'node_modules/.bin/agentlane init --agents codex, then node_modules/.bin/agentlane doctor');
    await init(dir, f.env(), '--agents', 'codex');
    assert.equal(agentHookChecks(dir, ['codex'], f.env())[0]?.ok, true, 'init puts the hook back');
  } finally {
    f.cleanup();
  }
});

test('two doctors probing the same project at once each see their own hook run', async () => {
  const f = fixture('hooks-together');
  try {
    const dir = f.repo('app');
    await init(dir, f.env(), '--agents', 'claude');
    const log = path.join(f.root, 'calls.log');
    installToolkit(
      dir,
      log,
      `"${process.execPath}" "${toolkitEntry(dir)}" "$@" || exit $?
      if [ -n "$READY" ]; then
        touch "$READY"
        n=0
        while [ ! -f "$PEER" ]; do
          n=$((n + 1))
          if [ "$n" -gt 300 ]; then exit 1; fi
          sleep 0.02
        done
      fi`,
    );
    const program = `
      import { agentHookChecks, MARK_MAX_AGE_MS } from ${JSON.stringify(import.meta.resolve('../../src/agents/hook-check.ts'))};
      const [check] = agentHookChecks(process.cwd(), ['claude'], process.env, Date.now() + MARK_MAX_AGE_MS + 60_000);
      if (!check.ok || check.warning) throw Error(check.detail);
      console.log(check.detail);
    `;
    const probe = async (ready: string, peer: string) => {
      const env = f.env({ READY: path.join(f.root, ready), PEER: path.join(f.root, peer) });
      return (await execFileAsync(process.execPath, ['--input-type=module', '-e', program], { cwd: dir, env })).stdout;
    };
    const results = await Promise.allSettled([probe('first', 'second'), probe('second', 'first')]);
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
      assert.match(result.value, /^doctor ran the guard hook .* and it reached /);
    }
    assert.match(agentHookChecks(dir, ['claude'], f.env())[0]?.detail ?? '', /^the pre-tool-use hook .* reached /);
    assert.equal(calls(log).length, 2);
    assert.deepEqual(fs.readdirSync(f.state), ['hook-marks']);
  } finally {
    f.cleanup();
  }
});

test('doctor fails a hook check when it cannot create the probe folder', async () => {
  const f = fixture('hooks-no-probe-folder');
  try {
    const dir = f.repo('app');
    await init(dir, f.env(), '--agents', 'claude');
    installToolkit(dir, path.join(f.root, 'calls.log'));
    write(f.state, 'not a directory');
    const [line] = agentHookChecks(dir, ['claude'], f.env());
    assert.equal(line?.ok, false, line?.detail);
    assert.ok(line.fix.includes(f.state));
  } finally {
    f.cleanup();
  }
});

test('a hook that reaches the toolkit after doctor gave up cannot recreate its probe folder', async () => {
  const f = fixture('hooks-late-probe');
  try {
    const dir = f.repo('app');
    await init(dir, f.env(), '--agents', 'claude');
    const saved = path.join(f.root, 'probe');
    writeToolkit(dir, `printf '%s\\n' "$AGENTLANE_STATE_DIR" "$AGENTLANE_HOOK_PROBE" > "${saved}"`);
    assert.equal(agentHookChecks(dir, ['claude'], f.env())[0]?.ok, false);
    const [scratch, token] = calls(saved);
    assert.ok(scratch && token);
    const env = f.env({ AGENTLANE_STATE_DIR: scratch, AGENTLANE_HOOK_PROBE: token });
    const late = spawnSync(process.execPath, [toolkitEntry(dir), 'hook', 'pre-tool-use', '--agent', 'claude'], {
      cwd: dir,
      env,
      input: JSON.stringify({ cwd: dir, tool_input: { command: 'echo hello' } }),
      encoding: 'utf8',
    });
    assert.equal(late.status, 0, late.stderr);
    assert.equal(fs.existsSync(scratch), false);
  } finally {
    f.cleanup();
  }
});

test('a guard that leaves a mark and then fails cannot make the next doctor pass', async () => {
  const f = fixture('hooks-failed-probe');
  try {
    const dir = f.repo('app');
    await init(dir, f.env(), '--agents', 'claude');
    const log = path.join(f.root, 'calls.log');
    installToolkit(dir, log, `"${process.execPath}" "${toolkitEntry(dir)}" "$@"\nexit 9`);
    for (let i = 0; i < 2; i++) {
      const [line] = agentHookChecks(dir, ['claude'], f.env());
      assert.equal(line?.ok, false);
      assert.match(line.detail, /it reached .* then exited 9/);
    }
    assert.equal(calls(log).length, 2);
    assert.equal(readHookMark(f.state, 'claude', dir), null);
    assert.deepEqual(fs.readdirSync(f.state), []);
  } finally {
    f.cleanup();
  }
});

for (const route of ['settings', 'plugin'] as const) {
  test(`doctor stops trusting a hook's mark once the toolkit changes, its version differs or the mark is a day old, on the ${route} route`, async () => {
    const f = fixture(`hooks-stale-mark-${route}`);
    try {
      const dir = f.repo('app');
      const agent: Agent = route === 'settings' ? 'codex' : 'claude';
      if (route === 'settings') await init(dir, f.env(), '--agents', 'codex');
      else {
        write(path.join(dir, '.claude/settings.json'), JSON.stringify({ enabledPlugins: { 'agentlane@agentlane': true } }));
        write(
          path.join(f.root, 'home/.claude/plugins/installed_plugins.json'),
          JSON.stringify({
            version: 2,
            plugins: { 'agentlane@agentlane': [{ scope: 'user', installPath: path.dirname(path.dirname(HOOK_SH)) }] },
          }),
        );
      }
      const log = path.join(f.root, 'calls.log');
      installToolkit(dir, log);
      const check = (now?: number) => agentHookChecks(dir, [agent], f.env(), now)[0];
      const where = route === 'settings' ? '\\.codex\\/hooks\\.json' : 'the plugin in .*\\/plugin';
      assert.match(
        check()?.detail ?? '',
        new RegExp(`^doctor ran the guard hook in ${where} on a command it allows, and it reached `),
      );
      assert.match(check()?.detail ?? '', /^the pre-tool-use hook in .* reached /, 'a fresh mark spares the run');
      const runs = () => calls(log).length;

      const probes = runs();
      assert.equal(check(Date.now() + MARK_MAX_AGE_MS + 60_000)?.ok, true);
      assert.equal(runs(), probes + 1, 'a mark over a day old is checked again');

      const manifest = path.join(dir, 'node_modules/agentlane/package.json');
      const { mtime } = fs.statSync(manifest);
      fs.writeFileSync(manifest, JSON.stringify({ ...(json(manifest) as object), version: '0.0.1' }));
      fs.utimesSync(manifest, mtime, mtime);
      assert.equal(check()?.ok, true);
      assert.equal(runs(), probes + 2, 'a mark from another version is checked again');

      installToolkit(dir, log, `echo "node: bad option" >&2; exit 9`);
      const broken = check();
      assert.equal(broken?.ok, false, broken?.detail);
      assert.match(broken.detail, new RegExp(`never reached the toolkit: it exited ${route === 'settings' ? '9' : '1'}`));
      assert.equal(broken.fix, `node_modules/.bin/agentlane init --agents ${agent}, then node_modules/.bin/agentlane doctor`);
    } finally {
      f.cleanup();
    }
  });
}

test('doctor says the hook exited 0 without reaching the toolkit when an old hook command finds none', () => {
  const f = fixture('hooks-old-command');
  try {
    const main = f.repo('main');
    write(path.join(main, 'README.md'), 'main\n');
    git(main, f.env(), 'add', '-A');
    git(main, f.env(), 'commit', '-q', '-m', 'main');
    const worktree = path.join(f.root, 'feature');
    git(main, f.env(), 'worktree', 'add', '-q', worktree);
    const bin = installToolkit(worktree, path.join(f.root, 'calls.log'));
    const old = `d="\${CLAUDE_PROJECT_DIR:-$PWD}"; while [ ! -x "$d/node_modules/.bin/agentlane" ] && [ "$d" != / ]; do d=$(dirname "$d"); done; if [ -x "$d/node_modules/.bin/agentlane" ]; then exec "$d/node_modules/.bin/agentlane" hook pre-tool-use --agent claude; fi; exit 0`;
    write(
      path.join(main, '.claude/settings.json'),
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: old }] }] } }),
    );
    const [line] = agentHookChecks(main, ['claude'], f.env());
    assert.equal(line?.ok, false);
    assert.equal(
      line.detail,
      `doctor ran the guard hook in .claude/settings.json on a command it allows, and it exited 0 without reaching the toolkit at ${bin}: its command found no toolkit to run, or predates the one init writes`,
    );
    assert.equal(line.fix, 'node_modules/.bin/agentlane init --agents claude, then node_modules/.bin/agentlane doctor');
  } finally {
    f.cleanup();
  }
});

test('a mark left from a worktree nested in the project does not vouch for the project’s own hook', async () => {
  const f = fixture('hooks-nested-mark');
  try {
    const dir = f.repo('app');
    await init(dir, f.env(), '--agents', 'codex');
    const bin = installToolkit(dir, path.join(f.root, 'calls.log'), 'exit 9');
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
    for (const file of [bin, path.join(dir, 'node_modules/agentlane/package.json'), path.join(dir, '.codex/hooks.json')])
      fs.utimesSync(file, hourAgo, hourAgo);
    const nested = path.join(dir, '.claude/worktrees/x');
    fs.mkdirSync(nested, { recursive: true });
    writeHookMark(f.state, {
      agent: 'codex',
      event: 'pre-tool-use',
      project: nested,
      at: Date.now(),
      toolkit: bin,
      version: toolVersion(),
      probe: null,
      node: fs.realpathSync(process.execPath),
    });
    const [line] = agentHookChecks(dir, ['codex'], f.env());
    assert.equal(line?.ok, false, line?.detail);
    assert.match(line.detail, /never reached the toolkit: it exited 9/);
  } finally {
    f.cleanup();
  }
});

function later(file: string): void {
  const soon = new Date(Date.now() + 2000);
  fs.utimesSync(file, soon, soon);
}

test('under pnpm’s layout, doctor fails a hook once the file the shim runs breaks after a good mark, naming it when it is gone', async () => {
  const f = fixture('hooks-pnpm-entry');
  try {
    const dir = f.repo('app');
    await init(dir, f.env(), '--agents', 'codex');
    installToolkit(dir, path.join(f.root, 'calls.log'));
    const store = path.join(f.root, 'store/agentlane');
    fs.mkdirSync(path.dirname(store), { recursive: true });
    fs.renameSync(path.join(dir, 'node_modules/agentlane'), store);
    fs.symlinkSync(path.relative(path.join(dir, 'node_modules'), store), path.join(dir, 'node_modules/agentlane'));
    const check = () => agentHookChecks(dir, ['codex'], f.env())[0];
    assert.equal(check()?.ok, true, check()?.detail);
    assert.match(
      check()?.detail ?? '',
      /^the pre-tool-use hook in \.codex\/hooks\.json reached .*store\/agentlane\/dist\/cli\.js/,
    );

    const entry = path.join(store, 'dist/cli.js');
    fs.writeFileSync(entry, 'console.error("SyntaxError: broken build"); process.exit(9);\n');
    later(entry);
    const broken = check();
    assert.equal(broken?.ok, false, broken?.detail);
    assert.match(broken.detail, /never reached the toolkit: it exited 9: SyntaxError: broken build/);

    fs.rmSync(entry);
    const gone = check();
    assert.equal(gone?.ok, false, gone?.detail);
    assert.equal(
      gone.fix,
      `${entry}, the file ${path.join(store, 'package.json')} runs, is missing: install the project's dependencies again, or build the linked agentlane checkout, then node_modules/.bin/agentlane doctor`,
    );
  } finally {
    f.cleanup();
  }
});

for (const [where, module] of [
  ['in a folder below it', 'lib/dep.js'],
  ['beside it', 'dep.js'],
] as const) {
  test(`doctor fails a hook once a module the toolkit’s entry imports ${where} is removed after a good mark`, async () => {
    const f = fixture('hooks-entry-module');
    try {
      const dir = f.repo('app');
      await init(dir, f.env(), '--agents', 'codex');
      installToolkit(dir, path.join(f.root, 'calls.log'));
      const entry = toolkitEntry(dir);
      write(path.join(path.dirname(entry), module), 'export {};\n');
      fs.writeFileSync(entry, `import './${module}';\n${fs.readFileSync(entry, 'utf8')}`);
      const check = () => agentHookChecks(dir, ['codex'], f.env())[0];
      assert.equal(check()?.ok, true, check()?.detail);
      assert.match(check()?.detail ?? '', /^the pre-tool-use hook in \.codex\/hooks\.json reached /);

      fs.rmSync(path.join(path.dirname(entry), module));
      const broken = check();
      assert.equal(broken?.ok, false, broken?.detail);
      assert.match(broken.detail, /never reached the toolkit: it exited 1: /);
    } finally {
      f.cleanup();
    }
  });
}

test('doctor dates a folder a link in the toolkit’s folder points at without walking into it, and a link to its own folder ends the walk', async () => {
  const f = fixture('hooks-entry-links');
  try {
    const dir = f.repo('app');
    await init(dir, f.env(), '--agents', 'codex');
    const log = path.join(f.root, 'calls.log');
    installToolkit(dir, log);
    const dist = path.dirname(toolkitEntry(dir));
    const outside = path.join(f.root, 'outside');
    write(path.join(outside, 'deep/file.js'), 'export {};\n');
    fs.symlinkSync(outside, path.join(dist, 'outside'));
    fs.symlinkSync('.', path.join(dist, 'self'));
    const check = () => agentHookChecks(dir, ['codex'], f.env())[0];
    assert.equal(check()?.ok, true, check()?.detail);
    const probes = calls(log).length;

    later(path.join(outside, 'deep/file.js'));
    const line = check();
    assert.match(line?.detail ?? '', /^the pre-tool-use hook in \.codex\/hooks\.json reached /, 'the walk went through a link');
    assert.equal(calls(log).length, probes);
  } finally {
    f.cleanup();
  }
});

test('doctor stops trusting a hook’s mark once the node the hook ran on changes or is gone', async () => {
  const f = fixture('hooks-node');
  try {
    const dir = f.repo('app');
    await init(dir, f.env(), '--agents', 'codex');
    const log = path.join(f.root, 'calls.log');
    installToolkit(dir, log);
    const check = () => agentHookChecks(dir, ['codex'], f.env())[0];
    assert.equal(check()?.ok, true, check()?.detail);
    const mark = readHookMark(f.state, 'codex', dir);
    assert.ok(mark);
    assert.equal(mark.node, fs.realpathSync(process.execPath));

    const node = path.join(f.root, 'node');
    write(node, '');
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(node, hourAgo, hourAgo);
    const markOn = (on: string | null) => {
      writeHookMark(f.state, { ...mark, node: on });
    };
    const answered = (what: string) => {
      const before = calls(log).length;
      assert.equal(check()?.ok, true, check()?.detail);
      return calls(log).length === before ? 'the mark' : `a run (${what})`;
    };
    markOn(node);
    assert.equal(answered('an unchanged node'), 'the mark');
    later(node);
    markOn(node);
    assert.equal(answered('a node changed after the mark'), 'a run (a node changed after the mark)');
    fs.rmSync(node);
    markOn(node);
    assert.equal(answered('a node gone since the mark'), 'a run (a node gone since the mark)');
    markOn(null);
    assert.equal(answered('a mark that names no node'), 'a run (a mark that names no node)');
  } finally {
    f.cleanup();
  }
});

test('a mark left by another toolkit does not vouch for the project’s hook', async () => {
  const f = fixture('hooks-other-toolkit');
  try {
    const dir = f.repo('app');
    await init(dir, f.env(), '--agents', 'codex');
    const bin = installToolkit(dir, path.join(f.root, 'calls.log'), 'exit 9');
    const other = path.join(f.root, 'other');
    installToolkit(other, path.join(f.root, 'calls.log'));
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
    for (const file of [
      bin,
      toolkitEntry(dir),
      toolkitEntry(other),
      path.join(dir, 'node_modules/agentlane/package.json'),
      path.join(dir, '.codex/hooks.json'),
    ])
      fs.utimesSync(file, hourAgo, hourAgo);
    writeHookMark(f.state, {
      agent: 'codex',
      event: 'pre-tool-use',
      project: dir,
      at: Date.now(),
      toolkit: toolkitEntry(other),
      version: toolVersion(),
      probe: null,
      node: fs.realpathSync(process.execPath),
    });
    const [line] = agentHookChecks(dir, ['codex'], f.env());
    assert.equal(line?.ok, false, line?.detail);
    assert.match(line.detail, /never reached the toolkit: it exited 9/);
  } finally {
    f.cleanup();
  }
});

test('doctor fails the plugin’s hook once the plugin folder it ran from is deleted after a good mark, naming the missing script', () => {
  const f = fixture('hooks-plugin-gone');
  try {
    const dir = f.repo('app');
    write(path.join(dir, '.claude/settings.json'), JSON.stringify({ enabledPlugins: { 'agentlane@agentlane': true } }));
    const copy = path.join(f.root, 'plugin-copy');
    fs.cpSync(path.dirname(path.dirname(HOOK_SH)), copy, { recursive: true });
    write(
      path.join(f.root, 'home/.claude/plugins/installed_plugins.json'),
      JSON.stringify({ version: 2, plugins: { 'agentlane@agentlane': [{ scope: 'user', installPath: copy }] } }),
    );
    installToolkit(dir, path.join(f.root, 'calls.log'));
    const check = () => agentHookChecks(dir, ['claude'], f.env())[0];
    assert.equal(check()?.ok, true, check()?.detail);
    assert.match(check()?.detail ?? '', /^the pre-tool-use hook in the plugin in .*plugin-copy reached /);

    fs.rmSync(copy, { recursive: true });
    const gone = check();
    assert.equal(gone?.ok, false, gone?.detail);
    assert.match(gone.detail, /never reached the toolkit: it exited 127/);
    assert.equal(
      gone.fix,
      `${path.join(copy, 'scripts/hook.sh')} is missing, so the plugin's hooks can't run: reinstall the agentlane plugin in Claude Code, or run node_modules/.bin/agentlane init --agents claude to write the hooks into .claude/settings.json`,
    );
  } finally {
    f.cleanup();
  }
});

test('doctor says when the toolkit a hook runs is too old to leave a mark, and to update it', async () => {
  const f = fixture('hooks-old-toolkit');
  try {
    const dir = f.repo('app');
    await init(dir, f.env(), '--agents', 'codex');
    const bin = writeToolkit(dir, 'cat >/dev/null; exit 0', '0.0.1');
    const [line] = agentHookChecks(dir, ['codex'], f.env());
    assert.equal(line?.ok, false);
    assert.equal(
      line.detail,
      `doctor ran the guard hook in .codex/hooks.json on a command it allows, and it exited 0 without leaving a mark: the toolkit it runs, ${bin}, is agentlane 0.0.1, which leaves none (doctor is ${toolVersion()})`,
    );
    assert.equal(line.fix, `update the toolkit at ${bin} to agentlane ${toolVersion()}, then node_modules/.bin/agentlane doctor`);
  } finally {
    f.cleanup();
  }
});

test("doctor names a hook's exit status and stderr, or its signal, when the hook exits before reading its input", () => {
  const unread = 'x'.repeat(1 << 20);
  const run = (command: string) => spawnSync('/bin/sh', ['-c', command], { input: unread, encoding: 'utf8' });

  const missing = run('echo "sh: 1: agentlane: not found" >&2; exit 127');
  assert.equal((missing.error as NodeJS.ErrnoException | undefined)?.code, 'EPIPE');
  assert.equal(hookExit(missing), 'exited 127: sh: 1: agentlane: not found');

  const killed = run('kill -TERM $$');
  assert.equal((killed.error as NodeJS.ErrnoException | undefined)?.code, 'EPIPE');
  assert.equal(hookExit(killed), 'was stopped by SIGTERM');

  assert.equal(hookExit(run('cat >/dev/null; exit 0')), 'exited 0');
  assert.match(hookExit(spawnSync('/no/such/shell', [], { input: unread, encoding: 'utf8' })), /^failed to run: .*ENOENT/);
  assert.match(
    hookExit(spawnSync('/bin/sh', ['-c', 'sleep 5'], { encoding: 'utf8', timeout: 100 })),
    /^failed to run: .*ETIMEDOUT/,
  );
});
