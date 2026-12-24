import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { runDriverCommand, type DriverCliDeps } from '../../src/driver-cli.ts';
import { callEngine } from '../../src/driver/client.ts';
import type { EngineResponse } from '../../src/driver/engine.ts';
import { lockHolder } from '../../src/driver/lock.ts';
import { ENGINE_PROTOCOL, enginePaths, engineProtocol, FLOWS_PROTOCOL } from '../../src/driver/paths.ts';
import { laneEvidence } from '../../src/evidence/evidence.ts';
import { createToolHandler, type ToolResult } from '../../src/mcp/tools.ts';
import { systemProcesses } from '../../src/processes.ts';
import { loadProjectConfig } from '../../src/project/config.ts';
import { tcpProbe } from '../../src/registry/ports.ts';
import type { Lane } from '../../src/registry/types.ts';
import { runRegistryCommand } from '../../src/registry-cli.ts';
import { realServiceSystem } from '../../src/services/system.ts';
import { laneDir, writeOnRecord, writeUpRecord, type UpRecord } from '../../src/up/lane-files.ts';
import { driverVariables } from '../../src/up/maestro-env.ts';
import { FakeAdb } from '../devices/fake-adb.ts';
import { FakeSim } from '../devices/fake.ts';
import { tempDir } from '../support/fakes.ts';
import { FakeRecorders } from '../support/fake-recorders.ts';
import { driverWorld, until, type DriverWorld, type WorldOptions } from '../support/driver-world.ts';
import { toolchain } from '../support/up-world.ts';

const SETTINGS = 'com.apple.settings.general';
const SHEET = 'home-open-sheet';
const tap = (id: string) => `- tapOn:\n    id: ${id}\n`;

interface Several {
  w: DriverWorld;
  ios: Lane;
  android: Lane;
  sim: FakeSim;
  adb: FakeAdb;
  deps: DriverCliDeps;
  cli: (...args: string[]) => Promise<{ code: number; out: string; err: string }>;
  tool: (name: string, args: Record<string, unknown>) => Promise<{ failed: boolean; text: string; first: string }>;
  release: (name: string) => Promise<void>;
  /** What reached each phone since the last time this was asked: Maestro's calls by name, simctl's and adb's by line. */
  reached: () => { ios: string[]; android: string[] };
}

function textOf(result: ToolResult): string {
  return result.content.map(c => (c.type === 'text' ? c.text : `<${c.mimeType}>`)).join('\n');
}

/** An iPhone on its Settings screen and an Android phone on the example app's home screen, in one lane. */
async function withPhones(body: (s: Several) => Promise<void>, options: WorldOptions = {}): Promise<void> {
  const w = await driverWorld({
    beside: { own: 'settings', other: 'example-home' },
    taps: { [SETTINGS]: 'settings-general', [SHEET]: 'example-sheet' },
    ...options,
  });
  const android = w.beside;
  assert.ok(android);
  const ids = { ios: w.lane.device?.id ?? '', android: android.device?.serial ?? '' };
  const sim = new FakeSim();
  sim.addDevice(ids.ios, 'Booted', w.lane.device?.name);
  const adb = new FakeAdb(ids.android);
  const env = {
    ...w.env,
    AGENTLANE_STATE_DIR: w.stateDir,
    AGENTLANE_OWNER_PID: String(w.owner.pid),
    AGENTLANE_MAESTRO: w.toolchain.maestro,
    JAVA_HOME: w.toolchain.javaHome,
  };
  const out: string[] = [];
  const err: string[] = [];
  const deps: DriverCliDeps = {
    env,
    cwd: w.worktree,
    stdout: text => out.push(text),
    stderr: text => err.push(text),
    stdin: new PassThrough(),
    output: new PassThrough(),
    processes: systemProcesses,
    sim,
    adb: serial => {
      assert.equal(serial, ids.android);
      return adb;
    },
  };
  const call = createToolHandler({ env, cwd: w.worktree, processes: systemProcesses });
  let seen = { calls: 0, sim: 0, adb: 0 };
  try {
    await body({
      w,
      ios: w.lane,
      android,
      sim,
      adb,
      deps,
      cli: async (command = '', ...args) => {
        out.length = 0;
        err.length = 0;
        const code = await runDriverCommand(command, args, deps);
        return { code, out: out.join(''), err: err.join('') };
      },
      tool: async (name, args) => {
        const result = await call(name, args);
        const [first] = result.content;
        return { failed: result.isError === true, text: textOf(result), first: first?.type === 'text' ? first.text : '' };
      },
      release: async name => {
        const said: string[] = [];
        const say = (text: string) => said.push(text);
        const code = await runRegistryCommand('release', ['--on', name], {
          env,
          cwd: w.worktree,
          stdout: say,
          stderr: say,
          processes: systemProcesses,
          ports: tcpProbe,
          devices: w.backends,
          system: realServiceSystem,
          sim,
        });
        assert.equal(code, 0, said.join(''));
      },
      reached: () => {
        const calls = w.events().filter(e => e.event === 'call');
        const on = (id: string) =>
          calls
            .slice(seen.calls)
            .filter(e => (e.args as { device_id: string }).device_id === id)
            .map(e => String(e.name));
        const now = {
          ios: [...on(ids.ios), ...sim.calls.slice(seen.sim)],
          android: [...on(ids.android), ...adb.calls.slice(seen.adb)],
        };
        seen = { calls: calls.length, sim: sim.calls.length, adb: adb.calls.length };
        return now;
      },
    });
  } finally {
    await w.close();
  }
}

test('in a lane with two phones a call that names neither reaches neither, and one that names a phone reaches it alone and says so', () =>
  withPhones(async ({ cli, tool, reached }) => {
    const commands = [
      ['look', '--interactive'],
      ['run', '--app-id', 'com.example.app', '--yaml', tap(SHEET)],
      ['screenshot'],
      ['record', 'show'],
      ['device', 'appearance', 'dark'],
      ['evidence', 'screenshot'],
      ['driver', 'start'],
      ['driver', 'status', '--json'],
      ['driver', 'stop'],
    ];
    const quiet = new Set(['record', 'driver']);
    for (const command of commands) {
      const refused = await cli(...command);
      assert.equal(refused.code, 2, command.join(' '));
      assert.deepEqual([refused.out, reached()], ['', { ios: [], android: [] }], command.join(' '));
      assert.match(refused.err, /has ios and android; nothing was read or changed\nto fix: say which one/);
      const typed = command.includes('--yaml') ? 'run --on NAME ...' : `${command.join(' ')} --on NAME`;
      for (const name of ['ios', 'android']) {
        assert.ok(refused.err.includes(`agentlane ${typed.replace('NAME', name)}\n`), refused.err);
      }
    }
    const both = await cli('run', '--on', 'ios', '--on', 'android', '--yaml', tap(SHEET));
    assert.equal(both.code, 2);
    assert.match(both.err, /run is for one at a time, not ios and android; nothing was read or changed/);
    assert.deepEqual(reached(), { ios: [], android: [] });
    for (const [name, other] of [
      ['android', 'ios'],
      ['ios', 'android'],
    ] as const) {
      for (const command of commands) {
        const ran = await cli(...command, '--on', name);
        const said = `${command.join(' ')} --on ${name}: ${ran.out}${ran.err}`;
        assert.equal(ran.code, 0, said);
        if (command.includes('--json')) assert.equal((JSON.parse(ran.out) as { on: string }).on, name, said);
        else assert.match(ran.out, command[1] === 'show' ? new RegExp(`^# ${name}\n`) : new RegExp(`^${name}:[ \n]`), said);
        const calls = reached();
        assert.deepEqual(calls[other], [], said);
        assert.equal(calls[name].length > 0 || quiet.has(command[0] ?? ''), true, said);
      }
    }
    for (const [name, args] of [
      ['look', {}],
      ['run', { yaml: tap(SHEET) }],
      ['screenshot', {}],
    ] as const) {
      const refused = await tool(name, args);
      assert.equal(refused.failed, true);
      assert.deepEqual(reached(), { ios: [], android: [] });
      assert.ok(refused.text.includes(`call ${name} again with on: "ios" or on: "android"`), refused.text);
      const ran = await tool(name, { ...args, on: 'android' });
      assert.equal(ran.failed, false, ran.text);
      assert.match(ran.first, /^android:/);
      assert.deepEqual(reached().ios, []);
    }
    const failed = await cli('run', '--on', 'android', '--yaml', tap('missing-thing'));
    assert.match(failed.err, /^android:\nRun failed/);
  }));

test("each phone's Maestro has a runner token of its own, the same under exec as in the driver, and the first keeps the lane's", () =>
  withPhones(async ({ w, ios, android, deps, cli }) => {
    const file = path.join(tempDir('runner-token'), 'agentlane.json');
    fs.writeFileSync(
      file,
      JSON.stringify({ app: { platform: 'ios', bundleId: 'com.x', launch: 'hook' }, hooks: { launch: 'true' }, driver: {} }),
    );
    const tokens: Record<string, unknown> = {};
    for (const [name, row] of Object.entries({ ios, android })) {
      assert.equal((await cli('look', '--on', name)).code, 0);
      const vars = await driverVariables(
        { env: deps.env, toolchain: toolchain(), log: () => undefined },
        loadProjectConfig(file),
        row,
        laneDir(w.stateDir, row.id),
      );
      tokens[name] = vars.MAESTRO_RUNNER_TOKEN;
      assert.equal(w.spawns().at(-1)?.token, tokens[name], `exec could not drive the ${name} phone beside its driver`);
    }
    assert.equal(tokens.ios, ios.token, "an older version's driver on the lane's first phone would be refused");
    assert.notEqual(tokens.android, tokens.ios, "one phone's Maestro could drive the other phone");
  }));

test('each of two phones has its own recorded flow, screenshots and evidence, under its name', () =>
  withPhones(async ({ w, ios, android, deps, cli }) => {
    const ran = await Promise.all([
      callEngine(w.target(), { op: 'run', args: { yaml: tap(SETTINGS), appId: 'com.apple.Preferences' } }),
      cli('run', '--on', 'android', '--app-id', 'com.example.app', '--yaml', `${tap(SHEET)}- takeScreenshot: here\n`),
    ]);
    assert.deepEqual([ran[0].ok, ran[1].code], [true, 0], ran[1].err);
    assert.match(ran[1].out, /\/shots\/android-here\.png$/m);
    const flow = path.join(w.root, 'flow.yaml');
    assert.equal((await cli('record', 'save', flow, '--on', 'ios')).code, 0);
    assert.equal(fs.readFileSync(flow, 'utf8'), `appId: com.apple.Preferences\n---\n${tap(SETTINGS)}`);

    for (const name of ['ios', 'android']) assert.equal((await cli('evidence', 'trace', 'start', '--on', name)).code, 0);
    await cli('run', '--on', 'android', '--yaml', tap('missing-thing'));
    for (const name of ['ios', 'android']) {
      const kept = await cli('evidence', 'trace', 'stop', '--on', name, '--json');
      const { path: folder } = JSON.parse(kept.out) as { path: string };
      const driven = fs.readFileSync(path.join(folder, 'driver.log'), 'utf8');
      assert.equal(driven.includes('maestro run answered'), name === 'android', `${name}: ${driven}`);
    }

    const names = fs.readdirSync(laneEvidence(w.stateDir, ios.id)).filter(name => !name.startsWith('.'));
    assert.deepEqual(names.map(name => name.replace(/^\d{8}T\d{6}Z-/, '')).sort(), [
      'android-run-failed',
      'android-trace',
      'ios-trace',
    ]);
    const listed = await cli('evidence', 'list', '--on', 'android', '--json');
    const { entries } = JSON.parse(listed.out) as { entries: string[] };
    assert.equal(entries.length === 2 && entries.every(entry => entry.includes('-android-')), true, listed.out);

    const recorders = new FakeRecorders();
    deps.evidence = recorders;
    for (const name of ['ios', 'android']) assert.equal((await cli('evidence', 'video', 'start', '--on', name)).code, 0);
    const stopped = await cli('evidence', 'video', 'stop', '--on', 'ios');
    assert.match(stopped.out, /^ios: Kept the device recording: .*Z-ios-video\.mp4$/m, stopped.err);
    const recording = recorders.started.filter(({ pid }) => recorders.commandOf(pid) !== undefined);
    assert.deepEqual(
      recording.map(({ args }) => args.includes(android.device?.serial ?? '')),
      [true],
      'the stop for one phone reached the recording of the other',
    );
  }));

/** A request as the tool server of agentlane 0.8.0 sends it, with no name. */
function sentByOlder(w: DriverWorld, op: string, args: object): Promise<EngineResponse> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(enginePaths(w.stateDir, w.lane.id).socket);
    socket.on('error', reject);
    createInterface({ input: socket }).once('line', line => {
      resolve(JSON.parse(line) as EngineResponse);
    });
    socket.write(`${JSON.stringify({ op, args, lane: { id: w.lane.id, token: w.lane.token } })}\n`);
  });
}

test("an older tool server's call names no phone, so the driver refuses it while the lane has two and answers once it has one", () =>
  withPhones(async ({ w, cli, reached, release }) => {
    assert.equal((await cli('driver', 'start', '--on', 'ios')).code, 0);
    reached();
    for (const [op, args] of [
      ['look', {}],
      ['run', { yaml: tap(SETTINGS) }],
    ] as const) {
      const refused = await sentByOlder(w, op, args);
      assert.equal(refused.ok, false);
      assert.match(refused.error ?? '', /has ios and android,.* nothing was read or changed\nto fix: run it from a shell/);
      assert.match(refused.error ?? '', new RegExp(`cd ${w.worktree} && \\S.* ${op} --on android`));
    }
    assert.deepEqual(reached(), { ios: [], android: [] });

    const { lock } = enginePaths(w.stateDir, w.lane.id);
    fs.writeFileSync(lock, JSON.stringify({ ...(lockHolder(lock) ?? {}), protocol: FLOWS_PROTOCOL }));
    assert.equal((await cli('look', '--on', 'android')).code, 0);
    assert.equal(engineProtocol(lock), ENGINE_PROTOCOL, "an older version's driver still answers calls without a name");

    await release('android');
    const answered = await sentByOlder(w, 'look', {});
    assert.equal(answered.ok, true, answered.error);
  }));

test('a lane that gave back a phone needs no name, and one that gave back both is told the up that brings a phone back', () =>
  withPhones(async ({ w, ios, cli, tool, release }) => {
    const config = path.join(w.worktree, 'agentlane.json');
    fs.writeFileSync(config, JSON.stringify({ app: { platform: 'ios', bundleId: 'com.example.app', launch: 'hook' } }));
    const record: UpRecord = {
      ...{ version: 1, lane: ios.id, config, platform: 'ios', platforms: ['ios'], bundleId: null, launch: null },
      ...{ pinned: false, updatedAt: 0 },
    };
    writeUpRecord(laneDir(w.stateDir, ios.id), record);
    assert.equal((await cli('run', '--on', 'ios', '--app-id', 'com.example.app', '--yaml', tap(SETTINGS))).code, 0);
    await release('ios');
    const looked = await cli('look', '--interactive');
    assert.match(looked.out, /^\[button\] id=home-increment/, looked.err);
    const gone = await cli('look', '--on', 'ios');
    assert.equal(gone.code, 2);
    assert.match(gone.err, /no phone or browser called 'ios': it has android;[^]*agentlane up --platform ios /);
    await release('android');
    for (const said of [(await cli('look')).err, (await cli('run', '--yaml', '- back')).err, (await tool('look', {})).text]) {
      assert.match(said, /agentlane up --platform ios {3}\(/);
      assert.doesNotMatch(said, /release|claim/);
    }
    fs.rmSync(path.join(laneDir(w.stateDir, ios.id), 'up.json'));
    const neverUp = (await cli('look', '--device')).err;
    assert.match(neverUp, /agentlane claim --boot {3}\(/);
    assert.doesNotMatch(neverUp, /release/);
    assert.equal(
      fs.existsSync(enginePaths(w.stateDir, ios.id).steps),
      false,
      "the next phone's flow would start with this one's",
    );
  }));

test('reset-app on one phone goes ahead while the other runs a flow, launches its own app, and is refused under a flow of its own', () =>
  withPhones(
    async ({ w, ios, android, adb, cli, deps }) => {
      const config = path.join(w.worktree, 'agentlane.json');
      const app = { platform: 'ios', bundleId: 'com.example.app', launch: 'hook', android: {} };
      fs.writeFileSync(config, JSON.stringify({ app, hooks: { launch: 'true' } }));
      const common = { version: 1, lane: ios.id, config, bundleId: 'com.example.app', launch: 'hook', updatedAt: 0 } as const;
      writeUpRecord(laneDir(w.stateDir, ios.id), { ...common, platform: 'ios', platforms: ['ios'], pinned: false });
      const on = { ...common, name: 'android', appName: null, platform: 'android', pinned: false } as const;
      writeOnRecord(laneDir(w.stateDir, android.id), on);
      adb.installed.set('com.example.app', ['/data/app/base.apk']);
      const launched: string[] = [];
      deps.relaunch = lane => {
        launched.push(lane.id);
        return Promise.resolve('launched');
      };
      const running = callEngine(w.target(), { op: 'run', args: { yaml: tap(SETTINGS) } }).catch(() => undefined);
      await until(() => w.events().some(e => e.event === 'call' && e.name === 'run'), 10_000, 'the flow on the iPhone');
      const reset = await cli('device', 'reset-app', '--on', 'android');
      assert.equal(reset.code, 0, reset.err);
      assert.match(reset.out, /^android:\nReset com\.example\.app on agentlane-emu-/);
      assert.deepEqual(launched, [android.id]);
      const refused = await cli('device', 'reset-app', '--on', 'ios');
      assert.equal(refused.code, 3);
      assert.match(refused.err, /device --on ios reset-app {3}\(again[^]*driver stop --on ios /);
      assert.equal((await cli('driver', 'stop', '--on', 'ios')).code, 0);
      await running;
    },
    { env: { FAKE_HANG_TOOL: 'run' } },
  ));
