import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { runDriverCommand } from '../../src/driver-cli.ts';
import { laneDir, readRowRecord } from '../../src/up/lane-files.ts';
import { call, claimedElsewhere, laneIds, phones, screen, screenStates } from '../support/two-phones.ts';
import { parkIdle, registry, world, type World } from '../support/up-world.ts';

function setMachine(w: World, settings: object): void {
  const file = path.join(w.state, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ ...(JSON.parse(fs.readFileSync(file, 'utf8')) as object), ...settings }));
}

/** A clock whose longer sleeps pass at once, and how long the calls on it slept. */
function hurried() {
  let ahead = 0;
  const clock = {
    now: () => Date.now() + ahead,
    sleep: async (ms: number) => {
      if (ms >= 500) ahead += ms;
      await new Promise(resolve => setTimeout(resolve, ms >= 500 ? 1 : ms));
    },
  };
  return { clock, slept: () => ahead };
}

/** Runs a command that acts on a phone, as the world's caller. */
async function drive(w: World, args: string[]): Promise<{ code: number; said: string }> {
  const { env, cwd, processes, sim, adb } = w.deps();
  const said: string[] = [];
  const say = (text: string) => said.push(text);
  const [command = '', ...rest] = args;
  const code = await runDriverCommand(command, rest, {
    env,
    cwd,
    processes,
    ...(sim ? { sim } : {}),
    ...(adb ? { adb } : {}),
    browser: w.browser,
    stdout: say,
    stderr: say,
    stdin: new PassThrough(),
    output: new PassThrough(),
    relaunch: () => Promise.reject(new Error('nothing to launch')),
    signIn: () => Promise.resolve(null),
  });
  return { code, said: said.join('') };
}

for (const [command, ...args] of [
  ['exec', '--', 'true'],
  ['up', '--platform', 'web'],
] as const) {
  test(`with room for one phone, ${[command, ...args].join(' ')} wakes a lane whose website came first with its first phone`, async t => {
    const w = world(t);
    phones(w);
    for (const platform of ['web', 'ios', 'android']) {
      const ran = await call(w, 'up', ['--platform', platform]);
      assert.equal(ran.code, 0, ran.said);
    }
    const [lane = ''] = laneIds(w);
    await parkIdle(w, lane);
    setMachine(w, { memoryBudgetGB: 5 });
    const woken = await call(w, command, args, { clock: hurried().clock });
    assert.equal(woken.code, 0, woken.said);
    assert.deepEqual(screenStates(w, lane), ['ios running', 'web running', 'android put away']);
  });
}

/** The id of a lane with an iPhone, given by `gives`, and an Android phone, on a Mac with room for one simulator. */
async function withIphone(w: World, gives: () => Promise<unknown>): Promise<string> {
  setMachine(w, { poolSize: 1 });
  await gives();
  const android = await call(w, 'up', ['--platform', 'android']);
  assert.equal(android.code, 0, android.said);
  const [lane = ''] = laneIds(w);
  assert.deepEqual(screenStates(w, lane), ['ios running', 'android running']);
  return lane;
}

test('a phone the lane came back without still counts: a call that names none is refused, until it is up again or given back', async t => {
  const w = world(t);
  phones(w);
  const lane = await withIphone(w, () => call(w, 'up', ['--platform', 'ios']));
  await parkIdle(w, lane);
  await claimedElsewhere(t, w);
  assert.notEqual((await call(w, 'up', ['--platform', 'ios', '--timeout', '0'])).code, 0);
  const parked = await call(w, 'doctor');
  assert.equal(parked.code, 1, parked.said);
  const woken = await call(w, 'exec', ['--on', 'android', '--', 'true']);
  assert.equal(woken.code, 0, woken.said);
  const refused = async (args: string[], says: RegExp) => {
    const from = [...w.emulators.values()].flatMap(e => e.calls).length;
    const { code, said } = await drive(w, args);
    assert.equal(code, 2, said);
    assert.match(said, says);
    assert.equal([...w.emulators.values()].flatMap(e => e.calls).length, from, 'it reached the Android phone');
  };
  await refused(['device', 'appearance', 'dark'], /has ios \(not up\) and android; nothing was read or changed/);
  await refused(
    ['device', 'appearance', 'dark', '--on', 'ios'],
    /came back without ios; [^]*up --platform ios[^]*release --on ios/,
  );
  const none = await call(w, 'up', ['--platform', 'ios', '--timeout', '0']);
  assert.notEqual(none.code, 0);
  await refused(['device', 'appearance', 'dark'], /has ios \(not up\) and android/);

  setMachine(w, { poolSize: 2 });
  const again = await call(w, 'up', ['--platform', 'ios']);
  assert.equal(again.code, 0, again.said);
  assert.deepEqual(screenStates(w, lane), ['ios running', 'android running']);
});

for (const platform of ['ios', 'android'] as const) {
  test(`the up printed for the ${platform} phone a lane came back without brings that one up, and never the other of its platform`, async t => {
    const w = world(t);
    phones(w);
    const ok = async (command: string, ...args: string[]) => {
      const { code, said } = await call(w, command, args);
      assert.equal(code, 0, said);
    };
    await ok('up', '--platform', platform);
    await ok('up', '--platform', platform, '--on', 'second');
    const [lane = ''] = laneIds(w);
    const lastUpOfSecond = () => readRowRecord(laneDir(w.state, screen(w, lane, 'second').row.id))?.updatedAt;
    await parkIdle(w, lane);
    setMachine(w, platform === 'ios' ? { poolSize: 2 } : { memoryBudgetGB: 5 });
    if (platform === 'ios') await claimedElsewhere(t, w);
    await ok('exec', '--on', 'second', '--', 'true');
    const refused = await call(w, 'exec', ['--on', platform, '--', 'true']);
    assert.equal(refused.code, 2, refused.said);
    const printed = / up ((?:--\w+ \w+ ?)+)/.exec(refused.said)?.[1]?.trim().split(' ') ?? [];
    const before = lastUpOfSecond();
    for (const args of [printed, ['--on', platform]]) {
      const { code, said } = await call(w, 'up', [...args, '--timeout', '0']);
      assert.equal(code, 3, said);
      assert.match(said, /no room for another/);
    }
    setMachine(w, { poolSize: 3, memoryBudgetGB: 20 });
    await ok('up', ...printed);
    assert.deepEqual(screenStates(w, lane), [`${platform} running`, 'second running']);
    assert.equal(lastUpOfSecond(), before, 'the up went to the other phone');

    assert.equal((await registry(w, 'release', ['--on', platform])).code, 0);
    await ok('up', '--platform', platform);
    assert.deepEqual(screenStates(w, lane), ['second running']);
    assert.notEqual(lastUpOfSecond(), before);
  });
}

test('of two phones that one up names, the one with no room is refused and the other is brought up', async t => {
  const w = world(t);
  phones(w);
  const lane = await withIphone(w, () => call(w, 'up', ['--platform', 'ios']));
  await parkIdle(w, lane);
  await claimedElsewhere(t, w);
  const both = await call(w, 'up', ['--platform', 'ios,android'], { clock: hurried().clock });
  assert.match(both.said, /android is ready, and ios is NOT ready/);
  assert.deepEqual([both.code, screenStates(w, lane)], [3, ['ios lost', 'android running']]);
});

test("a phone that was only claimed holds up no call for another, still counts as the lane's, and doctor looks at it", async t => {
  const w = world(t);
  phones(w);
  const lane = await withIphone(w, () => registry(w, 'claim', ['--platform', 'ios', '--boot']));
  const looked = await call(w, 'doctor');
  assert.equal(looked.code, 0, looked.said);
  assert.match(looked.said, /^warn {2}ios: device: .*it was only claimed/m);
  await parkIdle(w, lane);
  await claimedElsewhere(t, w);
  const { clock, slept } = hurried();
  const android = await call(w, 'up', ['--platform', 'android'], { clock });
  assert.equal(android.code, 0, android.said);
  assert.match(android.said, /came back without ios: .*\nto fix: .* claim --platform ios --boot /);
  assert.ok(slept() < 60_000, `it waited ${String(slept() / 1000)} s`);
  const unnamed = await drive(w, ['device', 'appearance', 'dark']);
  assert.equal(unnamed.code, 2, unnamed.said);
  const given = await registry(w, 'release', ['--on', 'ios']);
  assert.equal(given.code, 0, given.said);
  const alone = await drive(w, ['device', 'appearance', 'dark']);
  assert.equal(alone.code, 0, alone.said);
});

test('after a build that failed in a lane with one phone and a website, doctor judges what is there, and once it was parked unit tests still run', async t => {
  const w = world(t);
  phones(w);
  for (const platform of ['ios', 'web']) assert.equal((await call(w, 'up', ['--platform', platform])).code, 0);
  const [lane = ''] = laneIds(w);
  fs.writeFileSync(path.join(w.project, 'no-ios-build'), '');
  fs.appendFileSync(path.join(w.project, 'app.json'), '\n');
  assert.equal((await call(w, 'up', ['--platform', 'ios'])).code, 1);
  const awake = await call(w, 'doctor');
  assert.equal(awake.code, 0, awake.said);
  await parkIdle(w, lane);
  assert.equal((await call(w, 'up', ['--platform', 'ios'])).code, 1);
  const tests = await call(w, 'exec', ['--', 'true']);
  assert.equal(tests.code, 0, tests.said);
  assert.equal((await call(w, 'doctor')).code, 1);
});

test('with several phones doctor never says ready of one whose last up failed, awake or parked, and says so of that one alone', async t => {
  const w = world(t);
  phones(w);
  for (const platform of ['ios', 'android']) assert.equal((await call(w, 'up', ['--platform', platform])).code, 0);
  const [lane = ''] = laneIds(w);
  fs.writeFileSync(path.join(w.project, 'no-android-build'), '');
  fs.appendFileSync(path.join(w.project, 'app.json'), '\n');
  assert.equal((await call(w, 'up', ['--platform', 'android'])).code, 1);
  const awake = await call(w, 'doctor');
  assert.equal(awake.code, 1, awake.said);
  assert.match(awake.said, /^FAIL {2}android: up: its last up failed/m);
  assert.doesNotMatch(awake.said, /^FAIL {2}(?!android: )/m);
  assert.equal((await call(w, 'doctor', ['--on', 'ios'])).code, 0);
  await parkIdle(w, lane);
  assert.equal((await call(w, 'doctor')).code, 1);
});
