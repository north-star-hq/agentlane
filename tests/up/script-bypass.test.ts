import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { forPlatform, parseProjectConfig } from '../../src/project/config.ts';
import type { ProjectPlatform } from '../../src/project/config.ts';
import type { LaneInfo } from '../../src/registry/types.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import type { DoctorCheck, DoctorReport } from '../../src/up/doctor.ts';
import { scriptChecks } from '../../src/up/script-bypass.ts';
import { up } from '../../src/up/up.ts';
import { tempDir } from '../support/fakes.ts';
import { CONFIG, failures, OPTIONS, world } from '../support/up-world.ts';

const READY = { kind: 'http', path: '/' };
const WEB_PORT = 41300;

const WEB = { type: 'web', start: 'npm run dev', ready: READY };

function project(
  scripts: Record<string, string>,
  files: Record<string, string> = {},
  more: Record<string, unknown> = {},
): string {
  const dir = path.join(fs.realpathSync(tempDir('scripts')), 'shop');
  const all = { 'package.json': `${JSON.stringify({ name: 'shop', scripts }, null, 2)}\n`, ...files };
  for (const [name, text] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text, { mode: 0o755 });
  }
  const config = {
    app: { platform: 'ios', bundleId: 'com.example.shop', launch: 'hook', android: { output: 'app.apk' } },
    web: { service: 'web' },
    services: { web: WEB },
    hooks: { launch: 'true' },
    driver: {},
    ...more,
  };
  fs.writeFileSync(path.join(dir, 'agentlane.json'), JSON.stringify(config));
  return dir;
}

const DEVICES = {
  ios: { platform: 'ios', id: 'LANE-UDID', name: 'lane-sim', serial: null },
  android: { platform: 'android', id: 'lane-emu', name: 'lane-emu', serial: 'emulator-5580' },
  web: null,
};

/** What doctor says of each script on a lane up for `platform`, as `where and what | fix`. */
function warnings(dir: string, platform: ProjectPlatform): Record<string, string> {
  const file = path.join(dir, 'agentlane.json');
  const config = forPlatform(parseProjectConfig(JSON.parse(fs.readFileSync(file, 'utf8')), file), platform);
  const lane = {
    id: 'lane',
    worktree: dir,
    device: DEVICES[platform],
    ports: config.services.map(({ name, type }, i) => ({ service: name, type, port: WEB_PORT + i })),
    resources: [],
  } as unknown as LaneInfo;
  const checks = scriptChecks({ HOME: '/home/me' }, config, lane);
  assert.ok(checks.every(c => c.ok && (c.warning ?? false) === (c.script === 'goes-around')));
  const kind = (c: DoctorCheck) => (c.script === 'needs-exec' ? 'exec: ' : '');
  return Object.fromEntries(checks.map(c => [c.name.replace('script ', ''), `${kind(c)}${c.detail} | ${c.fix}`]));
}

function assertWarns(found: Record<string, string>, expected: Record<string, RegExp>): void {
  assert.deepEqual(Object.keys(found).sort(), Object.keys(expected).sort());
  for (const [name, pattern] of Object.entries(expected)) assert.match(found[name] ?? '', pattern, name);
}

const BOOTED_SH = `#!/bin/sh
# xcrun simctl launch booted com.example.shop
if [ -n "$CI" ]; then
  xcrun simctl boot booted
fi
xcrun simctl install booted Shop.app &&
  xcrun simctl launch booted com.example.shop
`;

test('each script that goes around the lane is named with its line, what it reaches and what to do, on the platform it needs', () => {
  const dir = project(
    {
      dev: 'next dev',
      e2e: 'BASE_URL=http://localhost:3000 playwright test',
      cy: 'cypress run --config baseUrl=http://127.0.0.1:3000',
      through: 'cross-env BASE_URL=http://localhost:3000 npm run plain',
      plain: 'playwright test',
      wait: 'sh scripts/wait.sh',
      smoke: 'node scripts/smoke.mjs http://localhost:3000',
      open: 'scripts/booted.sh',
      again: 'npm run dev && sh scripts/booted.sh',
      flows: 'maestro test .maestro',
      own: '~/.maestro/bin/maestro test .maestro',
      install: 'adb install app.apk',
      serial: 'adb -s emulator-5554 install app.apk',
      ios: 'expo run:ios',
      phone: 'npx expo run:ios --device "iPhone 16"',
      android: 'react-native run-android',
      api: 'curl -f localhost:4100/health',
      unit: "xcodebuild test -destination 'platform=iOS Simulator,name=iPhone 16'",
      inside: 'agentlane exec -- npm run ios',
    },
    {
      'api.mjs': 'createServer(serve).listen(Number(process.env.PORT ?? 4100));',
      'scripts/booted.sh': BOOTED_SH,
      'scripts/wait.sh': 'URL="http://localhost:3000"\nuntil curl -sf "$URL/health"; do sleep 1; done\n',
    },
    { services: { web: WEB, api: { type: 'api', start: 'PORT=$AGENTLANE_API_PORT exec node api.mjs', ready: READY } } },
  );
  const expected = {
    e2e: /^package\.json:5 sets BASE_URL to http:\/\/localhost:3000, .* \| write \$\{AGENTLANE_WEB_PORT:-3000\} .* exec -- npm run e2e$/,
    cy: /^package\.json:6 opens http:\/\/127\.0\.0\.1:3000, /,
    through: /^package\.json:7 sets BASE_URL /,
    wait: /^scripts\/wait\.sh:1 opens http:\/\/localhost:3000, /,
    smoke: /^package\.json:10 opens /,
    open: /^scripts\/booted\.sh:6, 7 aims simctl at "booted", .*; again runs it too \| write "\$AGENTLANE_DEVICE" in place of booted, then run /,
    flows:
      /^exec: package\.json:13 runs maestro on whichever device it finds, unless exec runs it \| run \S+ exec -- npm run flows$/,
    own: /runs ~\/\.maestro\/bin\/maestro, .* \| call it as plain maestro, /,
    install:
      /^exec: package\.json:15 runs adb with no device named, .* \| run \S+ release, then \S+ exec --platform android -- npm run install$/,
    serial: /aims adb at emulator-5554, .* \| write "\$AGENTLANE_DEVICE" in its place, /,
    ios: /^package\.json:17 runs expo run:ios, which picks an iOS simulator of its own \| run \S+ up instead, /,
    phone: /picks iPhone 16, /,
    android: /runs react-native run-android, .* \| run \S+ release, then \S+ up --platform android instead, /,
    api: /^package\.json:20 opens localhost:4100, .* \| write \$\{AGENTLANE_API_PORT:-4100\} in place of 4100, /,
    unit: /on the simulator iPhone 16, .* \| pass -destination "platform=iOS Simulator,id=\$AGENTLANE_DEVICE", /,
  };
  assertWarns(warnings(dir, 'ios'), expected);
  const android = warnings(dir, 'android');
  assert.match(android.install ?? '', /, unless exec runs it \| run \S+ exec -- npm run install$/);
  assert.match(android.android ?? '', /\| run \S+ up --platform android instead, /);
});

const SAFE_SH = `#!/bin/sh
UDID="\${1:-booted}"
xcrun simctl launch "$UDID" com.example.shop
UDID=$(xcrun simctl list devices booted | head -1)
URL=http://localhost:3000
[ -n "$AGENTLANE_WEB_URL" ] && URL=$AGENTLANE_WEB_URL
curl "$URL/health"
cat <<USAGE
curl http://localhost:3000
USAGE
if [ -z "$AGENTLANE_DEVICE" ]; then
  adb install app.apk
else
  adb -s "$AGENTLANE_DEVICE" install app.apk
fi
by_hand() {
  maestro test .maestro
}
[ -n "$CI" ] || expo run:ios
`;

test('a script that is right in the lane, or whose target its text alone leaves open, gets no warning', () => {
  const dir = project(
    {
      dev: 'next dev -p 3000',
      build: 'NEXTAUTH_URL=http://localhost:3000 next build',
      test: 'playwright test',
      unit: 'DATABASE_URL=postgres://localhost:5432/shop vitest run',
      traced: 'OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 vitest run',
      backend: 'API_URL=http://localhost:4000 playwright test',
      mail: 'curl -f http://localhost:8025/api/messages',
      stub: 'curl -f http://localhost:3900/ping',
      desktop: 'concurrently "vite --port 3000" "wait-on http://localhost:3000 && electron ."',
      fallback: 'BASE_URL=${AGENTLANE_WEB_URL:-http://localhost:3000} playwright test',
      port: 'curl http://localhost:$AGENTLANE_WEB_PORT/ http://localhost:${PORT:-3000}/',
      remote: 'curl https://example.com/?next=http://localhost:3000',
      say: 'echo open http://localhost:3000',
      start: 'expo start --dev-client',
      prebuild: 'expo prebuild',
      mine: 'expo run:ios --device "$AGENTLANE_DEVICE"',
      patched: '~/maestro/bin/maestro --device "$AGENTLANE_DEVICE" test .maestro',
      sibling: 'cd ../backend && maestro test .maestro',
      contained: 'docker compose exec web curl http://localhost:3000/',
      flow: 'maestro --device "$AGENTLANE_DEVICE" test .maestro',
      cloud: 'maestro cloud app.apk .maestro',
      wrapped: 'agentlane exec -- npm run flows',
      flows: 'maestro test .maestro',
      relaunch: 'sh scripts/relaunch.sh',
      devices: 'adb devices',
      compile: "xcodebuild build -destination 'generic/platform=iOS Simulator'",
      safe: 'sh scripts/safe.sh',
    },
    {
      'scripts/safe.sh': SAFE_SH,
      'scripts/relaunch.sh': '[ -n "$AGENTLANE_LANE" ] || exec agentlane exec -- "$0" "$@"\nmaestro test .maestro\n',
      '../backend/api.mjs': 'createServer(serve).listen(process.env.PORT ?? 4000);',
      'stub.mjs': 'createServer(serve).listen(process.env.PORT ?? 3900);',
    },
    {
      services: {
        web: WEB,
        stub: { type: 'api', start: 'node stub.mjs', ready: READY },
        backend: { type: 'api', start: 'cd ../backend && node api.mjs', ready: READY },
      },
      shared: { stub: { start: 'PORT=3900 node stub.mjs', stop: 'true', ready: 'true' } },
    },
  );
  for (const platform of ['ios', 'android', 'web'] as const) assert.deepEqual(warnings(dir, platform), {}, platform);
});

test("the scripts of the workspace package a service runs are read too, and another package's are not", () => {
  const e2e = JSON.stringify({ name: '@shop/web', scripts: { dev: 'next dev', e2e: 'curl http://localhost:3000' } }, null, 2);
  const files = {
    'pnpm-lock.yaml': '',
    'pnpm-workspace.yaml': 'packages:\n  - apps/*\n',
    'apps/web/package.json': e2e,
    'apps/docs/package.json': e2e.replace('@shop/web', 'docs').replace('e2e', 'docs'),
  };
  for (const start of ['pnpm --filter @shop/web dev', 'cd apps/web && npm run dev', 'npm --prefix apps/web run dev']) {
    const found = warnings(project({ dev: 'vite' }, files, { services: { web: { ...WEB, start } } }), 'web');
    assertWarns(found, { e2e: /^apps\/web\/package\.json:5 opens .* pnpm run e2e in apps\/web$/ });
  }
});

test('doctor stays ready when scripts go around the lane, prints a few of them, one line for those that only need exec, and all with --json', async t => {
  const w = world(t);
  const server = `require('node:http').createServer((q, r) => r.end('ok')).listen(process.env.AGENTLANE_SITE_PORT, '127.0.0.1');`;
  fs.writeFileSync(path.join(w.project, 'site.cjs'), server);
  w.write({
    app: { ...CONFIG.app, launch: 'hook' },
    hooks: { launch: 'true' },
    driver: {},
    web: {},
    services: { site: { type: 'web', start: 'exec npm run --silent dev', ready: READY, timeoutSeconds: 10 } },
  });
  const names = Array.from({ length: 9 }, (_, i) => `check${String(i)}`);
  const scripts = Object.fromEntries(names.map(name => [name, 'curl http://localhost:3000']));
  const onDevice = { flows: 'maestro test a.yaml', smoke: 'maestro test b.yaml', install: 'adb install app.apk' };
  fs.writeFileSync(
    path.join(w.project, 'package.json'),
    JSON.stringify({ scripts: { dev: 'node site.cjs --port 3000', ...onDevice, ...scripts } }, null, 2),
  );
  const result = await up(w.deps(), { ...OPTIONS, platform: 'web' });
  assert.equal(result.doctor.ok, true, failures(result));
  const doctor = async (...args: string[]) => {
    const out: string[] = [];
    assert.equal(await runUpCommand('doctor', args, w.deps(), text => out.push(text)), 0, out.join(''));
    return out.join('');
  };
  const lines = (await doctor()).trimEnd().split('\n');
  assert.equal(lines.at(-1), 'ready');
  const line =
    /^ok {4}scripts that drive a device: .* flows, smoke: run \S+ exec --platform ios -- npm run <name>; install: run \S+ exec --platform android -- npm run install$/;
  assert.match(lines.at(-2) ?? '', line);
  assert.match(lines.at(-4) ?? '', /^warn {2}4 more scripts go around the lane: check5, check6, check7, check8$/);
  assert.equal(lines.filter(line => line.startsWith('warn  script ')).length, 5);
  const report = JSON.parse(await doctor('--json')) as DoctorReport;
  assert.deepEqual(
    report.checks.filter(c => c.script).map(c => [c.name, c.script, c.warning ?? false]),
    [
      ...names.map(name => [`script ${name}`, 'goes-around', true]),
      ...Object.keys(onDevice).map(name => [`script ${name}`, 'needs-exec', false]),
    ],
  );
});
