import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { HOOK_LOCALE, hookLocale, laneEnvironment, laneVariables, hookEnvironment } from '../../src/hooks/env.ts';
import { HookFailed, runHook } from '../../src/hooks/run.ts';
import { forApp, parseProjectConfig } from '../../src/project/config.ts';
import type { Lane } from '../../src/registry/types.ts';
import { tempDir } from '../support/fakes.ts';

const LANE: Lane = {
  id: '1a2b3c4d',
  token: 'secret-token',
  owner: { kind: 'process', process: { pid: 1, start: 'x' }, sessionId: null, threadId: null },
  ownerKey: 'process:1',
  projectRoot: '/repo',
  worktree: '/repo/wt',
  createdAt: 0,
  lastUsedAt: 0,
  lastAction: 'claim',
  device: {
    platform: 'ios',
    id: 'FC2D4835-7AE5-4CEC-B354-DFE87A10A760',
    name: 'agentlane-pool-abcdef',
    deviceType: 't',
    deviceTypeName: 'iPhone 17',
    runtime: 'r',
    runtimeName: 'iOS 26.5',
    serial: null,
  },
  ports: [
    { service: 'metro', type: 'metro', port: 41100 },
    { service: 'backend', type: 'api', port: 41200 },
    { service: 'admin-web', type: 'web', port: 41300 },
  ],
  processes: [],
  resources: [],
  browser: null,
};

test("the lane's variables name the device, every service port, and a type alias when one service has that type", () => {
  assert.deepEqual(laneVariables(LANE, null, '/state/lanes/1a2b3c4d'), {
    AGENTLANE_LANE: '1a2b3c4d',
    AGENTLANE_LANE_TOKEN: 'secret-token',
    AGENTLANE_WORKTREE: '/repo/wt',
    AGENTLANE_PLATFORM: 'ios',
    AGENTLANE_DEVICE: 'FC2D4835-7AE5-4CEC-B354-DFE87A10A760',
    AGENTLANE_METRO_PORT: '41100',
    AGENTLANE_BACKEND_PORT: '41200',
    AGENTLANE_ADMIN_WEB_PORT: '41300',
    AGENTLANE_API_PORT: '41200',
    AGENTLANE_WEB_PORT: '41300',
    AGENTLANE_LOGS: '/state/lanes/1a2b3c4d',
    AGENTLANE_EVIDENCE: '/state/lanes/1a2b3c4d/evidence',
  });
  const twoApis = { ...LANE, ports: [...LANE.ports, { service: 'search', type: 'api', port: 41201 }] };
  assert.equal(
    laneVariables(twoApis, null, null).AGENTLANE_API_PORT,
    undefined,
    'an alias for two api services would be a guess',
  );
});

test("for an app of apps, a type's variable is the port of the app's own bundler or website, and of no other app's", () => {
  const ready = { kind: 'http', path: '/' };
  const phone = { platform: 'ios', launch: 'bundler-pin' };
  const config = parseProjectConfig(
    {
      apps: {
        shop: { service: 'shop' },
        admin: { service: 'admin' },
        kitchen: { ...phone, bundleId: 'com.example.kitchen', bundler: 'kitchen-metro' },
        native: { ...phone, bundleId: 'com.example.native', launch: 'hook' },
      },
      services: {
        shop: { type: 'web', start: 's', ready },
        admin: { type: 'web', start: 's', ready },
        'kitchen-metro': { type: 'metro', start: 's', ready },
        'courier-metro': { type: 'metro', start: 's', ready },
      },
      hooks: { launch: 'l' },
    },
    '/repo/wt/agentlane.json',
  );
  const ports = [
    { service: 'shop', type: 'web', port: 41300 },
    { service: 'admin', type: 'web', port: 41301 },
    { service: 'kitchen-metro', type: 'metro', port: 41100 },
  ];
  const seen = ['shop', 'admin', 'kitchen', 'native'].map(name => {
    const vars = laneVariables({ ...LANE, ports }, forApp(config, name), null);
    return [vars.AGENTLANE_APP_NAME, vars.AGENTLANE_WEB_PORT, vars.AGENTLANE_METRO_PORT];
  });
  assert.deepEqual(seen, [
    ['shop', '41300', undefined],
    ['admin', '41301', undefined],
    ['kitchen', undefined, '41100'],
    ['native', undefined, undefined],
  ]);
});

test("an app's own ports are in its variables also beside services called web and metro, which each have another variable", () => {
  const ready = { kind: 'http', path: '/' };
  const phone = { platform: 'ios', launch: 'bundler-pin' };
  const config = parseProjectConfig(
    {
      apps: {
        shop: { service: 'web' },
        admin: { service: 'admin' },
        kitchen: { ...phone, bundleId: 'com.example.kitchen', bundler: 'metro' },
        courier: { ...phone, bundleId: 'com.example.courier', bundler: 'courier-metro' },
      },
      services: {
        web: { type: 'web', start: 's', ready },
        admin: { type: 'vite', ports: [41400, 41409], start: 's', ready },
        metro: { type: 'metro', start: 's', ready },
        'courier-metro': { type: 'metro', start: 's', ready },
      },
    },
    '/repo/wt/agentlane.json',
  );
  const ports = [
    { service: 'web', type: 'web', port: 41300 },
    { service: 'admin', type: 'vite', port: 41400 },
    { service: 'metro', type: 'metro', port: 41100 },
    { service: 'courier-metro', type: 'metro', port: 41101 },
  ];
  const seen = ['shop', 'admin', 'kitchen', 'courier'].map(name => {
    const vars = laneVariables({ ...LANE, ports }, forApp(config, name), null);
    return [name, vars.AGENTLANE_WEB_PORT, vars.AGENTLANE_METRO_PORT, vars.AGENTLANE_PORT_WEB, vars.AGENTLANE_PORT_COURIER_METRO];
  });
  assert.deepEqual(seen, [
    ['shop', '41300', undefined, '41300', '41101'],
    ['admin', '41400', undefined, '41300', '41101'],
    ['kitchen', '41300', '41100', '41300', '41101'],
    ['courier', '41300', '41101', '41300', '41101'],
  ]);
});

test("a hook's environment drops another lane's stale variables, keeps the settings and pins a UTF-8 locale", () => {
  const env = hookEnvironment(
    {
      PATH: '/bin',
      LC_ALL: 'en-US-u-ca-gregory',
      AGENTLANE_API_PORT: '41299',
      AGENTLANE_DEVICE: 'OLD',
      AGENTLANE_STATE_DIR: '/state',
      AGENTLANE_OWNER_PID: '42',
      AGENTLANE_JAVA_HOME: '/jdk',
    },
    { AGENTLANE_DEVICE: 'NEW' },
  );
  assert.deepEqual(env, {
    PATH: '/bin',
    LC_ALL: HOOK_LOCALE,
    LANG: HOOK_LOCALE,
    AGENTLANE_STATE_DIR: '/state',
    AGENTLANE_OWNER_PID: '42',
    AGENTLANE_JAVA_HOME: '/jdk',
    AGENTLANE_DEVICE: 'NEW',
  });
});

test("a command run for a lane names the lane's owner in AGENTLANE_OWNER_PROCESS when it is a process, and never the caller's", () => {
  const inherited = { PATH: '/bin', AGENTLANE_OWNER_PROCESS: '77:an outer shell', AGENTLANE_OWNER_PID: '42' };
  const shell = laneEnvironment(inherited, LANE, null, null);
  assert.equal(shell.AGENTLANE_OWNER_PROCESS, '1:x');
  assert.equal(shell.AGENTLANE_OWNER_PID, '42');
  const agent = laneEnvironment(
    inherited,
    { ...LANE, owner: { kind: 'claude', process: { pid: 5, start: 'y' }, sessionId: 's', threadId: null } },
    null,
    null,
  );
  assert.equal(agent.AGENTLANE_OWNER_PROCESS, undefined);
  assert.equal(hookEnvironment(inherited, {}).AGENTLANE_OWNER_PROCESS, undefined);
});

test('hooks run in C.UTF-8 on Linux, which glibc always has, and in en_US.UTF-8 on macOS, which has no C.UTF-8', () => {
  assert.equal(hookLocale('linux'), 'C.UTF-8');
  assert.equal(hookLocale('darwin'), 'en_US.UTF-8');
});

test('a hook runs in its folder with its environment, logs its output, and a failure carries the log tail', async t => {
  const dir = tempDir('hooks');
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const log = path.join(dir, 'logs', 'build.log');
  const env = hookEnvironment({ PATH: process.env.PATH }, { AGENTLANE_DEVICE: 'UDID' });
  const ok = await runHook('build', 'echo "building for $AGENTLANE_DEVICE in $(pwd) with $LC_ALL"', { cwd: dir, env, log });
  assert.equal(ok.code, 0);
  assert.match(fs.readFileSync(log, 'utf8'), new RegExp(`building for UDID in ${fs.realpathSync(dir)} with ${HOOK_LOCALE}`));
  await assert.rejects(
    runHook('build', 'echo "pod install failed"; exit 7', { cwd: dir, env, log }),
    (error: unknown) =>
      error instanceof HookFailed &&
      error.run.code === 7 &&
      error.message.includes('| pod install failed') &&
      error.message.includes(log),
  );
});
