import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { identityOf, systemProcesses } from '../../src/processes.ts';
import { realServiceSystem } from '../../src/services/system.ts';
import { installPackages } from '../../src/up/cut-install.ts';
import { tempDir } from '../support/fakes.ts';
import { alive, until } from '../support/up-world.ts';

const CUT = `
import { spawn } from 'node:child_process';
import { identityOf, systemProcesses } from ${JSON.stringify(path.resolve(import.meta.dirname, '../../src/processes.ts'))};
import { installPackages } from ${JSON.stringify(path.resolve(import.meta.dirname, '../../src/up/cut-install.ts'))};
import { realServiceSystem } from ${JSON.stringify(path.resolve(import.meta.dirname, '../../src/services/system.ts'))};
const [stateDir, dir] = process.argv.slice(1);
const me = identityOf(systemProcesses, process.pid);
await installPackages({ stateDir, system: realServiceSystem, me, log: () => {} }, dir, onStart => new Promise(done => {
  const shell = spawn('sh', ['-c', 'mkdir node_modules node_modules/half && sleep 60'], { cwd: dir });
  onStart(shell.pid);
  shell.once('close', done);
}));
`;

interface Folder {
  dir: string;
  modules: string;
  /** What the up that was cut off noted. */
  note: string;
  /** Runs an install as the next up does, and returns what up said. */
  next: () => Promise<string>;
}

/** A folder whose install was killed with everything it ran, once the up that ran it had noted that it did. */
async function cutOff(t: TestContext): Promise<Folder> {
  const root = fs.realpathSync(tempDir('cut'));
  const dir = path.join(root, 'app');
  const stateDir = path.join(root, 'state');
  const modules = path.join(dir, 'node_modules');
  fs.mkdirSync(dir);
  const up = spawn(process.execPath, ['--input-type=module', '-e', CUT, stateDir, dir], { detached: true, stdio: 'ignore' });
  const pid = up.pid ?? 0;
  t.after(() => {
    if (alive(pid)) process.kill(-pid, 'SIGKILL');
    fs.rmSync(root, { recursive: true, force: true });
  });
  const notes = path.join(stateDir, 'installs');
  await until(() => fs.existsSync(path.join(modules, 'half')), 30_000);
  const note = path.join(notes, fs.readdirSync(notes).find(name => name.endsWith('.json')) ?? '');
  await until(() => fs.statSync(note).mtimeMs > fs.statSync(modules).ctimeMs, 30_000);
  process.kill(-pid, 'SIGKILL');
  await until(() => !alive(pid) && realServiceSystem.groupMembers(pid)?.length === 0, 30_000);

  const me = identityOf(systemProcesses, process.pid);
  assert.ok(me);
  const next = async () => {
    const said: string[] = [];
    const deps = { stateDir, system: realServiceSystem, me, log: (line: string) => said.push(line) };
    await installPackages(deps, dir, () => {
      if (!fs.existsSync(modules)) fs.mkdirSync(path.join(modules, 'whole'), { recursive: true });
      return Promise.resolve();
    });
    return said.join('\n');
  };
  return { dir, modules, note, next };
}

test('an install that was cut off runs again from nothing, once', { timeout: 60_000 }, async t => {
  const { modules, next } = await cutOff(t);
  assert.match(await next(), /cut off while it installed packages .* deletes the half-written node_modules/);
  assert.deepEqual(fs.readdirSync(modules), ['whole']);
  assert.equal(await next(), '');
  assert.deepEqual(fs.readdirSync(modules), ['whole'], 'a node_modules with no file a package manager writes last');
});

const KEPT: [string, (folder: Folder) => void][] = [
  [
    'somebody has installed over since, with a manager that leaves no sign of it',
    ({ modules, note }) => {
      const before = new Date(Date.now() - 60_000);
      fs.utimesSync(note, before, before);
      fs.mkdirSync(path.join(modules, 'theirs'));
    },
  ],
  [
    'the install had finished',
    ({ modules }) => {
      fs.writeFileSync(path.join(modules, '.package-lock.json'), '{}');
    },
  ],
  [
    'is a link to another one',
    ({ dir, modules }) => {
      fs.renameSync(modules, path.join(dir, 'elsewhere'));
      fs.symlinkSync('elsewhere', modules);
    },
  ],
];

for (const [what, change] of KEPT) {
  test(`after an install was cut off, up leaves alone a node_modules that ${what}`, { timeout: 60_000 }, async t => {
    const folder = await cutOff(t);
    change(folder);
    const before = fs.readdirSync(folder.modules);
    assert.match(await folder.next(), /up leaves it alone/);
    assert.deepEqual(fs.readdirSync(folder.modules), before);
    assert.equal(await folder.next(), '');
  });
}

test("an up that finds another's install running waits for it instead of installing over it", { timeout: 60_000 }, async t => {
  const root = fs.realpathSync(tempDir('both'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  const me = identityOf(systemProcesses, process.pid);
  assert.ok(me);
  const said: string[] = [];
  const deps = { stateDir: path.join(root, 'state'), system: realServiceSystem, me, log: (line: string) => said.push(line) };
  const order: string[] = [];
  let finish = () => {
    assert.fail('the first install has not started');
  };
  const first = installPackages(deps, root, async () => {
    fs.mkdirSync(path.join(root, 'node_modules'));
    await new Promise<void>(resolve => {
      finish = resolve;
    });
    order.push('first');
  });
  const second = installPackages(deps, root, () => {
    order.push('second');
    return Promise.resolve();
  });
  await until(() => said.some(line => /still runs in .* so this one waits for it/.test(line)), 30_000);
  finish();
  await Promise.all([first, second]);
  assert.deepEqual(order, ['first', 'second']);
});
