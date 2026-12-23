import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { tempDir } from './support/fakes.ts';

const CLI = path.resolve(import.meta.dirname, '..', 'src', 'cli.ts');
const MAC = process.platform === 'darwin';
const PS = '(allow process-exec* (literal "/bin/ps") (with no-sandbox))';
const NO_INTERNET = '(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))';

interface Place {
  project: string;
  state: string;
}

function place(setup: string): Place {
  const root = fs.realpathSync(tempDir('sandbox'));
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  const config = {
    web: { service: 'web' },
    services: { web: { type: 'web', start: 'exit 1', ready: { kind: 'tcp' }, timeoutSeconds: 10 } },
    hooks: { setup },
  };
  fs.writeFileSync(path.join(project, 'agentlane.json'), JSON.stringify(config));
  fs.mkdirSync(path.join(root, 'state'));
  return { project, state: path.join(root, 'state') };
}

/** Runs `up` under a sandbox-exec profile, or outside any sandbox given null; the line about a sandbox, if it said one. */
function up({ project, state }: Place, profile: string | null, env: NodeJS.ProcessEnv = {}) {
  const command = [process.execPath, CLI, 'up'];
  const [program = '', ...args] =
    profile === null ? command : ['sandbox-exec', '-p', `(version 1)(allow default)${profile}`, ...command];
  const run = spawnSync(program, args, {
    cwd: project,
    encoding: 'utf8',
    env: { ...process.env, AGENTLANE_STATE_DIR: state, AGENTLANE_OWNER_PID: String(process.pid), ...env },
  });
  return {
    ...run,
    line: /a sandbox keeps this command from (.*), which agentlane needs\..* Then run: .* up$/m.exec(run.stderr)?.[1],
  };
}

const OFFLINE = 'echo "npm error network getaddrinfo ENOTFOUND registry.npmjs.org"; exit 1';

test('up stopped by a sandbox says what the sandbox blocks and what to ask the person', { skip: !MAC }, () => {
  const profiles: [string, (p: Place) => string, string, number][] = [
    ['exit 0', () => '', 'reading the process list', 3],
    ['exit 0', () => `${PS}(deny network*)`, 'using local ports and reaching the network', 3],
    ['exit 0', p => `${PS}(deny file-write* (subpath "${p.state}"))`, 'writing to STATE', 3],
    [OFFLINE, () => `${PS}${NO_INTERNET}`, 'reaching the network', 1],
  ];
  for (const [setup, profile, blocked, code] of profiles) {
    const at = place(setup);
    const run = up(at, profile(at));
    assert.equal(run.line?.replace(at.state, 'STATE'), blocked, run.stderr);
    assert.equal(run.status, code, run.stderr);
  }
});

test('up says nothing of a sandbox when the network is only down, or when its sandbox is not what failed it', () => {
  const down = up(place(OFFLINE), null);
  assert.match(down.stderr, /ENOTFOUND/);
  assert.equal(down.line, undefined, down.stderr);
  if (!MAC) return;
  const own = up(place('echo "error TS2304: Cannot find name"; exit 1'), `${PS}${NO_INTERNET}`);
  assert.match(own.stderr, /TS2304/);
  assert.equal(own.line, undefined, own.stderr);
});

test("a state folder up can't write is put down to a sandbox only inside one", { skip: process.getuid?.() === 0 }, () => {
  const at = place('exit 0');
  fs.chmodSync(at.state, 0o500);
  try {
    const plain = up(at, null, { CODEX_SANDBOX_NETWORK_DISABLED: '' });
    assert.equal(plain.status, 1, plain.stderr);
    assert.ok(plain.stderr.includes(`agentlane up: can't write to ${at.state}`), plain.stderr);
    assert.equal(plain.line, undefined, plain.stderr);
    if (MAC) return;
    const codex = up(at, null, { CODEX_SANDBOX_NETWORK_DISABLED: '1' });
    assert.match(codex.line ?? '', new RegExp(`writing to ${at.state}`), codex.stderr);
  } finally {
    fs.chmodSync(at.state, 0o700);
  }
});
