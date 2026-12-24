import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { runDriverCommand } from '../../src/driver-cli.ts';
import { systemProcesses } from '../../src/processes.ts';
import { readRegistryStatus, readScreens } from '../../src/registry/registry.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import { up } from '../../src/up/up.ts';
import { untilGate, type FakeDevices } from '../support/fakes.ts';
import { BUNDLE, CONFIG, failures, OPTIONS, parkIdle, registry, until, world, type World } from '../support/up-world.ts';

/** Waits until the other phone's hook runs too, which it never does when the phones come up one after the other. */
const MEET = `touch "../met-$AGENTLANE_ON"; other=$([ "$AGENTLANE_ON" = ios ] && echo android || echo ios); tries=0; until [ -e "../met-$other" ]; do tries=$((tries+1)); [ $tries -lt 300 ] || exit 1; sleep 0.05; done`;

const PHONES = {
  ...CONFIG,
  app: { ...CONFIG.app, android: { output: 'build/app.apk' } },
  resources: {
    db: {
      create: 'echo "create $AGENTLANE_LANE" >> data.log && echo "DATABASE_URL=file:$AGENTLANE_LANE.db" >> "$AGENTLANE_EXPORTS"',
      exports: ['DATABASE_URL'],
      teardown: 'true',
    },
  },
  hooks: {
    setup: 'mkdir -p node_modules && echo "setup $AGENTLANE_ON" >> setup.log',
    build: `test ! -e "../no-$AGENTLANE_PLATFORM" && if [ "$AGENTLANE_PLATFORM" = android ]; then mkdir -p build && printf ${BUNDLE} > build/app.apk; else mkdir -p build/Fake.app && printf ${BUNDLE} > build/Fake.app/bundle-id; fi`,
  },
};

const lines = (w: World, file: string) => w.read(file).trim().split('\n');
const names = (w: World, lane: string) => readScreens(w.state, lane).map(s => `${s.name} ${s.state}`);

async function call(w: World, command: string, args: readonly string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const deps = { ...w.deps(), log: (line: string) => err.push(line) };
  const code = await runUpCommand(command, [...args], deps, text => out.push(text));
  return { code, out: out.join(''), err: err.join('\n') };
}

function laneOf(w: World): string {
  const [lane, ...others] = readRegistryStatus({ dir: w.state, processes: systemProcesses }).lanes;
  assert.ok(lane && others.length === 0, 'not one lane');
  return lane.id;
}

test('up --platform ios,android makes one lane with both phones, side by side, its setup, servers and data once, and exports what they share', async t => {
  const w = world(t);
  w.write({ ...PHONES, hooks: { ...PHONES.hooks, signin: MEET } });
  const ran = await call(w, 'up', ['--platform', 'ios,android']);
  assert.equal(ran.code, 0, ran.err);
  const lane = laneOf(w);
  assert.deepEqual(names(w, lane), ['ios running', 'android running']);
  assert.deepEqual([lines(w, 'setup.log'), lines(w, 'data.log')], [['setup ios'], [`create ${lane}`]]);
  assert.equal(ran.err.match(/service api: started/g)?.length, 1);
  assert.match(
    ran.err,
    /\n\nios:\n[^]*up: ios: ready in [^]*\n\nandroid:\n[^]*up: android: ready in [^]*\n\nagentlane up: ios and android are ready\n/,
  );
  assert.match(ran.out, new RegExp(`^export AGENTLANE_LANE=${lane}$`, 'm'));
  assert.match(ran.out, /^export DATABASE_URL=/m);
  assert.doesNotMatch(ran.out, /AGENTLANE_DEVICE|AGENTLANE_PLATFORM/, 'one of two phones is what a shell would aim at');
});

test('of two phones brought up together one that fails leaves the other ready, and up says which is and how to try the other again', async t => {
  const w = world(t);
  w.write(PHONES);
  const refused = await call(w, 'up', ['--platform', 'ios,web']);
  assert.equal(refused.code, 2, refused.err);
  assert.equal(fs.existsSync(path.join(w.project, 'setup.log')), false, 'something started before the refusal');

  for (const [fails, stays] of [
    ['android', 'ios'],
    ['ios', 'android'],
  ] as const) {
    fs.writeFileSync(path.join(w.root, `no-${fails}`), '');
    const json = fails === 'ios' ? ['--json'] : [];
    const ran = await call(w, 'up', ['--platform', 'ios,android', '--no-cache', ...json]);
    assert.equal(ran.code, 1, ran.err);
    if (fails === 'ios') {
      const shown = JSON.parse(ran.out) as { ok: boolean; failed: string[]; answers: { on: string; ok: boolean }[] };
      assert.deepEqual([shown.ok, shown.failed], [false, ['ios']]);
      assert.deepEqual(
        shown.answers.map(({ on, ok }) => `${on} ${String(ok)}`),
        ['ios false', 'android true'],
      );
    } else {
      assert.match(ran.out, /^export DATABASE_URL=/m);
      assert.match(ran.out, /^export AGENTLANE_API_PORT=/m);
      const ofOne = /AGENTLANE_(DEVICE|PLATFORM|VARIANT|EVIDENCE)=/;
      assert.doesNotMatch(ran.out, ofOne, 'a shell is aimed at the phone that is ready');
    }
    assert.match(ran.err, new RegExp(`agentlane up: ${stays} is ready, and ${fails} is NOT ready`));
    assert.match(
      ran.err,
      new RegExp(
        `fix this and run \\S*agentlane up --platform ${fails} --no-cache|give ${fails} back with .* release --on ${fails}`,
      ),
    );
    const checked = await call(w, 'doctor', ['--on', stays]);
    assert.equal(checked.code, 0, checked.out);
    fs.rmSync(path.join(w.root, `no-${fails}`));
    const again = await call(w, 'up', ['--platform', fails]);
    assert.equal(again.code, 0, again.err);
    assert.equal((await registry(w, 'release')).code, 0);
  }
});

test('of the phones of a parked lane brought back by one up, one that fails leaves the other ready, and up says how each ended', async t => {
  const w = world(t);
  w.write(PHONES);
  assert.equal((await call(w, 'up', ['--platform', 'ios,android'])).code, 0);
  const lane = laneOf(w);
  await parkIdle(w, lane);
  fs.writeFileSync(path.join(w.project, 'app.json'), '{"name":"changed"}\n');
  fs.writeFileSync(path.join(w.root, 'no-ios'), '');
  const ran = await call(w, 'up', ['--platform', 'ios,android', '--json']);
  assert.equal(ran.code, 1, ran.err);
  const { answers, ...shown } = JSON.parse(ran.out) as { ok: boolean; failed: string[]; answers: { on: string; ok: boolean }[] };
  assert.deepEqual(shown, { ok: false, failed: ['ios'] });
  assert.deepEqual(
    answers.map(({ on, ok }) => `${on} ${String(ok)}`),
    ['ios false', 'android true'],
  );
  assert.match(ran.err, /give ios back with .* release --on ios\n[^]*agentlane up: android is ready, and ios is NOT ready/);
  assert.doesNotMatch(ran.err, /release$/m, 'it offers to end the lane, which has a phone that works');
  assert.equal((await call(w, 'exec', ['--on', 'android', '--', 'true'])).code, 0);

  await parkIdle(w, lane);
  const ios = w.deps().devices.ios as FakeDevices;
  for (const { id } of ios.all()) ios.delete(id);
  ios.failCreate = true;
  const one = await call(w, 'up', ['--platform', 'ios,android']);
  assert.equal(one.code, 1, one.err);
  assert.match(
    one.err,
    /\n\nios:\n[^]*create failed[^]*\n\nandroid:\n[^]*\n\nagentlane up: android is ready, and ios is NOT ready\n/,
  );
  assert.deepEqual(names(w, lane), ['ios lost', 'android running']);
});

test('when the setup hook fails for both phones, no answer tells to give the other one back', async t => {
  const w = world(t);
  const gate = path.join(w.root, 'both');
  w.write({ ...PHONES, hooks: { ...PHONES.hooks, setup: `${untilGate(gate)}; exit 1` } });
  const running = call(w, 'up', ['--platform', 'ios,android']);
  const lanes = () => readRegistryStatus({ dir: w.state, processes: systemProcesses }).lanes;
  await until(() => lanes().some(({ id }) => names(w, id).length === 2), 20_000);
  fs.writeFileSync(gate, '');
  const ran = await running;
  assert.equal(ran.code, 1, ran.err);
  const [, ios = '', android = ''] = /\n\nios:\n([^]*)\n\nandroid:\n([^]*)$/.exec(ran.err) ?? [];
  assert.match(ios, /the setup hook exited 1/);
  assert.doesNotMatch(ios, /release --on android/);
  assert.match(android, /the setup hook exited 1[^]*give android back with \S+ release --on android/);
  assert.doesNotMatch(android, /release --on ios/);
});

test('up --platform ios,android refused for both leaves no lane behind, and each says what it was refused for', async t => {
  const w = world(t);
  const refusing = { ...PHONES, preconditions: [{ name: 'packages', run: 'test -d nope', fix: 'run npm ci', before: 'build' }] };
  w.write(refusing);
  const ran = await call(w, 'up', ['--platform', 'ios,android']);
  assert.equal(ran.code, 3, ran.err);
  assert.equal(ran.err.match(/refused before any build, .*: packages: /g)?.length, 2, ran.err);
  assert.deepEqual(readRegistryStatus({ dir: w.state, processes: systemProcesses }).lanes, []);

  w.write(PHONES);
  const { lane } = await up(w.deps(), OPTIONS);
  assert.equal((await registry(w, 'release', ['--on', 'ios'])).code, 0);
  w.write(refusing);
  assert.equal((await call(w, 'up', ['--platform', 'ios,android'])).code, 3);
  assert.equal(laneOf(w), lane.id, 'the refusal ended a lane it had not made');
});

test('two iPhones brought up together build the app one after the other, since both builds write the same files', async t => {
  const w = world(t);
  const alone = `mkdir ../building && sleep 0.3 && ${PHONES.hooks.build} && rmdir ../building`;
  w.write({ ...PHONES, hooks: { ...PHONES.hooks, build: alone } });
  const ran = await call(w, 'up', ['--platform', 'ios', '--on', 'small,large', '--no-cache']);
  assert.equal(ran.code, 0, ran.err);
  assert.deepEqual(names(w, laneOf(w)), ['small running', 'large running']);
  const both = await call(w, 'up', ['--platform', 'ios,android', '--on', 'small']);
  assert.equal(both.code, 2, both.err);
});

test('up --platform ios,android on a lane with one of them, parked or awake, adds the other and keeps the first, its servers and its data', async t => {
  const w = world(t);
  w.write(PHONES);
  const first = await up(w.deps(), OPTIONS);
  assert.equal(first.doctor.ok, true, failures(first));
  const { id, device } = first.lane;
  await parkIdle(w, id);
  for (const again of [false, true]) {
    const ran = await call(w, 'up', ['--platform', 'android,ios']);
    assert.equal(ran.code, 0, ran.err);
    assert.deepEqual([laneOf(w), names(w, id)], [id, ['ios running', 'android running']], `again: ${String(again)}`);
    assert.equal(readScreens(w.state, id)[0]?.row.device?.id, device?.id);
    assert.deepEqual(lines(w, 'data.log'), [`create ${id}`]);
  }
});

test('the phones of a parked lane come back side by side, and with room for one the phone a call names comes back, or else its own', async t => {
  const w = world(t);
  w.write(PHONES);
  const ran = await call(w, 'up', ['--platform', 'ios,android']);
  assert.equal(ran.code, 0, ran.err);
  const lane = laneOf(w);
  w.write({ ...PHONES, hooks: { ...PHONES.hooks, signin: MEET } });
  for (const [command, ...args] of [
    ['exec', '--', 'true'],
    ['up', '--platform', 'ios'],
  ] as const) {
    await parkIdle(w, lane);
    for (const name of ['ios', 'android']) fs.rmSync(path.join(w.root, `met-${name}`), { force: true });
    const woken = await call(w, command, args);
    assert.equal(woken.code, 0, woken.err);
    assert.deepEqual(names(w, lane), ['ios running', 'android running'], command);
  }

  w.write(PHONES);
  await parkIdle(w, lane);
  const settings = path.join(w.state, 'config.json');
  fs.writeFileSync(settings, JSON.stringify({ ...(JSON.parse(fs.readFileSync(settings, 'utf8')) as object), memoryBudgetGB: 5 }));
  const partly = await call(w, 'exec', ['--', 'true']);
  assert.equal(partly.code, 0, partly.err);
  assert.deepEqual(names(w, lane), ['ios running', 'android put away']);

  for (const [on, code] of [
    ['android', 0],
    ['android,ios', 1],
  ] as const) {
    await parkIdle(w, lane);
    const named = await call(w, 'exec', ['--on', on, '--', 'sh', '-c', 'echo "$AGENTLANE_ON" > on.log']);
    assert.equal(named.code, code, named.err);
    assert.equal(w.read('on.log').trim(), 'android');
    assert.deepEqual(names(w, lane), ['ios lost', 'android running'], `exec --on ${on}`);
  }
});

test("a look waits for a text on the page of the lane's browser, and ends once the browser is given back", async t => {
  const w = world(t);
  const server = `import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
createServer((req, res) => {
  res.setHeader('content-type', 'text/html');
  res.end('<title>Shop</title><h1>Orders</h1><p>' + (existsSync('ordered') ? 'Order received #12' : 'No orders yet') + '</p>');
}).listen(Number(process.env.AGENTLANE_SITE_PORT), '127.0.0.1');
`;
  fs.writeFileSync(path.join(w.project, 'site.mjs'), server);
  const site = { type: 'web', start: 'exec node site.mjs', ready: { kind: 'http', path: '/' }, timeoutSeconds: 10 };
  w.write({ web: {}, services: { site } });
  const { doctor } = await up(w.deps(), OPTIONS);
  assert.equal(doctor.ok, true);
  let reads = 0;
  const control = w.browser.control.bind(w.browser);
  w.browser.control = (...of) => {
    const made = control(...of);
    const read = made.read.bind(made);
    made.read = () => {
      reads += 1;
      return read();
    };
    return made;
  };
  const look = async (...args: string[]) => {
    const said: string[] = [];
    const say = (text: string) => said.push(text);
    const code = await runDriverCommand('look', args, {
      ...{ env: w.deps().env, cwd: w.project, stdout: say, stderr: say, stdin: new PassThrough(), output: new PassThrough() },
      ...{ processes: systemProcesses, browser: w.browser },
    });
    return { code, said: said.join('') };
  };
  const waiting = async (then: () => unknown) => {
    const before = reads;
    const looked = look('--wait-for', 'order received', '--timeout', '60');
    await until(() => reads >= before + 2, 20_000);
    await then();
    return looked;
  };
  const met = await waiting(() => {
    fs.writeFileSync(path.join(w.project, 'ordered'), '');
  });
  assert.equal(met.code, 0, met.said);
  assert.match(met.said, /^"order received" appeared after [\d.]+ s: \[paragraph\] "Order received #12"\nPage: "Shop" at http/);
  fs.rmSync(path.join(w.project, 'ordered'));
  const late = await look('--wait-for', 'order received', '--timeout', '0');
  assert.equal(late.code, 1);
  assert.match(late.said, /^"order received" didn't appear within 0 s\. The screen now:\nPage: "Shop"[^]*No orders yet/);
  const gone = await waiting(async () => {
    const back = await registry(w, 'release', ['--on', 'web']);
    assert.equal(back.code, 0, back.said);
  });
  assert.equal(gone.code, 3, gone.said);
  assert.match(
    gone.said,
    /^agentlane: web of lane \w+ was given back while look waited for "order received"\nto recover: .* up --platform web/,
  );
});
