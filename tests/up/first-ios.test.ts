import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { systemClock } from '../../src/clock.ts';
import { EXPO_IOS_SCRIPT } from '../../src/project/expo.ts';
import { systemProcesses } from '../../src/processes.ts';
import { resolveOwner } from '../../src/registry/owner.ts';
import { readRegistryStatus, readScreens, Registry } from '../../src/registry/registry.ts';
import type { Lane } from '../../src/registry/types.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import { stopExpoBuild } from '../../src/up/expo-build.ts';
import { laneDir } from '../../src/up/lane-files.ts';
import { parkLane } from '../../src/up/park.ts';
import { tearDownLane } from '../../src/up/release.ts';
import { alive, METRO, sleeper, toolchain, until, world, type World } from '../support/up-world.ts';

const LIMIT = { timeout: 90_000 };
const ID = 'com.anonymous.fake';

const APP_CONFIG = `const fs = require('node:fs');
const path = require('node:path');
module.exports = () => ({
  ...JSON.parse(fs.readFileSync('app.json', 'utf8')).expo,
  ...(fs.existsSync('app.config.js') ? require(path.resolve('app.config.js'))() : {}),
});
`;

const EXPO = `const fs = require('node:fs');
const http = require('node:http');
const appConfig = require('../config.js');
const [command, ...args] = process.argv.slice(2);
const change = (file, edit) => {
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  edit(value);
  fs.writeFileSync(file, JSON.stringify(value));
};
if (command === 'config') appConfig();
else if (command === 'prebuild') {
  fs.appendFileSync(process.env.TRACE, 'prebuild\\n');
  change('package.json', pkg => { pkg.scripts.ios = 'expo run:ios'; });
  change('app.json', app => { app.expo.ios = { bundleIdentifier: '${ID}' }; });
  fs.mkdirSync('ios/Fake.xcworkspace', { recursive: true });
  fs.mkdirSync('ios/Fake');
  fs.writeFileSync('ios/Fake/Info.plist', '<plist version="1.0"><dict><key>EXDevMenuShowsAtLaunch</key><true/></dict></plist>');
  fs.copyFileSync('plugins/widget/Widget.swift', 'ios/Fake/Widget.swift');
} else {
  const port = Number(args[args.lastIndexOf('--port') + 1]);
  http.createServer((req, res) => {
    if (req.url === '/status') return res.end('packager-status:running');
    if (req.headers['expo-platform'] === 'ios')
      return res.end(JSON.stringify({ launchAsset: { url: 'http://192.0.2.1:' + port + '/entry.bundle?platform=ios' } }));
    if (req.url.startsWith('/entry.bundle') && fs.existsSync('broken.js')) {
      res.statusCode = 500;
      return res.end(JSON.stringify({ message: 'Unable to resolve "./gone" from "broken.js"' }));
    }
    res.end('page');
  }).listen(port);
}
`;

/**
 * Like Expo's before 58, it doesn't see the files a plugin copies, leaves out an app config it can't read, and hashes
 * every file of an installed package that has a podspec. Like 58's, it lists a TypeScript plugin as the JavaScript made of it.
 */
const FINGERPRINT = `const { createHash } = require('node:crypto');
const fs = require('node:fs');
while (fs.existsSync(process.env.HOLD + '-key')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
const sha = text => createHash('sha1').update(text).digest('hex');
const sources = [];
const installed = '../../../../node_modules';
for (const name of fs.readdirSync(installed)) {
  const filePath = installed + '/' + name;
  const files = fs.readdirSync(filePath);
  if (!files.some(file => file.endsWith('.podspec'))) continue;
  const hash = sha(files.map(file => fs.readFileSync(filePath + '/' + file)).join());
  sources.push({ type: 'dir', filePath, reasons: ['rncoreAutolinkingIos'], hash });
}
try {
  const contents = JSON.stringify(require('../config.js')());
  sources.push({ type: 'contents', id: 'expoConfig', contents, reasons: ['expoConfig'], hash: sha(contents) });
  const filePath = 'plugins/with-widget.js';
  const typed = 'plugins/with-widget.ts';
  const plugin = fs.readFileSync(fs.existsSync(typed) ? typed : filePath, 'utf8');
  const listed = fs.existsSync(typed) ? { type: 'contents', id: filePath, contents: plugin } : { type: 'file', filePath };
  sources.push({ ...listed, reasons: ['expoConfigPlugins'], hash: sha(plugin) });
} catch (error) {
  console.error(error.message);
}
console.log(JSON.stringify({ sources, hash: sha(JSON.stringify(sources)) }));
`;

const POD = `#!/bin/sh
if [ "$1" = --version ]; then echo 1.0.0; else echo pods >>"$TRACE"; fi
`;

/** Builds react-native-config where it is installed, which writes the env file and the folder of the build into itself. */
const XCODEBUILD = `#!/bin/sh
echo xcodebuild >>"$TRACE"
while [ $# -gt 0 ]; do
  case $1 in
    -derivedDataPath) derived=$2 ;;
    -workspace) copy=$2/../.. ;;
  esac
  shift
done
code=$(cat "$copy/ios/Fake/Widget.swift")
while [ -e "$HOLD" ] || [ -e "$HOLD-$code" ]; do sleep 0.1; done
if [ -e "$BROKEN" ]; then echo 'error: no such module' >&2; exit 65; fi
project=$copy/../../../..
if [ -e "$HOLD-never-steady" ]; then echo again >>"$project/packages/native/Thing.swift"; fi
compiled=$project/node_modules/react-native-config
if [ -d "$compiled" ]; then { echo "$derived"; cat "$copy/.env"; } >"$compiled/GeneratedDotEnv.m"; fi
app=$derived/Build/Products/Debug-iphonesimulator/Fake.app
mkdir -p "$app"
id=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).expo.ios.bundleIdentifier' "$copy/app.json")
printf %s "$id" >"$app/bundle-id"
echo "$code$API_SECRET" >"$app/made-from"
if [ -d "$compiled" ]; then cat "$copy/.env" >"$app/env"; fi
echo code >"$app/Fake"
touch "$app/Fake.debug.dylib"
printf '<plist><dict><key>CFBundleExecutable</key><string>Fake</string><key>CFBundleIdentifier</key>\\n<string>%s</string></dict></plist>' "$id" >"$app/Info.plist"
`;

interface Expo {
  w: World;
  env: NodeJS.ProcessEnv;
  trace: () => string[];
  /** Makes the fake xcodebuild wait while it exists, or one that has the native code named after a dash. */
  hold: string;
  /** The app won't build while it exists. */
  broken: string;
  put: (file: string, text: string) => void;
}

const WIDGET = 'plugins/widget/Widget.swift';

function bare(t: TestContext, dependencies: Record<string, string> = { 'react-dom': '19', 'react-native-web': '0.21' }): Expo {
  const w = world(t);
  const bin = path.join(w.root, 'bin');
  const executables = { pod: POD, xcodebuild: XCODEBUILD };
  fs.mkdirSync(bin);
  for (const [name, text] of Object.entries(executables)) fs.writeFileSync(path.join(bin, name), text, { mode: 0o755 });
  w.sim.installsInto = path.join(w.root, 'installed');
  for (const file of ['agentlane.json', 'metro.mjs', 'server.mjs']) fs.rmSync(path.join(w.project, file));
  const put = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(w.project, file)), { recursive: true });
    fs.writeFileSync(path.join(w.project, file), text, { mode: 0o755 });
  };
  const files = {
    '.gitignore': 'node_modules/\n.expo/\n',
    'package.json': JSON.stringify({ scripts: { start: 'expo start' }, dependencies: { expo: '~58.1.5', ...dependencies } }),
    'package-lock.json': '{}',
    'app.json': JSON.stringify({ expo: { name: 'Fake', slug: 'fake', plugins: ['./plugins/with-widget'] } }),
    'plugins/with-widget.js': '',
    [WIDGET]: 'one',
    'node_modules/expo/package.json': '{}',
    'node_modules/expo/config.js': APP_CONFIG,
    'node_modules/expo/bin/cli.js': EXPO,
    'node_modules/expo/bin/fingerprint.js': FINGERPRINT,
    'node_modules/.bin/expo': '#!/bin/sh\nexec node node_modules/expo/bin/cli.js "$@"\n',
  };
  for (const [name, content] of Object.entries(files)) put(name, content);
  const at = (name: string) => path.join(w.root, name);
  const env = {
    ...w.deps().env,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    TRACE: at('trace'),
    HOLD: at('hold'),
    BROKEN: at('broken'),
  };
  const trace = () => (fs.existsSync(env.TRACE) ? fs.readFileSync(env.TRACE, 'utf8').trim().split('\n') : []);
  return { w, env, trace, hold: env.HOLD, broken: env.BROKEN, put };
}

/** Waits a moment where `up` gives an app seconds to show that it stays up. */
const HURRIED = { now: () => Date.now(), sleep: (ms: number) => systemClock.sleep(Math.min(ms, 250)) };

async function run(
  { w, env }: Expo,
  args: string[] = [],
  over: Parameters<World['deps']>[0] = {},
): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const deps = { ...w.deps({ env, clock: HURRIED, ...over }), log: (line: string) => lines.push(line) };
  const code = await runUpCommand('up', args, deps, text => lines.push(text));
  return { code, text: lines.join('\n') };
}

function contents(w: World): Record<string, string> {
  const listed = spawnSync('git', ['-C', w.project, 'ls-files', '--others', '--exclude-standard'], { encoding: 'utf8' });
  const names = listed.stdout.trim().split('\n');
  return Object.fromEntries(names.map(name => [name, fs.readFileSync(path.join(w.project, name), 'utf8')]));
}

const lanes = (w: World) => readRegistryStatus({ dir: w.state, processes: systemProcesses }).lanes;
const inExpo = (w: World) => fs.readdirSync(path.join(w.project, '.expo/agentlane')).sort();
const builtTimes = (expo: Expo) => expo.trace().filter(step => step === 'xcodebuild').length;

/** What the app on the lane's simulator was built from: its native code, or the env values it has. */
function installed({ w }: Expo, what: 'made-from' | 'env' = 'made-from'): string {
  const container = w.sim.devices.get(lanes(w)[0]?.device?.id ?? '')?.apps.get(ID)?.container ?? '';
  return fs.readFileSync(path.join(container, what), 'utf8').trim();
}

test(
  "up in an Expo project with no config runs its iOS app under the id it was built with, and changes none of the project's files",
  LIMIT,
  async t => {
    const expo = bare(t);
    const { w } = expo;
    const before = contents(w);
    const first = await run(expo);
    assert.equal(first.code, 0, first.text);
    const { 'agentlane.json': written = '', ...rest } = contents(w);
    assert.deepEqual(rest, before);
    assert.deepEqual(inExpo(w), []);
    assert.deepEqual(JSON.parse(written), {
      app: { platform: 'ios', bundleId: ID, launch: 'bundler-pin' },
      web: { service: 'metro' },
      services: {
        metro: {
          type: 'metro',
          start: 'EXPO_NO_TYPESCRIPT_SETUP=1 exec npm run start -- --port "$AGENTLANE_METRO_PORT"',
          ready: { kind: 'http', path: '/status', body: 'packager-status:running' },
          timeoutSeconds: 120,
        },
      },
      hooks: {
        setup: '[ -d node_modules ] || npm ci --no-audit --no-fund || { rm -rf node_modules; exit 1; }',
        build: 'sh "$AGENTLANE_EXPO_IOS" build "$AGENTLANE_LOGS"',
      },
      preconditions: [
        {
          name: 'CocoaPods',
          run: 'command -v pod',
          fix: 'install CocoaPods: brew install cocoapods',
          platforms: ['ios'],
        },
      ],
      buildCache: {
        inputs: [{ kind: 'command', run: 'sh "$AGENTLANE_EXPO_IOS" key', platforms: ['ios'] }],
        cacheableVariants: ['Debug'],
      },
      setup: { signin: 'none', guide: 'open' },
    });
    const udid = lanes(w)[0]?.device?.id ?? '';
    assert.equal(await w.sim.appRunning(udid, ID), true);
    assert.equal(await w.sim.readAppDefault(udid, ID, 'RCT_jsLocation'), `localhost:${String(METRO)}`);

    const again = await run(expo);
    assert.equal(again.code, 0, again.text);
    assert.match(again.text, /build: served from the build cache/);
    assert.match(again.text, /service metro: already running/);
    const web = await run(expo, ['--platform', 'web']);
    assert.equal(web.code, 0, web.text);
    assert.deepEqual(expo.trace(), ['prebuild', 'pods', 'xcodebuild']);
  },
);

const FAILS: [string, (expo: Expo) => void, RegExp][] = [
  [
    "doesn't build",
    ({ broken }) => {
      fs.writeFileSync(broken, '');
    },
    /the build hook exited 65[\s\S]*error: no such module[\s\S]*make the iOS build work/,
  ],
  [
    'has JavaScript that Metro refuses',
    ({ w }) => {
      fs.writeFileSync(path.join(w.project, 'broken.js'), "import './gone';\n");
    },
    /JavaScript doesn't bundle for iOS:\n {2}\| Unable to resolve "\.\/gone" from "broken\.js"/,
  ],
  [
    'ends as it starts',
    ({ w }) => {
      w.sim.crashesOnLaunch = true;
    },
    new RegExp(`${ID} is not running`),
  ],
];

for (const [what, spoil, says] of FAILS) {
  test(`an Expo app that ${what} leaves no config, no lane and nothing of its build, and up says why`, LIMIT, async t => {
    const expo = bare(t);
    const { w } = expo;
    spoil(expo);
    const before = contents(w);
    const ran = await run(expo);
    assert.equal(ran.code, 1, ran.text);
    assert.match(ran.text, says);
    assert.match(ran.text, /wrote no agentlane\.json[\s\S]*released lane/);
    assert.doesNotMatch(ran.text, /the lane stays/);
    assert.deepEqual(contents(w), before);
    assert.deepEqual(inExpo(w), []);
    assert.deepEqual(lanes(w), []);
  });
}

test('another iPhone in an Expo lane gets the app built for it, and the first one keeps the build it has', LIMIT, async t => {
  const expo = bare(t);
  const { w } = expo;
  assert.equal((await run(expo)).code, 0);
  expo.put(WIDGET, 'two');
  const joined = await run(expo, ['--platform', 'ios', '--on', 'tablet']);
  assert.equal(joined.code, 0, joined.text);
  const screens = readScreens(w.state, heldLane(w).id);
  const builtFrom = screens.map(({ name, row }) => {
    const container = w.sim.devices.get(row.device?.id ?? '')?.apps.get(ID)?.container ?? '';
    return `${name} ${fs.readFileSync(path.join(container, 'made-from'), 'utf8').trim()}`;
  });
  assert.deepEqual(builtFrom, ['ios one', 'tablet two']);
  assert.deepEqual(inExpo(w), []);
});

test('a first up that fails leaves the lane it made when another call has added a phone to it meanwhile', LIMIT, async t => {
  const expo = bare(t);
  const { w } = expo;
  fs.writeFileSync(expo.hold, '');
  fs.writeFileSync(expo.broken, '');
  const first = run(expo);
  await compiling(expo, 1);
  const lane = heldLane(w);
  const registry = openRegistry(w);
  t.after(() => {
    registry.close();
  });
  const device = { platform: 'android' } as const;
  await registry.addScreen({ id: lane.id, token: lane.token }, { name: 'seller', device });
  fs.rmSync(expo.hold);
  const failed = await first;
  assert.equal(failed.code, 1, failed.text);
  assert.match(failed.text, new RegExp(`kept lane ${lane.id}: another call added seller to it`));
  assert.equal(registry.screens(lane.id).find(s => s.name === 'seller')?.state, 'running');
});

const NO_XCODE = { ...toolchain(), xcodeVersion: () => Promise.reject(new Error('no developer tools were found')) };

test('where iOS apps cannot be built, an Expo project opens in the browser, and up says what iOS needs', LIMIT, async t => {
  const expo = bare(t);
  const ran = await run(expo, [], { toolchain: NO_XCODE });
  assert.equal(ran.code, 0, ran.text);
  assert.match(ran.text, /in the browser, since it can't build it for iOS here \(Xcode: no developer tools were found\)/);
  const config = JSON.parse(expo.w.read('agentlane.json')) as Record<string, unknown>;
  assert.deepEqual([config.app, config.web], [undefined, { service: 'web' }]);
  assert.deepEqual(expo.trace(), []);
});

test('where an Expo project can start neither on iOS nor in the browser, up refuses, naming both reasons', LIMIT, async t => {
  const expo = bare(t, {});
  const before = contents(expo.w);
  const ran = await run(expo, [], { toolchain: NO_XCODE });
  assert.equal(ran.code, 2, ran.text);
  assert.match(ran.text, /no developer tools were found[\s\S]*it has no react-dom and react-native-web/);
  assert.deepEqual(contents(expo.w), before);
  assert.deepEqual(lanes(expo.w), []);
});

test('up opens an Expo project outside git in the browser, and says what iOS needs', LIMIT, async t => {
  const expo = bare(t);
  fs.renameSync(path.join(expo.w.project, '.git'), path.join(expo.w.root, 'git'));
  const ran = await run(expo);
  assert.equal(ran.code, 0, ran.text);
  assert.match(ran.text, /is in no git repository[\s\S]*For iOS: run git init in/);
  assert.deepEqual(expo.trace(), []);
});

test(
  'an Expo app is built again when the native code its own plugin copies has changed, and not for its JavaScript',
  LIMIT,
  async t => {
    const expo = bare(t);
    assert.equal((await run(expo)).code, 0);
    expo.put(WIDGET, 'two');
    const changed = await run(expo);
    assert.equal(changed.code, 0, changed.text);
    assert.equal(installed(expo), 'two');
    expo.put('App.js', 'edited');
    const edited = await run(expo);
    assert.match(edited.text, /build: served from the build cache/);
    assert.equal(builtTimes(expo), 2);
  },
);

test(
  'native code that changes while up builds an Expo app reaches the simulator, and each build is kept for its own code',
  LIMIT,
  async t => {
    const expo = bare(t);
    fs.writeFileSync(`${expo.hold}-one`, '');
    const upping = run(expo);
    await compiling(expo, 1);
    expo.put(WIDGET, 'two');
    fs.rmSync(`${expo.hold}-one`);
    const ran = await upping;
    assert.equal(ran.code, 0, ran.text);
    assert.match(ran.text, /changed while it was being built, so up builds it again/);
    assert.equal(installed(expo), 'two');
    expo.put(WIDGET, 'one');
    const back = await run(expo);
    assert.match(back.text, /build: served from the build cache/);
    assert.equal(installed(expo), 'one');
  },
);

/** A package of the project's workspace, which is built where it is and not in the copy. */
function workspacePackage({ w, put }: Expo): string {
  put('packages/native/package.json', JSON.stringify({ name: 'native' }));
  put('packages/native/Thing.swift', 'one');
  fs.symlinkSync('../packages/native', path.join(w.project, 'node_modules/native'));
  put('package.json', JSON.stringify({ scripts: { start: 'expo start' }, dependencies: { expo: '~58.1.5', native: '*' } }));
  return 'packages/native/Thing.swift';
}

test(
  "an app is built again when one of the workspace's packages changes under it, and the first one isn't kept for that code",
  LIMIT,
  async t => {
    const expo = bare(t);
    const code = workspacePackage(expo);
    fs.writeFileSync(expo.hold, '');
    const upping = run(expo);
    await compiling(expo, 1);
    expo.put(code, 'two');
    fs.rmSync(expo.hold);
    const ran = await upping;
    assert.equal(ran.code, 0, ran.text);
    assert.equal(builtTimes(expo), 2);
    expo.put(code, 'one');
    const back = await run(expo);
    assert.equal(back.code, 0, back.text);
    assert.equal(builtTimes(expo), 3);
  },
);

test(
  'an app whose every build changes the code it is built from still gets to the simulator, after two builds',
  LIMIT,
  async t => {
    const expo = bare(t);
    workspacePackage(expo);
    fs.writeFileSync(`${expo.hold}-never-steady`, '');
    const ran = await run(expo);
    assert.equal(ran.code, 0, ran.text);
    assert.equal(builtTimes(expo), 2);
  },
);

test(
  'an app with react-native-config is built once for each .env, though that package writes into its own folder as it is built',
  LIMIT,
  async t => {
    const expo = bare(t);
    expo.put('node_modules/react-native-config/package.json', JSON.stringify({ name: 'react-native-config', version: '1.7.2' }));
    expo.put('node_modules/react-native-config/react-native-config.podspec', 'ios/ReactNativeConfig/BuildDotenvConfig.rb');
    const steps: [string, number][] = [
      ['API_URL=one', 1],
      ['API_URL=one\nEXPO_PUBLIC_PORT=2', 1],
      ['API_URL=two', 2],
    ];
    for (const [env, times] of steps) {
      expo.put('.env', env);
      const ran = await run(expo);
      assert.equal(ran.code, 0, ran.text);
      assert.equal(installed(expo, 'env'), env.split('\n')[0]);
      assert.equal(builtTimes(expo), times, env);
    }
  },
);

test("an app that another Xcode built isn't taken for this one's", LIMIT, async t => {
  const expo = bare(t);
  assert.equal((await run(expo)).code, 0);
  expo.put(WIDGET, 'two');
  assert.equal(await builds(t, expo, laneDir(expo.w.state, heldLane(expo.w).id)).build().code, 0);
  const upgraded = { ...toolchain(), xcodeVersion: () => Promise.resolve('Xcode 27.0') };
  const ran = await run(expo, [], { toolchain: upgraded });
  assert.equal(ran.code, 0, ran.text);
  assert.equal(builtTimes(expo), 3);
});

test('exec --devices gives its command the app that up built, from the build cache or without it', LIMIT, async t => {
  const expo = bare(t);
  for (const args of [[], ['--no-cache']]) {
    const upped = await run(expo, args);
    assert.equal(upped.code, 0, upped.text);
    const lines: string[] = [];
    const deps = { ...expo.w.deps({ env: expo.env, clock: HURRIED }), log: (line: string) => lines.push(line) };
    const command = ['--devices', '1', '--', 'sh', '-c', 'cp "$AGENTLANE_APP/made-from" given'];
    assert.equal(await runUpCommand('exec', command, deps, () => undefined), 0, lines.join('\n'));
    assert.equal(expo.w.read('given').trim(), 'one');
    fs.rmSync(path.join(expo.w.project, 'given'));
  }
  assert.equal(builtTimes(expo), 2);
});

test(
  'up stops before it builds when the project has got an ios folder of its own, and says how to have it built',
  LIMIT,
  async t => {
    const expo = bare(t);
    assert.equal((await run(expo)).code, 0);
    expo.put('ios/Fake/AppDelegate.swift', 'my own');
    const refused = await run(expo);
    assert.equal(refused.code, 3, refused.text);
    assert.match(
      refused.text,
      /ios is the project's own native code[\s\S]*add \/ios to .*\.gitignore[\s\S]*in hooks\.build in .*agentlane\.json/,
    );
    assert.equal(builtTimes(expo), 1);
    fs.appendFileSync(path.join(expo.w.project, '.gitignore'), '/ios\n');
    assert.equal((await run(expo)).code, 0);
  },
);

test(
  "the build has the variables of the project's start script, and up neither prints nor writes one that may be a secret",
  LIMIT,
  async t => {
    const expo = bare(t);
    const start = { scripts: { start: 'API_SECRET=hunter2hunter2 expo start' }, dependencies: { expo: '~58.1.5' } };
    expo.put('package.json', JSON.stringify(start));
    const ran = await run(expo);
    assert.equal(ran.code, 0, ran.text);
    assert.equal(installed(expo), 'onehunter2hunter2');
    assert.doesNotMatch(ran.text, /hunter2/);
    assert.doesNotMatch(expo.w.read('agentlane.json'), /hunter2/);
  },
);

const XCODE = await toolchain().xcodeVersion();

interface Builds {
  lane: string;
  build: () => { cut: () => Promise<void>; cutAlone: () => Promise<void>; interrupt: () => void; code: Promise<unknown> };
}

/** The build hook of a lane as `up` runs it, below a process that stands for that up and can be cut off with it or alone. */
function builds(t: TestContext, { w, env }: Expo, lane = path.join(w.root, 'lane')): Builds {
  const given = { ...env, AGENTLANE_PLATFORM: 'ios', AGENTLANE_DEVICE: 'a-device', AGENTLANE_EXPO_IOS_XCODE: XCODE };
  t.after(() => stopExpoBuild(lane, { notes: [], problems: [] }));
  const build = () => {
    const up = ['-c', 'sh "$0" build "$1"; exit $?', EXPO_IOS_SCRIPT, lane];
    const child = spawn('sh', up, { cwd: w.project, env: given, detached: true, stdio: 'ignore' });
    const pid = child.pid ?? 0;
    const killed = (target: number) => () => {
      process.kill(target, 'SIGKILL');
      return until(() => !alive(pid));
    };
    return {
      cut: killed(-pid),
      cutAlone: killed(pid),
      interrupt: () => process.kill(-pid, 'SIGINT'),
      code: new Promise(resolve => child.once('exit', resolve)),
    };
  };
  return { lane, build };
}

const compiling = (expo: Expo, times: number) => until(() => builtTimes(expo) === times, 30_000);

/** The processes that build an iOS app for this project, which outlive the `up` that started them. */
function workers({ w }: Expo): number[] {
  const listed = spawnSync('ps', ['-Aww', '-o', 'pid=', '-o', 'command='], { encoding: 'utf8' }).stdout.split('\n');
  return listed.filter(line => line.includes('expo-ios.sh work') && line.includes(w.root)).map(line => Number.parseInt(line, 10));
}

test(
  'one iOS build serves every up that comes for its code, whichever were cut off and however, until its lanes let it go',
  LIMIT,
  async t => {
    const expo = bare(t);
    const { lane, build } = builds(t, expo);
    const other = builds(t, expo, path.join(expo.w.root, 'other-lane'));
    fs.writeFileSync(expo.hold, '');
    const first = build();
    await compiling(expo, 1);
    await first.cut();
    const second = build();
    await until(() => inExpo(expo.w).length === 2, 20_000);
    await second.cutAlone();
    const third = build();
    const elsewhere = other.build();
    const joined = path.join(expo.w.project, '.expo/agentlane', inExpo(expo.w)[0] ?? '', 'for');
    await until(() => fs.readdirSync(joined).some(link => link.startsWith('other-lane.')), 20_000);
    fs.rmSync(expo.hold);
    assert.equal(await third.code, 0);
    assert.equal(await build().code, 0);
    await stopExpoBuild(lane, { notes: [], problems: [] });
    assert.equal(await elsewhere.code, 0);
    assert.equal(await other.build().code, 0);
    assert.deepEqual(expo.trace(), ['prebuild', 'pods', 'xcodebuild']);
    await stopExpoBuild(other.lane, { notes: [], problems: [] });
    assert.deepEqual(inExpo(expo.w), []);
  },
);

test('an up whose iOS build is taken from under it builds the app again', LIMIT, async t => {
  const expo = bare(t);
  fs.writeFileSync(expo.hold, '');
  const up = builds(t, expo).build();
  await compiling(expo, 1);
  const running = workers(expo);
  fs.rmSync(path.join(expo.w.project, '.expo/agentlane'), { recursive: true });
  for (const pid of running) process.kill(pid, 'SIGKILL');
  fs.rmSync(expo.hold);
  assert.equal(await up.code, 0);
  assert.equal(builtTimes(expo), 2);
});

test("a build that another session's up left in the same folder keeps its files out of this one's", LIMIT, async t => {
  const expo = bare(t);
  fs.writeFileSync(`${expo.hold}-one`, '');
  fs.writeFileSync(`${expo.hold}-two`, '');
  const other = builds(t, expo).build();
  await compiling(expo, 1);
  await other.cut();
  const [worker = 0] = workers(expo);
  expo.put(WIDGET, 'two');
  const upping = run(expo);
  await compiling(expo, 2);
  fs.rmSync(`${expo.hold}-one`);
  await until(() => !alive(worker), 20_000);
  fs.rmSync(`${expo.hold}-two`);
  const ran = await upping;
  assert.equal(ran.code, 0, ran.text);
  assert.equal(installed(expo), 'two');
});

function openRegistry(w: World): Registry {
  const { processes, ports, devices, clock } = w.deps();
  return Registry.open({ dir: w.state, processes, ports, devices, clock });
}

function heldLane(w: World): Lane {
  const registry = openRegistry(w);
  const lane = registry.find(resolveOwner(w.deps().env, systemProcesses), w.project);
  registry.close();
  assert.ok(lane);
  return lane;
}

async function parked(w: World, lane: Lane): Promise<void> {
  const registry = openRegistry(w);
  const outcome = await parkLane(w.deps(), registry, { ref: lane, park: null }, Date.now() + 60_000);
  registry.close();
  assert.equal(outcome.kind, 'parked');
}

const ENDS: [string, (expo: Expo, lane: Lane) => Promise<unknown>][] = [
  ['its lane is released', ({ w }, lane) => tearDownLane(w.deps(), w.state, lane)],
  ['its lane is parked', ({ w }, lane) => parked(w, lane)],
  [
    'the cache has what up needs now',
    async expo => {
      expo.put(WIDGET, 'one');
      assert.match((await run(expo)).text, /build: served from the build cache/);
    },
  ],
];

for (const [when, end] of ENDS) {
  test(`an iOS build that nobody waits for ends when ${when}`, LIMIT, async t => {
    const expo = bare(t);
    const { w } = expo;
    assert.equal((await run(expo)).code, 0);
    const lane = heldLane(w);
    expo.put(WIDGET, 'two');
    fs.writeFileSync(expo.hold, '');
    const left = builds(t, expo, laneDir(w.state, lane.id)).build();
    await compiling(expo, 2);
    await left.cut();
    assert.notDeepEqual(workers(expo), []);
    await end(expo, lane);
    assert.deepEqual(workers(expo), []);
    assert.deepEqual(inExpo(w), []);
  });
}

test('an iOS build that was done when its lane was parked is there for the up that wakes the lane', LIMIT, async t => {
  const expo = bare(t);
  const { w } = expo;
  assert.equal((await run(expo)).code, 0);
  const lane = heldLane(w);
  expo.put(WIDGET, 'two');
  assert.equal(await builds(t, expo, laneDir(w.state, lane.id)).build().code, 0);
  await parked(w, lane);
  const woken = await run(expo);
  assert.equal(woken.code, 0, woken.text);
  assert.equal(installed(expo), 'two');
  assert.equal(builtTimes(expo), 2);
});

test(
  'an iOS build that failed after its up was cut off is told to the next up, and the one after builds again',
  LIMIT,
  async t => {
    const expo = bare(t);
    const { w } = expo;
    assert.equal((await run(expo)).code, 0);
    expo.put(WIDGET, 'two');
    fs.writeFileSync(expo.hold, '');
    fs.writeFileSync(expo.broken, '');
    const left = builds(t, expo, laneDir(w.state, heldLane(w).id)).build();
    await compiling(expo, 2);
    await left.cut();
    fs.rmSync(expo.hold);
    await until(() => workers(expo).length === 0, 20_000);
    const told = await run(expo);
    assert.equal(told.code, 1, told.text);
    assert.match(told.text, /error: no such module/);
    assert.equal(builtTimes(expo), 2);
    fs.rmSync(expo.broken);
    const again = await run(expo);
    assert.equal(again.code, 0, again.text);
    assert.equal(installed(expo), 'two');
  },
);

test('an iOS build that was killed itself is made again by the next up', LIMIT, async t => {
  const expo = bare(t);
  const { build } = builds(t, expo);
  fs.writeFileSync(expo.hold, '');
  const cut = build();
  await compiling(expo, 1);
  await cut.cut();
  for (const pid of workers(expo)) process.kill(pid, 'SIGKILL');
  const again = build();
  await compiling(expo, 2);
  fs.rmSync(expo.hold);
  assert.equal(await again.code, 0);
});

/** Kills the process that works out a key for the lane whose files are in `lane`, once it has copied the project. */
async function cutInCopy(expo: Expo, lane: string): Promise<void> {
  const { w, env, hold } = expo;
  fs.writeFileSync(`${hold}-key`, '');
  const cut = spawn('sh', [EXPO_IOS_SCRIPT, 'key'], {
    cwd: w.project,
    env: { ...env, AGENTLANE_LOGS: lane },
    detached: true,
    stdio: 'ignore',
  });
  const copies = () => inExpo(w).map(copy => path.join(w.project, '.expo/agentlane', copy, 'app/plugins/with-widget.js'));
  await until(() => fs.existsSync(path.join(w.project, '.expo/agentlane')) && copies().some(copy => fs.existsSync(copy)), 20_000);
  process.kill(-(cut.pid ?? 0), 'SIGKILL');
  await until(() => !alive(cut.pid ?? 0));
  fs.rmSync(`${hold}-key`);
}

const CLEARS: [string, (expo: Expo, lane: string) => unknown][] = [
  ['its lane is released', (_, lane) => stopExpoBuild(lane, { notes: [], problems: [] })],
  ['another up comes', expo => key(expo)],
];

for (const [when, clear] of CLEARS) {
  test(`the copy of the project that a killed up left goes when ${when}`, LIMIT, async t => {
    const expo = bare(t);
    const lane = path.join(expo.w.root, 'lane');
    await cutInCopy(expo, lane);
    assert.equal(inExpo(expo.w).length, 1);
    await clear(expo, lane);
    assert.deepEqual(inExpo(expo.w), []);
  });
}

function key({ w, env }: Expo, variables: Record<string, string> = {}): { code: number | null; key: string; said: string } {
  const ran = spawnSync('sh', [EXPO_IOS_SCRIPT, 'key'], { cwd: w.project, env: { ...env, ...variables }, encoding: 'utf8' });
  return { code: ran.status, key: ran.stdout.trim(), said: ran.stderr };
}

test('the key of an Expo app changes with the native code Expo misses, and not with its JavaScript', LIMIT, t => {
  const expo = bare(t);
  const { w, put } = expo;
  const inPackage = workspacePackage(expo);
  fs.appendFileSync(path.join(w.project, '.gitignore'), '*.plist\n');
  const edits: [string, boolean][] = [
    ['src/App.js', false],
    ['plugins/widget/names.txt', true],
    [inPackage, true],
    ['GoogleService-Info.plist', true],
  ];
  for (const [file, counts] of edits) {
    const before = key(expo);
    assert.match(before.key, /^[0-9a-f]{32}$/, before.said);
    put(file, 'edited');
    assert.equal(key(expo).key !== before.key, counts, file);
  }
});

const PLUGIN = 'plugins/with-widget.js';
const READS_URL = 'module.exports = c => ({ ...c, url: process.env.API_URL });';
const ENV_VALUES: [string, { plugin: string; code: string; name: string }, boolean][] = [
  ['no plugin reads', { plugin: PLUGIN, code: 'module.exports = c => c;', name: 'API_URL' }, false],
  ["the project's own plugin reads", { plugin: PLUGIN, code: READS_URL, name: 'API_URL' }, true],
  ['its plugin in TypeScript reads', { plugin: 'plugins/with-widget.ts', code: READS_URL, name: 'API_URL' }, true],
  ['a file its plugin loads reads', { plugin: PLUGIN, code: "const { url } = require('../config/api');", name: 'API_URL' }, true],
  ['Expo puts in the JavaScript', { plugin: PLUGIN, code: READS_URL, name: 'EXPO_PUBLIC_URL' }, false],
  [
    'Expo puts in the JavaScript and a plugin reads',
    { plugin: PLUGIN, code: 'module.exports = c => ({ ...c, url: process.env.EXPO_PUBLIC_URL });', name: 'EXPO_PUBLIC_URL' },
    true,
  ],
];

for (const [what, { plugin, code, name }, counts] of ENV_VALUES) {
  test(`an env value that ${what} ${counts ? 'gets' : "doesn't get"} an app of its own`, LIMIT, t => {
    const expo = bare(t);
    expo.put('config/api.js', 'exports.url = process.env.API_URL;');
    fs.rmSync(path.join(expo.w.project, PLUGIN));
    expo.put(plugin, code);
    expo.put('.env.local', `${name}=http://localhost:4001`);
    const before = key(expo);
    assert.match(before.key, /^[0-9a-f]{32}$/, before.said);
    expo.put('.env.local', `${name}=http://localhost:4002`);
    assert.equal(key(expo).key !== before.key, counts);
  });
}

const TAKES_BY_NAME = "module.exports = c => ({ ...c, url: process.env['API_' + 'URL'] });";
const FROM_THE_SHELL: [string, string][] = [
  ['by destructuring', 'const { API_URL: url } = process.env; module.exports = c => ({ ...c, url });'],
  ['in brackets', "module.exports = c => ({ ...c, url: process.env['API_URL'] });"],
  ['under a name it works out', TAKES_BY_NAME],
  ['through a name for the process', 'const p = process; module.exports = c => ({ ...c, url: p.env.API_URL });'],
  [
    'after a pattern with a quote in it',
    "const quote = /'/; const { API_URL: url } = process.env; module.exports = c => ({ ...c, name: 'a b', url });",
  ],
];

const HANDED_ON = [
  'export const env = process.env;',
  'export const env: any = process.env;',
  'export const { env } = process;',
  'export class Config { static env = process.env; }',
  'export = process.env;',
];

for (const helper of HANDED_ON) {
  test(`a variable that a plugin reads in another file than its helper's \`${helper}\` gets an app of its own`, LIMIT, t => {
    const expo = bare(t);
    expo.put('plugins/env.js', helper);
    expo.put(PLUGIN, "import { env } from './env'; export default c => ({ ...c, url: env.API_URL });");
    const of = (url: string) => {
      expo.put('.env.local', `API_URL=${url}`);
      return key(expo).key;
    };
    const one = of('http://localhost:4001');
    assert.match(one, /^[0-9a-f]{32}$/);
    assert.notEqual(of('http://localhost:4002'), one);
  });
}

const IN_A_PACKAGE: [string, string, string][] = [
  [
    'exports the environment',
    'exports.env = process.env;',
    "const { env } = require('@acme/env'); module.exports = c => ({ ...c, url: env.API_URL });",
  ],
  [
    'reads the variable by its name',
    'exports.url = process.env.API_URL;',
    "const { url } = require('@acme/env'); module.exports = c => ({ ...c, url });",
  ],
];

for (const [how, helper, code] of IN_A_PACKAGE) {
  test(`a variable that a plugin takes from a workspace package that ${how} gets an app of its own`, LIMIT, t => {
    const expo = bare(t);
    expo.put('packages/env/index.js', helper);
    expo.put('packages/env/package.json', JSON.stringify({ name: '@acme/env', main: 'index.js' }));
    fs.mkdirSync(path.join(expo.w.project, 'node_modules/@acme'), { recursive: true });
    fs.symlinkSync('../../packages/env', path.join(expo.w.project, 'node_modules/@acme/env'));
    expo.put(PLUGIN, code);
    const [one, other] = ['http://localhost:4001', 'http://localhost:4002'].map(url => key(expo, { API_URL: url }).key);
    assert.match(one ?? '', /^[0-9a-f]{32}$/);
    assert.notEqual(other, one);
  });
}

test("a plugin that only writes the word process gets one app for every value of the shell's variables", LIMIT, t => {
  const expo = bare(t);
  expo.put(
    PLUGIN,
    "const { cwd } = process; module.exports = c => ({ ...c, step: 'post-process', swift: `// process it's ${cwd()}` });",
  );
  const [one, other] = ['http://localhost:4001', 'http://localhost:4002'].map(url => key(expo, { API_URL: url }).key);
  assert.match(one ?? '', /^[0-9a-f]{32}$/);
  assert.equal(other, one);
});

for (const [how, code] of FROM_THE_SHELL) {
  test(`a variable of the shell that a plugin reads ${how} gets an app of its own`, LIMIT, t => {
    const expo = bare(t);
    expo.put(PLUGIN, code);
    const of = (url: string) => key(expo, { API_URL: url }).key;
    const one = of('http://localhost:4001');
    assert.match(one, /^[0-9a-f]{32}$/);
    assert.notEqual(of('http://localhost:4002'), one);
    assert.equal(of('http://localhost:4001'), one);
  });
}

test(
  'an app whose plugin takes the environment without naming a variable is built once for each lane, and up says why',
  LIMIT,
  async t => {
    const expo = bare(t);
    expo.put(PLUGIN, TAKES_BY_NAME);
    const first = await run(expo);
    assert.equal(first.code, 0, first.text);
    assert.match(
      first.text,
      /Other lanes can't use this build, because plugins\/with-widget\.js:1 takes the environment without/,
    );
    const again = await run(expo);
    assert.match(again.text, /build: served from the build cache/);
    assert.equal(builtTimes(expo), 1);
    const other = sleeper();
    t.after(() => other.kill());
    const elsewhere = await run(expo, [], { env: { ...expo.env, AGENTLANE_OWNER_PID: String(other.pid) } });
    assert.equal(elsewhere.code, 0, elsewhere.text);
    assert.equal(builtTimes(expo), 2);
  },
);

for (const fails of [false, true]) {
  test(
    `the copy of the project goes when an iOS build that nobody waits for any more ${fails ? 'fails' : 'is done'}`,
    LIMIT,
    async t => {
      const expo = bare(t);
      expo.put('.env.local', 'API_SECRET=hunter2');
      fs.writeFileSync(expo.hold, '');
      if (fails) fs.writeFileSync(expo.broken, '');
      const { build } = builds(t, expo);
      const left = build();
      await compiling(expo, 1);
      await left.cut();
      fs.rmSync(expo.hold);
      await until(() => workers(expo).length === 0, 20_000);
      const kept = fs.readdirSync(path.join(expo.w.project, '.expo/agentlane'), { recursive: true, encoding: 'utf8' });
      assert.deepEqual(
        kept.filter(file => /(?:^|\/)(?:\.env\.local|app\.json|made-from\.json)$/.test(file)),
        [],
      );
      assert.equal(await build().code, fails ? 65 : 0);
      assert.equal(builtTimes(expo), 1);
    },
  );
}

test("the copy an iOS build runs on has the project's env files, and nothing else that git ignores", LIMIT, async t => {
  const expo = bare(t);
  const { w, put } = expo;
  fs.appendFileSync(path.join(w.project, '.gitignore'), '.env*\ndist/\n.claude/worktrees/\n');
  put('.env.local', 'NAME=mine');
  put('dist/app.js', '');
  put('.claude/worktrees/other/.env.local', 'NAME=theirs');
  spawnSync('git', ['init', '-q', path.join(w.project, 'nested')]);
  put('nested/index.js', '');
  fs.writeFileSync(expo.hold, '');
  builds(t, expo).build();
  await compiling(expo, 1);
  const [build = ''] = inExpo(w);
  const copied = fs.readdirSync(path.join(w.project, '.expo/agentlane', build, 'app'), { recursive: true, encoding: 'utf8' });
  assert.deepEqual(copied.filter(file => path.extname(file) !== '').sort(), [
    '.env.local',
    'app.json',
    'package-lock.json',
    'package.json',
    'plugins/widget/Widget.swift',
    'plugins/with-widget.js',
  ]);
});

const UNFIT: [string, string, RegExp][] = [
  [
    'reads a file outside its folder',
    "module.exports = () => require('../outside.js');",
    /reads something that isn't in the copy/,
  ],
  [
    'changes with the clock',
    'module.exports = () => ({ extra: { built: new Date().toISOString().slice(0, 10) } });',
    /the app config gives extra\.built another value as time passes[\s\S]*Pin it/,
  ],
];

for (const [what, config, says] of UNFIT) {
  test(`an iOS build whose app config ${what} says so before it starts`, LIMIT, async t => {
    const expo = bare(t);
    fs.writeFileSync(path.join(expo.w.root, 'outside.js'), 'module.exports = {};');
    expo.put('app.config.js', config);
    const ran = await run(expo);
    assert.equal(ran.code, 1, ran.text);
    assert.match(ran.text, says);
    assert.deepEqual(expo.trace(), []);
  });
}

test(
  "a development client is built with its menu closed, except where the project's Info.plist says otherwise",
  { ...LIMIT, skip: process.platform !== 'darwin' && 'plutil is a macOS tool' },
  async t => {
    const expo = bare(t);
    expo.put('node_modules/expo-dev-client/package.json', '{}');
    fs.writeFileSync(expo.hold, '');
    builds(t, expo).build();
    await compiling(expo, 1);
    const [build = ''] = inExpo(expo.w);
    const plist = path.join(expo.w.project, '.expo/agentlane', build, 'work/ios/Fake/Info.plist');
    const read = spawnSync('plutil', ['-convert', 'json', '-o', '-', plist], { encoding: 'utf8' });
    assert.deepEqual(JSON.parse(read.stdout), {
      EXDevMenuIsOnboardingFinished: true,
      EXDevMenuShowsAtLaunch: true,
      EXDevMenuShowFloatingActionButton: false,
    });
  },
);

test('a Ctrl-C in up ends the iOS build it started', LIMIT, async t => {
  const expo = bare(t);
  fs.writeFileSync(expo.hold, '');
  const cancelled = builds(t, expo).build();
  await compiling(expo, 1);
  cancelled.interrupt();
  await cancelled.code;
  assert.deepEqual(workers(expo), []);
  assert.deepEqual(inExpo(expo.w), []);
});

test(
  "an iOS build ends with its lane when its worktree is gone, whatever the folder was called and the caller's locale is",
  LIMIT,
  async t => {
    const expo = bare(t);
    const project = path.join(expo.w.root, 'José');
    fs.renameSync(expo.w.project, project);
    const { lane, build } = builds(t, { ...expo, w: { ...expo.w, project } });
    fs.writeFileSync(expo.hold, '');
    const cut = build();
    await compiling(expo, 1);
    await cut.cut();
    fs.renameSync(project, `${project}-gone`);
    const { LC_ALL } = process.env;
    t.after(() => (LC_ALL === undefined ? delete process.env.LC_ALL : (process.env.LC_ALL = LC_ALL)));
    process.env.LC_ALL = 'C';
    const said = { notes: [] as string[], problems: [] as string[] };
    await stopExpoBuild(lane, said);
    assert.deepEqual(said.problems, []);
    assert.deepEqual(workers(expo), []);
  },
);
