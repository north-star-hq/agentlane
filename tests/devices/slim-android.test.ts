import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseAppDeclares, planEmulator, SLIMMABLE_PACKAGES, usedPackages } from '../../src/devices/slim-android.ts';

/** As `dumpsys package` prints an app on Android 16, cut to what shows its features and what could be taken for it. */
const DUMPSYS = `Packages:
  Package [com.example.fake] (4bcbd96):
    appId=10201
    forceQueryable=false
    queriesPackages=[com.android.vending, com.google.android.apps.photos]
    queriesIntents=[Intent { act=android.intent.action.SENDTO dat=smsto: }, Intent { act=android.intent.action.VIEW dat=https://*/... typ=image/* }]
    declared permissions:
      com.example.fake.PERMISSION: prot=signature
    requested permissions:
      android.permission.INTERNET
      android.permission.RECORD_AUDIO
      android.permission.ACCESS_FINE_LOCATION: restricted=true
    install permissions:
      android.permission.CALL_PHONE: granted=true
    User 0: installed=true
`;

test("an app's permissions and queries keep on the preinstalled apps it needs", () => {
  const uses = usedPackages(parseAppDeclares(DUMPSYS));
  assert.deepEqual(uses, [
    { feature: 'speech', sign: 'RECORD_AUDIO' },
    { feature: 'messages', sign: 'smsto' },
    { feature: 'photos', sign: 'com.google.android.apps.photos' },
  ]);
  const { off } = planEmulator(['push', 'calls'], uses, true);
  for (const needed of ['tts', 'apps.messaging', 'apps.photos', 'dialer'])
    assert.equal(off.has(`com.google.android.${needed}`), false, `${needed} is off`);
  assert.equal(off.has('com.google.android.as'), true, 'what the app has no sign of using is off');
});

test('the apps that sign-in, web views, push, typing and permission prompts run on are never turned off', () => {
  for (const pkg of [
    'com.google.android.gms',
    'com.google.android.gsf',
    'com.google.android.webview',
    'com.android.chrome',
    'com.google.android.inputmethod.latin',
    'com.google.android.permissioncontroller',
    'com.google.android.photopicker',
    'com.google.android.apps.nexuslauncher',
  ])
    assert.equal(SLIMMABLE_PACKAGES.has(pkg), false, pkg);
});
