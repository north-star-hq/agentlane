import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { DeviceBackendError } from '../../src/devices/backend.ts';
import { Unmet } from '../../src/up/preflight.ts';
import { resolveOwner } from '../../src/registry/owner.ts';
import { Registry } from '../../src/registry/registry.ts';
import { up } from '../../src/up/up.ts';
import type { FakeDevices } from '../support/fakes.ts';
import { call, laneIds, lines, PHONES, phones, screenStates, servers } from '../support/two-phones.ts';
import { failures, OPTIONS, registry, sleeper, until, world, type World } from '../support/up-world.ts';

for (const joined of ['ios', 'web'] as const) {
  test(`an emulator that doesn't boot is given back alone once ${joined} has joined the lane its up made`, async t => {
    const w = world(t);
    phones(w);
    const emulators = w.deps().devices.android as FakeDevices;
    const boot = Promise.withResolvers<undefined>();
    boot.promise.catch(() => undefined);
    let booting = false;
    emulators.onBoot = () => {
      booting = true;
      return boot.promise;
    };
    const android = call(w, 'up', ['--platform', 'android']);
    await until(() => booting, 20_000);
    const other = await up(w.deps(), { ...OPTIONS, platform: joined });
    assert.equal(other.doctor.ok, true, failures(other));
    const running = servers(w);

    emulators.onBoot = null;
    boot.reject(new DeviceBackendError('the emulator did not boot in 300 s'));
    const failed = await android;
    assert.equal(failed.code, 1, failed.said);
    assert.match(failed.said, /stay as they are: fix this and run .* up again\n/);
    assert.deepEqual(laneIds(w), [other.lane.id]);
    assert.deepEqual(screenStates(w, other.lane.id), [`${joined} running`]);
    assert.deepEqual(servers(w), running);
    assert.deepEqual(lines(w, 'data.log'), [`create ${other.lane.id}`]);
    assert.deepEqual(
      emulators.list().map(d => d.booted),
      [false],
    );
    const again = await call(w, 'up', ['--platform', 'android']);
    assert.equal(again.code, 0, again.said);
    assert.deepEqual(laneIds(w), [other.lane.id]);
  });
}

test('an up refused before its build gives back its own phone alone once another has joined the lane it made', async t => {
  const w = world(t);
  const gate = path.join(w.root, 'gate');
  const licence = {
    name: 'licence',
    run: `touch '${gate}-at'; while [ ! -e '${gate}' ]; do sleep 0.05; done; exit 1`,
    fix: 'accept it',
    before: 'build',
    platforms: ['android'],
  };
  phones(w, { ...PHONES, preconditions: [licence] });
  const android = up(w.deps(), { ...OPTIONS, platform: 'android' });
  android.catch(() => undefined);
  await until(() => fs.existsSync(`${gate}-at`), 20_000);
  const ios = up(w.deps(), { ...OPTIONS, platform: 'ios' });
  ios.catch(() => undefined);
  await until(() => w.lines.some(l => l.includes('agentlane-pool-') && l.includes('claim: ')), 20_000);
  fs.writeFileSync(gate, '');
  await assert.rejects(android, Unmet);
  const kept = await ios;
  assert.equal(kept.doctor.ok, true, failures(kept));
  assert.deepEqual(laneIds(w), [kept.lane.id]);
  assert.deepEqual(screenStates(w, kept.lane.id), ['ios running']);
});

/** Has another session claim a simulator for a folder of its own, and gives its id. */
async function claimedElsewhere(t: TestContext, w: World): Promise<string> {
  const session = sleeper();
  t.after(() => session.kill('SIGKILL'));
  const folder = path.join(w.root, 'theirs');
  fs.mkdirSync(folder);
  const { env, processes, ports, devices, clock, selfPid } = w.deps({ owner: session.pid ?? 0 });
  const opened = Registry.open({ dir: w.state, processes, ports, devices, clock });
  try {
    const owner = resolveOwner(env, processes, selfPid);
    const place = { owner, worktree: folder, projectRoot: folder, services: [], waitMs: 0 };
    const { lane } = await opened.claim({ ...place, device: { platform: 'ios' } });
    return lane.device?.id ?? '';
  } finally {
    opened.close();
  }
}

for (const [step, joins] of [
  ['setLocation', true],
  ['launch', false],
] as const) {
  test(`an iPhone given back during ${step} gets no more of that up's commands or hooks, since another session has it by then`, async t => {
    const w = world(t);
    phones(w);
    if (joins) await up(w.deps(), { ...OPTIONS, platform: 'android' });
    let udid = '';
    let from = 0;
    const act = w.sim[step].bind(w.sim) as (...args: unknown[]) => Promise<void>;
    w.sim[step] = async (...args: unknown[]) => {
      await act(...args);
      const given = await registry(w, 'release', ['--on', 'ios']);
      assert.equal(given.code, 0, given.said);
      udid = await claimedElsewhere(t, w);
      from = w.sim.calls.length;
    };
    const ios = await call(w, 'up', ['--platform', 'ios']);
    assert.equal(ios.code, 2, ios.said);
    assert.match(
      ios.said,
      /lost agentlane-pool-\w+ while up was at work, since it was given back, so nothing more is done on it/,
    );
    assert.deepEqual(
      w.sim.calls.slice(from).filter(c => c.includes(udid)),
      [],
    );
    assert.deepEqual(
      lines(w, 'hooks.log').filter(l => l.startsWith('signin ios')),
      [],
    );
  });
}
