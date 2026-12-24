import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { runDriverCommand, type DriverCliDeps } from '../../src/driver-cli.ts';
import { CLI } from '../../src/name.ts';
import { systemProcesses } from '../../src/processes.ts';
import { asMobile, loadLaneConfig } from '../../src/project/config.ts';
import { readRegistryStatus, readScreens, Registry } from '../../src/registry/registry.ts';
import { findScreen, type LaneScreen } from '../../src/registry/screens.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import { laneDir, readOnRecord, readUpRecord, writeUpRecord } from '../../src/up/lane-files.ts';
import type { Lane } from '../../src/registry/types.ts';
import { Unmet } from '../../src/up/preflight.ts';
import { relaunchApp, signInApp, up } from '../../src/up/up.ts';
import { settleWake, takeLane } from '../../src/up/wake.ts';
import { upWaker } from '../../src/up/waker.ts';
import type { FakeDevices } from '../support/fakes.ts';
import { BUNDLE, CONFIG, failures, OPTIONS, parkIdle, registry, until, world, type World } from '../support/up-world.ts';

const SITE_SERVER = `import { createServer } from 'node:http';
createServer((req, res) => res.end('page ' + req.url)).listen(Number(process.env.AGENTLANE_SITE_PORT), '127.0.0.1');
`;

const SITE = {
  type: 'web',
  start: 'exec node site.mjs',
  ready: { kind: 'http', path: '/' },
  timeoutSeconds: 10,
  platforms: ['web'],
};

const LOGIN = JSON.stringify({
  cookies: [
    { name: 'sid', value: 'x', domain: 'localhost', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' },
  ],
  origins: [],
});

/** What a hook writes to say whose it is: its step, its phone by name, platform, id and serial, and the lane's data. */
const seen = (step: string) =>
  `echo "${step} $AGENTLANE_ON $AGENTLANE_PLATFORM $AGENTLANE_DEVICE \${ANDROID_SERIAL:-none} \${DATABASE_URL:-unset}" >> hooks.log`;

const PHONES = {
  ...CONFIG,
  app: { ...CONFIG.app, android: { output: 'build/app.apk' } },
  web: { path: '/shop' },
  services: { ...CONFIG.services, site: SITE },
  resources: {
    db: {
      create: 'echo "create $AGENTLANE_LANE" >> data.log && echo "DATABASE_URL=file:$AGENTLANE_LANE.db" >> "$AGENTLANE_EXPORTS"',
      exports: ['DATABASE_URL'],
      teardown: 'echo "teardown $AGENTLANE_LANE" >> data.log',
    },
  },
  hooks: {
    setup: `mkdir -p node_modules && ${seen('setup')}`,
    build: `${seen('build')}; test ! -e "no-$AGENTLANE_PLATFORM-build" && if [ "$AGENTLANE_PLATFORM" = android ]; then mkdir -p build && printf ${BUNDLE} > build/app.apk; else mkdir -p build/Fake.app && printf ${BUNDLE} > build/Fake.app/bundle-id; fi`,
    signin: `${seen('signin')}; echo '${LOGIN}' > "\${AGENTLANE_STORAGE_STATE:-/dev/null}"; test ! -e "no-$AGENTLANE_PLATFORM-signin"`,
  },
};

function phones(w: World, config: unknown = PHONES): void {
  fs.writeFileSync(path.join(w.project, 'site.mjs'), SITE_SERVER);
  fs.appendFileSync(path.join(w.project, '.gitignore'), 'no-*\n');
  w.write(config);
}

const lines = (w: World, file: string) => w.read(file).trim().split('\n');
const servers = (w: World) =>
  w
    .processes()
    .map(p => `${p.service} ${String(p.pid)}`)
    .sort();
const laneIds = (w: World) => readRegistryStatus({ dir: w.state, processes: systemProcesses }).lanes.map(l => l.id);

function screen(w: World, lane: string, name: string): LaneScreen {
  const found = findScreen(readScreens(w.state, lane), name);
  assert.equal(found.kind, 'found', `the lane has no ${name}`);
  return (found as { screen: LaneScreen }).screen;
}

async function call(w: World, command: string, args: string[] = []): Promise<{ code: number; said: string }> {
  const out: string[] = [];
  const deps = { ...w.deps(), log: (line: string) => out.push(`${line}\n`) };
  const code = await runUpCommand(command, args, deps, text => out.push(text));
  return { code, said: out.join('') };
}

for (const [first, second] of [
  ['ios', 'android'],
  ['android', 'ios'],
] as const) {
  test(`up --platform ${second} adds a phone to a lane with an open website and a running ${first} phone, on the same servers and data`, async t => {
    const w = world(t);
    phones(w);
    await up(w.deps(), { ...OPTIONS, platform: 'web' });
    const before = await up(w.deps(), { ...OPTIONS, platform: first });
    assert.equal(before.doctor.ok, true, failures(before));
    const lane = before.lane.id;
    const running = servers(w);
    const own = structuredClone(readUpRecord(laneDir(w.state, lane)));

    const joined = await up(w.deps(), { ...OPTIONS, platform: second });
    assert.equal(joined.doctor.ok, true, `${failures(joined)}\n${w.lines.join('\n')}`);
    assert.equal(joined.lane.id, lane);
    assert.equal(joined.on, second);
    assert.deepEqual(servers(w), running, 'the servers were not left alone');
    assert.deepEqual(lines(w, 'data.log'), [`create ${lane}`], 'the data was made again');
    assert.deepEqual([joined.lane.device?.platform, joined.env.AGENTLANE_PLATFORM], [second, second]);
    assert.equal(joined.env.DATABASE_URL, `file:${lane}.db`);

    const ids = (name: string) => {
      const { row } = screen(w, lane, name);
      const without = name === first ? 'none' : `none - name the Android phone with ${CLI} exec --on ${first}`;
      const serial = row.device?.serial ?? without;
      return `${name} ${name} ${name === 'android' ? serial : (row.device?.id ?? '')} ${serial}`;
    };
    assert.equal(screen(w, lane, first).row.device?.id, before.lane.device?.id, 'the first phone was replaced');
    const phoneHooks = lines(w, 'hooks.log').filter(l => !l.startsWith('setup'));
    assert.deepEqual(phoneHooks, [
      `signin web web  none file:${lane}.db`,
      ...[first, second].flatMap(p => [`build ${ids(p)} file:${lane}.db`, `signin ${ids(p)} file:${lane}.db`]),
    ]);

    const mobile = asMobile(loadLaneConfig(path.join(w.project, 'agentlane.json'), second));
    assert.ok(mobile);
    const { row } = screen(w, lane, second);
    assert.match(
      await relaunchApp(w.deps(), row, mobile),
      new RegExp(`localhost(%3A|:)${String(joined.env.AGENTLANE_METRO_PORT)}`),
    );
    await signInApp(w.deps(), row, mobile);
    assert.deepEqual(lines(w, 'hooks.log').slice(-1), [`signin ${ids(second)} file:${lane}.db`]);

    const { device } = joined.lane;
    const ran = await call(w, 'exec', [
      '--platform',
      second,
      '--',
      'sh',
      '-c',
      'echo "$AGENTLANE_PLATFORM $AGENTLANE_DEVICE" > on.log',
    ]);
    assert.equal(ran.code, 0, ran.said);
    assert.equal(w.read('on.log').trim(), `${second} ${device?.serial ?? device?.id ?? ''}`);
    assert.doesNotMatch(ran.said, /agentlane up/, 'exec brought up a phone that was up');

    const kept = readUpRecord(laneDir(w.state, lane));
    assert.deepEqual([kept?.app, kept?.appStamp], [own?.app, own?.appStamp], "the first phone's build record changed");
    assert.notEqual(own?.appStamp, undefined);
    const beside = readOnRecord(laneDir(w.state, screen(w, lane, second).row.id));
    assert.equal(beside?.appStamp?.device, joined.lane.device?.id);

    const all = await call(w, 'doctor');
    assert.equal(all.code, 0, all.said);
    for (const name of [first, second, 'web']) assert.match(all.said, new RegExp(`ok +${name}: `));
  });
}

test('a phone that fails to join leaves the lane and its first phone as they were, and says how to go on', async t => {
  const w = world(t);
  phones(w);
  const first = await up(w.deps(), OPTIONS);
  const lane = first.lane.id;
  const running = servers(w);
  const phone = first.lane.device?.id;
  const same = async (after: string) => {
    assert.deepEqual(servers(w), running, `${after}: the servers were touched`);
    assert.deepEqual(lines(w, 'data.log'), [`create ${lane}`], `${after}: the data was touched`);
    assert.equal(screen(w, lane, 'ios').row.device?.id, phone, `${after}: the first phone was touched`);
    const one = await call(w, 'doctor', ['--on', 'ios']);
    assert.equal(one.code, 0, `${after}: ${one.said}`);
    const ran = await call(w, 'exec', ['--platform', 'ios', '--', 'true']);
    assert.deepEqual([ran.code, ran.said], [0, ''], `${after}: exec no longer counts the first phone as up`);
  };
  const settings = path.join(w.state, 'config.json');
  const roomy = fs.readFileSync(settings, 'utf8');

  fs.writeFileSync(settings, JSON.stringify({ ...(JSON.parse(roomy) as object), memoryBudgetGB: 5 }));
  const full = await call(w, 'up', ['--platform', 'android']);
  assert.equal(full.code, 3, full.said);
  assert.match(full.said, /ios/);
  assert.deepEqual(
    readScreens(w.state, lane).map(s => s.name),
    ['ios'],
  );
  await same('no room');
  fs.writeFileSync(settings, roomy);

  for (const step of ['build', 'signin']) {
    fs.writeFileSync(path.join(w.project, `no-android-${step}`), '');
    const failed = await call(w, 'up', ['--platform', 'android']);
    assert.equal(failed.code, 1, failed.said);
    assert.match(
      failed.said,
      /stay as they are: fix this and run .* up.* again, or give android back with .* release --on android/,
    );
    if (step === 'build') {
      const whole = await call(w, 'doctor');
      assert.equal(whole.code, 1, `doctor called a lane whose second phone has no app ready:\n${whole.said}`);
      assert.match(whole.said, /FAIL +android: app installed/);
      assert.doesNotMatch(whole.said, /FAIL +ios: /);
    }
    await same(`a failed ${step}`);
    fs.rmSync(path.join(w.project, `no-android-${step}`));
  }
  const joined = await call(w, 'up', ['--platform', 'android']);
  assert.equal(joined.code, 0, joined.said);
  const misnamed = await call(w, 'up', ['--platform', 'ios', '--on', 'android']);
  assert.equal(misnamed.code, 2, misnamed.said);
  await same('a name of another phone');
  const back = await registry(w, 'release', ['--on', 'android']);
  assert.equal(back.code, 0, back.said);
  await same('giving android back');
});

test('two ups at once in one lane bring up a phone each, and start the servers and make the data once', async t => {
  const w = world(t);
  phones(w);
  const { lane } = await up(w.deps(), { ...OPTIONS, app: false });
  const [ios, android] = await Promise.all([
    up(w.deps(), { ...OPTIONS, platform: 'ios' }),
    up(w.deps(), { ...OPTIONS, platform: 'android' }),
  ]);
  for (const result of [ios, android]) assert.equal(result.doctor.ok, true, `${failures(result)}\n${w.lines.join('\n')}`);
  assert.deepEqual([ios.lane.id, android.lane.id, laneIds(w)], [lane.id, lane.id, [lane.id]]);
  assert.deepEqual(
    w
      .processes()
      .map(p => p.service)
      .sort(),
    ['api', 'metro'],
  );
  assert.equal(w.lines.filter(l => l.includes('service api: started')).length, 1, w.lines.join('\n'));
  assert.deepEqual(lines(w, 'data.log'), [`create ${lane.id}`]);
  const all = await call(w, 'doctor');
  assert.equal(all.code, 0, all.said);
  assert.deepEqual(
    readScreens(w.state, lane.id)
      .map(s => s.name)
      .sort(),
    ['android', 'ios'],
  );
});

for (const joins of [true, false]) {
  test(`an up that is refused leaves the ${joins ? 'phone it added' : 'lane it made'} to a second up for the same phone that has it by then`, async t => {
    const w = world(t);
    const gate = path.join(w.root, 'gate');
    fs.mkdirSync(gate);
    const firstWaitsAndFails = `mkdir '${gate}/first' 2>/dev/null || exit 0; while [ ! -e '${gate}/open' ]; do sleep 0.05; done; exit 1`;
    const licence = { name: 'licence', run: firstWaitsAndFails, fix: 'accept it', before: 'build', platforms: ['android'] };
    phones(w, { ...PHONES, preconditions: [licence] });
    if (joins) await up(w.deps(), OPTIONS);
    const options = { ...OPTIONS, platform: 'android' } as const;
    const first = up(w.deps(), options);
    first.catch(() => undefined);
    await until(() => fs.existsSync(path.join(gate, 'first')), 20_000);
    const second = up(w.deps(), options);
    second.catch(() => undefined);
    await until(() => w.lines.filter(l => /claim: (added|claimed|reusing) .*agentlane-emu/.test(l)).length === 2, 20_000);
    fs.writeFileSync(path.join(gate, 'open'), '');
    await assert.rejects(first, Unmet);
    const kept = await second;
    assert.equal(kept.doctor.ok, true, `${failures(kept)}\n${w.lines.join('\n')}`);
    const android = screen(w, kept.lane.id, 'android');
    assert.deepEqual([android.state, android.row.device?.id], ['running', kept.lane.device?.id]);
    assert.deepEqual(laneIds(w), [kept.lane.id]);
  });
}

/** What a wake by 0.8.0 of a lane it brought up for both leaves: the lane parked, with an iPhone in Android's place. */
async function wakeAsBefore(w: World, lane: Lane): Promise<void> {
  const { processes, ports, devices, clock } = w.deps();
  const entry = { stateDir: w.state, processes, clock };
  const handle = await takeLane(entry, lane);
  assert.ok(handle);
  const { owner, worktree, projectRoot } = lane;
  const opened = Registry.open({ dir: w.state, processes, ports, devices, clock });
  try {
    await opened.claim({ owner, worktree, projectRoot, services: [], device: { platform: 'ios' }, waitMs: 0 });
  } finally {
    opened.close();
  }
  settleWake(entry, handle, new Error('the lane holds an iOS simulator, and up is running for android'));
}

const exec = (w: World, script: string) => call(w, 'exec', ['--', 'sh', '-c', script]);

test('a parked lane comes back with both phones; one with no room stays put away, the call says so, and naming it tries again', async t => {
  const w = world(t);
  phones(w);
  const { lane } = await up(w.deps(), OPTIONS);
  await up(w.deps(), { ...OPTIONS, platform: 'android' });
  await parkIdle(w, lane.id);
  assert.equal(
    readScreens(w.state, lane.id).every(s => s.state === 'put away'),
    true,
  );

  const woken = await exec(w, 'true');
  assert.equal(woken.code, 0, woken.said);
  assert.deepEqual(
    readScreens(w.state, lane.id).map(s => [s.name, s.state]),
    [
      ['ios', 'running'],
      ['android', 'running'],
    ],
  );
  const all = await call(w, 'doctor');
  assert.equal(all.code, 0, all.said);
  assert.deepEqual(lines(w, 'data.log'), [`create ${lane.id}`]);

  await parkIdle(w, lane.id);
  const settings = path.join(w.state, 'config.json');
  const roomy = fs.readFileSync(settings, 'utf8');
  fs.writeFileSync(settings, JSON.stringify({ ...(JSON.parse(roomy) as object), memoryBudgetGB: 5 }));
  const partly = await exec(w, 'true');
  assert.equal(partly.code, 0, partly.said);
  assert.match(partly.said, /came back without android, which stays put away: .*\nto fix: .* up --platform android/);
  assert.equal(screen(w, lane.id, 'ios').state, 'running');
  assert.equal(screen(w, lane.id, 'android').state, 'put away');
  const away = await call(w, 'doctor');
  assert.equal(away.code, 0, away.said);
  assert.match(away.said, /android: .*put away/);
  fs.writeFileSync(settings, roomy);
  const again = await call(w, 'up', ['--platform', 'android']);
  assert.equal(again.code, 0, again.said);
  assert.equal(screen(w, lane.id, 'android').state, 'running');
});

test('asking a parked iPhone lane for Android brings the iPhone back and adds Android, and the lane wakes with both', async t => {
  const w = world(t);
  phones(w);
  const { lane } = await up(w.deps(), OPTIONS);
  await parkIdle(w, lane.id);
  const android = await call(w, 'up', ['--platform', 'android']);
  assert.equal(android.code, 0, android.said);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(
      readScreens(w.state, lane.id).map(s => [s.name, s.state]),
      [
        ['ios', 'running'],
        ['android', 'running'],
      ],
    );
    await parkIdle(w, lane.id);
    const woken = await exec(w, 'true');
    assert.equal(woken.code, 0, woken.said);
  }
});

for (const tried of [false, true]) {
  test(`a lane 0.8.0 left up for both platforms with one phone${tried ? ', and tried to wake,' : ''} wakes with that phone, and says how to add the other`, async t => {
    const w = world(t);
    phones(w);
    const { lane } = await up(w.deps(), { ...OPTIONS, platform: 'android' });
    const dir = laneDir(w.state, lane.id);
    const record = readUpRecord(dir);
    assert.ok(record);
    writeUpRecord(dir, { ...record, platforms: ['ios', 'android'] });
    const awake = await call(w, 'doctor');
    assert.equal(awake.code, 0, awake.said);
    await parkIdle(w, lane.id);
    if (tried) await wakeAsBefore(w, lane);

    const woken = await exec(w, 'echo "$AGENTLANE_PLATFORM" > platform.log');
    assert.equal(woken.code, 0, woken.said);
    assert.match(woken.said, /came back with android and without ios, .*\nto fix: .* up --platform ios/);
    assert.equal(w.read('platform.log').trim(), 'android');
    assert.deepEqual(
      readScreens(w.state, lane.id).map(s => s.name),
      ['android'],
    );
    await parkIdle(w, lane.id);
    const later = await exec(w, 'true');
    assert.equal(later.code, 0, later.said);
    assert.doesNotMatch(later.said, /without ios/);
    const both = await call(w, 'up', ['--platform', 'ios']);
    assert.equal(both.code, 0, both.said);
    assert.deepEqual(lines(w, 'data.log'), [`create ${lane.id}`]);
  });
}

async function drive(w: World, args: string[], over: Partial<DriverCliDeps> = {}): Promise<{ code: number; said: string }> {
  const deps = w.deps();
  const { env, cwd, processes, sim, adb } = deps;
  const out: string[] = [];
  const say = (text: string) => out.push(text);
  const [command = '', ...rest] = args;
  const code = await runDriverCommand(command, rest, {
    ...{ env, cwd, processes, browser: w.browser, wake: upWaker(deps), ...(sim ? { sim } : {}), ...(adb ? { adb } : {}) },
    ...{ stdout: say, stderr: say, stdin: new PassThrough(), output: new PassThrough() },
    relaunch: () => Promise.reject(new Error('it does not launch')),
    signIn: () => Promise.resolve(null),
    ...over,
  });
  return { code, said: out.join('') };
}

/** Runs the one `up` that `said` prints, and gives what the lane has then. */
async function paste(w: World, lane: string, said: string): Promise<string[]> {
  const printed = new Set([...said.matchAll(/agentlane up((?: --\w+ \w+)*)/g)].map(([, options = '']) => options.trim()));
  assert.equal(printed.size, 1, said);
  const ran = await call(w, 'up', [...printed].join('').split(' ').filter(Boolean));
  assert.equal(ran.code, 0, ran.said);
  return readScreens(w.state, lane).map(s => s.name);
}

test("in a lane with the project's other phone alone, the up each message prints brings up that phone and adds none", async t => {
  const w = world(t);
  phones(w);
  const { lane } = await up(w.deps(), { ...OPTIONS, platform: 'android' });
  const reset = await drive(w, ['device', 'reset-app']);
  assert.match(reset.said, /it does not launch/);
  assert.deepEqual(await paste(w, lane.id, reset.said), ['android']);

  await parkIdle(w, lane.id);
  const bar = path.join(w.project, 'no-android-signin');
  fs.writeFileSync(bar, '');
  const asleep = await drive(w, ['device', 'appearance', 'dark']);
  assert.match(asleep.said, /the lane stays parked/);
  fs.rmSync(bar);
  assert.deepEqual(await paste(w, lane.id, asleep.said), ['android']);
});

test('in a lane with a browser alone, the up a failing browser prints opens it again and adds no phone', async t => {
  const w = world(t);
  phones(w);
  w.browser.playwrightCli = true;
  const { lane } = await up(w.deps(), { ...OPTIONS, platform: 'web' });
  w.browser.failing.add('snapshot');
  const looked = await drive(w, ['look']);
  assert.match(looked.said, /playwright-cli snapshot exited 1/);
  w.browser.failing.clear();
  assert.deepEqual(await paste(w, lane.id, looked.said), ['web']);
});

test('reset-app for a phone the lane no longer has as it wakes wipes nothing, and without a name it is for the one it has', async t => {
  const w = world(t);
  phones(w);
  const { lane } = await up(w.deps(), { ...OPTIONS, platform: 'android' });
  const dir = laneDir(w.state, lane.id);
  const record = readUpRecord(dir);
  assert.ok(record);
  const wiped = () => [...w.emulators.values()].flatMap(phone => phone.calls).filter(line => line.startsWith('pm clear ')).length;
  for (const on of [['--on', 'ios'], []]) {
    writeUpRecord(dir, { ...record, platforms: ['ios', 'android'] });
    await parkIdle(w, lane.id);
    await wakeAsBefore(w, lane);
    const before = wiped();
    const { code, said } = await drive(w, ['device', 'reset-app', ...on]);
    assert.notEqual(code, 0, said);
    assert.equal(wiped() - before, on.length === 0 ? 1 : 0, said);
    assert.match(
      said,
      on.length === 0 ? /up --platform android launches it/ : /no longer has ios\nto recover: .* up --platform ios /,
    );
  }
});

test('a phone given back stays away when the lane wakes, whatever was added since, and doctor never says to release the lane', async t => {
  const w = world(t);
  phones(w);
  const { lane } = await up(w.deps(), OPTIONS);
  const given = await registry(w, 'release', ['--on', 'ios']);
  assert.equal(given.code, 0, given.said);
  const none = await call(w, 'doctor');
  assert.equal(none.code, 0, none.said);
  assert.match(none.said, /gave ios back, and keeps its servers and its data/);
  assert.doesNotMatch(none.said, /release/);
  await parkIdle(w, lane.id);
  const bare = await exec(w, 'true');
  assert.equal(bare.code, 0, bare.said);
  assert.deepEqual(readScreens(w.state, lane.id), []);
  assert.deepEqual(
    w
      .processes()
      .map(p => p.service)
      .sort(),
    ['api', 'metro'],
  );

  const android = await call(w, 'up', ['--platform', 'android']);
  assert.equal(android.code, 0, android.said);
  await parkIdle(w, lane.id);
  const woken = await exec(w, 'true');
  assert.equal(woken.code, 0, woken.said);
  assert.deepEqual(
    readScreens(w.state, lane.id).map(s => [s.name, s.state]),
    [['android', 'running']],
  );
  const ios = await call(w, 'up');
  assert.equal(ios.code, 0, ios.said);
  assert.deepEqual(
    readScreens(w.state, lane.id)
      .map(s => s.name)
      .sort(),
    ['android', 'ios'],
  );
  assert.deepEqual(lines(w, 'data.log'), [`create ${lane.id}`]);
});

test("a rename of one app leaves the others' shared services and bundler with the lane, and doctor names an up that opens its own site", async t => {
  const w = world(t);
  const { setup, build } = CONFIG.hooks;
  const flag = path.join(w.root, 'db-up');
  const config = (site: string) => ({
    apps: { [site]: { path: '/shop' }, admin: { path: '/admin' }, driver: { ...CONFIG.app, hooks: { build } } },
    services: { metro: { ...CONFIG.services.metro, needs: ['db'] }, api: CONFIG.services.api, site: SITE },
    shared: { db: { start: `touch ${flag}`, stop: `rm -f ${flag}`, ready: `test -f ${flag}`, timeoutSeconds: 5 } },
    hooks: { setup },
  });
  phones(w, config('shop'));
  const { lane } = await up(w.deps(), OPTIONS);
  const driver = await up(w.deps(), { ...OPTIONS, platform: 'ios' });
  assert.equal(driver.on, 'driver');
  assert.equal(driver.doctor.ok, true, failures(driver));
  w.browser.sessions.clear();
  const closed = await call(w, 'doctor');
  assert.equal(closed.code, 1, closed.said);
  const fix = /FAIL +shop: browser[^\n]*\n(?:.*\n)*? +fix: \S*agentlane up( --on shop)?\b[^\n]*/.exec(closed.said);
  assert.ok(fix, closed.said);
  const opened = await call(w, 'up', fix[1] === undefined ? [] : ['--on', 'shop']);
  assert.equal(opened.code, 0, opened.said);

  w.write(config('store'));
  assert.equal((await call(w, 'restart', ['metro'])).code, 0);
  await parkIdle(w, lane.id);
  fs.rmSync(flag, { force: true });
  const woken = await exec(w, 'echo "$AGENTLANE_DEVICE" > device.log');
  assert.equal(woken.code, 0, woken.said);
  assert.match(woken.said, /came back without shop: /);
  assert.equal(w.read('device.log').trim(), driver.lane.device?.id);
  assert.equal(fs.existsSync(flag), true, "the shared service the phone app's bundler needs is not up");
  assert.deepEqual(
    readRegistryStatus({ dir: w.state, processes: systemProcesses }).shared.map(s => s.lanes.length),
    [1],
  );
  const { devices } = w.deps();
  assert.equal((devices.ios as FakeDevices).calls.filter(c => c.startsWith('create')).length, 1);
});
