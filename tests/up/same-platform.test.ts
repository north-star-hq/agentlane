import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { systemProcesses } from '../../src/processes.ts';
import { tcpProbe } from '../../src/registry/ports.ts';
import { readRegistryStatus, readScreens } from '../../src/registry/registry.ts';
import type { LaneScreen } from '../../src/registry/screens.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import { up } from '../../src/up/up.ts';
import { untilGate, type FakeDevices } from '../support/fakes.ts';
import { BUNDLE, CONFIG, OPTIONS, parkIdle, registry, until, world, type World } from '../support/up-world.ts';

const SMALL = 'iPhone SE (3rd generation)';

const says = (step: string) => `echo "${step} $AGENTLANE_ON $AGENTLANE_DEVICE" >> hooks.log`;

const PROJECT = {
  ...CONFIG,
  app: { ...CONFIG.app, android: { output: 'build/app.apk' } },
  hooks: {
    setup: 'mkdir -p node_modules',
    build: `${says('build')}; if [ "$AGENTLANE_PLATFORM" = android ]; then mkdir -p build && printf ${BUNDLE} > build/app.apk; else mkdir -p build/Fake.app && printf ${BUNDLE} > build/Fake.app/bundle-id; fi`,
    signin: says('signin'),
  },
};
const UNCACHED = { ...PROJECT, buildCache: undefined };

async function call(w: World, args: string[], over: Parameters<World['deps']>[0] = {}): Promise<{ code: number; said: string }> {
  const out: string[] = [];
  const deps = { ...w.deps(over), log: (line: string) => out.push(`${line}\n`) };
  const [command = '', ...rest] = args;
  const code = await runUpCommand(command, rest, deps, text => out.push(text));
  return { code, said: out.join('') };
}

async function ok(w: World, ...args: string[]): Promise<string> {
  const { code, said } = await call(w, args);
  assert.equal(code, 0, said);
  return said;
}

async function lane(w: World): Promise<string> {
  const { said } = await registry(w, 'status', ['--json']);
  return (JSON.parse(said) as { lanes: { id: string }[] }).lanes[0]?.id ?? '';
}

async function phones(w: World): Promise<Record<string, LaneScreen>> {
  return Object.fromEntries(readScreens(w.state, await lane(w)).map(s => [s.name, s]));
}

const hooks = (w: World) => (fs.existsSync(path.join(w.project, 'hooks.log')) ? w.read('hooks.log').trim().split('\n') : []);
const ran = (w: World, step: string) => hooks(w).filter(l => l.startsWith(`${step} `));

function settings(w: World, change: object): void {
  const file = path.join(w.state, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ ...(JSON.parse(fs.readFileSync(file, 'utf8')) as object), ...change }));
}

/** Signs `who` in to the app on a simulator by hand: a session in the app's own data, and a token in the keychain. */
function signInByHand(w: World, udid: string, who: string): void {
  const phone = w.sim.get(udid);
  const app = phone.apps.get(BUNDLE);
  assert.ok(app, 'the app is not installed');
  app.defaults.set('session', who);
  phone.defaultsOutside.set(BUNDLE, new Map([['token', who]]));
  phone.keychain.add(who);
}

function signedIn(w: World, udid: string): (string | undefined)[] {
  const phone = w.sim.get(udid);
  const outside = phone.defaultsOutside.get(BUNDLE)?.values() ?? [];
  return [phone.apps.get(BUNDLE)?.defaults.get('session'), ...outside, ...phone.keychain];
}

test('a small iPhone beside a large one keeps its size, whatever the config asks for and whichever simulator it comes back on', async t => {
  const w = world(t);
  w.write({ ...PROJECT, app: { ...PROJECT.app, device: { type: 'iPhone 17 Pro', strict: true } } });
  await ok(w, 'up');
  const kept = await phones(w);
  const none = await call(w, ['up', '--platform', 'ios', '--on', 'small', '--device-type', 'iPhone 3']);
  assert.equal(none.code, 2, none.said);
  assert.match(none.said, /iPhone 17 Pro, .*iPhone SE \(3rd generation\)/, 'the refusal does not name the types there are');
  for (const args of [
    ['--platform', 'ios,android', '--device-type', SMALL],
    ['--on', 'ios,android', '--device-type', 'pixel_8'],
    ['--platform', 'ios', '--on', 'ios,small', '--device-type', SMALL],
  ]) {
    const both = await call(w, ['up', ...args]);
    assert.equal(both.code, 2, both.said);
    assert.match(both.said, /nothing was changed/);
    assert.deepEqual(Object.keys(await phones(w)), ['ios'], args.join(' '));
  }

  const added = await ok(w, 'up', '--platform', 'ios', '--on', 'small', '--device-type', SMALL);
  assert.match(added, /small: claim: added to lane .*iPhone SE \(3rd generation\)/);
  const type = async (name: string) => (await phones(w))[name]?.row.device?.deviceTypeName;
  assert.deepEqual([await type('ios'), await type('small')], ['iPhone 17 Pro', SMALL]);

  await ok(w, 'up', '--on', 'small');
  assert.equal(await type('small'), SMALL);
  const wide = await call(w, ['up', '--on', 'small', '--device-type', 'iPhone Air']);
  assert.equal(wide.code, 2, wide.said);
  assert.match(
    wide.said,
    /small is agentlane-pool-\w+ \(iPhone SE .*not the iPhone Air .*nothing was changed\n.*--on <name> --device-type 'iPhone Air'/,
  );
  const unnamed = await call(w, ['up', '--platform', 'ios', '--device-type', SMALL]);
  assert.equal(unnamed.code, 2, 'the first phone was handed out as another type');

  const sims = w.deps().devices.ios as FakeDevices;
  sims.delete((await phones(w)).small?.row.device?.id ?? '');
  sims.failCreate = true;
  assert.equal((await call(w, ['up', '--on', 'small'])).code, 1);
  sims.failCreate = false;
  await ok(w, 'up', '--on', 'small');
  assert.equal(await type('small'), SMALL, 'the name lost its type while its phone could not be made');

  const small = (await phones(w)).small?.row.device?.id ?? '';
  await parkIdle(w, await lane(w));
  sims.delete(small);
  const other = { owner: process.ppid };
  w.write({ ...PROJECT, app: { ...PROJECT.app, device: { type: 'iPhone Air', strict: true } } });
  assert.equal((await call(w, ['up'], other)).code, 0);
  const theirs = readRegistryStatus({ dir: w.state, processes: systemProcesses }).lanes.find(l => l.device !== null);
  assert.equal((await registry(w, 'release', ['--lane', theirs?.id ?? '', '--force'])).code, 0);
  w.write({ ...PROJECT, app: { ...PROJECT.app, device: { type: 'iPhone 17 Pro', strict: true } } });
  settings(w, { poolSize: 2 });
  await ok(w, 'exec', '--', 'true');
  const back = await phones(w);
  assert.deepEqual([await type('ios'), await type('small')], ['iPhone 17 Pro', SMALL]);
  assert.notEqual(back.small?.row.device?.id, small);
  assert.equal(back.ios?.row.device?.id, kept.ios?.row.device?.id);

  assert.equal((await registry(w, 'release', ['--on', 'ios'])).code, 0);
  await ok(w, 'up', '--platform', 'ios', '--on', 'large');
  const either = await call(w, ['up', '--platform', 'ios']);
  assert.equal(either.code, 2, either.said);
  assert.match(either.said, /small and large.*nothing was changed\nto fix: .*--on small/);
});

test('a type named for the only phone of a lane comes back too, and a full pool gives a named type or nothing', async t => {
  const w = world(t);
  w.write(PROJECT);
  const ios = w.deps().devices.ios as FakeDevices;
  await ok(w, 'up', '--device-type', SMALL);
  const type = async (name: string) => (await phones(w))[name]?.row.device?.deviceTypeName;
  assert.equal(await type('ios'), SMALL);
  await parkIdle(w, await lane(w));
  await ok(w, 'exec', '--', 'true');
  assert.equal(await type('ios'), SMALL);

  await ok(w, 'up', '--platform', 'ios', '--on', 'large');
  assert.equal(await type('large'), 'iPhone 17');
  assert.equal((await registry(w, 'release', ['--on', 'large'])).code, 0);
  settings(w, { poolSize: 2 });
  assert.equal(ios.all().length, 2);
  await ok(w, 'up', '--platform', 'ios', '--on', 'wide', '--device-type', 'iPhone Air');
  assert.equal(await type('wide'), 'iPhone Air', 'the free iPhone 17 was handed out as an iPhone Air');
  const full = await call(w, ['up', '--platform', 'ios', '--on', 'more', '--device-type', 'iPhone Air']);
  assert.equal(full.code, 3, full.said);
  assert.match(full.said, /nothing was changed, and the lane keeps its phones/);
  assert.deepEqual(Object.keys(await phones(w)), ['ios', 'wide']);
});

test('a second phone for the same app is signed in as nobody unasked, though its simulator was used before, and keeps a sign-in made there until another lane has used it', async t => {
  const w = world(t);
  w.write(PROJECT);
  await ok(w, 'up', '--device-type', SMALL);
  const smallId = (await phones(w)).ios?.row.device?.id ?? '';
  signInByHand(w, smallId, 'buyer');
  assert.equal((await registry(w, 'release')).code, 0);
  await ok(w, 'up');
  const signins = ran(w, 'signin').length;

  const added = await ok(w, 'up', '--platform', 'ios', '--on', 'small', '--device-type', SMALL);
  const udid = (await phones(w)).small?.row.device?.id ?? '';
  assert.equal(udid, smallId, 'the test needs the phone the buyer used');
  assert.deepEqual(signedIn(w, udid), [undefined], 'the second phone starts signed in as the person before');
  assert.equal(ran(w, 'signin').length, signins, 'the signin hook ran unasked');
  assert.match(added, /small is signed out, .*\n.*up --on small --signin/);

  signInByHand(w, udid, 'seller');
  assert.match(await ok(w, 'up', '--on', 'small'), /small kept the data its app had/);
  await parkIdle(w, await lane(w));
  assert.doesNotMatch(await ok(w, 'exec', '--', 'true'), /came back without/);
  assert.deepEqual([(await phones(w)).small?.row.device?.id, ...signedIn(w, udid)], [udid, 'seller', 'seller', 'seller']);

  assert.equal(ran(w, 'signin').length, signins + 1, 'waking signs the first phone in, and only that one');

  await parkIdle(w, await lane(w));
  const other = { owner: process.ppid };
  const theirs = await call(w, ['up', '--device-type', SMALL], other);
  assert.equal(theirs.code, 0, theirs.said);
  signInByHand(w, udid, 'buyer');
  const { said } = await registry(w, 'status', ['--json']);
  const [their] = (JSON.parse(said) as { lanes: { id: string; device: { id: string } | null }[] }).lanes.filter(
    l => l.device?.id === udid,
  );
  assert.ok(their, 'the other lane did not get the phone');
  assert.equal((await registry(w, 'release', ['--lane', their.id, '--force'])).code, 0);
  const woken = await ok(w, 'exec', '--', 'true');
  assert.match(woken, /small came back without the data its app had/);
  assert.deepEqual(signedIn(w, udid), [undefined]);

  await ok(w, 'up', '--on', 'small', '--signin');
  assert.deepEqual(ran(w, 'signin').slice(-1), [`signin small ${udid}`]);
  await ok(w, 'up', '--on', 'small');
  assert.deepEqual(ran(w, 'signin').slice(-2), [`signin small ${udid}`, `signin small ${udid}`]);
});

test('of two phones added at once, one is signed in, and each comes back from a park on its own simulator', async t => {
  const w = world(t);
  w.write(PROJECT);
  const both = await Promise.all([
    call(w, ['up', '--platform', 'ios', '--on', 'left']),
    call(w, ['up', '--platform', 'ios', '--on', 'right']),
  ]);
  for (const { code, said } of both) assert.equal(code, 0, said);
  assert.equal(ran(w, 'signin').length, 1, hooks(w).join('\n'));
  assert.equal(both.filter(b => b.said.includes(' is signed out')).length, 1);
  assert.equal((await registry(w, 'release')).code, 0);

  const other = { owner: process.ppid };
  assert.equal((await call(w, ['up'], other)).code, 0);
  const oldest = readRegistryStatus({ dir: w.state, processes: systemProcesses }).lanes[0];
  await ok(w, 'up');
  assert.equal((await registry(w, 'release', ['--lane', oldest?.id ?? '', '--force'])).code, 0);
  await ok(w, 'up', '--platform', 'ios', '--on', 'second');
  const id = async (name: string) => (await phones(w))[name]?.row.device?.id ?? '';
  const [ios, second] = [await id('ios'), await id('second')];
  assert.equal(second, oldest?.device?.id, 'the test needs the second phone on the older simulator');
  signInByHand(w, second, 'seller');
  await parkIdle(w, await lane(w));
  await ok(w, 'exec', '--', 'true');
  assert.deepEqual([await id('ios'), await id('second')], [ios, second], 'the phones swapped their simulators');
  assert.equal(signedIn(w, second)[0], 'seller');
});

/** Has another session's lane take the free phone the pool gives first, and returns that phone's id and what ends the lane. */
async function elsewhere(w: World): Promise<{ udid: string; end: () => Promise<void> }> {
  const mine = await lane(w);
  const { code, said } = await call(w, ['up'], { owner: process.ppid });
  assert.equal(code, 0, said);
  const their = readRegistryStatus({ dir: w.state, processes: systemProcesses }).lanes.find(l => l.id !== mine && l.device);
  assert.ok(their?.device);
  const end = async () => {
    assert.equal((await registry(w, 'release', ['--lane', their.id, '--force'])).code, 0);
  };
  return { udid: their.device.id, end };
}

test("no phone of a lane, the first one included, comes back signed in as another of the lane's people, and one that lost its sign-in says so", async t => {
  const w = world(t);
  w.write(PROJECT);
  await ok(w, 'up');
  await ok(w, 'up', '--platform', 'ios', '--on', 'seller');
  const id = async (name: string) => (await phones(w))[name]?.row.device?.id ?? '';
  const [buyers, sellers] = [await id('ios'), await id('seller')];
  signInByHand(w, buyers, 'buyer');
  signInByHand(w, sellers, 'seller');

  await parkIdle(w, await lane(w));
  const theirs = await elsewhere(w);
  assert.equal(theirs.udid, buyers, "the test needs the first phone's simulator taken");
  const woken = await ok(w, 'exec', '--', 'true');
  assert.deepEqual([await id('seller'), ...signedIn(w, sellers)], [sellers, 'seller', 'seller', 'seller']);
  assert.deepEqual(signedIn(w, await id('ios')), [undefined]);
  assert.match(woken, /ios came back without the data its app had, .*; the signin hook has signed it in again/);
  assert.doesNotMatch(woken, /seller came back without/);

  (w.deps().devices.ios as FakeDevices).delete(sellers);
  assert.match(await ok(w, 'up', '--on', 'seller'), /seller came back without the data its app had/);
});

test("with the pool full, a phone comes back in its own size or stays put away, and never on the simulator of the lane's other phone", async t => {
  const w = world(t);
  w.write(PROJECT);
  await ok(w, 'up');
  await ok(w, 'up', '--platform', 'ios', '--on', 'small', '--device-type', SMALL);
  settings(w, { poolSize: 2 });
  signInByHand(w, (await phones(w)).small?.row.device?.id ?? '', 'seller');
  await parkIdle(w, await lane(w));
  const theirs = await elsewhere(w);
  const types = async () => Object.values(await phones(w)).map(p => p.row.device?.deviceTypeName);
  const woken = await ok(w, 'exec', '--', 'true');
  assert.deepEqual(await types(), ['iPhone 17', undefined], woken);
  assert.deepEqual(signedIn(w, (await phones(w)).ios?.row.device?.id ?? ''), [undefined]);
  assert.match(woken, /came back without small, which stays put away/);

  await theirs.end();
  const back = await ok(w, 'up', '--on', 'small');
  assert.deepEqual(await types(), ['iPhone 17', SMALL]);
  assert.match(back, /small came back without the data its app had/);
});

test('a phone nobody else had keeps its sign-in: over a wake that failed halfway, and one used by hand before the lane had two', async t => {
  const w = world(t);
  w.write(PROJECT);
  assert.equal((await registry(w, 'claim')).code, 0);
  const id = async (name: string) => (await phones(w))[name]?.row.device?.id ?? '';
  const ios = await id('ios');
  await w.sim.device(ios);
  w.sim.get(ios).info.state = 'Booted';
  w.sim.install(BUNDLE, ios);
  signInByHand(w, ios, 'buyer');
  await ok(w, 'up', '--platform', 'ios', '--on', 'seller');
  await ok(w, 'up', '--platform', 'ios', '--on', 'ios');
  assert.deepEqual(signedIn(w, ios), ['buyer', 'buyer', 'buyer']);

  const seller = await id('seller');
  signInByHand(w, seller, 'seller');
  const off = () => {
    for (const phone of w.sim.devices.values()) phone.info.state = 'Shutdown';
  };
  await parkIdle(w, await lane(w));
  off();
  const boot = w.sim.boot.bind(w.sim);
  w.sim.boot = udid => (udid === seller ? Promise.reject(new Error('it did not boot')) : boot(udid));
  assert.match(await ok(w, 'exec', '--', 'true'), /came back without seller, which stays put away: it did not boot/);
  w.sim.boot = boot;
  await parkIdle(w, await lane(w));
  off();
  assert.doesNotMatch(await ok(w, 'exec', '--', 'true'), /came back without/);
  assert.deepEqual([await id('seller'), ...signedIn(w, seller)], [seller, 'seller', 'seller', 'seller']);
});

test("a phone claimed by hand comes back without the data of the lane's other phone too, and says what it lost", async t => {
  const w = world(t);
  w.write(PROJECT);
  assert.equal((await registry(w, 'claim')).code, 0);
  await ok(w, 'up', '--platform', 'ios', '--on', 'seller');
  const id = async (name: string) => (await phones(w))[name]?.row.device?.id ?? '';
  const [ios, seller] = [await id('ios'), await id('seller')];
  signInByHand(w, seller, 'seller');
  await parkIdle(w, await lane(w));
  assert.doesNotMatch(await ok(w, 'exec', '--', 'true'), /came back without/);
  await parkIdle(w, await lane(w));
  assert.equal((await elsewhere(w)).udid, ios);
  assert.match(await ok(w, 'exec', '--', 'true'), /ios came back without what was on it/);
  assert.equal([ios, seller].includes(await id('ios')), false);
  assert.deepEqual([await id('seller'), signedIn(w, seller)[0]], [seller, 'seller']);
});

test('clearing a phone leaves it alone once it was given back, and no failed look at it counts as an app that is not there', async t => {
  const w = world(t);
  w.write({ ...PROJECT, app: { ...PROJECT.app, android: { ...PROJECT.app.android, bundleId: BUNDLE } } });
  await ok(w, 'up', '--platform', 'ios');
  const look = w.sim.appContainer.bind(w.sim);
  const mine = async () => (await phones(w)).small?.row.device?.id;
  const given: { theirs?: string } = {};
  w.sim.appContainer = async (udid, bundleId) => {
    if (given.theirs === undefined && udid === (await mine())) {
      given.theirs = udid;
      assert.equal((await registry(w, 'release', ['--on', 'small'])).code, 0);
      assert.equal((await elsewhere(w)).udid, udid, 'the test needs the other lane on the same simulator');
      signInByHand(w, udid, 'theirs');
    }
    return look(udid, bundleId);
  };
  assert.notEqual((await call(w, ['up', '--platform', 'ios', '--on', 'small'])).code, 0);
  assert.deepEqual(signedIn(w, given.theirs ?? ''), ['theirs', 'theirs', 'theirs'], "another lane's app was cleared");

  await ok(w, 'up', '--platform', 'ios', '--on', 'seller');
  const used = (await phones(w)).seller?.row.device?.id ?? '';
  signInByHand(w, used, 'seller');
  assert.equal((await registry(w, 'release', ['--on', 'seller'])).code, 0);
  let looks = 0;
  w.sim.appContainer = (udid, bundleId) => (looks++ === 0 ? Promise.resolve(undefined) : look(udid, bundleId));
  await ok(w, 'up', '--platform', 'ios', '--on', 'next');
  assert.equal((await phones(w)).next?.row.device?.id, used);
  assert.deepEqual(signedIn(w, used), [undefined]);

  await ok(w, 'up', '--platform', 'android');
  await ok(w, 'up', '--platform', 'android', '--on', 'one');
  const serial = (await phones(w)).one?.row.device?.serial ?? '';
  const adb = w.emulators.get(serial);
  assert.ok(adb);
  adb.data.set(BUNDLE, new Map([['session', 'seller']]));
  assert.equal((await registry(w, 'release', ['--on', 'one'])).code, 0);
  adb.failing.set('pm', new Error('the emulator does not answer'));
  await call(w, ['up', '--platform', 'android', '--on', 'two']).catch(() => undefined);
  adb.failing.clear();
  await ok(w, 'up', '--platform', 'android', '--on', 'two');
  assert.equal((await phones(w)).two?.row.device?.serial, serial);
  assert.equal(adb.data.get(BUNDLE)?.get('session'), undefined, 'up took a signed-in emulator for a clean one');
});

test('a phone added beside another for the same app starts signed out, whoever signed the other in and whether the first is still there', async t => {
  const w = world(t);
  w.write(PROJECT);
  await ok(w, 'up');
  await ok(w, 'up', '--platform', 'ios', '--on', 'small');
  assert.equal((await registry(w, 'release', ['--on', 'ios'])).code, 0);
  assert.match(await ok(w, 'up', '--platform', 'ios', '--on', 'large'), /large is signed out/);
  assert.equal((await registry(w, 'release', ['--on', 'small'])).code, 0);
  assert.match(await ok(w, 'up', '--on', 'large'), /large kept the data its app had, and the signin hook did not run/);
  assert.equal(ran(w, 'signin').length, 1, 'the hook signed a second user in as the first');
});

test('what a phone that was given back had on it is on no phone the lane gets after it', async t => {
  const w = world(t);
  w.write(PROJECT);
  const id = async (name: string) => (await phones(w))[name]?.row.device?.id ?? '';
  assert.equal((await registry(w, 'claim')).code, 0);
  const first = await id('ios');
  await w.sim.device(first);
  w.sim.get(first).info.state = 'Booted';
  w.sim.install(BUNDLE, first);
  signInByHand(w, first, 'buyer');
  assert.equal((await registry(w, 'release', ['--on', 'ios'])).code, 0);
  await ok(w, 'up', '--platform', 'ios', '--on', 'seller');
  assert.deepEqual(signedIn(w, await id('seller')), [undefined]);
  signInByHand(w, await id('seller'), 'seller');
  for (const name of ['buyer', 'buyer']) {
    await ok(w, 'up', '--platform', 'ios', '--on', name);
    assert.deepEqual(signedIn(w, await id(name)), [undefined]);
    signInByHand(w, await id(name), 'buyer');
    assert.equal((await registry(w, 'release', ['--on', name])).code, 0);
  }
  assert.deepEqual(signedIn(w, await id('seller')), ['seller', 'seller', 'seller']);
  assert.equal((await registry(w, 'release', ['--on', 'seller'])).code, 0);
  await ok(w, 'up', '--platform', 'ios');
  assert.deepEqual(signedIn(w, await id('ios')), [undefined]);
});

test('one build serves both phones, also without a build cache, until the code it is made from changes', async t => {
  const w = world(t);
  const gate = path.join(w.root, 'gate');
  const { signin } = PROJECT.hooks;
  fs.mkdirSync(path.join(w.project, 'node_modules'));
  w.write({ ...UNCACHED, hooks: { signin, build: `${PROJECT.hooks.build}; ${untilGate(gate)}` } });
  const lines: string[] = [];
  const told = { log: (line: string) => lines.push(line) };
  const starts = Promise.all([
    up(w.deps(told), { ...OPTIONS, platform: 'ios', on: 'left' }),
    up(w.deps(told), { ...OPTIONS, platform: 'ios', on: 'right' }),
  ]);
  starts.catch(() => undefined);
  const said = (step: string) => lines.filter(l => l.includes(`: ${step}: `)).length;
  await until(() => ran(w, 'build').length === 2 || (said('boot') === 2 && said('app data') === 1), 30_000);
  fs.writeFileSync(gate, '');
  for (const { doctor } of await starts) assert.equal(doctor.ok, true, lines.join('\n'));
  assert.equal(ran(w, 'build').length, 1, hooks(w).join('\n'));
  await ok(w, 'up', '--platform', 'ios', '--on', 'third');
  assert.equal(ran(w, 'build').length, 1);
  fs.writeFileSync(path.join(w.project, 'app.json'), '{"name":"changed"}\n');
  const changed = await ok(w, 'up', '--on', 'third');
  assert.equal(ran(w, 'build').length, 2, `a build of the code before the change was installed:\n${changed}`);
  await ok(w, 'up', '--on', 'third', '--no-cache');
  assert.equal(ran(w, 'build').length, 3);
});

test('two emulators have a serial and ports of their own, also once one of them had to start again', async t => {
  const w = world(t);
  w.write({ ...PROJECT, app: { ...PROJECT.app, platform: 'android', android: { ...PROJECT.app.android, bundleId: BUNDLE } } });
  const avds = w.deps().devices.android as FakeDevices;
  await ok(w, 'up');
  await ok(w, 'up', '--platform', 'android', '--on', 'small', '--device-type', 'small_phone');
  const before = await phones(w);
  const serial = (name: string, of = before) => of[name]?.row.device?.serial ?? '';
  const running = () => Object.fromEntries(avds.list().map(d => [d.name, d.serial]));
  const names = [before.android?.row.device?.name ?? '', before.small?.row.device?.name ?? ''];
  assert.notEqual(serial('android'), serial('small'));
  assert.deepEqual(running(), { [names[0] ?? '']: serial('android'), [names[1] ?? '']: serial('small') });
  assert.deepEqual(
    ran(w, 'signin').map(l => l.split(' ')[2]),
    [serial('android')],
  );

  const first = w.emulators.get(serial('android'));
  assert.ok(first);
  const calls = first.calls.length;
  avds.shutdown(names[1] ?? '');
  const taken = Number(serial('small').slice('emulator-'.length));
  const ports = { listening: async (asked: readonly number[]) => new Set([...(await tcpProbe.listening(asked)), taken]) };
  const again = await call(w, ['up', '--on', 'small'], { ports });
  assert.equal(again.code, 0, again.said);
  const after = await phones(w);
  assert.equal(serial('android', after), serial('android'), "starting one emulator again moved the other's port");
  assert.equal([serial('android'), serial('small')].includes(serial('small', after)), false);
  assert.deepEqual(running(), { [names[0] ?? '']: serial('android'), [names[1] ?? '']: serial('small', after) });
  assert.deepEqual(first.calls.slice(calls), [], "the first phone was touched by the other's up");
  await ok(w, 'doctor');

  for (const type of ['pixel_99', 'com.apple.CoreSimulator.SimDeviceType.iPhone-17']) {
    const wrong = await call(w, ['up', '--platform', 'android', '--on', 'big', '--device-type', type]);
    assert.equal(wrong.code, 2, wrong.said);
    assert.match(wrong.said, /medium_tablet, pixel_8, small_phone/);
    assert.equal(avds.all().length, 2);
  }

  await ok(w, 'up', '--platform', 'ios');
  await ok(w, 'up', '--platform', 'ios', '--on', 'se', '--device-type', SMALL);
  assert.deepEqual(Object.keys(await phones(w)).sort(), ['android', 'ios', 'se', 'small']);
  await parkIdle(w, await lane(w));
  await ok(w, 'exec', '--', 'true');
  const woken = Object.values(await phones(w)).map(p => p.row.device?.deviceTypeName);
  assert.deepEqual(woken.sort(), ['Pixel 8', 'Small Phone', 'iPhone 17', SMALL].sort());
});

test('what claim --keep leaves on is on in a second phone too', async t => {
  const w = world(t);
  w.write(PROJECT);
  const claimed = await registry(w, 'claim', ['--keep', 'push', '--services', 'none']);
  assert.equal(claimed.code, 0, claimed.said);
  const off = (said: string) => /background services: .*off: ([^;]*)/.exec(said)?.[1]?.split(', ') ?? [];
  const first = off(await ok(w, 'up'));
  assert.deepEqual([first.includes('push'), first.includes('icloud')], [false, true]);
  assert.deepEqual(off(await ok(w, 'up', '--platform', 'ios', '--on', 'small')), first);
});

test('with two iPhones no command or hook leaves Gradle to run on the emulators of other lanes', async t => {
  const w = world(t);
  const seen = (file: string) => `printf '%s\\n' "\${ANDROID_SERIAL-unset}" >> ${file}`;
  w.write({ ...PROJECT, hooks: { ...PROJECT.hooks, signin: seen('hooks.serial') } });
  await ok(w, 'up');
  assert.equal(w.read('hooks.serial'), 'unset\n', 'a lane with one iPhone sees something new');
  await ok(w, 'up', '--platform', 'ios', '--on', 'large', '--signin');
  await ok(w, 'exec', '--', 'sh', '-c', seen('exec.serial'));
  await ok(w, 'exec', '--on', 'large', '--', 'sh', '-c', seen('exec.serial'));
  const none = 'none - this lane has no Android phone';
  assert.equal(w.read('hooks.serial'), `unset\n${none}\n`);
  assert.equal(w.read('exec.serial'), `${none}\n${none}\n`);
  await ok(w, 'up', '--platform', 'android');
  await ok(w, 'up');
  const last = w.read('hooks.serial').trim().split('\n').at(-1);
  assert.match(last ?? '', /^none - name the Android phone with .* exec --on android$/);
});

test("an unnamed exec keeps each emulator on its own app's bundler", async t => {
  const w = world(t);
  const app = (name: string, bundler: string) => ({
    platform: 'android',
    bundleId: `com.example.${name}`,
    launch: 'bundler-pin',
    bundler,
    output: `build/${name}.apk`,
    hooks: { build: `mkdir -p build && printf com.example.${name} > build/${name}.apk` },
  });
  const { metro } = CONFIG.services;
  w.write({
    apps: { rider: app('rider', 'metro'), driver: app('driver', 'metro2') },
    services: { metro, metro2: { ...metro, start: 'AGENTLANE_METRO_PORT="$AGENTLANE_METRO2_PORT" exec node metro.mjs' } },
  });
  await ok(w, 'up', '--on', 'rider');
  await ok(w, 'up', '--on', 'driver');
  const rules = async (name: string) =>
    w.emulators.get((await phones(w))[name]?.row.device?.serial ?? '')?.reverseRules ?? new Map<number, number>();
  const [rider, driver] = [new Map(await rules('rider')), new Map(await rules('driver'))];
  assert.notDeepEqual(rider, driver);
  await ok(w, 'exec', '--', 'true');
  assert.deepEqual([await rules('rider'), await rules('driver')], [rider, driver]);
});
