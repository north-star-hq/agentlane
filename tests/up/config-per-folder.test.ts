import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { BIN, printAs } from '../../src/name.ts';
import { printCommandsFor } from '../../src/printed.ts';
import { laneDir, readRowRecord } from '../../src/up/lane-files.ts';
import { call, laneIds, screen, screenStates, twoApps } from '../support/two-phones.ts';
import { parkIdle, registry, world, type World } from '../support/up-world.ts';

afterEach(() => {
  printAs(BIN);
});

type App = 'rider' | 'driver';

/** The two apps of a monorepo, each with a config in its folder: `rider` has a check that fails while its `down` is there. */
function monorepo(w: World): (app: App) => string {
  const at = twoApps(w, name => ({
    app: { bundleId: `com.example.${name}` },
    hooks: {
      build: `case $AGENTLANE_PLATFORM in android) out=build/app.apk; mkdir -p build;; *) out=build/Fake.app/bundle-id; mkdir -p build/Fake.app;; esac; printf com.example.${name} > "$out"`,
    },
    ...(name === 'rider'
      ? { preconditions: [{ name: 'the tunnel is up', run: 'test ! -e down', fix: 'start the tunnel' }] }
      : {}),
  }));
  fs.rmSync(path.join(w.project, 'agentlane.json'));
  return at;
}

/** Runs a command as an agent in `cwd` does, so that what it prints is meant for that folder. */
async function from(w: World, cwd: string, command: string, ...args: string[]): Promise<{ code: number; said: string }> {
  const { env } = w.deps();
  printCommandsFor({ cwd, script: '', args: [command, ...args], env: { PATH: env.PATH } });
  return command === 'status' || command === 'release' ? registry(w, command, args) : call(w, command, args, { cwd });
}

/** Each `up` that `said` prints, as the folder it runs in for an agent in `cwd`, and its options. */
function upsIn(said: string, cwd: string): { folder: string; options: string[] }[] {
  return [...said.matchAll(/(?:cd (\S+) && )?(?:npx -y |\.bin\/)agentlane up(?!:)((?: --\w+ \w+)*)/g)].map(
    ([, folder = cwd, options = '']) => ({
      folder,
      options: options.split(' ').filter(word => word !== ''),
    }),
  );
}

const PHONE = { rider: 'ios', driver: 'android' } as const;

/** The app that `up` last opened on each phone of the lane. */
const shows = (w: World, lane: string) =>
  Object.values(PHONE).map(name => readRowRecord(laneDir(w.state, screen(w, lane, name).row.id))?.bundleId);

for (const [first, second] of [
  ['rider', 'driver'],
  ['driver', 'rider'],
] as const) {
  test(`each up printed for the phone of another folder's app brings that phone up with its own app, when ${first} came up first`, async t => {
    const w = world(t);
    const at = monorepo(w);
    for (const app of [first, second]) {
      const { code, said } = await from(w, at(app), 'up', '--platform', PHONE[app]);
      assert.equal(code, 0, said);
    }
    const [lane = ''] = laneIds(w);
    const own = ['com.example.rider', 'com.example.driver'];
    fs.writeFileSync(path.join(at('rider'), 'down'), '');
    await parkIdle(w, lane);
    const here = at('driver');
    const woken = await from(w, here, 'exec', '--on', 'android', '--', 'true');
    assert.equal(woken.code, 0, woken.said);
    fs.rmSync(path.join(at('rider'), 'down'));

    const named = await from(w, here, 'up', '--on', 'ios');
    assert.equal(named.code, 2, named.said);
    assert.match(named.said, /ios was opened with \S+rider\/agentlane\.json, .*; nothing was changed\n/);
    const printed = [
      ...upsIn(woken.said, here),
      ...upsIn(named.said, here),
      ...upsIn((await from(w, here, 'exec', '--on', 'ios', '--', 'true')).said, here),
    ];
    for (const folder of [here, w.project]) {
      for (const command of ['status', 'doctor']) {
        const ups = upsIn((await from(w, folder, command)).said, folder);
        assert.ok(ups.length > 0, `${command} names no up for the phone that is not up`);
        printed.push(...ups);
      }
    }
    const once = new Map(printed.map(up => [JSON.stringify(up), up]));
    for (const { folder, options } of once.values()) {
      const { code, said } = await from(w, folder, 'up', ...options);
      assert.equal(code, 0, said);
      assert.deepEqual(shows(w, lane), own, `cd ${folder} && agentlane up ${options.join(' ')}`);
    }
    assert.deepEqual(screenStates(w, lane).sort(), ['android running', 'ios running']);

    assert.equal((await from(w, here, 'up', '--on', 'ios')).code, 2);
    assert.deepEqual(shows(w, lane), own);
    const taken = await from(w, here, 'up', '--platform', 'ios');
    assert.equal(taken.code, 0, taken.said);
    assert.deepEqual(shows(w, lane), ['com.example.driver', 'com.example.driver']);
  });
}

for (const wrong of ['has a failing check and a server that does not start', 'is not in this branch'] as const) {
  test(`a lane wakes with the phone it has while the folder of an app that gave its phone back ${wrong}`, async t => {
    const w = world(t);
    const at = monorepo(w);
    await from(w, at('rider'), 'up', '--platform', 'ios');
    await from(w, at('driver'), 'up', '--platform', 'android');
    const [lane = ''] = laneIds(w);
    assert.equal((await from(w, at('driver'), 'release', '--on', 'ios')).code, 0);
    const config = path.join(at('rider'), 'agentlane.json');
    const kept = fs.readFileSync(config);
    fs.writeFileSync(config, '{');
    const doctor = await from(w, at('driver'), 'doctor');
    assert.equal(doctor.code, 0, doctor.said);
    assert.match(doctor.said, /^ok .*com\.example\.driver is installed/m);

    await parkIdle(w, lane);
    if (wrong === 'is not in this branch') fs.rmSync(at('rider'), { recursive: true });
    else {
      fs.writeFileSync(config, kept);
      fs.writeFileSync(path.join(at('rider'), 'down'), '');
      fs.rmSync(path.join(at('rider'), 'metro.mjs'));
    }
    const parked = upsIn((await from(w, at('driver'), 'doctor')).said, at('driver'));
    assert.deepEqual(parked, [{ folder: at('driver'), options: ['--platform', 'android'] }]);
    const woken = await from(w, at('driver'), 'exec', '--', 'true');
    assert.equal(woken.code, 0, woken.said);
    assert.match(woken.said, /rider did not start, and this lane goes on without it|came back without its service rider, /);
    assert.deepEqual(screenStates(w, lane), ['android running']);
    const again = await from(w, at('driver'), 'exec', '--on', 'android', '--', 'true');
    assert.equal(again.code, 0, again.said);
    assert.doesNotMatch(again.said, /bringing|rider/);
  });
}
