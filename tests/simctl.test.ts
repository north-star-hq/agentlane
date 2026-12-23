import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { DeviceBackendError, DeviceRunningError } from '../src/devices/backend.ts';
import {
  makesTemplates,
  newestIphone,
  parseDeviceList,
  resolveSimSpec,
  simctl,
  simctlBackend,
  simctlBackendFor,
  SimctlTimeout,
} from '../src/devices/simctl.ts';
import { writeServicesOff } from '../src/devices/services-off.ts';
import { planSlim } from '../src/devices/slim.ts';
import { createXcrunTools } from '../src/devices/xcrun.ts';
import { UsageError } from '../src/registry/refusal.ts';
import { bootSimulator } from '../src/up/simulator.ts';
import { fakeXcrun, xcrunsOn } from './support/fake-xcrun.ts';
import { CATALOG, tempDir } from './support/fakes.ts';
import { useOwnerFolders } from './support/isolate.ts';
import { isolatedEnv, withProcessEnv } from './support/isolated-env.ts';

const LIVE = process.env.AGENTLANE_LIVE_SIMCTL === '1';

test('the default spec is the newest installed iOS runtime and the plain model of its newest iPhone', () => {
  const spec = resolveSimSpec(CATALOG, {});
  assert.deepEqual(spec, {
    deviceType: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17',
    deviceTypeName: 'iPhone 17',
    runtime: 'com.apple.CoreSimulator.SimRuntime.iOS-26-5',
    runtimeName: 'iOS 26.5',
  });
  assert.equal(newestIphone([{ identifier: 'a', name: 'iPhone 16 Pro', productFamily: 'iPhone' }])?.name, 'iPhone 16 Pro');
});

test('flags pick a device type and runtime by name, identifier or version, and a wrong one lists the choices', () => {
  assert.equal(resolveSimSpec(CATALOG, { deviceType: 'iphone 17 pro' }).deviceTypeName, 'iPhone 17 Pro');
  assert.equal(resolveSimSpec(CATALOG, { runtime: '26.1' }).runtimeName, 'iOS 26.1');
  assert.equal(
    resolveSimSpec(CATALOG, { runtime: 'com.apple.CoreSimulator.SimRuntime.iOS-26-1', deviceType: 'iPhone 16' }).deviceTypeName,
    'iPhone 16',
  );
  assert.throws(
    () => resolveSimSpec(CATALOG, { deviceType: 'iPhone 3G' }),
    (e: unknown) => e instanceof UsageError && e.fix.includes('iPhone 17 Pro'),
  );
  assert.throws(
    () => resolveSimSpec(CATALOG, { runtime: 'iOS 12.0' }),
    (e: unknown) => e instanceof UsageError && e.fix.includes('iOS 26.5'),
  );
  assert.throws(() => resolveSimSpec([], {}), UsageError);
});

test('the device list keeps iOS simulators with their runtime, type and boot state', () => {
  const json = JSON.stringify({
    devices: {
      'com.apple.CoreSimulator.SimRuntime.iOS-26-5': [
        {
          udid: 'U1',
          name: 'agentlane-pool-aaaaaa',
          state: 'Booted',
          deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17',
          dataPath: '/Users/me/Library/Developer/CoreSimulator/Devices/U1/data',
          dataPathSize: 3810119680,
        },
        {
          udid: 'U2',
          name: 'by hand',
          state: 'Shutdown',
          deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16',
        },
        { udid: 'U3', name: 'agentlane-pool-bbbbbb', state: 'Shutting Down' },
      ],
      'com.apple.CoreSimulator.SimRuntime.watchOS-11-0': [{ udid: 'W1', name: 'watch', state: 'Booted' }],
    },
  });
  assert.deepEqual(parseDeviceList(json), [
    {
      id: 'U1',
      name: 'agentlane-pool-aaaaaa',
      deviceType: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17',
      runtime: 'com.apple.CoreSimulator.SimRuntime.iOS-26-5',
      booted: true,
      stopped: false,
      disk: { paths: ['/Users/me/Library/Developer/CoreSimulator/Devices/U1'], bytes: 3810119680 },
    },
    {
      id: 'U2',
      name: 'by hand',
      deviceType: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16',
      runtime: 'com.apple.CoreSimulator.SimRuntime.iOS-26-5',
      booted: false,
      stopped: true,
    },
    {
      id: 'U3',
      name: 'agentlane-pool-bbbbbb',
      deviceType: '',
      runtime: 'com.apple.CoreSimulator.SimRuntime.iOS-26-5',
      booted: false,
      stopped: false,
    },
  ]);
});

test('a delete that must not stop the simulator deletes it only when simctl lists it as Shutdown', async () => {
  const root = tempDir('simctl-refuse');
  try {
    const xcrun = fakeXcrun(path.join(root, 'xcrun'));
    await withProcessEnv({ ...isolatedEnv(root), PATH: xcrun.searchPath }, () => {
      assert.deepEqual(xcrunsOn(process.env.PATH ?? ''), [path.join(xcrun.bin, 'xcrun')]);
      for (const state of ['Booted', 'Booting', 'Shutting Down', 'Creating', 'A State simctl Adds Later']) {
        const udid = randomUUID().toUpperCase();
        xcrun.set([{ udid, name: 'agentlane-pool-aaaaaa', state }]);
        assert.throws(
          () => {
            simctlBackend.delete(udid, 'refuse');
          },
          DeviceRunningError,
          state,
        );
      }
      assert.deepEqual(xcrun.deleted(), []);
      const udid = randomUUID().toUpperCase();
      xcrun.set([{ udid, name: 'agentlane-pool-aaaaaa', state: 'Shutdown' }]);
      simctlBackend.delete(udid, 'refuse');
      assert.deepEqual(xcrun.deleted(), [udid]);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a simulator starts without the services it was told to leave off, and whatever boots it next starts every one', async t => {
  const root = tempDir('simctl-services');
  const udid = randomUUID().toUpperCase();
  const folder = path.join('/var/tmp', `com.apple.CoreSimulator.SimDevice.${udid}`);
  t.after(() => {
    for (const dir of [root, folder]) fs.rmSync(dir, { recursive: true, force: true });
  });
  const list = path.join(folder, 'disabled.plist');
  const started = path.join(root, 'started-with');
  const fails = path.join(root, 'fails');
  fs.writeFileSync(
    path.join(root, 'xcrun'),
    `#!/bin/sh
case "$2" in
  boot) /bin/cp '${list}' '${started}'; if [ -e '${fails}' ]; then exit 1; fi ;;
  list) echo '{"devices":{"com.apple.CoreSimulator.SimRuntime.iOS-26-5":[{"udid":"${udid}","name":"a","state":"Booted"}]}}' ;;
esac
`,
    { mode: 0o755 },
  );
  const off = new Set(['com.apple.healthd']);
  const isOff = (file: string) => {
    try {
      return fs.readFileSync(file, 'utf8').includes('<true/>');
    } catch {
      return false;
    }
  };
  const tools = createXcrunTools();
  await withProcessEnv({ ...isolatedEnv(root), PATH: root }, async () => {
    for (const boot of [(id: string) => tools.boot(id), (id: string) => simctlBackend.boot(id)]) {
      writeServicesOff(udid, off, off);
      await boot(udid);
      assert.equal(isOff(started), true, 'it started with every service');
      assert.equal(isOff(list), false, 'the next boot goes without them too');
      fs.writeFileSync(`${list}.launchd`, '<true/>');
      assert.throws(() => {
        fs.renameSync(`${list}.launchd`, list);
      }, 'the launchd of the running simulator can write its copy back');

      writeServicesOff(udid, off, off);
      fs.writeFileSync(fails, '');
      await assert.rejects(boot(udid));
      fs.rmSync(fails);
      assert.equal(isOff(list), false, 'a boot that failed left the list for the next');
    }
    writeServicesOff(udid, off, off);
    assert.equal(
      await bootSimulator(tools, udid, planSlim('com.apple.CoreSimulator.SimRuntime.iOS-26-5', [], []), false),
      'already booted',
    );
    assert.equal(isOff(list), false, 'a list whose start was interrupted is still there once the simulator is found running');
    writeServicesOff(udid, off, off);
    simctlBackend.shutdown(udid);
    assert.equal(isOff(list), false, 'a list no boot used is still there once the simulator is given back');
  });
});

test("no template is made or copied in CI, or while the version of Xcode's simulator software can't be read", async () => {
  for (const [CI, makes] of [
    [undefined, true],
    ['false', true],
    ['1', false],
    ['true', false],
  ] as const) {
    assert.deepEqual(
      [makesTemplates({ CI }), simctlBackendFor({ CI }).templates !== undefined],
      [makes, makes],
      `CI=${String(CI)}`,
    );
  }
  const root = tempDir('simctl-builds');
  try {
    const plutil = path.join(root, 'plutil');
    fs.writeFileSync(
      path.join(root, 'runtimes'),
      JSON.stringify({ runtimes: CATALOG.map(r => ({ ...r, buildversion: '23F77' })) }),
    );
    fs.writeFileSync(path.join(root, 'xcrun'), `#!/bin/sh\nexec cat '${path.join(root, 'runtimes')}'\n`, { mode: 0o755 });
    fs.writeFileSync(plutil, '#!/bin/sh\necho 1051.1\n', { mode: 0o755 });
    await withProcessEnv({ ...isolatedEnv(root), PATH: [root, '/bin'].join(path.delimiter) }, () => {
      assert.equal(simctlBackend.resolveSpec({}).build, '23F77 1051.1');
      fs.writeFileSync(plutil, '#!/bin/sh\nexit 1\n');
      assert.equal(simctlBackend.resolveSpec({}).build, undefined);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a fake xcrun that can't run fails the call instead of reaching any other xcrun", async () => {
  const root = tempDir('simctl-broken-fake');
  try {
    const xcrun = fakeXcrun(path.join(root, 'xcrun'));
    const fake = path.join(xcrun.bin, 'xcrun');
    fs.chmodSync(fake, 0o644);
    await withProcessEnv({ ...isolatedEnv(root), PATH: xcrun.searchPath }, () => {
      assert.deepEqual(xcrunsOn(process.env.PATH ?? ''), [fake]);
      assert.throws(() => simctlBackend.list(), DeviceBackendError);
      assert.throws(() => {
        simctlBackend.delete(randomUUID().toUpperCase(), 'refuse');
      }, DeviceBackendError);
    });
    assert.deepEqual(xcrun.deleted(), []);
    assert.equal(fs.existsSync(path.join(root, 'xcrun', 'calls')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a simctl call that runs past its time limit names the command and the limit, and a silent failure keeps its reason', async () => {
  const root = tempDir('simctl-slow');
  try {
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, 'xcrun'),
      '#!/bin/sh\nif [ "$2" = slow ]; then exec /bin/sleep 5; fi\nif [ "$2" = killed ]; then kill -TERM $$; fi\nexit 3\n',
      {
        mode: 0o755,
      },
    );
    await withProcessEnv({ ...isolatedEnv(root), PATH: bin }, () => {
      const began = Date.now();
      assert.throws(
        () => simctl(['slow', '-j', 'runtimes'], 1000),
        (e: unknown) => e instanceof SimctlTimeout && e.message === "xcrun simctl slow -j runtimes didn't finish within 1 s",
      );
      assert.ok(Date.now() - began < 4000);
      assert.throws(
        () => simctl(['list', '-j', 'runtimes']),
        (e: unknown) =>
          e instanceof DeviceBackendError &&
          !(e instanceof SimctlTimeout) &&
          e.message === 'xcrun simctl list -j runtimes failed (exit status 3) with nothing on stderr',
      );
      assert.throws(
        () => simctl(['killed']),
        (e: unknown) =>
          e instanceof DeviceBackendError && e.message === 'xcrun simctl killed failed (signal SIGTERM) with nothing on stderr',
      );
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  'live simctl: the defaults resolve on this Mac and the list sees every simulator',
  { skip: !LIVE && 'set AGENTLANE_LIVE_SIMCTL=1 to run against xcrun simctl' },
  t => {
    useOwnerFolders(t);
    const spec = simctlBackend.resolveSpec({});
    assert.match(spec.deviceTypeName, /^iPhone \d+/);
    assert.match(spec.runtimeName, /^iOS \d+/);
    const listed = simctlBackend.list();
    assert.ok(listed.length > 0);
    for (const d of listed) assert.match(d.id, /^[0-9A-F-]{36}$/);
  },
);
