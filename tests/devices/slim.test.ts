import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { readAppFacts } from '../../src/devices/app-facts.ts';
import { writeServicesOff } from '../../src/devices/services-off.ts';
import { FEATURES, memoryOfServices, planSlim, SLIMMABLE, usedFeatures } from '../../src/devices/slim.ts';
import type { Keep } from '../../src/devices/slim.ts';
import { machO, writeBundle } from '../support/mach-o.ts';
import { tempDir } from '../support/fakes.ts';

const IOS_26 = 'com.apple.CoreSimulator.SimRuntime.iOS-26-5';

test("an app's entitlements, linked frameworks, extensions and Info.plist keep on the services it needs", t => {
  const dir = tempDir('slim');
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const app = writeBundle(path.join(dir, 'Fake.app'), 'Fake', machO(['UIKit', 'Contacts'], ['aps-environment']));
  fs.writeFileSync(path.join(app, 'Fake.debug.dylib'), machO(['StoreKit']));
  writeBundle(path.join(app, 'PlugIns', 'Widget.appex'), 'Widget', machO(['WidgetKit']));
  fs.writeFileSync(path.join(app, 'Info.plist'), '<plist><dict><key>NSAppleMusicUsageDescription</key></dict></plist>');
  fs.writeFileSync(path.join(app, 'OnDemandResources.plist'), '<plist><dict/></plist>');

  const uses = usedFeatures(readAppFacts(app));
  assert.deepEqual(uses.map(u => u.feature).sort(), ['contacts', 'music', 'on-demand-resources', 'purchases', 'push', 'widgets']);
  const { off } = planSlim(IOS_26, [], uses);
  for (const needed of [
    'com.apple.apsd',
    'com.apple.storekitd',
    'com.apple.contactsd',
    'com.apple.chronod',
    'com.apple.medialibraryd',
    'com.apple.appstored',
  ])
    assert.equal(off.has(needed), false, `${needed} is off`);
  assert.equal(off.has('com.apple.healthd'), true, 'what the app has no sign of using is off');
});

test('the services a simulator breaks or crawls without are never turned off', () => {
  for (const label of [
    'com.apple.gamed',
    'com.apple.assistantd',
    'com.apple.sharingd',
    'com.apple.assetsd',
    'com.apple.swcd',
    'com.apple.nanoregistrylaunchd',
    'com.apple.mobiletimerd',
    'com.apple.routined',
    'com.apple.dmd',
  ])
    assert.equal(SLIMMABLE.has(label), false, label);
});

test('a runtime before iOS 18.5 and a project that keeps all run every service', () => {
  assert.equal(planSlim('com.apple.CoreSimulator.SimRuntime.iOS-18-4', [], []).full, 'forgets');
  assert.equal(planSlim('com.apple.CoreSimulator.SimRuntime.iOS-18-4', [], []).off.size, 0);
  assert.ok(planSlim('com.apple.CoreSimulator.SimRuntime.iOS-18-5', [], []).off.size > 100);
  assert.equal(planSlim(IOS_26, 'all', []).off.size, 0);
});

test('a simulator never counts for less memory than one was measured to take', () => {
  const count = (keep: Keep) => memoryOfServices([...planSlim(IOS_26, keep, []).off]);
  assert.ok(count([]) >= 1535, 'driven by Maestro with no feature on');
  assert.ok(count(FEATURES) >= 3423, 'idle with every feature on');
  assert.equal(count('all'), 4000);
});

test("turning services off and on again leaves the simulator's own launchd entries as they were", t => {
  const folders = tempDir('services');
  t.after(() => {
    fs.rmSync(folders, { recursive: true, force: true });
  });
  const file = path.join(folders, 'com.apple.CoreSimulator.SimDevice.UDID', 'disabled.plist');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(
    file,
    '<plist version="1.0"><dict><key>com.apple.nanonewscd</key><false/><key>com.example.own</key><true/></dict></plist>',
  );
  const among = new Set(['com.apple.apsd', 'com.apple.healthd']);
  const lint = () => {
    const text = fs.readFileSync(file, 'utf8');
    return [...text.matchAll(/<key>([^<]+)<\/key>\s*<(true|false)\/>/g)].map(m => `${m[1] ?? ''} ${m[2] ?? ''}`).sort();
  };
  writeServicesOff('UDID', among, among, folders);
  assert.deepEqual(lint(), [
    'com.apple.apsd true',
    'com.apple.healthd true',
    'com.apple.nanonewscd false',
    'com.example.own true',
  ]);
  writeServicesOff('UDID', new Set(['com.apple.healthd']), among, folders);
  assert.deepEqual(lint(), ['com.apple.healthd true', 'com.apple.nanonewscd false', 'com.example.own true']);
  writeServicesOff('UDID', new Set(), among, folders);
  assert.deepEqual(lint(), ['com.apple.nanonewscd false', 'com.example.own true']);
});
