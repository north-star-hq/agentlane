import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { systemProcesses } from '../../src/processes.ts';
import { readRegistryStatus, readScreens } from '../../src/registry/registry.ts';
import { findScreen, type LaneScreen } from '../../src/registry/screens.ts';
import { runRegistryCommand } from '../../src/registry-cli.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import { up } from '../../src/up/up.ts';
import { enterLane } from '../../src/up/wake.ts';
import { upWaker } from '../../src/up/waker.ts';
import { FakeAdb } from '../devices/fake-adb.ts';
import type { FakeDevices } from '../support/fakes.ts';
import { BUNDLE, CONFIG, failures, OPTIONS, parkIdle, registry, until, world, type World } from '../support/up-world.ts';

const BOTH = {
  ...CONFIG,
  app: { ...CONFIG.app, android: { output: 'build/app.apk' } },
  hooks: {
    ...CONFIG.hooks,
    build: `if [ "$AGENTLANE_PLATFORM" = android ]; then mkdir -p build && printf ${BUNDLE} > build/app.apk; else mkdir -p build/Fake.app && printf ${BUNDLE} > build/Fake.app/bundle-id; fi`,
  },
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

async function call(w: World, command: string, args: string[]): Promise<{ code: number; said: string }> {
  const out: string[] = [];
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

/** A lane with these phones, the first of them its own, each with the app in front. */
async function withPhones(t: TestContext, names: readonly PhoneName[]): Promise<Phones> {
  const w = world(t);
  keepWhatIsOn(w);
  w.write(BOTH);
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
    assert.match(parked.said, /put android away in [\d.]+ s: agentlane-emu-\w+ saved its screen and shut down/);
    assert.deepEqual([screen().state, screen().row.device, screen('ios').state], ['put away', null, 'running']);
    assert.equal(avds.all().find(d => d.id === device?.id)?.booted, false);
    assert.deepEqual(servers(), running, 'the servers were not left alone');
    loseLinks(w);

    const unnamed = await registry(w, 'park');
    assert.equal(unnamed.code, 2);
    const status = await registry(w, 'status');
    assert.match(status.said, /saved by park .*the next use of android brings it back, on the same screen/);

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
  assert.match(used.said, /brings it back, as up leaves it, since another lane or run used its emulator/);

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
  const { w, adb, exec } = await withPhones(t, ['ios', 'android']);
  const emulator = adb();
  const earlier = emulator.memory;
  assert.equal((await registry(w, 'park', ['--on', 'android'])).code, 0);
  loseLinks(w);
  emulator.memory = earlier;
  const back = await exec('--platform', 'android', '--', 'true');
  assert.equal(back.code, 0, back.said);
  assert.match(back.said, /android is back as up leaves it, .*did not start from what it had saved.*lost/);
  assert.match(adb().front, /start \d/);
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

test('a call that names the phone while it is being put away waits, and gets it back', async t => {
  const { w, screen, avds, adb, exec } = await withPhones(t, ['ios', 'android']);
  adb().front = 'the third item of a list';
  let called: ReturnType<typeof exec> | null = null;
  avds.during = what => {
    if (what === 'shutdown') called ??= exec('--platform', 'android', '--', 'true');
  };
  const parked = await registry(w, 'park', ['--on', 'android']);
  assert.equal(parked.code, 0, parked.said);
  assert.ok(called);
  const back = await (called as ReturnType<typeof exec>);
  assert.equal(back.code, 0, back.said);
  assert.doesNotMatch(back.said, /lost/);
  assert.deepEqual([screen().state, screen().park], ['running', null]);
});

test('a phone that was put away stays so through a park of the whole lane, and goes with the lane when it ends', async t => {
  for (const names of [
    ['ios', 'android'],
    ['android', 'ios'],
  ] as const) {
    const { w, lane, screen, avds, exec, adb } = await withPhones(t, names);
    adb().front = 'the third item of a list';
    const { device } = screen().row;
    assert.equal((await registry(w, 'park', ['--on', 'android'])).code, 0);
    loseLinks(w);
    await parkIdle(w, lane);
    const asked = await registry(w, 'park', ['--on', 'android']);
    assert.equal(asked.code, 0);
    assert.match(asked.said, /is parked since .*, android with it/);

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
