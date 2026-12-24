import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { browserOfLane } from '../../src/browser/lane-browser.ts';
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
import { hookLog, laneDir, writeOnRecord, writeUpRecord, type UpRecord } from '../../src/up/lane-files.ts';
import { driverVariables } from '../../src/up/maestro-env.ts';
import { FakeAdb } from '../devices/fake-adb.ts';
import { FAKE_BUNDLE_ID_FILE, FakeSim } from '../devices/fake.ts';
import { FakeBrowser } from '../support/fake-browser.ts';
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
  tool: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<{ failed: boolean; text: string; first: string } & Pick<ToolResult, 'content'>>;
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
        const { content } = result;
        return {
          failed: result.isError === true,
          text: textOf(result),
          first: first?.type === 'text' ? first.text : '',
          content,
        };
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
    for (const [command, says] of [
      [['device', 'appearance', 'dark', '--on', 'all'], /to fix: .* device appearance dark --on ios,android\n/],
      [['run', 'flow.yaml', '--on', 'all'], /no flow file/],
      [['run', '--on', 'all', '--yaml', tap(SHEET)], /to fix: .* run --on ios,android \.\.\./],
      [['run', '--on', 'android,andriod', '--yaml', tap(SHEET)], /no phone or browser called 'andriod'/],
      [['run', '--on', 'android,', '--yaml', tap(SHEET)], /no phone or browser called ''/],
      [
        ['run', '--on', 'android', '--env', 'ios:USER=anna-secret', '--yaml', tap(SHEET)],
        /ios:USER is for ios, and this run is for/,
      ],
      [['record', 'save', 'one.yaml', '--on', 'ios,android'], /is for one at a time, not ios and android/],
      [['screenshot', '--out', 'one.jpg', '--on', 'all'], /--out one\.jpg is one file/],
    ] as const) {
      const refused = await cli(...command);
      assert.equal(refused.code, 2, command.join(' '));
      assert.match(refused.err, says);
      assert.doesNotMatch(refused.err, /anna-secret/);
      assert.deepEqual([refused.out, reached()], ['', { ios: [], android: [] }], command.join(' '));
    }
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

test('a read of all and a run on two reach both phones at the same time, and each answer stands under its name, in the order named', () =>
  withPhones(
    async ({ cli, tool }) => {
      const all = await cli('look', '--interactive', '--on', 'all');
      assert.equal(all.code, 0, all.err);
      assert.match(all.out, /^ios:\n[^]*"General"[^]*\n\nandroid:\n[^]*home-increment/);
      const [first = '', second = ''] = all.out.split('\n\nandroid:');
      assert.doesNotMatch(first, /home-increment/);
      assert.doesNotMatch(second, /"General"/);
      const turned = await cli('look', '--on', 'android,ios', '--json');
      const { answers } = JSON.parse(turned.out) as { answers: { on: string; ok: boolean; text: string }[] };
      assert.deepEqual(
        answers.map(({ on, ok, text }) => [on, ok, text.includes('home-increment'), text.includes('General')]),
        [
          ['android', true, true, false],
          ['ios', true, false, true],
        ],
      );

      const looked = await tool('look', { on: 'all' });
      assert.match(looked.first, /^ios:\n[^]*\n\nandroid:\n[^]*home-increment/);
      const { content, first: said } = await tool('screenshot', { on: 'android,ios' });
      assert.deepEqual(
        content.map(c => (c.type === 'text' ? c.text : c.mimeType)),
        [said, 'android:', 'image/jpeg', 'ios:', 'image/jpeg'],
      );
      const home = fs.readFileSync(path.join(import.meta.dirname, '..', 'fixtures', 'ios-26.5', 'example-home.screenshot.jpg'));
      const pictures = content.flatMap(c => (c.type === 'image' ? [c.data === home.toString('base64')] : []));
      assert.deepEqual(pictures, [true, false], "a phone's picture stands under the other's name");
    },
    { env: { FAKE_MEET: 'inspect_screen' } },
  ));

/** What each phone's Maestro was given for its flows, by name. */
function givenTo(w: DriverWorld, rows: Record<string, Lane>): Record<string, Record<string, string>[]> {
  const runs = w.events().flatMap(e => (e.event === 'call' && e.name === 'run' ? [e.args] : []));
  const of = ({ device }: Lane) =>
    (runs as { device_id: string; env: Record<string, string> }[]).filter(a => a.device_id === (device?.serial ?? device?.id));
  return Object.fromEntries(Object.entries(rows).map(([name, row]) => [name, of(row).map(a => a.env)]));
}

test("one flow run on two phones gets each phone's own values, and the failure of one stands beside the pass of the other", () =>
  withPhones(
    async ({ w, ios, android, cli, tool }) => {
      const flow = path.join(w.root, 'sign-in.yaml');
      fs.writeFileSync(flow, 'appId: ${AGENTLANE_APP_ID}\n---\n- tapOn:\n    id: ${BUTTON}\n');
      const buttons = ['--env', `ios:BUTTON=${SETTINGS}`, '--env', 'BUTTON=missing-button', '--env', 'WHO=anyone'];
      const ran = await cli('run', flow, '--on', 'ios,android', '--app-id', 'com.example.app', ...buttons);
      assert.equal(ran.code, 1);
      assert.match(
        ran.out,
        /^agentlane: run failed on android, and went through on ios\n\nios:\nPassed 1 step[^]*\n\nandroid:\nRun failed \(selector-miss\)[^]*missing-button[^]*-android-run-failed\n$/,
      );
      assert.equal(ran.err, '');
      const common = { AGENTLANE_APP_ID: 'com.example.app', WHO: 'anyone' };
      assert.deepEqual(givenTo(w, { ios, android }), {
        ios: [{ ...common, AGENTLANE_ON: 'ios', AGENTLANE_PLATFORM: 'ios', BUTTON: SETTINGS }],
        android: [{ ...common, AGENTLANE_ON: 'android', AGENTLANE_PLATFORM: 'android', BUTTON: 'missing-button' }],
      });

      const env = { 'android:BUTTON': SHEET, BUTTON: 'missing-button' };
      const told = await tool('run', { file: flow, on: 'android,ios', env });
      assert.equal(told.failed, true);
      assert.match(
        told.first,
        /^run failed on ios, and went through on android\.\n\nandroid:\nPassed 1 step[^]*\n\nios:\nRun failed/,
      );
    },
    { env: { FAKE_MEET: 'run' } },
  ));

test("a phone that can't be read leaves the others' answers standing, and the call fails and names it", () =>
  withPhones(
    async ({ cli, tool }) => {
      const read = await cli('look', '--on', 'android,ios');
      assert.equal(read.code, 1);
      assert.match(
        read.out,
        /^agentlane: look failed on android, and went through on ios\n\nandroid: Maestro's session failed \(unreachable\)[^]*\n\nios:\n[^]*"General"/,
      );
      const json = JSON.parse((await cli('look', '--on', 'all', '--json')).out) as { ok: boolean; failed: string[] };
      assert.deepEqual([json.ok, json.failed], [false, ['android']]);
      const told = await tool('look', { on: 'all' });
      assert.equal(told.failed, true);
      assert.match(
        told.first,
        /^look failed on android, and went through on ios\.\n\nios:\n[^]*"General"[^]*\n\nandroid: Maestro/,
      );
    },
    { env: { FAKE_UNREACHABLE_ON: 'emulator-' } },
  ));

test('that a phone lost its sign-in follows each command and tool call on it until one goes through', () =>
  withPhones(
    async ({ w, ios, cli, tool }) => {
      const say = 'ios came back without the data its app had';
      const dir = laneDir(w.stateDir, ios.id);
      const record = { version: 1, lane: ios.id, config: path.join(w.worktree, 'agentlane.json'), updatedAt: 0 } as const;
      const lose = () => {
        writeUpRecord(dir, { ...record, platform: 'ios', bundleId: null, launch: null, pinned: false, appData: { say } });
      };
      const command = async (on: string) => (await cli('look', '--on', on)).err.includes(say);
      const toolCall = async (on: string) => (await tool('look', { on })).text.includes(say);
      for (const says of [command, toolCall]) {
        lose();
        assert.equal(await says('android'), false, 'the message went to a call on the other phone');
        const heard = [await says('android,ios'), await says('ios'), await says('ios')];
        assert.deepEqual(heard, [true, true, false], says.name);
      }
    },
    { env: { FAKE_UNREACHABLE_ON: 'emulator-' } },
  ));

test("a read of a lane's one phone and one browser puts each answer under its name, and says which could not be read", async () => {
  const w = await driverWorld();
  try {
    const { id, token } = w.lane;
    const added = await w.registry().addScreen({ id, token }, { name: 'web', browser: { driver: 'playwright' } });
    const { row } = added.screen;
    assert.ok(row.browser);
    const browser = new FakeBrowser(w.root);
    const env = {
      ...w.env,
      AGENTLANE_STATE_DIR: w.stateDir,
      AGENTLANE_OWNER_PID: String(w.owner.pid),
      AGENTLANE_MAESTRO: w.toolchain.maestro,
      JAVA_HOME: w.toolchain.javaHome,
    };
    const context = { env, cwd: w.worktree, processes: systemProcesses, browser };
    const tool = createToolHandler(context);
    const both = async () => {
      const said: string[] = [];
      const say = (text: string) => said.push(text);
      const io = { stdout: say, stderr: say, stdin: new PassThrough(), output: new PassThrough() };
      const code = await runDriverCommand('look', ['--interactive', '--on', 'all'], { ...context, ...io });
      return { code, cli: said.join(''), tool: textOf(await tool('look', { on: 'ios,web' })) };
    };
    browser.playwrightCli = true;
    const closed = await both();
    browser.playwrightCli = false;
    assert.equal(closed.code, 1, closed.cli);
    assert.match(closed.cli, /^agentlane: look failed on web, and went through on ios\n\nios:\n[^]*"General"[^]*\nweb:[ \n]/);
    assert.match(closed.tool, /^look failed on web, and went through on ios\.\n\nios:\n[^]*\nweb:[ \n]/);

    const { vars } = await browserOfLane(browser, w.stateDir, { ...row, browser: row.browser }, env);
    browser.start('playwright', { ...env, ...vars }).url = 'data:text/html,<title>Shop</title><h1>Orders</h1>';
    const open = await both();
    assert.equal(open.code, 0, open.cli);
    for (const answer of [open.cli, open.tool]) assert.match(answer, /^ios:\n[^]*"General"[^]*\nweb:\nPage: "Shop"/);
  } finally {
    await w.close();
  }
});

test('a look waits for what another call brings on that phone, runs out with the screen as it is, and ends when the phone is given back', () =>
  withPhones(async ({ w, android, cli, tool, release }) => {
    const target = { ...w.target(), lane: android };
    assert.equal((await callEngine(target, { op: 'look', args: {} })).ok, true);
    const reads = () => w.events().filter(e => e.event === 'call' && e.name === 'inspect_screen').length;
    const later = async (then: () => Promise<unknown>) => {
      const before = reads();
      await until(() => reads() >= before + 3, 10_000, 'the wait to look more than once');
      await then();
    };
    const [met] = await Promise.all([
      tool('look', { on: 'android', waitFor: 'bottom SHEET', timeoutSeconds: 60 }),
      later(() => callEngine(target, { op: 'run', args: { yaml: tap(SHEET), appId: 'com.example.app' } })),
    ]);
    assert.equal(met.failed, false, met.text);
    assert.match(
      met.text,
      /^android:\n<image.jpeg>\n"bottom SHEET" appeared after [\d.]+ s: \[text\] id=sheet-title "A bottom sheet"\n[^]*sheet-close/,
    );
    const there = await cli('look', '--on', 'android', '--wait-for', 'sheet-close', '--interactive');
    assert.match(there.out, /^android:\n"sheet-close" is there already: /);

    const late = await cli('look', '--on', 'android', '--wait-for', 'Order received', '--timeout', '1');
    assert.equal(late.code, 1);
    assert.match(late.err, /^android:\n"Order received" didn't appear within 1 s\. The screen now:\n[^]*id=sheet-close/);

    const [gone] = await Promise.all([
      cli('look', '--on', 'android', '--wait-for', 'Order received', '--timeout', '60'),
      later(() => release('android')),
    ]);
    assert.equal(gone.code, 3, gone.err);
    assert.match(gone.err, /android of lane \w+ was given back while look waited for "Order received"|is giving back android/);
    for (const args of [
      ['--timeout', '5'],
      ['--wait-for', ''],
      ['--wait-for', 'x', '--timeout', 'soon'],
    ]) {
      assert.equal((await cli('look', '--on', 'ios', ...args)).code, 2, args.join(' '));
    }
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

test('two tool calls at once in one server each answer with their own name and screen', () =>
  withPhones(
    async ({ tool }) => {
      for (const names of [
        ['ios', 'android'],
        ['android', 'ios'],
      ]) {
        const answers = await Promise.all(names.map(async on => ({ on, ...(await tool('look', { on })) })));
        for (const { on, first } of answers) {
          assert.match(first, new RegExp(`^${on}:\\n[^]*${on === 'ios' ? 'Settings' : 'Expo Example'}`));
        }
      }
    },
    { env: { FAKE_DELAY_MS: '300' } },
  ));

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
    fs.writeFileSync(path.join(laneEvidence(w.stateDir, ios.id), '20260101T000000Z-screenshot-device.jpg'), '');
    assert.match(
      (await cli('evidence', 'list', '--on', 'android')).out,
      /and 1 that doesn't say which .*evidence list shows all/,
    );

    for (const [row, hook] of [
      [ios, 'setup'],
      [ios, 'launch'],
      [ios, 'signin'],
      [android, 'launch'],
    ] as const) {
      const log = hookLog(laneDir(w.stateDir, row.id), hook);
      fs.mkdirSync(path.dirname(log), { recursive: true });
      fs.writeFileSync(log, `${hook} of ${row === ios ? 'ios' : 'android'}`);
    }
    const hooksOf = async (name: string) => {
      const { files } = JSON.parse((await cli('evidence', 'logs', '--on', name, '--json')).out) as { files: string[] };
      return files.filter(file => file.includes('/hooks/')).map(file => fs.readFileSync(file, 'utf8'));
    };
    assert.deepEqual((await hooksOf('android')).sort(), ['launch of android', 'setup of ios']);
    fs.writeFileSync(hookLog(laneDir(w.stateDir, android.id), 'setup'), 'setup of android');
    assert.deepEqual((await hooksOf('android')).sort(), ['launch of android', 'setup of android']);
    assert.deepEqual((await hooksOf('ios')).sort(), ['launch of ios', 'setup of ios', 'signin of ios']);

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

/** A request to the driver of the lane's own phone: with no name, as the tool server of agentlane 0.8.0 sends it, or for `on`. */
function sentToOwn(w: DriverWorld, op: string, args: object, on?: string): Promise<EngineResponse> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(enginePaths(w.stateDir, w.lane.id).socket);
    socket.on('error', reject);
    createInterface({ input: socket }).once('line', line => {
      resolve(JSON.parse(line) as EngineResponse);
    });
    socket.write(`${JSON.stringify({ op, on, args, lane: { id: w.lane.id, token: w.lane.token } })}\n`);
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
      const refused = await sentToOwn(w, op, args);
      assert.equal(refused.ok, false);
      assert.match(refused.error ?? '', /has ios and android,.* nothing was read or changed\nto fix: run it from a shell/);
      assert.match(refused.error ?? '', new RegExp(`cd ${w.worktree} && \\S.* ${op} --on android`));
    }
    const misnamed = await sentToOwn(w, 'run', { yaml: tap(SETTINGS) }, 'android');
    assert.equal(misnamed.ok, false);
    assert.match(
      misnamed.error ?? '',
      /^run is for android, .* the driver of ios, .*; nothing was read or changed\nto fix: .*\n.* run --on android /,
    );
    const wrongRow = await callEngine({ ...w.target(), on: 'android' }, { op: 'run', args: { yaml: tap(SETTINGS) } });
    assert.match(wrongRow.error ?? '', /^run is for android, .* the driver of ios, /);
    assert.deepEqual(reached(), { ios: [], android: [] });

    const { lock } = enginePaths(w.stateDir, w.lane.id);
    fs.writeFileSync(lock, JSON.stringify({ ...(lockHolder(lock) ?? {}), protocol: FLOWS_PROTOCOL }));
    assert.equal((await cli('look', '--on', 'android')).code, 0);
    assert.equal(engineProtocol(lock), ENGINE_PROTOCOL, "an older version's driver still answers calls without a name");

    await release('android');
    const answered = await sentToOwn(w, 'look', {});
    assert.equal(answered.ok, true, answered.error);
  }));

test('one phone beside one browser keeps the driver an older version started, since its calls need no name', async () => {
  const w = await driverWorld();
  try {
    await w.registry().addScreen({ id: w.lane.id, token: w.lane.token }, { name: 'web', browser: { driver: 'playwright' } });
    await callEngine(w.target(), { op: 'look', args: {} });
    const { lock } = enginePaths(w.stateDir, w.lane.id);
    const before = lockHolder(lock);
    fs.writeFileSync(lock, JSON.stringify({ ...(before ?? {}), protocol: FLOWS_PROTOCOL }));
    assert.equal((await callEngine(w.target(), { op: 'look', args: {} })).ok, true);
    assert.equal(lockHolder(lock)?.pid, before?.pid);
  } finally {
    await w.close();
  }
});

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
    const noBrowser = await cli('look', '--browser', '--on', 'android');
    assert.match(noBrowser.err, /android is a phone, and this look needs a browser;.*\nto fix: \S*agentlane up --platform web /);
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

/** Records that `up` brought the example app up on both phones, and puts it on each. */
function broughtUp({ w, ios, android, sim, adb }: Several, hooks: Record<string, string>): void {
  const bundleId = 'com.example.app';
  const config = path.join(w.worktree, 'agentlane.json');
  const app = { platform: 'ios', bundleId, launch: 'hook', android: {} };
  fs.writeFileSync(config, JSON.stringify({ app, hooks }));
  const common = { version: 1, lane: ios.id, config, bundleId, launch: 'hook', updatedAt: 0 } as const;
  writeUpRecord(laneDir(w.stateDir, ios.id), { ...common, platform: 'ios', platforms: ['ios'], pinned: false });
  const on = { ...common, name: 'android', appName: null, platform: 'android', pinned: false } as const;
  writeOnRecord(laneDir(w.stateDir, android.id), on);
  adb.installed.set(bundleId, ['/data/app/base.apk']);
  const container = path.join(w.root, 'Fake.app');
  fs.mkdirSync(container, { recursive: true });
  fs.writeFileSync(path.join(container, FAKE_BUNDLE_ID_FILE), bundleId);
  sim.install(bundleId, ios.device?.id).container = container;
}

test('whatever step of reset-app fails on one of two phones, each command it prints is for that phone', () =>
  withPhones(async s => {
    const { sim, adb, cli, deps } = s;
    const broke = new Error('it broke');
    const reset = async (name: string, step: string) => {
      const { code, err } = await cli('device', 'reset-app', '--on', name);
      assert.equal(code, 1, `${name}, ${step}: ${err}`);
      const printed = [...err.matchAll(/agentlane (?:up|device)\b.{0,24}/g)].map(([command]) => command);
      assert.notEqual(printed.length, 0, `${name}, ${step}: ${err}`);
      for (const command of printed) {
        assert.match(command, new RegExp(`^agentlane (?:up --platform|device --on) ${name}\\b`), `${name}, ${step}`);
      }
    };
    deps.relaunch = () => Promise.resolve('launched');
    deps.signIn = () => Promise.reject(broke);
    for (const name of ['ios', 'android']) {
      broughtUp(s, { launch: 'true', signin: 'true' });
      await reset(name, 'signin');
    }
    const steps = {
      ios: ['uninstallApp', 'installApp', 'resetKeychain', 'restartSpringBoard'],
      android: ['forceStop', 'clearData'],
    };
    for (const [name, { failing }] of [
      ['ios', sim],
      ['android', adb],
    ] as const) {
      for (const step of steps[name]) {
        broughtUp(s, { launch: 'true' });
        failing.set(step, broke);
        await reset(name, step);
        failing.delete(step);
      }
    }
    deps.relaunch = () => Promise.reject(broke);
    for (const name of ['ios', 'android']) {
      broughtUp(s, { launch: 'true' });
      await reset(name, 'launch');
    }
    sim.springBoardReadyMs = null;
    broughtUp(s, { launch: 'true' });
    await reset('ios', 'the wait for SpringBoard');
  }));

test('reset-app on one phone goes ahead while the other runs a flow, launches its own app, and is refused under a flow of its own', () =>
  withPhones(
    async s => {
      const { w, android, cli, deps } = s;
      broughtUp(s, { launch: 'true' });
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
