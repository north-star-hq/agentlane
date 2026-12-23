import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { EXPO_IOS_SCRIPT } from '../../src/project/expo.ts';
import { systemProcesses } from '../../src/processes.ts';
import { readRegistryStatus } from '../../src/registry/registry.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import { alive, METRO, toolchain, until, world, type World } from '../support/up-world.ts';

const LIMIT = { timeout: 90_000 };
const ID = 'com.anonymous.fake';

const EXPO = `const fs = require('node:fs');
const http = require('node:http');
const [command, ...args] = process.argv.slice(2);
const change = (file, edit) => {
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  edit(value);
  fs.writeFileSync(file, JSON.stringify(value));
};
if (command === 'prebuild') {
  fs.appendFileSync(process.env.TRACE, 'prebuild\\n');
  change('package.json', pkg => { pkg.scripts.ios = 'expo run:ios'; });
  change('app.json', app => { app.expo.ios = { bundleIdentifier: '${ID}' }; });
  fs.mkdirSync('ios/Fake.xcworkspace', { recursive: true });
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

const FINGERPRINT = `const fs = require('node:fs');
console.log(JSON.stringify({ hash: 'native-' + fs.readFileSync('app.json', 'utf8').length }));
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
while [ -e "$HOLD" ]; do sleep 0.1; done
if [ -e "$BROKEN" ]; then echo 'error: no such module' >&2; exit 65; fi
app=$derived/Build/Products/Debug-iphonesimulator/Fake.app
mkdir -p "$app"
id=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).expo.ios.bundleIdentifier' "$copy/app.json")
printf %s "$id" >"$app/bundle-id"
echo code >"$app/Fake"
touch "$app/Fake.debug.dylib"
printf '<plist><dict><key>CFBundleExecutable</key><string>Fake</string><key>CFBundleIdentifier</key>\\n<string>%s</string></dict></plist>' "$id" >"$app/Info.plist"
`;

interface Expo {
  w: World;
  env: NodeJS.ProcessEnv;
  trace: () => string[];
  /** Makes the fake xcodebuild wait while it exists, or fail. */
  hold: string;
  broken: string;
}

function bare(t: TestContext, dependencies: Record<string, string> = { 'react-dom': '19', 'react-native-web': '0.21' }): Expo {
  const w = world(t);
  const bin = path.join(w.root, 'bin');
  const executables = { pod: POD, xcodebuild: XCODEBUILD };
  fs.mkdirSync(bin);
  for (const [name, text] of Object.entries(executables)) fs.writeFileSync(path.join(bin, name), text, { mode: 0o755 });
  for (const file of ['agentlane.json', 'metro.mjs', 'server.mjs']) fs.rmSync(path.join(w.project, file));
  const files = {
    '.gitignore': 'node_modules/\n.expo/\n',
    'package.json': JSON.stringify({ scripts: { start: 'expo start' }, dependencies: { expo: '~58.1.5', ...dependencies } }),
    'package-lock.json': '{}',
    'app.json': JSON.stringify({ expo: { name: 'Fake', slug: 'fake' } }),
    'node_modules/expo/package.json': '{}',
    'node_modules/expo/bin/cli.js': EXPO,
    'node_modules/expo/bin/fingerprint.js': FINGERPRINT,
    'node_modules/.bin/expo': '#!/bin/sh\nexec node node_modules/expo/bin/cli.js "$@"\n',
  };
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(w.project, name)), { recursive: true });
    fs.writeFileSync(path.join(w.project, name), content, { mode: 0o755 });
  }
  const at = (name: string) => path.join(w.root, name);
  const env = {
    ...w.deps().env,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    TRACE: at('trace'),
    HOLD: at('hold'),
    BROKEN: at('broken'),
  };
  const trace = () => (fs.existsSync(env.TRACE) ? fs.readFileSync(env.TRACE, 'utf8').trim().split('\n') : []);
  return { w, env, trace, hold: env.HOLD, broken: env.BROKEN };
}

async function run(
  { w, env }: Expo,
  args: string[] = [],
  over: Parameters<World['deps']>[0] = {},
): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const deps = { ...w.deps({ env, ...over }), log: (line: string) => lines.push(line) };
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
    assert.deepEqual(inExpo(w), ['App.app', 'App.key']);
    assert.deepEqual(JSON.parse(written), {
      app: { platform: 'ios', bundleId: ID, launch: 'bundler-pin', output: '.expo/agentlane/App.app' },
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
          name: 'CocoaPods is installed',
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
    assert.equal(inExpo(w).includes('build'), false);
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

test('an iOS build that was killed goes on from where it stopped, after what still runs of it has ended', LIMIT, async t => {
  const expo = bare(t);
  const { w, hold } = expo;
  const lane = path.join(w.root, 'lane');
  const env = { ...expo.env, AGENTLANE_PLATFORM: 'ios', AGENTLANE_DEVICE: 'a-device' };
  const started: ChildProcess[] = [];
  const build = () => {
    const child = spawn('sh', [EXPO_IOS_SCRIPT, 'build', lane], {
      cwd: w.project,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    started.push(child);
    const waits = new Promise(resolve => {
      child.stdout.on('data', (said: Buffer) => {
        if (said.includes('waiting for the iOS build')) resolve(undefined);
      });
    });
    return { pid: child.pid ?? 0, waits, code: new Promise(resolve => child.once('exit', resolve)) };
  };
  t.after(() => {
    for (const { pid } of started) if (pid !== undefined && alive(pid)) process.kill(-pid, 'SIGKILL');
  });
  const compiling = (times: number) => until(() => expo.trace().filter(step => step === 'xcodebuild').length === times, 30_000);

  fs.writeFileSync(hold, '');
  const first = build();
  await compiling(1);
  process.kill(-first.pid, 'SIGKILL');
  await until(() => !alive(first.pid));
  const second = build();
  await compiling(2);
  assert.deepEqual(expo.trace(), ['prebuild', 'pods', 'xcodebuild', 'xcodebuild']);

  const third = build();
  await third.waits;
  fs.rmSync(hold);
  assert.deepEqual(await Promise.all([second.code, third.code]), [0, 0]);
  assert.deepEqual(expo.trace(), ['prebuild', 'pods', 'xcodebuild', 'xcodebuild']);
  assert.deepEqual(inExpo(w), ['App.app', 'App.key']);
});
