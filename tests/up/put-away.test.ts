import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runDriverCommand } from '../../src/driver-cli.ts';
import { identityOf, systemProcesses, type ProcessIdentity } from '../../src/processes.ts';
import { databasePath } from '../../src/registry/paths.ts';
import { readRegistryStatus, readScreens, Registry } from '../../src/registry/registry.ts';
import { findScreen, type LaneScreen } from '../../src/registry/screens.ts';
import { runRegistryCommand } from '../../src/registry-cli.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import { up } from '../../src/up/up.ts';
import { enterLane } from '../../src/up/wake.ts';
import { upWaker } from '../../src/up/waker.ts';
import { FakeAdb } from '../devices/fake-adb.ts';
import type { FakeDevices } from '../support/fakes.ts';
import { BUNDLE, CONFIG, failures, OPTIONS, parkIdle, registry, sleeper, until, world, type World } from '../support/up-world.ts';

const BOTH = {
  ...CONFIG,
  app: { ...CONFIG.app, android: { output: 'build/app.apk' } },
  hooks: {
    ...CONFIG.hooks,
    build: `if [ "$AGENTLANE_PLATFORM" = android ]; then mkdir -p build && printf ${BUNDLE} > build/app.apk; else mkdir -p build/Fake.app && printf ${BUNDLE} > build/Fake.app/bundle-id; fi`,
  },
};

const WITH_WEB = {
  ...BOTH,
  web: { service: 'site' },
  services: {
    ...BOTH.services,
    site: {
      type: 'web',
      start: 'PORT="$AGENTLANE_SITE_PORT" exec node server.mjs',
      ready: { kind: 'http', path: '/health' },
      timeoutSeconds: 10,
    },
  },
  hooks: { setup: BOTH.hooks.setup, build: BOTH.hooks.build },
};

type PhoneName = 'ios' | 'android';

interface Phones {
  w: World;
  lane: string;
  adb: () => FakeAdb;
  avds: FakeDevices;
  screen: (name?: PhoneName) => LaneScreen;
  exec: (...args: string[]) => Promise<{ code: number; said: string }>;
  servers: () => string[];
}

/** Runs a command, which says what it says in `out` as it goes. */
async function call(w: World, command: string, args: string[], out: string[] = []): Promise<{ code: number; said: string }> {
  const deps = { ...w.deps(), log: (line: string) => out.push(`${line}\n`) };
  const code = await runUpCommand(command, args, deps, text => out.push(text));
  return { code, said: out.join('') };
}

/** Has each emulator keep what is on it when it starts again on another port, as a real one does. */
function keepWhatIsOn(w: World): void {
  const { deps } = w;
  const avds = deps().devices.android as FakeDevices;
  const byName = new Map<string, FakeAdb>();
  w.deps = over => ({
    ...deps(over),
    adb: serial => {
      const name = avds.all().find(d => d.booted && `emulator-${String(d.port)}` === serial)?.id ?? serial;
      const adb = byName.get(name) ?? new FakeAdb(serial);
      byName.set(name, adb);
      w.emulators.set(serial, adb);
      return adb;
    },
  });
}

/** A lane with these phones, or `web` for a browser, the first of them its own, each with the app in front. */
async function withPhones(t: TestContext, names: readonly (PhoneName | 'web')[], config: unknown = BOTH): Promise<Phones> {
  const w = world(t);
  keepWhatIsOn(w);
  w.write(config);
  return phonesIn(w, names);
}

async function phonesIn(w: World, names: readonly (PhoneName | 'web')[]): Promise<Phones> {
  let lane = '';
  for (const platform of names) {
    const done = await up(w.deps(), { ...OPTIONS, platform });
    assert.equal(done.doctor.ok, true, `${failures(done)}\n${w.lines.join('\n')}`);
    lane = done.lane.id;
  }
  const screen = (name: PhoneName = 'android') => {
    const found = findScreen(readScreens(w.state, lane), name);
    assert.equal(found.kind, 'found', `the lane has no ${name}`);
    return (found as { screen: LaneScreen }).screen;
  };
  return {
    w,
    lane,
    screen,
    avds: w.deps().devices.android as FakeDevices,
    adb: () => {
      const adb = w.emulators.get(screen().row.device?.serial ?? '');
      assert.ok(adb, 'the lane has no running emulator');
      return adb;
    },
    exec: (...args) => call(w, 'exec', args),
    servers: () =>
      w
        .processes()
        .map(p => `${p.service} ${String(p.pid)}`)
        .sort(),
  };
}

function has(w: World, file: string): boolean {
  return fs.existsSync(path.join(w.project, file));
}

/** Shell that says it has begun with `began`, and goes on once the test makes `go`. */
const untilGo = (began: string, go: string) => `touch ${began}; while [ ! -e ${go} ]; do sleep 0.05; done`;

/** A process that runs beside this one until the test ends, for the registry to see as another call. */
async function anotherProcess(t: TestContext) {
  const child = sleeper();
  t.after(() => child.kill('SIGKILL'));
  await until(() => identityOf(systemProcesses, child.pid ?? 0) !== undefined);
  const self = identityOf(systemProcesses, child.pid ?? 0);
  assert.ok(self);
  const ended = new Promise(resolve => child.once('exit', resolve));
  const end = async () => {
    child.kill('SIGKILL');
    await ended;
  };
  return { self, end };
}

/** The lane list as another process has it open. */
function registryOf(w: World, self: ProcessIdentity): Registry {
  const { ports, devices } = w.deps();
  return Registry.open({ dir: w.state, processes: systemProcesses, ports, devices, self });
}

/** Notes that someone else was given the emulator that was put away, as the pool does when it lends it. */
function usedMeanwhile(w: World): void {
  const db = new DatabaseSync(databasePath(w.state), { timeout: 5000 });
  try {
    assert.equal(db.prepare('UPDATE put_away SET used = 1').run().changes, 1);
  } finally {
    db.close();
  }
}

/** What a real emulator loses as it stops: the way adb gave it to the lane's servers, and what the lane turned off in it. */
function loseLinks(w: World): void {
  for (const adb of w.emulators.values()) {
    adb.reverseRules.clear();
    adb.switchedOff.clear();
  }
}

for (const names of [
  ['ios', 'android'],
  ['android', 'ios'],
] as const) {
  test(`an Android phone put away in a lane with ${names.join(' and ')} comes back on its screen, with the way to the servers open`, async t => {
    const { w, screen, adb, avds, exec, servers } = await withPhones(t, names);
    const emulator = adb();
    emulator.front = 'the third item of a list';
    const { device } = screen().row;
    const [rules, starts, running] = [new Map(emulator.reverseRules), emulator.starts.length, servers()];
    const off = new Set(emulator.switchedOff);
    assert.ok(rules.size > 0 && off.size > 0);

    const parked = await registry(w, 'park', ['--on', 'android']);
    assert.equal(parked.code, 0, parked.said);
    assert.match(parked.said, /put android away in [\d.]+ s: agentlane-emu-\w+ shut down/);
    assert.deepEqual([screen().state, screen().row.device, screen('ios').state], ['put away', null, 'running']);
    assert.equal(avds.all().find(d => d.id === device?.id)?.booted, false);
    assert.deepEqual(servers(), running, 'the servers were not left alone');
    loseLinks(w);

    const unnamed = await registry(w, 'park');
    assert.equal(unnamed.code, 2);
    const status = await registry(w, 'status');
    assert.match(
      status.said,
      /put away .*the next use of android brings it back, on the screen it had if its emulator saved that/,
    );

    const said: string[] = [];
    const { row, park } = screen();
    const entry = { stateDir: w.state, processes: systemProcesses };
    await enterLane(entry, row, park, upWaker(w.deps()), line => said.push(line));
    assert.doesNotMatch(said.join(''), /lost/);
    assert.match(said.join(''), /an edit made since.*doesn't show: .*up --platform android opens the app/);
    assert.equal(screen().row.device?.id, device?.id);
    assert.deepEqual(adb().reverseRules, rules);
    assert.deepEqual(adb().switchedOff, off, 'the emulator came back with other apps on');
    const back = await exec('--platform', 'android', '--', 'sh', '-c', 'echo "$ANDROID_SERIAL" > on.log');
    assert.equal(back.code, 0, back.said);
    assert.equal(w.read('on.log').trim(), screen().row.device?.serial);
    assert.equal(adb().starts.length, starts, 'the app was started again');
    assert.deepEqual(servers(), running);
    assert.deepEqual([screen().state, screen().park], ['running', null]);
  });
}

test('a phone put away comes back on its screen with the way to the servers open also when its app was renamed meanwhile', async t => {
  const kitchen = { platform: 'android', bundleId: BUNDLE, launch: 'bundler-pin', output: 'build/app.apk' };
  const { services, hooks } = BOTH;
  const config = { services, hooks: { setup: hooks.setup, build: hooks.build }, apps: { kitchen } };
  const { w, adb, exec } = await withPhones(t, ['android'], config);
  const emulator = adb();
  const [rules, starts] = [new Map(emulator.reverseRules), emulator.starts.length];
  assert.ok(rules.size > 1);
  assert.equal((await registry(w, 'park', ['--on', 'kitchen'])).code, 0);
  loseLinks(w);
  w.write({ ...config, apps: { cook: kitchen } });
  const back = await exec('--on', 'kitchen', '--', 'true');
  assert.equal(back.code, 0, back.said);
  assert.match(back.said, /lists no app kitchen/);
  assert.deepEqual(adb().reverseRules, rules);
  assert.equal(adb().starts.length, starts, 'the app was started again');
});

/** Takes the emulator the lane put away, as another agent's lane, and does something on it. */
async function lendOut(w: World, front: string): Promise<{ id: string; end: () => Promise<void> }> {
  const other = path.join(w.root, 'other');
  fs.cpSync(w.project, other, { recursive: true, filter: file => !file.endsWith('node_modules') });
  const deps = { ...w.deps(), cwd: other };
  const { lane } = await up(deps, { ...OPTIONS, platform: 'android' });
  const adb = w.emulators.get(lane.device?.serial ?? '');
  assert.ok(adb);
  adb.front = front;
  return {
    id: lane.device?.id ?? '',
    end: async () => {
      const said: string[] = [];
      const say = (text: string) => said.push(text);
      const code = await runRegistryCommand('release', [], { ...deps, browser: w.browser, stdout: say, stderr: say });
      assert.equal(code, 0, said.join(''));
    },
  };
}

test('a phone whose emulator went to another lane comes back on another one and says what was lost, and a saved one is lent last', async t => {
  const { w, screen, adb, exec } = await withPhones(t, ['ios', 'android']);
  const { device } = screen().row;
  const away = async () => {
    adb().front = 'a sign-in done by hand';
    const done = await registry(w, 'park', ['--on', 'android']);
    assert.equal(done.code, 0, done.said);
    loseLinks(w);
  };
  await away();
  const other = await lendOut(w, 'the screen of the other lane');
  assert.equal(other.id, device?.id, 'the other lane got another emulator, so this shows nothing');
  const used = await registry(w, 'status');
  assert.match(used.said, /brings it back, without the screen it had, since another lane or run used its emulator/);

  const elsewhere = await exec('--platform', 'android', '--', 'true');
  assert.equal(elsewhere.code, 0, elsewhere.said);
  assert.notEqual(screen().row.device?.id, device?.id);
  assert.match(elsewhere.said, /android is back as up leaves it, .*was not free any more.*lost, such as a sign-in/);
  assert.match(adb().front, /^start \d/, 'the app was not started');
  assert.ok(adb().reverseRules.size > 0);

  const second = screen().row.device?.id;
  await other.end();
  await away();
  const again = await lendOut(w, 'the screen of the other lane');
  await again.end();
  assert.equal(again.id, device?.id, 'the saved emulator was lent though another was free');
  const same = await exec('--platform', 'android', '--', 'true');
  assert.doesNotMatch(same.said, /lost/, 'nobody used it');
  assert.equal(screen().row.device?.id, second);
});

test('one of two Android phones comes back without the app data another lane left on its emulator', async t => {
  const { w, lane, exec } = await withPhones(t, ['android']);
  const seller = await up(w.deps(), { ...OPTIONS, platform: 'android', on: 'seller' });
  assert.equal(seller.doctor.ok, true, failures(seller));
  assert.equal((await registry(w, 'park', ['--on', 'seller'])).code, 0);
  loseLinks(w);
  const other = await lendOut(w, "the other lane's sign-in");
  await other.end();
  assert.equal(other.id, seller.lane.device?.id, 'the other lane got another emulator, so this shows nothing');
  const cleared = () =>
    [...new Set(w.emulators.values())].flatMap(phone => phone.calls).filter(line => line === `pm clear ${BUNDLE}`).length;
  const before = cleared();
  const back = await exec('--on', 'seller', '--', 'true');
  assert.equal(back.code, 0, back.said);
  assert.match(back.said, /seller is back as up leaves it, .*meanwhile/);
  assert.equal(cleared(), before + 1, back.said);
  assert.equal(findScreen(readScreens(w.state, lane), 'seller').kind, 'found');
});

test('a phone whose emulator starts from what it had saved an earlier time is brought up again, and the call says so', async t => {
  const { w, adb, avds, exec, screen } = await withPhones(t, ['ios', 'android']);
  const emulator = adb();
  const earlier = emulator.memory;
  assert.equal((await registry(w, 'park', ['--on', 'android'])).code, 0);
  loseLinks(w);
  emulator.memory = earlier;
  const back = await exec('--platform', 'android', '--', 'true');
  assert.equal(back.code, 0, back.said);
  assert.match(back.said, /android is back as up leaves it, .*did not start from what it had saved.*lost/);
  assert.match(adb().front, /start \d/);

  const { row } = screen();
  const parker = await anotherProcess(t);
  const cut = registryOf(w, parker.self);
  assert.ok(cut.beginPark({ id: row.id, token: row.token, phone: true }, 'asked', 'cut-short', null));
  cut.close();
  await parker.end();
  avds.shutdown(row.device?.id ?? '');
  loseLinks(w);
  const after = await exec('--platform', 'android', '--', 'true');
  assert.equal(after.code, 0, after.said);
  assert.match(after.said, /android is back as up leaves it, .*putting it away was cut short.*lost/);
});

test('up on a phone that was put away brings it up and says that its screen is lost when another lane had it', async t => {
  const { w, screen } = await withPhones(t, ['android', 'ios']);
  const { device } = screen().row;
  assert.equal((await registry(w, 'park', ['--on', 'android'])).code, 0);
  await (await lendOut(w, 'the screen of the other lane')).end();
  const back = await call(w, 'up', ['--platform', 'android']);
  assert.equal(back.code, 0, back.said);
  assert.equal(screen().row.device?.id, device?.id);
  assert.match(back.said, /android is back as up leaves it, .*another lane or run used agentlane-emu-\w+ meanwhile/);
  assert.equal(screen().park, null);
});

test('park refuses a phone under a running command and leaves it as it was, and says what runs', async t => {
  const { w, screen, adb, exec } = await withPhones(t, ['ios', 'android']);
  const { device } = screen().row;
  const running = exec('--platform', 'android', '--', 'sh', '-c', 'touch began.log; while [ ! -e go.log ]; do sleep 0.05; done');
  await until(() => fs.existsSync(path.join(w.project, 'began.log')), 15_000);
  const refused = await registry(w, 'park', ['--on', 'android']);
  fs.writeFileSync(path.join(w.project, 'go.log'), '');
  assert.equal(refused.code, 3, refused.said);
  assert.match(refused.said, /android of lane \w+ is in use by exec -- sh; it was not put away/);
  assert.match(refused.said, new RegExp(`exec -- sh \\(pid ${String(process.pid)}\\)`));
  assert.deepEqual([screen().state, screen().row.device?.id, screen().park], ['running', device?.id, null]);
  assert.ok(adb().reverseRules.size > 0);
  assert.equal((await running).code, 0);
  assert.equal((await registry(w, 'park', ['--on', 'android'])).code, 0);
});

test('park refuses a phone while any up is at work on it, the first of two once the second has ended too', async t => {
  const signin = `if [ "$AGENTLANE_PLATFORM" = android ] && [ -e slow.log ]; then rm slow.log; ${untilGo('signing.log', 'go.log')}; fi`;
  const { w, screen } = await withPhones(t, ['ios', 'android'], { ...BOTH, hooks: { ...BOTH.hooks, signin } });
  fs.writeFileSync(path.join(w.project, 'slow.log'), '');
  const first = call(w, 'up', ['--platform', 'android']);
  await until(() => has(w, 'signing.log'), 60_000);
  const second = await call(w, 'up', ['--platform', 'android']);
  assert.equal(second.code, 0, second.said);
  const refused = await registry(w, 'park', ['--on', 'android']);
  fs.writeFileSync(path.join(w.project, 'go.log'), '');
  const ended = await first;
  assert.equal(refused.code, 3, refused.said);
  assert.match(refused.said, /android of lane \w+ is in use by up for android; it was not put away/);
  assert.equal(ended.code, 0, ended.said);
  assert.deepEqual([screen().state, screen().park], ['running', null]);
});

test("park refuses a phone an older agentlane's exec --devices has on loan, and says it when the emulator doesn't shut down", async t => {
  const { w, screen, avds, exec } = await withPhones(t, ['android', 'ios']);
  const { row } = screen();
  const runner = await anotherProcess(t);
  const older = registryOf(w, runner.self);
  assert.equal(older.borrow({ id: row.id, token: row.token }, 1).devices.length, 1);
  older.close();
  const refused = await registry(w, 'park', ['--on', 'android']);
  assert.equal(refused.code, 3, refused.said);
  assert.match(refused.said, /android of lane \w+ is in use by exec --devices \(pid \d+\).*it was not put away/);
  assert.equal(screen().state, 'running');
  await runner.end();

  avds.failShutdown = true;
  const parked = await registry(w, 'park', ['--on', 'android']);
  avds.failShutdown = false;
  assert.equal(parked.code, 1, parked.said);
  assert.match(parked.said, /but agentlane-emu-\w+ did not shut down[^]*still runs and its memory is not free/);
  assert.doesNotMatch(parked.said, /saved its screen|put android away in/);
  assert.equal((await exec('--platform', 'android', '--', 'true')).code, 0);
});

test('an up that finds its new phone being put away by another call stops there', async t => {
  const { w, lane } = await withPhones(t, ['ios']);
  const parker = await anotherProcess(t);
  const avds = w.deps().devices.android as FakeDevices;
  avds.onBoot = () => {
    const row = findScreen(readScreens(w.state, lane), 'android');
    assert.ok(row.kind === 'found');
    const other = registryOf(w, parker.self);
    assert.ok(other.beginPark({ id: row.screen.row.id, token: row.screen.row.token, phone: true }, 'asked', 'other', null));
    other.close();
  };
  const refused = await call(w, 'up', ['--platform', 'android']);
  assert.equal(refused.code, 3, refused.said);
  assert.match(refused.said, /android of lane \w+ is being put away by another call/);
  const touched = [...w.emulators.values()].flatMap(adb => adb.calls).filter(line => /^(install|am start)/.test(line));
  assert.deepEqual(touched, []);
});

test("a command that got the lane's only phone beside a browser it named keeps that phone, and so does the lane's own adb while it runs", async t => {
  const { w, screen } = await withPhones(t, ['android', 'web'], WITH_WEB);
  const script = `echo "$ANDROID_SERIAL" > on.log; ${untilGo('began.log', 'go.log')}`;
  const running = call(w, 'exec', ['--on', 'web', '--', 'sh', '-c', script]);
  await until(() => has(w, 'began.log'), 30_000);
  const serial = screen().row.device?.serial ?? '';
  const refused = await registry(w, 'park');
  fs.writeFileSync(path.join(w.project, 'go.log'), '');
  assert.equal((await running).code, 0);
  assert.equal(w.read('on.log').trim(), serial);
  assert.equal(refused.code, 3, refused.said);
  assert.match(refused.said, /in use by exec -- sh/);

  const ios = await up(w.deps(), { ...OPTIONS, platform: 'ios' });
  assert.equal(ios.doctor.ok, true, failures(ios));
  const adb = `#!/bin/sh\ncase "$*" in *slow*) cd '${w.project}'; ${untilGo('adb.log', 'gone.log')} ;; esac\n`;
  fs.writeFileSync(path.join(w.sdk, 'platform-tools/adb'), adb, { mode: 0o755 });
  const open = call(w, 'exec', ['--', 'adb', '-s', serial, 'shell', 'slow']);
  await until(() => has(w, 'adb.log'), 30_000);
  const again = await registry(w, 'park', ['--on', 'android']);
  fs.writeFileSync(path.join(w.project, 'gone.log'), '');
  assert.equal((await open).code, 0);
  assert.equal(again.code, 3, again.said);
  assert.match(again.said, /in use by adb under exec/);
  assert.equal((await registry(w, 'park', ['--on', 'android'])).code, 0);
});

test('a call that names the phone while another process puts it away waits for that, and gets the same emulator', async t => {
  const { w, screen, avds } = await withPhones(t, ['ios', 'android']);
  const { device } = screen().row;
  const { env, cwd } = w.deps();
  const gate = path.join(w.root, 'gate');
  const child = spawn(
    process.execPath,
    [...process.execArgv, fileURLToPath(new URL('../support/park-process.ts', import.meta.url))],
    {
      env: { ...process.env, PARK_PROCESS: JSON.stringify({ avds: avds.dir, env, cwd, gate }) },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  t.after(() => child.kill('SIGKILL'));
  const parkSaid: string[] = [];
  child.stderr.on('data', (text: Buffer) => parkSaid.push(text.toString()));
  const parked = new Promise(resolve => child.once('close', resolve));
  await until(() => fs.existsSync(`${gate}.reached`), 30_000);
  const said: string[] = [];
  const naming = call(w, 'exec', ['--platform', 'android', '--', 'touch', 'ran.log'], said);
  await until(() => said.some(line => line.includes(`waiting for pid ${String(child.pid)}`)), 30_000);
  assert.equal(has(w, 'ran.log'), false);
  fs.writeFileSync(gate, '');
  assert.equal(await parked, 0, parkSaid.join(''));
  const back = await naming;
  assert.equal(back.code, 0, back.said);
  assert.equal(screen().row.device?.id, device?.id);
  assert.deepEqual([avds.all().length, screen().state, screen().park], [1, 'running', null]);
});

test("a command and an up for the browser go on, without the phone, while another call still brings the lane's phone back, and a hook of that call drives the phone", async t => {
  const build = `if [ -e slow.log ]; then env > hook.env; ${untilGo('waits.log', 'go.log')}; fi; ${WITH_WEB.hooks.build}`;
  const config = { ...WITH_WEB, hooks: { build }, preconditions: [], buildCache: undefined };
  const { w, screen, exec } = await withPhones(t, ['android', 'web'], config);
  assert.equal((await registry(w, 'park')).code, 0);
  loseLinks(w);
  fs.writeFileSync(path.join(w.project, 'slow.log'), '');
  let back = false;
  let browsing: Promise<{ code: number; said: string }> | undefined;
  const android = call(w, 'up', ['--platform', 'android']).finally(() => (back = true));
  try {
    await until(() => has(w, 'waits.log') || back, 60_000);
    assert.equal(screen().park?.state, 'waking');
    const finished = async <T>(what: string, work: Promise<T>) => {
      const ended = await Promise.race([work, new Promise<null>(resolve => setTimeout(resolve, 60_000, null))]);
      assert.ok(ended, `${what} waited for the phone`);
      return ended;
    };
    const script = `echo "[$ANDROID_SERIAL]" > web.log; ${untilGo('open.log', 'done.log')}`;
    browsing = exec('--on', 'web', '--', 'sh', '-c', script);
    await finished('the command', Promise.race([until(() => has(w, 'open.log'), 60_000).then(() => true), browsing]));
    assert.equal(w.read('web.log').trim(), '[]', 'it was given a phone that was still coming back');
    const web = await finished('the up', call(w, 'up', ['--platform', 'web']));
    assert.equal(web.code, 0, web.said);

    const env = Object.fromEntries(
      w
        .read('hook.env')
        .split('\n')
        .flatMap(line => (/^\w+=/.test(line) ? [[line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]] : [])),
    ) as Record<string, string>;
    const said: string[] = [];
    const say = (text: string) => said.push(text);
    const { cwd, devices, sim, adb } = w.deps();
    const streams = { stdin: new PassThrough(), output: new PassThrough(), stdout: say, stderr: say };
    const wake = upWaker(w.deps({ env }));
    const drive = runDriverCommand('device', ['appearance', 'dark'], {
      env,
      cwd,
      devices,
      processes: systemProcesses,
      ...(sim ? { sim } : {}),
      ...(adb ? { adb } : {}),
      ...streams,
      wake,
    });
    assert.equal(
      (
        await finished(
          "the hook's call",
          drive.then(code => ({ code })),
        )
      ).code,
      0,
      said.join(''),
    );
    for (const args of [
      ['exec', '--', 'true'],
      ['exec', '--on', 'android', '--', 'true'],
      ['restart', 'api'],
    ]) {
      const [command = '', ...rest] = args;
      const within: string[] = [];
      const running = runUpCommand(command, rest, w.deps({ env }), text => within.push(text)).then(code => ({ code }));
      assert.equal((await finished(`the hook's ${args.join(' ')}`, running)).code, 0, within.join(''));
    }
    assert.equal(back, false);
    fs.writeFileSync(path.join(w.project, 'go.log'), '');
    assert.equal((await android).code, 0);
    const parked = await registry(w, 'park', ['--on', 'android']);
    assert.equal(parked.code, 0, `a command for the browser kept the phone: ${parked.said}`);
  } finally {
    for (const file of ['go.log', 'done.log']) fs.writeFileSync(path.join(w.project, file), '');
    await Promise.all([android, browsing]);
  }
  assert.equal((await browsing).code, 0);
});

test('a phone put away comes back with the servers only it needs, also once its app has left the config', async t => {
  const push = { ...WITH_WEB.services.site, platforms: ['android'], start: 'PORT="$AGENTLANE_PUSH_PORT" exec node server.mjs' };
  const { services, hooks } = BOTH;
  const kitchen = { platform: 'android', bundleId: BUNDLE, launch: 'bundler-pin', output: 'build/app.apk' };
  const config = { hooks: { setup: hooks.setup, build: hooks.build }, services: { ...services, push } };
  const rider = { ...CONFIG.app, platform: 'ios' };
  const { w, lane, screen, adb, exec } = await withPhones(t, ['ios', 'android'], { ...config, apps: { rider, kitchen } });
  const running = () =>
    w
      .processes()
      .map(p => p.service)
      .sort();
  const [starts, all] = [adb().starts.length, running()];
  assert.deepEqual(all, ['api', 'metro', 'push']);
  for (const apps of [{ rider, kitchen }, { rider }]) {
    assert.equal((await registry(w, 'park', ['--on', 'kitchen'])).code, 0);
    loseLinks(w);
    await parkIdle(w, lane);
    w.write({ ...config, apps });
    assert.equal((await exec('--on', 'rider', '--', 'true')).code, 0);
    assert.deepEqual(running(), ['api', 'metro']);
    const back = await exec('--on', 'kitchen', '--', 'true');
    assert.equal(back.code, 0, back.said);
    if (!('kitchen' in apps)) assert.match(back.said, /lists no app kitchen[^]*release --on kitchen/);
    assert.deepEqual([screen().state, adb().starts.length, running()], ['running', starts, all]);
  }
});

test('two calls at once on a phone another lane had meanwhile both hear what was lost', async t => {
  const { w, exec } = await withPhones(t, ['ios', 'android']);
  assert.equal((await registry(w, 'park', ['--on', 'android'])).code, 0);
  loseLinks(w);
  usedMeanwhile(w);
  const both = await Promise.all([1, 2].map(() => exec('--platform', 'android', '--', 'true')));
  for (const { code, said } of both) {
    assert.equal(code, 0, said);
    assert.match(said, /android is back as up leaves it, .*another lane or run used.*is lost/);
  }
});

test('a command under exec that names an iPhone which did not come back with its lane brings it up first, and waits while another call does', async t => {
  const signin =
    'if [ "$AGENTLANE_PLATFORM" = ios ]; then if [ -e broken.log ]; then exit 1; fi; if [ -e slow.log ]; then echo began >> order.log; while [ ! -e go.log ]; do sleep 0.05; done; fi; echo signed >> order.log; fi';
  const { w, lane, screen, exec } = await withPhones(t, ['android', 'ios'], { ...BOTH, hooks: { ...BOTH.hooks, signin } });
  const mark = (file: string) => {
    fs.writeFileSync(path.join(w.project, file), '');
  };
  const wakeWithoutIos = async () => {
    await parkIdle(w, lane);
    mark('broken.log');
    const woken = await exec('--on', 'android', '--', 'true');
    assert.match(woken.said, /came back without ios, which stays put away/);
    for (const file of ['broken.log', 'order.log']) fs.rmSync(path.join(w.project, file), { force: true });
  };
  const command = ['--on', 'ios', '--', 'sh', '-c', 'echo command >> order.log'];
  await wakeWithoutIos();
  assert.equal((await exec(...command)).code, 0);
  assert.equal(w.read('order.log'), 'signed\ncommand\n');

  await wakeWithoutIos();
  mark('slow.log');
  const bringing = call(w, 'up', ['--platform', 'ios']);
  await until(() => has(w, 'order.log'), 60_000);
  const said: string[] = [];
  const waiting = call(w, 'exec', command, said);
  mark('go.log');
  assert.deepEqual([(await bringing).code, (await waiting).code], [0, 0], said.join(''));
  assert.equal(w.read('order.log'), 'began\nsigned\ncommand\n');
  assert.equal(screen('ios').park, null);
});

test('a phone whose config is in a folder of the repository comes back with the settings it had there', async t => {
  const w = world(t);
  const app = path.join(w.project, 'apps', 'mobile');
  fs.mkdirSync(app, { recursive: true });
  for (const file of ['app.json', 'metro.mjs', 'server.mjs']) fs.copyFileSync(path.join(w.project, file), path.join(app, file));
  fs.rmSync(path.join(w.project, 'agentlane.json'));
  const configure = (keep: unknown) => {
    fs.writeFileSync(path.join(app, 'agentlane.json'), JSON.stringify({ ...BOTH, simulator: { keep } }));
  };
  configure(['calls']);
  const { deps } = w;
  w.deps = over => ({ ...deps(over), cwd: app });
  keepWhatIsOn(w);
  const { adb, avds, exec } = await phonesIn(w, ['android']);
  const off = new Set(adb().switchedOff);
  assert.ok(off.size > 0);
  const away = async () => {
    assert.equal((await registry(w, 'park')).code, 0);
    loseLinks(w);
    const back = await exec('--', 'true');
    assert.equal(back.code, 0, back.said);
    assert.doesNotMatch(back.said, /lost/);
  };
  await away();
  assert.deepEqual(adb().switchedOff, off);
  configure('all');
  await away();
  assert.equal(avds.stock.size, 1, 'the emulator started with other memory than the project asks for');
});

test("up on a phone that was put away leaves the lane's browser on its page, and park names no other phone for a browser", async t => {
  const { w } = await withPhones(t, ['android', 'web'], WITH_WEB);
  const page = () => [...w.browser.sessions.values()][0];
  const session = page();
  assert.ok(session);
  session.url = new URL('/items', session.url).href;
  const at = session.url;
  const refused = await registry(w, 'park', ['--on', 'web']);
  assert.equal(refused.code, 2);
  assert.match(refused.said, /web is a browser, and only an Android phone can be put away/);
  assert.doesNotMatch(refused.said, /park --on android/);
  const all = await registry(w, 'park', ['--on', 'all']);
  assert.match(all.said, /park takes no 'all'[^]*to fix: \S+ park --on android\n/);

  assert.equal((await registry(w, 'park', ['--on', 'android'])).code, 0);
  loseLinks(w);
  const back = await call(w, 'up', ['--platform', 'android']);
  assert.equal(back.code, 0, back.said);
  assert.equal(page()?.url, at);
});

test('a phone that was only claimed waits in line for a full pool, and the answer says that another lane may have left what it shows', async t => {
  const w = world(t);
  const settings = path.join(w.state, 'config.json');
  const known = JSON.parse(fs.readFileSync(settings, 'utf8')) as object;
  fs.writeFileSync(settings, JSON.stringify({ ...known, emulatorPoolSize: 1 }));
  const claim = ['--platform', 'android', '--services', 'none', '--timeout', '0'];
  assert.equal((await registry(w, 'claim', claim)).code, 0);
  assert.equal((await registry(w, 'park')).code, 0);
  const other = await anotherProcess(t);
  const theirs = registryOf(w, other.self);
  const owner = { kind: 'process', process: other.self, sessionId: null, threadId: null } as const;
  const request = { owner, worktree: w.root, projectRoot: w.root, services: [], waitMs: 0 };
  const { lane } = await theirs.claim({ ...request, device: { platform: 'android' } });

  const refused = await registry(w, 'claim', claim);
  assert.equal(refused.code, 2, refused.said);
  assert.match(refused.said, /claim can't bring it back[^]*look --on android/);
  const said: string[] = [];
  const back = call(w, 'exec', ['--', 'true'], said);
  await until(() => said.some(line => line.includes('waiting for a pool emulator')), 30_000);
  theirs.release(lane, owner);
  theirs.close();
  assert.equal((await back).code, 0, said.join(''));
  assert.match(
    said.join(''),
    /android is back, but not on the screen it was put away with, .*No up has run for it.*another lane/,
  );
});

test('a phone that was put away stays so through a call that ends as it brings it back and a park of the whole lane, and goes with the lane when it ends', async t => {
  for (const names of [
    ['ios', 'android'],
    ['android', 'ios'],
  ] as const) {
    const { w, lane, screen, avds, exec, adb } = await withPhones(t, names);
    adb().front = 'the third item of a list';
    const { device, id, token } = screen().row;
    assert.equal((await registry(w, 'park', ['--on', 'android'])).code, 0);
    loseLinks(w);
    const dying = await anotherProcess(t);
    const cut = registryOf(w, dying.self);
    assert.equal(cut.beginWake({ id, token, phone: true }, 'cut-short', null).kind, 'taken');
    cut.close();
    await dying.end();
    await parkIdle(w, lane);
    const asked = await registry(w, 'park', ['--on', 'android']);
    assert.equal(asked.code, 0);
    assert.match(asked.said, /android is put away already, .*lane \w+ is parked too. The lane comes back without android/);

    const woken = await exec('--platform', 'ios', '--', 'true');
    assert.equal(woken.code, 0, woken.said);
    assert.deepEqual([screen('ios').state, screen().state], ['running', 'put away'], names.join());
    assert.equal(avds.all().find(d => d.id === device?.id)?.booted, false);
    const back = await exec('--platform', 'android', '--', 'true');
    assert.doesNotMatch(back.said, /lost/, names.join());
    assert.equal(adb().front, 'the third item of a list');

    assert.equal((await registry(w, 'park', ['--on', 'android'])).code, 0);
    const ended = await registry(w, 'release');
    assert.equal(ended.code, 0, ended.said);
    const left = readRegistryStatus({ dir: w.state, processes: systemProcesses, devices: w.deps().devices });
    assert.deepEqual(left.lanes, []);
    assert.ok(left.pool.every(d => d.laneId === null));
  }
});

test("a lane's only phone can be put away without its name, and the next command brings it back and says when Android restarts under it", async t => {
  const { w, screen, adb, exec } = await withPhones(t, ['android']);
  adb().front = 'the third item of a list';
  const parked = await registry(w, 'park');
  assert.equal(parked.code, 0, parked.said);
  loseLinks(w);
  assert.equal(screen().state, 'put away');
  const running = exec('--', 'sh', '-c', 'echo "$ANDROID_SERIAL" > on.log; while [ ! -e go.log ]; do sleep 0.05; done');
  await until(() => fs.existsSync(path.join(w.project, 'on.log')), 30_000);
  const emulator = w.emulators.get(screen().row.device?.serial ?? '');
  if (emulator) emulator.memory = '';
  fs.writeFileSync(path.join(w.project, 'go.log'), '');
  const back = await running;
  assert.equal(emulator?.front, 'the third item of a list');
  assert.equal(back.code, 0, back.said);
  assert.equal(w.read('on.log').trim(), screen().row.device?.serial);
  assert.match(back.said, /Android restarted by itself after that.*is lost/);
});

test('park refuses an iPhone, with the command that frees its memory instead', async t => {
  const { w, screen } = await withPhones(t, ['ios', 'android']);
  const refused = await registry(w, 'park', ['--on', 'ios']);
  assert.equal(refused.code, 2);
  assert.match(refused.said, /only an Android phone can be put away.*\nto fix: .*release --on ios/);
  assert.equal(screen('ios').state, 'running');
});

test('a command under exec that names no phone never gets the one that is left when the one it had is put away', async t => {
  const { w, exec } = await withPhones(t, ['android', 'ios']);
  assert.equal((await registry(w, 'park', ['--on', 'android'])).code, 0);
  loseLinks(w);
  const ran = await exec('--', 'sh', '-c', 'echo "$AGENTLANE_PLATFORM" > on.log');
  const log = path.join(w.project, 'on.log');
  assert.notEqual(fs.existsSync(log) ? w.read('on.log').trim() : 'nothing', 'ios', ran.said);
});
