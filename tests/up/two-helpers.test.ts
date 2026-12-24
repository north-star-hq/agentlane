import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { DeviceBackendError } from '../../src/devices/backend.ts';
import { Unmet } from '../../src/up/preflight.ts';
import { up } from '../../src/up/up.ts';
import type { FakeDevices } from '../support/fakes.ts';
import { call, laneIds, lines, PHONES, phones, screenStates, servers } from '../support/two-phones.ts';
import { failures, OPTIONS, until, world } from '../support/up-world.ts';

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
