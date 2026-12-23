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
const [stateDir, dir, command] = process.argv.slice(1);
const me = identityOf(systemProcesses, process.pid);
await installPackages({ command: 'up', stateDir, system: realServiceSystem, me, log: () => {} }, dir, onStart => new Promise((done, fail) => {
  const shell = spawn('sh', ['-c', command], { cwd: dir, stdio: 'ignore' });
  onStart(shell.pid);
  shell.once('close', code => (code === 0 ? done() : fail(new Error('the install failed'))));
}));
`;

interface Note {
  running: { pid: number }[];
  made: unknown[];
}

interface Folder {
  dir: string;
  modules: string;
  /** What the up that was cut off noted. */
  note: string;
  /** The process that was the up. */
  up: number;
  /** Runs an install as the next up does, and returns what up said and whether it installed over what was there. */
  next: () => Promise<{ said: string; over: boolean }>;
  /** The same for an install that fails before it writes anything; returns what up said. */
  nextFails: () => Promise<string>;
}

const readNote = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8')) as Note;

/** A folder an up installs in with `command`, once that up has noted what the install made and runs. */
async function installing(t: TestContext, command: string): Promise<Folder> {
  const root = fs.realpathSync(tempDir('cut'));
  const dir = path.join(root, 'app');
  const stateDir = path.join(root, 'state');
  const modules = path.join(dir, 'node_modules');
  fs.mkdirSync(dir);
  const args = ['--input-type=module', '-e', CUT, stateDir, dir, `${command}\nsleep 60\ntrue`];
  const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore' });
  const up = child.pid ?? 0;
  t.after(() => {
    if ((realServiceSystem.groupMembers(up) ?? []).length > 0) process.kill(-up, 'SIGKILL');
    fs.rmSync(root, { recursive: true, force: true });
  });
  const notes = path.join(stateDir, 'installs');
  const noted = () => (fs.existsSync(notes) ? fs.readdirSync(notes) : []).find(name => name.endsWith('.json'));
  await until(() => noted() !== undefined, 30_000);
  const note = path.join(notes, noted() ?? '');
  await until(() => readNote(note).made.length > 0 && readNote(note).running.length > 2, 30_000);

  const me = identityOf(systemProcesses, process.pid);
  assert.ok(me);
  const depsOf = (said: string[]) => ({
    command: 'up' as const,
    stateDir,
    system: realServiceSystem,
    me,
    log: (line: string) => said.push(line),
  });
  const next = async () => {
    const said: string[] = [];
    const over = await installPackages(depsOf(said), dir, (_onStart, over) => {
      if (over || !fs.existsSync(modules)) fs.mkdirSync(path.join(modules, 'whole'), { recursive: true });
      return Promise.resolve(over);
    });
    return { said: said.join('\n'), over };
  };
  const nextFails = async () => {
    const said: string[] = [];
    await assert.rejects(
      installPackages(depsOf(said), dir, () => Promise.reject(new Error('offline'))),
      /offline/,
    );
    return said.join('\n');
  };
  return { dir, modules, note, up, next, nextFails };
}

/** The same, once that up was killed with everything it ran. */
async function cutOff(t: TestContext, command = 'mkdir node_modules node_modules/half'): Promise<Folder> {
  const folder = await installing(t, command);
  process.kill(-folder.up, 'SIGKILL');
  await until(() => !alive(folder.up) && realServiceSystem.groupMembers(folder.up)?.length === 0, 30_000);
  return folder;
}

const CUT_IN: [string, string][] = [
  ['while it wrote node_modules', 'mkdir node_modules node_modules/half'],
  ["in the project's own scripts, once every package was there", 'mkdir node_modules && touch node_modules/.package-lock.json'],
];

for (const [when, command] of CUT_IN) {
  test(`an install that was cut off ${when} runs again from nothing, once`, { timeout: 60_000 }, async t => {
    const { modules, next } = await cutOff(t, command);
    assert.match((await next()).said, /an earlier install was cut off in .* deletes what it left there and installs again/);
    assert.deepEqual(fs.readdirSync(modules), ['whole']);
    assert.deepEqual(await next(), { said: '', over: false });
    assert.deepEqual(fs.readdirSync(modules), ['whole'], 'a node_modules with no file a package manager writes last');
  });
}

test(
  'an install whose shell alone was killed is waited for while the rest of it runs, and then runs again from nothing',
  { timeout: 60_000 },
  async t => {
    const { modules, note, up, next } = await installing(t, 'mkdir node_modules node_modules/half');
    const [, shell, ...rest] = readNote(note).running.map(({ pid }) => pid);
    assert.ok(shell !== undefined && rest.length > 0);
    process.kill(shell, 'SIGKILL');
    await until(() => !alive(up), 30_000);
    const waiting = next();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(fs.readdirSync(modules), ['half']);
    for (const pid of rest) process.kill(pid, 'SIGKILL');
    const { said } = await waiting;
    assert.match(said, /still runs in .* so this one waits[\s\S]*deletes what it left there and installs again/);
    assert.deepEqual(fs.readdirSync(modules), ['whole']);
  },
);

test(
  'an install that was cut off runs again over a node_modules somebody has changed since, however often that fails',
  { timeout: 60_000 },
  async t => {
    const { modules, note, next, nextFails } = await cutOff(t);
    const before = new Date(Date.now() - 60_000);
    fs.utimesSync(note, before, before);
    fs.mkdirSync(path.join(modules, 'theirs'));
    const keeps = /has changed since, so up keeps it and installs again over it/;
    for (let i = 0; i < 2; i++) {
      assert.match(await nextFails(), keeps);
      assert.deepEqual(fs.readdirSync(modules), ['half', 'theirs']);
    }
    const { said, over } = await next();
    assert.match(said, keeps);
    assert.equal(over, true);
    assert.deepEqual(fs.readdirSync(modules), ['half', 'theirs', 'whole']);
    assert.deepEqual(await next(), { said: '', over: false });
  },
);

test(
  'one edit deep in what an install that was cut off left keeps all of it, however soon after the end it came',
  { timeout: 60_000 },
  async t => {
    const inside = 'node_modules/pkg/lib';
    const { dir, note, next } = await cutOff(t, `mkdir -p ${inside} && echo theirs > ${inside}/index.js`);
    await until(() => fs.existsSync(`${note}.ended`), 30_000);
    const edited = path.join(dir, inside, 'index.js');
    fs.appendFileSync(edited, 'mine\n');
    const { said, over } = await next();
    assert.match(said, /has changed since, so up keeps it and installs again over it/);
    assert.equal(over, true);
    assert.equal(fs.readFileSync(edited, 'utf8'), 'theirs\nmine\n');
  },
);

test(
  'after an up was killed before it saw its install make a node_modules, the next ones install over it',
  { timeout: 60_000 },
  async t => {
    const { modules, note, next, nextFails } = await cutOff(t);
    const kept = readNote(note);
    const { mtime } = fs.statSync(note);
    fs.writeFileSync(note, JSON.stringify({ ...kept, made: [] }));
    fs.utimesSync(note, mtime, mtime);
    const keeps = /can't tell whether that install made the node_modules there, so up keeps it and installs again over it/;
    assert.match(await nextFails(), keeps);
    assert.deepEqual(fs.readdirSync(modules), ['half']);
    const { said, over } = await next();
    assert.match(said, keeps);
    assert.equal(over, true);
    assert.deepEqual(fs.readdirSync(modules), ['half', 'whole']);
  },
);

const KEPT: [string, (folder: Folder) => void][] = [
  [
    'somebody has put in its place at once',
    ({ modules }) => {
      fs.rmSync(modules, { recursive: true });
      fs.mkdirSync(path.join(modules, 'theirs'), { recursive: true });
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
    assert.match((await folder.next()).said, /can't tell who made the node_modules there now, so it stays as it is/);
    assert.deepEqual(fs.readdirSync(folder.modules), before);
    assert.deepEqual(await folder.next(), { said: '', over: false });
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
  const deps = {
    command: 'up' as const,
    stateDir: path.join(root, 'state'),
    system: realServiceSystem,
    me,
    log: (line: string) => said.push(line),
  };
  const order: string[] = [];
  let finish: () => void = () => undefined;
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
