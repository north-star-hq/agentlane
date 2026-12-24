import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { databasePath } from '../../src/registry/paths.ts';
import type { FakeDevices } from '../support/fakes.ts';
import {
  call,
  elsewhere,
  lane,
  ok,
  phones,
  PROJECT,
  ran,
  settings,
  signedIn,
  signInByHand,
  SMALL,
  UNCACHED,
} from '../support/two-iphones.ts';
import { parkIdle, registry, world, type World } from '../support/up-world.ts';

const idOf = async (w: World, name: string) => (await phones(w))[name]?.row.device?.id ?? '';

function onRegistry(w: World, work: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(databasePath(w.state), { timeout: 5000 });
  try {
    work(db);
  } finally {
    db.close();
  }
}

/** Leaves in the registry what agentlane 0.8.0 makes there, which knows of no second phone. */
function asBefore(w: World): void {
  onRegistry(w, db => {
    const added = ['lane_screens', 'put_away', 'device_hands'];
    const triggers = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all();
    for (const { name } of triggers) if (added.some(t => String(name).startsWith(t))) db.exec(`DROP TRIGGER ${String(name)}`);
    for (const table of added) db.exec(`DROP TABLE ${table}`);
  });
}

const LOST = /came back without the data its app had, any sign-in included/;

test('what up took off a phone is told by the first answer that goes through, whatever failed before it, and never said to be kept', async t => {
  const w = world(t);
  const gate = '[ ! -e "no-$AGENTLANE_ON" ] || exit 1; ';
  const { build, signin } = PROJECT.hooks;
  w.write({ ...UNCACHED, hooks: { ...PROJECT.hooks, build: gate + build, signin: gate + signin } });
  const broken = (name: string) => path.join(w.project, `no-${name}`);
  await ok(w, 'up');
  fs.writeFileSync(path.join(w.project, 'app.json'), '{"name":"changed"}\n');
  fs.writeFileSync(broken('seller'), '');
  assert.equal((await call(w, ['up', '--platform', 'ios', '--on', 'seller'])).code, 1);
  fs.rmSync(broken('seller'));
  assert.match(await ok(w, 'up', '--on', 'seller'), /seller started signed out, .*\n.*up --on seller --signin/);

  const [buyers, sellers] = [await idOf(w, 'ios'), await idOf(w, 'seller')];
  signInByHand(w, buyers, 'buyer');
  signInByHand(w, sellers, 'seller');
  await parkIdle(w, await lane(w));
  assert.equal((await elsewhere(w)).udid, buyers, "the test needs the first phone's simulator taken");
  fs.writeFileSync(broken('ios'), '');
  const onSeller = await ok(w, 'exec', '--on', 'seller', '--', 'true');
  assert.match(onSeller, /came back without ios: the signin hook exited 1/);
  assert.doesNotMatch(onSeller, LOST, "a call for the seller's phone used up what the buyer's has to hear");
  const lost = new RegExp(`ios ${LOST.source}`);
  assert.match((await call(w, ['exec', '--', 'false'])).said, lost);
  assert.match(await ok(w, 'exec', '--', 'true'), lost, 'a call that failed used up the message');
  assert.doesNotMatch(await ok(w, 'exec', '--', 'true'), LOST);
  const failed = await call(w, ['up', '--platform', 'ios', '--on', 'ios', '--no-cache']);
  assert.equal(failed.code, 1);
  assert.match(failed.said, lost);
  fs.rmSync(broken('ios'));
  assert.match(await ok(w, 'up', '--platform', 'ios', '--on', 'ios'), lost);
  assert.doesNotMatch(await ok(w, 'up', '--platform', 'ios', '--on', 'ios'), LOST);
  assert.deepEqual([await idOf(w, 'seller'), signedIn(w, sellers)[0]], [sellers, 'seller']);

  await parkIdle(w, await lane(w));
  (w.deps().devices.ios as FakeDevices).delete(sellers);
  assert.match(
    await ok(w, 'exec', '--on', 'ios', '--', 'true'),
    new RegExp(`seller ${LOST.source}.*\\n.*up --on seller --signin`),
  );
  const signed = await ok(w, 'up', '--on', 'seller', '--signin');
  assert.match(signed, new RegExp(`seller ${LOST.source}.*; the signin hook has signed it in again`));
  assert.doesNotMatch(signed, /--signin/, 'it asks for the hook that has just run');
});

test('of two calls at once on two phones of a parked lane, the one on the phone that lost its data hears it, whichever woke the lane', async t => {
  const w = world(t);
  w.write({ ...PROJECT, hooks: { setup: PROJECT.hooks.setup, build: PROJECT.hooks.build } });
  await ok(w, 'up');
  await ok(w, 'up', '--platform', 'ios', '--on', 'seller');
  for (const [first, second] of [
    ['seller', 'ios'],
    ['ios', 'seller'],
  ] as const) {
    const lost = await idOf(w, second);
    signInByHand(w, lost, second);
    await parkIdle(w, await lane(w));
    (w.deps().devices.ios as FakeDevices).delete(lost);
    const waking = ok(w, 'exec', '--on', first, '--', 'true');
    const waiting = ok(w, 'exec', '--on', second, '--', 'true');
    await waking;
    assert.match(await waiting, new RegExp(`${second} ${LOST.source}`), `${first} first`);
    assert.doesNotMatch(await ok(w, 'exec', '--on', second, '--', 'true'), LOST, 'it was said twice');
  }
});

test('a phone cleared by an up that then failed is told signed out only if nobody signed in there since', async t => {
  const w = world(t);
  w.write(PROJECT);
  await ok(w, 'up');
  const server = w.read('server.mjs');
  fs.writeFileSync(path.join(w.project, 'server.mjs'), 'process.exit(1);\n');
  process.kill(w.processes().find(({ service }) => service === 'api')?.pid ?? 0, 'SIGKILL');
  assert.equal((await call(w, ['up', '--platform', 'ios', '--on', 'seller'])).code, 1);
  fs.writeFileSync(path.join(w.project, 'server.mjs'), server);
  signInByHand(w, await idOf(w, 'seller'), 'seller');
  const said = await ok(w, 'up', '--on', 'seller');
  assert.match(said, /seller started signed out, .*\n.*unless somebody has signed in there since/);
  assert.equal(signedIn(w, await idOf(w, 'seller'))[0], 'seller');
});

test('a phone claimed by hand that wakes on a simulator somebody else is signed in on says so, and the next up signs that person out', async t => {
  const w = world(t);
  w.write(PROJECT);
  assert.equal((await registry(w, 'claim')).code, 0);
  const mine = await idOf(w, 'ios');
  await ok(w, 'up', '--platform', 'ios', '--on', 'seller');
  const { udid: strangers, end } = await elsewhere(w);
  signInByHand(w, strangers, 'stranger');
  await end();
  await parkIdle(w, await lane(w));
  (w.deps().devices.ios as FakeDevices).delete(mine);

  const woken = await ok(w, 'exec', '--', 'true');
  assert.equal(await idOf(w, 'ios'), strangers, "the test needs the phone on the stranger's simulator");
  assert.match(
    woken,
    /ios came back without what was on it, .*Somebody else may be signed in .*up --platform ios starts its app/,
  );
  assert.doesNotMatch(await ok(w, 'exec', '--', 'true'), /signed in/, 'it was said twice');
  await parkIdle(w, await lane(w));
  assert.doesNotMatch(await ok(w, 'exec', '--', 'true'), /came back without/, 'the same simulator counts as another one');
  await ok(w, 'up', '--platform', 'ios', '--on', 'ios');
  assert.deepEqual(signedIn(w, strangers), [undefined]);
});

test('a phone claimed by hand that is alone in its lane again starts with no data too on a simulator somebody else is signed in on', async t => {
  const w = world(t);
  w.write(PROJECT);
  assert.equal((await registry(w, 'claim')).code, 0);
  const mine = await idOf(w, 'ios');
  await ok(w, 'up', '--platform', 'ios', '--on', 'seller');
  assert.equal((await registry(w, 'release', ['--on', 'seller'])).code, 0);
  const { udid: strangers, end } = await elsewhere(w);
  signInByHand(w, strangers, 'stranger');
  await end();
  await parkIdle(w, await lane(w));
  (w.deps().devices.ios as FakeDevices).delete(mine);
  assert.match(await ok(w, 'exec', '--', 'true'), /Somebody else may be signed in .*up.* starts its app with no data/);
  assert.equal(await idOf(w, 'ios'), strangers, "the test needs the phone on the stranger's simulator");
  await ok(w, 'up', '--platform', 'ios');
  assert.deepEqual(signedIn(w, strangers), [undefined]);
});

test('two phones brought up in one call both start with no data, and one the lane had before keeps its own', async t => {
  const w = world(t);
  w.write(PROJECT);
  await ok(w, 'up', '--platform', 'ios', '--on', 'seller,buyer');
  const sellers = await idOf(w, 'seller');
  for (const name of ['seller', 'buyer']) signInByHand(w, await idOf(w, name), name);
  assert.equal((await registry(w, 'release')).code, 0);

  const signins = ran(w, 'signin').length;
  await ok(w, 'up', '--platform', 'ios', '--on', 'buyer,seller');
  assert.equal(await idOf(w, 'buyer'), sellers, "the test needs the buyer on the seller's simulator");
  for (const name of ['buyer', 'seller']) assert.deepEqual(signedIn(w, await idOf(w, name)), [undefined], name);
  assert.deepEqual(ran(w, 'signin').slice(signins), [`signin buyer ${sellers}`]);

  signInByHand(w, sellers, 'buyer');
  assert.equal((await registry(w, 'release', ['--on', 'seller'])).code, 0);
  await ok(w, 'up', '--platform', 'ios', '--on', 'buyer,seller');
  assert.deepEqual([signedIn(w, sellers)[0], signedIn(w, await idOf(w, 'seller'))[0]], ['buyer', undefined]);
});

test("a lane's only phone that lost its simulator while parked starts with no data when the call that brings it back adds a second one", async t => {
  const w = world(t);
  w.write({ ...PROJECT, hooks: { setup: PROJECT.hooks.setup, build: PROJECT.hooks.build } });
  await ok(w, 'up');
  const mine = await idOf(w, 'ios');
  const { udid: strangers, end } = await elsewhere(w);
  signInByHand(w, strangers, 'stranger');
  await end();
  await parkIdle(w, await lane(w));
  (w.deps().devices.ios as FakeDevices).delete(mine);
  const said = await ok(w, 'up', '--platform', 'ios', '--on', 'ios,seller');
  assert.equal(await idOf(w, 'ios'), strangers, "the test needs the phone on the stranger's simulator");
  assert.deepEqual(signedIn(w, strangers), [undefined], 'it kept what a stranger left there');
  assert.equal(said.split('came back without the data').length, 2, said);
});

test('a phone whose up failed before its app was in still starts with no data once its pair is complete', async t => {
  const w = world(t);
  w.write({ ...PROJECT, hooks: { ...PROJECT.hooks, setup: 'test ! -f broken && mkdir -p node_modules' } });
  await ok(w, 'up');
  const strangers = await idOf(w, 'ios');
  signInByHand(w, strangers, 'stranger');
  assert.equal((await registry(w, 'release')).code, 0);
  settings(w, { poolSize: 1 });
  fs.writeFileSync(path.join(w.project, 'broken'), '');
  assert.equal((await call(w, ['up', '--platform', 'ios', '--on', 'buyer,seller', '--timeout', '1'])).code, 1);
  assert.equal(await idOf(w, 'buyer'), strangers, "the test needs the buyer on the stranger's simulator");
  fs.rmSync(path.join(w.project, 'broken'));
  settings(w, { poolSize: 5 });
  await ok(w, 'up', '--platform', 'ios', '--on', 'buyer,seller');
  assert.deepEqual(signedIn(w, strangers), [undefined]);
});

test("a lane's only phone starts with no data on a simulator another lane has used, in a new lane and in one that comes back", async t => {
  const w = world(t);
  w.write(PROJECT);
  const said = await ok(w, 'up');
  const mine = await idOf(w, 'ios');
  assert.doesNotMatch(said, /app data:/, 'a simulator just made was cleared');
  signInByHand(w, mine, 'mira');
  await ok(w, 'up');
  await parkIdle(w, await lane(w));
  assert.doesNotMatch(await ok(w, 'exec', '--', 'true'), LOST);
  assert.deepEqual([await idOf(w, 'ios'), signedIn(w, mine)[0]], [mine, 'mira'], 'nobody else had the phone');

  await parkIdle(w, await lane(w));
  const other = await elsewhere(w);
  assert.equal(other.udid, mine, 'the test needs the phone taken');
  assert.deepEqual(signedIn(w, mine), [undefined], "a new lane opens as another lane's person");
  signInByHand(w, mine, 'jon');
  await other.end();
  assert.match(await ok(w, 'exec', '--', 'true'), new RegExp(`ios ${LOST.source}.*; the signin hook has signed it in again`));
  assert.deepEqual([await idOf(w, 'ios'), ...signedIn(w, mine)], [mine, undefined], "a lane comes back as another lane's person");
  assert.doesNotMatch(await ok(w, 'exec', '--', 'true'), LOST, 'it was said twice');
});

test("a lane's only phone signed in under agentlane 0.8.0 keeps its sign-in at the first up after the update", async t => {
  const w = world(t);
  w.write(PROJECT);
  await ok(w, 'up');
  const mine = await idOf(w, 'ios');
  signInByHand(w, mine, 'mira');
  asBefore(w);
  assert.doesNotMatch(await ok(w, 'up'), LOST);
  assert.deepEqual([await idOf(w, 'ios'), signedIn(w, mine)[0]], [mine, 'mira']);
});

test('a phone signed in under agentlane 0.8.0 keeps its sign-in once the lane gets a second one', async t => {
  const w = world(t);
  w.write(PROJECT);
  await ok(w, 'up');
  const buyers = await idOf(w, 'ios');
  signInByHand(w, buyers, 'buyer');
  asBefore(w);
  await ok(w, 'up', '--platform', 'ios', '--on', 'seller');
  assert.doesNotMatch(await ok(w, 'up', '--platform', 'ios', '--on', 'ios'), LOST);
  await parkIdle(w, await lane(w));
  assert.doesNotMatch(await ok(w, 'exec', '--', 'true'), LOST);
  assert.deepEqual([await idOf(w, 'ios'), signedIn(w, buyers)[0]], [buyers, 'buyer']);
});

test("a phone that agentlane 0.8.0 woke on the other one's simulator says that somebody else may be signed in, once", async t => {
  const w = world(t);
  w.write(PROJECT);
  await ok(w, 'up');
  await ok(w, 'up', '--platform', 'ios', '--on', 'seller');
  const [buyers, sellers] = [await idOf(w, 'ios'), await idOf(w, 'seller')];
  const id = await lane(w);
  onRegistry(w, db => {
    db.prepare('UPDATE devices SET claim_id = NULL').run();
    db.prepare('UPDATE devices SET claim_id = ? WHERE device_id = ?').run(id, sellers);
  });
  assert.equal(await idOf(w, 'ios'), sellers);
  const said =
    /ios is on a device that another phone or lane has used .*somebody else may be signed in there: .*up --platform ios/;
  assert.match(await ok(w, 'exec', '--on', 'ios', '--', 'true'), said);
  assert.doesNotMatch(await ok(w, 'exec', '--on', 'ios', '--', 'true'), /signed in/);
  assert.notEqual(buyers, sellers);
});

for (const [first, spare] of [
  ['up', 'its own lane'],
  ['claim', 'its own lane'],
  ['claim', 'another lane'],
] as const) {
  test(`in a full pool the first phone, from ${first}, comes back in its type and takes the place of a spare simulator from ${spare}, not the seller's`, async t => {
    const w = world(t);
    w.write(PROJECT);
    if (first === 'up') await ok(w, 'up');
    else assert.equal((await registry(w, 'claim')).code, 0);
    await ok(w, 'up', '--platform', 'ios', '--on', 'seller');
    if (spare === 'another lane') await (await elsewhere(w, '--device-type', SMALL)).end();
    else {
      await ok(w, 'up', '--platform', 'ios', '--on', 'small', '--device-type', SMALL);
      assert.equal((await registry(w, 'release', ['--on', 'small'])).code, 0);
    }
    settings(w, { poolSize: 3 });
    const sellers = await idOf(w, 'seller');
    signInByHand(w, sellers, 'seller');
    await parkIdle(w, await lane(w));
    await elsewhere(w);
    await ok(w, 'exec', '--', 'true');
    assert.equal((await phones(w)).ios?.row.device?.deviceTypeName, 'iPhone 17');
    assert.deepEqual([await idOf(w, 'seller'), signedIn(w, sellers)[0]], [sellers, 'seller']);
  });
}

test('a phone given back leaves its data to nobody, and one simulator serves a name that comes and goes', async t => {
  const w = world(t);
  w.write(PROJECT);
  const all = () => (w.deps().devices.ios as FakeDevices).all().length;
  for (const name of ['small', 'small', 'small']) {
    await ok(w, 'up', '--platform', 'ios', '--on', name);
    assert.deepEqual(signedIn(w, await idOf(w, name)), [undefined]);
    signInByHand(w, await idOf(w, name), 'small');
    assert.equal(all(), 1, 'each round made a simulator');
    assert.equal((await registry(w, 'release', ['--on', name])).code, 0);
  }
  await ok(w, 'up');
  await ok(w, 'up', '--platform', 'ios', '--on', 'other');
  const buyers = await idOf(w, 'ios');
  signInByHand(w, buyers, 'buyer');
  for (const name of ['ios', 'other']) assert.equal((await registry(w, 'release', ['--on', name])).code, 0);
  await ok(w, 'up');
  assert.equal(await idOf(w, 'ios'), buyers, 'the test needs the same simulator');
  assert.deepEqual(signedIn(w, buyers), [undefined]);
});
