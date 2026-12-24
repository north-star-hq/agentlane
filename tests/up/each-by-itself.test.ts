import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { runDriverCommand } from '../../src/driver-cli.ts';
import { upWaker } from '../../src/up/waker.ts';
import { untilGate } from '../support/fakes.ts';
import { call, claimedElsewhere, laneIds, lines, phones, PHONES, screen, screenStates, servers } from '../support/two-phones.ts';
import { CONFIG, parkIdle, registry, until, world, type World } from '../support/up-world.ts';

const LIMIT = { timeout: 180_000 };

/** Shell that waits, in the build of the platform that a file such as slow-ios names, until the test makes go.log. */
const SLOW = `if [ -e "slow-$AGENTLANE_PLATFORM" ]; then touch building.log; ${untilGate('go.log')}; fi`;
const BUILD = `${SLOW}; test ! -e "no-$AGENTLANE_PLATFORM-build" || echo "$AGENTLANE_PLATFORM does not compile"; ${PHONES.hooks.build}`;

/** An app for iPhone and Android alone, whose builds the test can hold up or fail. */
const APP = { ...PHONES, web: undefined, services: CONFIG.services, hooks: { ...PHONES.hooks, build: BUILD } };

const has = (w: World, file: string) => fs.existsSync(path.join(w.project, file));
const put = (w: World, file: string) => {
  fs.writeFileSync(path.join(w.project, file), '');
};

/** Has the next `up` of each phone build its app again. */
const changeApp = (w: World) => {
  fs.appendFileSync(path.join(w.project, 'app.json'), '\n');
};

/** What the hooks have done, each as its step and the name of its phone. */
const hooks = (w: World) => lines(w, 'hooks.log').map(line => line.split(' ').slice(0, 2).join(' '));

/** Has another session hold the only emulator the Mac has room for. */
async function noEmulators(t: TestContext, w: World): Promise<void> {
  const settings = path.join(w.state, 'config.json');
  const known = JSON.parse(fs.readFileSync(settings, 'utf8')) as object;
  fs.writeFileSync(settings, JSON.stringify({ ...known, emulatorPoolSize: 1 }));
  await claimedElsewhere(t, w, 'android');
}

/** A lane with what each of `ups` brings up. */
async function laneWith(w: World, config: unknown, ups: readonly string[][]): Promise<string> {
  phones(w, config);
  for (const args of ups) {
    const ran = await call(w, 'up', args);
    assert.equal(ran.code, 0, ran.said);
  }
  const [lane = ''] = laneIds(w);
  return lane;
}

const BOTH = [
  ['--platform', 'ios'],
  ['--platform', 'android'],
];

/** Runs a command that looks at a phone or drives it, as the world's caller. */
async function drive(w: World, [command = '', ...args]: readonly string[]): Promise<{ code: number; said: string }> {
  const said: string[] = [];
  const say = (text: string) => said.push(text);
  const deps = w.deps({ log: line => said.push(`${line}\n`) });
  const { env, cwd, processes, devices, sim, adb } = deps;
  const code = await runDriverCommand(command, args, {
    env,
    cwd,
    processes,
    devices,
    ...(sim ? { sim } : {}),
    ...(adb ? { adb } : {}),
    browser: w.browser,
    stdout: say,
    stderr: say,
    stdin: new PassThrough(),
    output: new PassThrough(),
    wake: upWaker(deps),
  });
  return { code, said: said.join('') };
}

for (const [slow, other, command, ...args] of [
  ['ios', 'android', 'exec', '--on', 'ios', '--', 'true'],
  ['android', 'ios', 'up', '--platform', 'android'],
] as const) {
  test(
    `while ${command} for ${slow} builds in a lane that was parked, a call for ${other} goes on and one for ${slow} waits`,
    LIMIT,
    async t => {
      const w = world(t);
      const lane = await laneWith(w, APP, BOTH);
      await parkIdle(w, lane);
      changeApp(w);
      put(w, `slow-${slow}`);
      const first = call(w, command, [...args]);
      await until(() => has(w, 'building.log'), 60_000);
      const waits = call(w, 'exec', ['--on', slow, '--', 'test', '-e', 'go.log']);
      const goesOn = call(w, 'exec', ['--on', other, '--', 'true']);
      const ended = await Promise.race([goesOn, new Promise<null>(resolve => setTimeout(resolve, 60_000, null))]);
      const looked = ended && (await drive(w, ['device', 'appearance', 'dark', '--on', other]));
      put(w, 'go.log');
      const [brought, waited] = await Promise.all([first, waits]);
      assert.ok(ended, `the call for ${other} waited for ${slow}`);
      assert.deepEqual([ended.code, looked?.code, brought.code], [0, 0, 0], `${ended.said}${looked?.said ?? ''}${brought.said}`);
      assert.equal(waited.code, 0, `the command on ${slow} ran before its up had ended: ${waited.said}`);
      assert.deepEqual(screenStates(w, lane), ['ios running', 'android running']);
    },
  );
}

for (const [command, ...args] of [
  ['up', '--platform', 'android'],
  ['exec', '--on', 'android', '--', 'true'],
] as const) {
  test(
    `a build that fails under ${command} for one phone of a parked lane leaves the rest up, and only a command for that phone builds it again`,
    LIMIT,
    async t => {
      const w = world(t);
      const lane = await laneWith(w, APP, BOTH);
      await parkIdle(w, lane);
      changeApp(w);
      put(w, 'no-android-build');
      const failed = await call(w, command, [...args]);
      assert.equal(failed.code, 1, failed.said);
      const done = [hooks(w), servers(w)];
      for (const next of [
        ['--on', 'ios', '--', 'true'],
        ['--on', 'ios', '--', 'true'],
      ]) {
        const ran = await call(w, 'exec', next);
        assert.equal(ran.code, 0, ran.said);
        assert.deepEqual([hooks(w), servers(w)], done, `the next call did more:\n${ran.said}`);
      }
      fs.rmSync(path.join(w.project, 'no-android-build'));
      const again = await call(w, 'exec', ['--on', 'android', '--', 'true']);
      assert.equal(again.code, 0, again.said);
      assert.equal(hooks(w).at(-1), 'signin android');
    },
  );
}

test('two phones that both fail as they come back each say why, with the log of its own', LIMIT, async t => {
  const w = world(t);
  const lane = await laneWith(w, APP, BOTH);
  for (const [command, ...args] of [
    ['up', '--platform', 'ios,android'],
    ['exec', '--on', 'ios,android', '--', 'true'],
  ] as const) {
    await parkIdle(w, lane);
    changeApp(w);
    for (const name of ['ios', 'android']) put(w, `no-${name}-build`);
    const { code, said } = await call(w, command, [...args]);
    assert.equal(code, 1, said);
    const logs = new Set<string>();
    for (const [name, other] of [
      ['ios', 'android'],
      ['android', 'ios'],
    ] as const) {
      const its =
        command === 'up'
          ? (said
              .split(`\n${name}:\n`)
              .at(-1)
              ?.split(/\n(?:ios|android):\n/)[0] ?? '')
          : said
              .split('\n')
              .filter(line => line.startsWith(`${name}: `))
              .join('\n');
      assert.match(its, new RegExp(`^.*\\| ${name} does not compile$`, 'm'), `${command}: ${said}`);
      assert.doesNotMatch(its, new RegExp(`\\| ${other} does not compile`), `${command}: ${said}`);
      logs.add(/full log: (\S+)/.exec(its)?.[1] ?? '');
    }
    assert.equal(logs.size, 2, said);
    for (const name of ['ios', 'android']) fs.rmSync(path.join(w.project, `no-${name}-build`));
    const back = await call(w, 'up', ['--platform', 'ios,android']);
    assert.equal(back.code, 0, back.said);
  }
});

test(
  'a call that looks at a phone or drives it takes one whose last up failed as it is and says so, and a command brings it up first',
  LIMIT,
  async t => {
    const w = world(t);
    const lane = await laneWith(w, APP, BOTH);
    put(w, 'no-android-signin');
    assert.equal((await call(w, 'up', ['--platform', 'android', '--signin'])).code, 1);
    const byHand = async (when: string) => {
      const done = hooks(w);
      const { code, said } = await drive(w, ['device', 'appearance', 'dark', '--on', 'android']);
      assert.equal(code, 0, `${when}: ${said}`);
      assert.match(
        said,
        /^agentlane: the last up of android failed[^\n]*may be an older build or signed out[^\n]* up --platform android brings it up\n/,
      );
      assert.deepEqual(hooks(w), done, when);
    };
    await byHand('its up failed');
    const refused = await call(w, 'exec', ['--on', 'android', '--', 'touch', 'ran.log']);
    assert.deepEqual([refused.code, has(w, 'ran.log')], [1, false], refused.said);
    await parkIdle(w, lane);
    changeApp(w);
    put(w, 'no-android-build');
    assert.equal((await call(w, 'exec', ['--on', 'android', '--', 'true'])).code, 1);
    await byHand('it failed as the lane came back');
  },
);

test("a lane's phone that another iPhone stands beside comes back as itself when a call names the other", LIMIT, async t => {
  const w = world(t);
  const lane = await laneWith(w, APP, [
    ['--platform', 'ios'],
    ['--platform', 'ios', '--on', 'seller'],
  ]);
  const its = screen(w, lane, 'seller').row.device?.id;
  await parkIdle(w, lane);
  const woken = await call(w, 'exec', ['--on', 'seller', '--', 'true']);
  assert.equal(woken.code, 0, woken.said);
  assert.deepEqual(screenStates(w, lane), ['ios running', 'seller running']);
  assert.equal(screen(w, lane, 'seller').row.device?.id, its);
});

test(
  'a second phone that a call names is refused at once when a parked lane finds no room for it, and the lane stays parked',
  LIMIT,
  async t => {
    const w = world(t);
    const lane = await laneWith(w, APP, BOTH);
    await parkIdle(w, lane);
    await noEmulators(t, w);
    for (const [command, ...args] of [
      ['up', '--platform', 'android', '--timeout', '600'],
      ['exec', '--on', 'android', '--', 'true'],
    ] as const) {
      const ran = await call(w, command, [...args]);
      assert.notEqual(ran.code, 0, ran.said);
      assert.match(ran.said, /no room for another emulator/);
      assert.doesNotMatch(ran.said, /waiting/);
      assert.deepEqual([screenStates(w, lane), servers(w)], [['ios put away', 'android put away'], []], command);
    }
  },
);

test(
  "what runs in a lane whose only phone is an emulator it doesn't have now never gets another lane's by a default",
  LIMIT,
  async t => {
    const w = world(t);
    const says = 'echo "[$ANDROID_SERIAL]" >> serial.log';
    const signin = `${says}; ${PHONES.hooks.signin}`;
    const lane = await laneWith(w, { ...PHONES, hooks: { ...PHONES.hooks, signin } }, [
      ['--platform', 'android'],
      ['--platform', 'web'],
    ]);
    const serial = screen(w, lane, 'android').row.device?.serial ?? '';
    const command = ['sh', '-c', `${says}; adb install app.apk 2> adb.log`];
    const told = async (state: string) => {
      fs.rmSync(path.join(w.project, 'serial.log'), { force: true });
      const hook = await call(w, 'up', ['--platform', 'web', '--signin']);
      assert.equal(hook.code, 0, `${state}: ${hook.said}`);
      const ran = await call(w, 'exec', ['--', ...command]);
      assert.notEqual(ran.code, 0, `${state}: ${ran.said}`);
      assert.match(w.read('adb.log'), /agentlane: adb got no phone here: lane \w+ has android/, state);
      for (const line of lines(w, 'serial.log'))
        assert.match(line, /^\[none - name the Android phone with .* --on android\]$/, state);
    };
    fs.rmSync(path.join(w.project, 'serial.log'));
    assert.equal((await registry(w, 'park', ['--on', 'android'])).code, 0);
    await told('put away');
    assert.equal((await call(w, 'exec', ['--on', 'android', '--', 'sh', '-c', says])).code, 0);
    assert.equal(lines(w, 'serial.log').at(-1), `[${serial}]`);
    await parkIdle(w, lane);
    await noEmulators(t, w);
    await told('left out for room');
  },
);
