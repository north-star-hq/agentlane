import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { systemClock } from '../../src/clock.ts';
import { EXPO_IOS_SCRIPT } from '../../src/project/expo.ts';
import { systemProcesses } from '../../src/processes.ts';
import { resolveOwner } from '../../src/registry/owner.ts';
import { readRegistryStatus, Registry } from '../../src/registry/registry.ts';
import type { Lane } from '../../src/registry/types.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import { stopExpoBuild } from '../../src/up/expo-build.ts';
import { laneDir } from '../../src/up/lane-files.ts';
import { parkLane } from '../../src/up/park.ts';
import { tearDownLane } from '../../src/up/release.ts';
import { alive, METRO, toolchain, until, world, type World } from '../support/up-world.ts';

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

/** Like Expo's, it doesn't see the files a plugin copies, and leaves out an app config it can't read. */
const FINGERPRINT = `const { createHash } = require('node:crypto');
const fs = require('node:fs');
const sha = text => createHash('sha1').update(text).digest('hex');
const sources = [];
try {
  const contents = JSON.stringify(require('../config.js')());
  sources.push({ type: 'contents', id: 'expoConfig', contents, reasons: ['expoConfig'], hash: sha(contents) });
  const filePath = 'plugins/with-widget.js';
  sources.push({ type: 'file', filePath, reasons: ['expoConfigPlugins'], hash: sha(fs.readFileSync(filePath)) });
} catch (error) {
  console.error(error.message);
}
console.log(JSON.stringify({ sources, hash: sha(JSON.stringify(sources)) }));
`;

const POD = `#!/bin/sh
if [ "$1" = --version ]; then echo 1.0.0; else echo pods >>"$TRACE"; fi
`;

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
app=$derived/Build/Products/Debug-iphonesimulator/Fake.app
mkdir -p "$app"
id=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).expo.ios.bundleIdentifier' "$copy/app.json")
printf %s "$id" >"$app/bundle-id"
echo "$code$API_SECRET" >"$app/made-from"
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

/** The native code that the app on the lane's simulator was built from. */
function installed({ w }: Expo, udid = lanes(w)[0]?.device?.id ?? ''): string {
  const container = w.sim.devices.get(udid)?.apps.get(ID)?.container ?? '';
  return fs.readFileSync(path.join(container, 'made-from'), 'utf8').trim();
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
      setup: { database: 'none', signin: 'none', guide: 'open' },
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

interface Builds {
  lane: string;
  build: () => { cut: () => Promise<void>; cutAlone: () => Promise<void>; interrupt: () => void; code: Promise<unknown> };
}

/** The build hook of a lane as `up` runs it, below a process that stands for that up and can be cut off with it or alone. */
function builds(t: TestContext, { w, env }: Expo, lane = path.join(w.root, 'lane')): Builds {
  const given = { ...env, AGENTLANE_PLATFORM: 'ios', AGENTLANE_DEVICE: 'a-device' };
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
    await until(() => fs.existsSync(path.join(other.lane, 'expo-ios')), 20_000);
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

test('an iOS build is refused when a package it compiles has changed under it', LIMIT, async t => {
  const expo = bare(t);
  expo.put('packages/native/package.json', JSON.stringify({ name: 'native' }));
  expo.put('packages/native/Thing.swift', 'one');
  fs.symlinkSync('../packages/native', path.join(expo.w.project, 'node_modules/native'));
  expo.put('package.json', JSON.stringify({ scripts: { start: 'expo start' }, dependencies: { expo: '~58.1.5', native: '*' } }));
  const { build } = builds(t, expo);
  fs.writeFileSync(expo.hold, '');
  const building = build();
  await compiling(expo, 1);
  expo.put('packages/native/Thing.swift', 'two');
  fs.rmSync(expo.hold);
  assert.equal(await building.code, 1);
});

function key({ w, env }: Expo): { code: number | null; key: string; said: string } {
  const ran = spawnSync('sh', [EXPO_IOS_SCRIPT, 'key'], { cwd: w.project, env, encoding: 'utf8' });
  return { code: ran.status, key: ran.stdout.trim(), said: ran.stderr };
}

test('the key of an Expo app changes with the native code Expo misses, and not with its JavaScript', LIMIT, t => {
  const expo = bare(t);
  const { w, put } = expo;
  put('packages/native/package.json', JSON.stringify({ name: 'native' }));
  put('packages/native/Thing.swift', 'one');
  fs.symlinkSync('../packages/native', path.join(w.project, 'node_modules/native'));
  put('package.json', JSON.stringify({ dependencies: { native: '*' } }));
  fs.appendFileSync(path.join(w.project, '.gitignore'), '*.plist\n');
  const edits: [string, boolean][] = [
    ['src/App.js', false],
    ['plugins/widget/names.txt', true],
    ['packages/native/Thing.swift', true],
    ['GoogleService-Info.plist', true],
  ];
  for (const [file, counts] of edits) {
    const before = key(expo);
    assert.match(before.key, /^[0-9a-f]{32}$/, before.said);
    put(file, 'edited');
    assert.equal(key(expo).key !== before.key, counts, file);
  }
});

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
    'gives another result each time',
    'module.exports = () => ({ extra: { now: process.hrtime() } });',
    /another result each time it is read/,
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

test('an iOS build left in a worktree that is gone ends too', LIMIT, async t => {
  const expo = bare(t);
  const { lane, build } = builds(t, expo);
  fs.writeFileSync(expo.hold, '');
  const cut = build();
  await compiling(expo, 1);
  await cut.cut();
  fs.renameSync(expo.w.project, `${expo.w.project}-gone`);
  const said = { notes: [] as string[], problems: [] as string[] };
  await stopExpoBuild(lane, said);
  assert.deepEqual(said.problems, []);
  assert.deepEqual(workers(expo), []);
});
