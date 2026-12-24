import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { BIN, printAs } from '../../src/name.ts';
import { printCommandsFor } from '../../src/printed.ts';
import { forPlatform, parseProjectConfig } from '../../src/project/config.ts';
import type { ProjectPlatform } from '../../src/project/config.ts';
import type { Platform } from '../../src/devices/backend.ts';
import type { LaneScreen } from '../../src/registry/screens.ts';
import type { LaneInfo } from '../../src/registry/types.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import { renderDoctor, type DoctorReport } from '../../src/up/doctor.ts';
import { freshPortFixes } from '../../src/up/right-code.ts';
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

/**
 * What doctor, run in the project's folder `from`, says of its scripts on a lane up for `platform`, with a phone of each
 * platform in `beside` too, as `detail | fix`.
 */
function said(dir: string, platform: ProjectPlatform, from = '.', beside: readonly Platform[] = []): Record<string, string> {
  const file = path.join(dir, 'agentlane.json');
  const config = forPlatform(parseProjectConfig(JSON.parse(fs.readFileSync(file, 'utf8')), file), platform);
  const lane = {
    id: 'lane',
    worktree: dir,
    device: DEVICES[platform],
    ports: config.services.map(({ name, type }, i) => ({ service: name, type, port: WEB_PORT + i })),
    resources: [],
  } as unknown as LaneInfo;
  const screens = [...(platform === 'web' ? [] : [platform]), ...beside].map(name => ({
    name,
    platform: name,
    row: { device: DEVICES[name] },
  })) as unknown as LaneScreen[];
  const checks = scriptChecks({ HOME: '/home/me' }, path.join(dir, from), config, lane, screens);
  assert.ok(checks.every(c => c.ok && (c.warning ?? false) === c.name.startsWith('script ')));
  return Object.fromEntries(checks.map(c => [c.name.replace(/^script /, ''), `${c.detail} | ${c.fix}`]));
}

/** Makes commands print as they do for a doctor that `script` runs in `cwd`. */
function startedBy(t: TestContext, script: string, cwd: string): void {
  t.after(() => {
    printAs(BIN);
  });
  printCommandsFor({ cwd, script, args: ['doctor'], env: {} });
}

function assertSaid(found: Record<string, string>, expected: Record<string, RegExp>): void {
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
      health: 'sh scripts/health.sh',
      open: 'scripts/booted.sh',
      again: 'sh scripts/booted.sh',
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
      emulator: 'adb -e install app.apk',
      named: 'react-native run-ios --simulator="iPhone SE (3rd generation)"',
      rooted: 'sh scripts/rooted.sh',
      predev: 'wrangler types',
      seed: 'curl -X POST http://localhost:8787/seed',
      held: 'adb -s emulator-5580 install app.apk',
    },
    {
      'api.mjs': 'createServer(serve).listen(Number(process.env.PORT ?? 4100));',
      'scripts/booted.sh': BOOTED_SH,
      'scripts/rooted.sh': 'set -e\ncd "$(dirname "$0")/.."\nBASE_URL=http://localhost:3000 npx playwright test\n',
      'scripts/health.sh': 'URL="http://localhost:3000"\nsleep 1\ncurl -sf "$URL/health"\n',
    },
    {
      services: {
        web: WEB,
        api: { type: 'api', start: 'PORT=$AGENTLANE_API_PORT exec node api.mjs', ready: READY },
        worker: { type: 'api', start: 'wrangler dev --port $AGENTLANE_WORKER_PORT', ready: READY },
      },
    },
  );
  const port = "use AGENTLANE_WEB_PORT for the port there, keeping 3000 as the default when it isn't set, then run ";
  const device = (old: string) => `use AGENTLANE_DEVICE there, keeping ${old} as the default when it isn't set, then run `;
  const expected = {
    e2e: new RegExp(`^package\\.json:5 sets BASE_URL to http://localhost:3000, .* \\| ${port}\\S+ exec -- npm run e2e$`),
    cy: /^package\.json:6 opens http:\/\/127\.0\.0\.1:3000, /,
    through: /^package\.json:7 sets BASE_URL /,
    health: /^scripts\/health\.sh:1 opens http:\/\/localhost:3000, /,
    open: new RegExp(`^scripts/booted\\.sh:6, 7 aims simctl at "booted", .*; again runs it too \\| ${device('booted')}`),
    own: /runs ~\/\.maestro\/bin\/maestro, .* \| call plain maestro there when AGENTLANE_DEVICE is set, keeping ~\/\.maestro/,
    serial: new RegExp(`aims adb at emulator-5554, .* \\| ${device('emulator-5554')}`),
    ios: /^package\.json:16 runs expo run:ios, which picks an iOS simulator of its own \| run \S+ up --platform ios instead, /,
    phone: /picks iPhone 16, /,
    android: /runs react-native run-android, .* \| run \S+ up instead, /,
    api: /^package\.json:19 opens localhost:4100, .* \| use AGENTLANE_API_PORT for the port there, keeping 4100 /,
    unit: /on the simulator name=iPhone 16, .* \| use id=AGENTLANE_DEVICE there, keeping name=iPhone 16 /,
    emulator: / runs adb -e, .* \| use -s AGENTLANE_DEVICE there, keeping -e as the default /,
    named: / picks iPhone SE \(3rd generation\), not this lane's device \| run \S+ up --platform ios instead, /,
    rooted: /^scripts\/rooted\.sh:3 sets BASE_URL to http:\/\/localhost:3000, /,
    seed: / opens http:\/\/localhost:8787, .* \| use AGENTLANE_WORKER_PORT for the port there, /,
    'scripts that drive a device': /: run \S+ exec -- npm run flows, and install the same way \| $/,
  };
  assertSaid(said(dir, 'android'), expected);
  const ios = said(dir, 'ios');
  assert.match(ios.ios ?? '', /\| run \S+ up instead, /);
  assert.match(ios.serial ?? '', /then run \S+ exec --platform android -- npm run serial$/);
  assert.match(ios.held ?? '', /aims adb at emulator-5580, not at this lane's emulator/);
  for (const [first, second] of [
    ['ios', 'android'],
    ['android', 'ios'],
  ] as const) {
    const both = said(dir, first, '.', [second]);
    assert.match(both.serial ?? '', /then run \S+ exec --on android -- npm run serial$/);
    assert.match(both.phone ?? '', /\| run \S+ up --platform ios instead, /);
    assert.equal(both.held, undefined, `the ${second} phone beside the ${first} one was taken for another lane's`);
  }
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
      vitest: 'NEXTAUTH_URL=http://localhost:3000 vitest run',
      jest: 'jest --testURL=http://localhost:3000',
      wait: 'wait-on http://localhost:3000',
      types: 'openapi-typescript http://localhost:3000/openapi.json -o api.ts',
      form: 'curl -d http://localhost:3000 https://example.com/',
      desktop: 'concurrently "npm run dev" "wait-on http://localhost:3000 && electron ."',
      ci: 'start-server-and-test dev http://localhost:3000 "cypress run --config baseUrl=http://localhost:3000"',
      background: 'npm run dev & sleep 5; curl http://localhost:3000',
      prehealth: 'docker compose up -d',
      health: 'curl http://localhost:3000',
      served: 'cd e2e && BASE_URL=http://localhost:3000 playwright test',
      fallback: 'BASE_URL=${AGENTLANE_WEB_URL:-http://localhost:3000} playwright test',
      port: 'curl http://localhost:$AGENTLANE_WEB_PORT/ http://localhost:${PORT:-3000}/',
      remote: 'curl https://example.com/?next=http://localhost:3000',
      say: 'echo open http://localhost:3000',
      start: 'expo start --dev-client',
      prebuild: 'expo prebuild',
      mine: 'expo run:ios --device "$AGENTLANE_DEVICE"',
      chosen: 'react-native run-ios --simulator "$SIMULATOR"',
      beside: 'sh e2e/run.sh',
      patched: '~/maestro/bin/maestro --device "$AGENTLANE_DEVICE" test .maestro',
      sibling: 'cd ../backend && maestro test .maestro',
      contained: 'docker compose exec web curl http://localhost:3000/',
      flow: 'maestro --device "$AGENTLANE_DEVICE" test .maestro',
      cloud: 'maestro cloud app.apk .maestro',
      wrapped: 'agentlane exec -- maestro test .maestro',
      devices: 'adb devices',
      compile: "xcodebuild build -destination 'generic/platform=iOS Simulator'",
      safe: 'sh scripts/safe.sh',
    },
    {
      'scripts/safe.sh': SAFE_SH,
      'e2e/run.sh': 'cd "$(dirname "$0")"\nBASE_URL=http://localhost:3000 npx playwright test\n',
      'e2e/playwright.config.ts': "export default {\n  webServer: { command: 'npm run dev', port: 3000 },\n};\n",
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
  for (const platform of ['ios', 'android', 'web'] as const) assert.deepEqual(said(dir, platform), {}, platform);
});

test("the scripts of the workspace package a service runs are read too, and another package's are not", t => {
  const e2e = JSON.stringify({ name: '@shop/web', scripts: { dev: 'next dev', e2e: 'curl http://localhost:3000' } }, null, 2);
  const files = {
    'node_modules/.bin/agentlane': '',
    'pnpm-lock.yaml': '',
    'pnpm-workspace.yaml': 'packages:\n  - apps/*\n',
    'apps/web/package.json': e2e,
    'apps/docs/package.json': e2e.replace('@shop/web', 'docs').replace('e2e', 'docs'),
  };
  const starts = [
    ...['pnpm --filter @shop/web dev', 'cd apps/web && npm run dev', 'npm --prefix apps/web run dev', 'npm run dev -w apps/web'],
    ...['npm run dev --workspace=@shop/web', 'pnpm dev --filter @shop/web', 'turbo run dev --filter=@shop/web'],
  ];
  for (const start of starts) {
    const dir = project({ dev: 'vite' }, files, { services: { web: { ...WEB, start } } });
    const installed = path.join(dir, 'node_modules/agentlane/dist/cli.js');
    startedBy(t, installed, dir);
    const top = / then run node_modules\/\.bin\/agentlane exec -- sh -c 'cd apps\/web && pnpm run e2e'$/;
    assertSaid(said(dir, 'web'), { e2e: top });
    startedBy(t, installed, path.join(dir, 'apps/web'));
    const nested = /^apps\/web\/package\.json:5 opens .* then run npx -y agentlane exec -- pnpm run e2e$/;
    assertSaid(said(dir, 'web', 'apps/web'), { e2e: nested });
  }
});

test('in a project with no install, every command about its scripts and ports starts as the doctor that prints it did', t => {
  const names = Array.from({ length: 7 }, (_, i) => `check${String(i)}`);
  const own = { e2e: 'curl http://localhost:3000', ios: 'expo run:ios', flows: 'maestro test a.yaml' };
  const dir = project({ dev: 'next dev', ...own });
  const npx = path.join(fs.realpathSync(tempDir('npx')), '_npx', '0123456789abcdef');
  fs.mkdirSync(npx, { recursive: true });
  fs.writeFileSync(path.join(npx, 'package.json'), JSON.stringify({ _npx: { packages: ['agentlane@next'] } }));
  startedBy(t, path.join(npx, BIN), dir);
  assertSaid(said(dir, 'web'), {
    e2e: / then run npx -y agentlane@next exec -- npm run e2e$/,
    ios: /run npx -y agentlane@next up --platform ios instead/,
    'scripts that drive a device': /run npx -y agentlane@next exec --platform ios -- npm run flows \| $/,
  });
  const checks = names.map(name => ({ name: `script ${name}`, ok: true, warning: true, detail: '', fix: '' }));
  assert.match(
    renderDoctor({ ok: true, lane: 'lane', checks }),
    /2 more scripts go around the lane: check5, check6\n +fix: npx -y agentlane@next doctor --json has/,
  );
  assert.match(
    freshPortFixes([1]).join('\n'),
    /^npx -y agentlane@next release {3}\(then npx -y agentlane@next up, [\s\S]*then npx -y agentlane@next up\)$/,
  );
});

test('doctor stays ready when scripts go around the lane, prints a few of them, one line for those that only need exec, and every warning with --json', async t => {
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
    /^ok {4}scripts that drive a device: .* run (\S+) exec --platform ios -- npm run flows, and smoke the same way; run \1 exec --platform android -- npm run install$/;
  assert.ok(lines.some(said => line.test(said)));
  assert.match(lines.at(-3) ?? '', /^warn {2}4 more scripts go around the lane: check5, check6, check7, check8$/);
  assert.equal(lines.filter(line => line.startsWith('warn  script ')).length, 5);
  const report = JSON.parse(await doctor('--json')) as DoctorReport;
  assert.deepEqual(
    report.checks.filter(c => c.name.startsWith('script ')).map(c => c.name),
    names.map(name => `script ${name}`),
  );
});
