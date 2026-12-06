import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { TOOL } from '../../src/name.ts';
import { identityOf, systemProcesses, type ProcessIdentity } from '../../src/processes.ts';
import { tcpProbe } from '../../src/registry/ports.ts';
import { readRegistryStatus, Registry } from '../../src/registry/registry.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import { CONFIG, until, world, type World } from '../support/up-world.ts';

/** A process that stays up until the test ends, standing in for a lane's owner or a run that borrows simulators. */
async function sleeper(t: Parameters<typeof world>[0]): Promise<ProcessIdentity> {
  const child = spawn('sleep', ['60'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  let identity: ProcessIdentity | undefined;
  await until(() => (identity = identityOf(systemProcesses, child.pid ?? 0)) !== undefined);
  assert.ok(identity);
  return identity;
}

function registryOf(w: World, self?: ProcessIdentity): Registry {
  return Registry.open({
    dir: w.state,
    processes: systemProcesses,
    ports: tcpProbe,
    devices: w.deps().devices,
    ...(self ? { self } : {}),
  });
}

test('up waiting for a simulator while a run has borrowed the spares says so as it starts to wait, naming the run, and goes on once the run gives one back', async t => {
  const w = world(t);
  w.write({
    ...CONFIG,
    app: { ...CONFIG.app, launch: 'hook' },
    services: {},
    hooks: { build: CONFIG.hooks.build, launch: 'echo launched >> launch.log' },
    preconditions: [],
  });
  const file = path.join(w.state, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ ...(JSON.parse(fs.readFileSync(file, 'utf8')) as object), poolSize: 2 }));

  const owner = await sleeper(t);
  const lanes = registryOf(w);
  const run = await sleeper(t);
  const borrower = registryOf(w, run);
  t.after(() => {
    lanes.close();
    borrower.close();
  });
  const other = (
    await lanes.claim({
      owner: { kind: 'process', process: owner, sessionId: null, threadId: null },
      worktree: w.root,
      projectRoot: w.root,
      services: [],
      device: { platform: 'ios' },
      waitMs: 0,
    })
  ).lane;
  const [lent] = borrower.borrow({ id: other.id, token: other.token }, 1).devices;
  assert.ok(lent, 'the run borrowed the last slot in the pool');

  const out: string[] = [];
  let code: number | null = null;
  const upping = runUpCommand('up', ['--timeout', '60'], w.deps({ pollMs: 50 }), text => out.push(text)).then(c => {
    code = c;
  });
  const waitLine = () => w.lines.filter(l => l.startsWith(`${TOOL} up: waiting for a pool simulator: `));
  await until(() => waitLine().length > 0 || code !== null, 30_000);
  assert.equal(code, null, `up stopped before it waited:\n${w.lines.join('\n')}`);
  const [line = ''] = waitLine();
  assert.match(
    line,
    new RegExp(
      `^${TOOL} up: waiting for a pool simulator: none is free and none can be made \\(1 of 2 simulators claimed, 1 borrowed \\(at most 2\\)`,
    ),
  );
  assert.ok(
    line.includes(`\n  held by a run borrowing 1 simulator for lane ${other.id} (pid ${String(run.pid)}) in ${w.root}, since `) &&
      line.includes(`; ${lent.name}; given back when its run ends`),
    line,
  );

  assert.deepEqual(borrower.returnBorrowed(), [lent.name]);
  await upping;
  assert.ok(
    w.lines.some(l => l.startsWith(`${TOOL} up: claim: claimed lane `) && l.includes(`: ${lent.name} (${lent.id})`)),
    w.lines.join('\n'),
  );
  assert.equal(waitLine().length, 1, 'one line while what it waits on stays the same');
  const mine = readRegistryStatus({ dir: w.state, processes: systemProcesses }).lanes.find(l => l.worktree === w.project);
  assert.equal(mine?.device?.id, lent.id, 'up got the simulator the run gave back');
});
