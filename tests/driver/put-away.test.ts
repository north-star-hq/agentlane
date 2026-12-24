import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { systemClock } from '../../src/clock.ts';
import { callEngine, engineFlows, stopEngine } from '../../src/driver/client.ts';
import { runDriverCommand, type DriverCliDeps } from '../../src/driver-cli.ts';
import { laneEvidence } from '../../src/evidence/evidence.ts';
import { clearInProgress, writeInProgress } from '../../src/evidence/files.ts';
import { createToolHandler } from '../../src/mcp/tools.ts';
import { systemProcesses } from '../../src/processes.ts';
import { readScreens } from '../../src/registry/registry.ts';
import { runRegistryCommand } from '../../src/registry-cli.ts';
import { realServiceSystem } from '../../src/services/system.ts';
import type { EnvDeps } from '../../src/up/deps.ts';
import { laneDir } from '../../src/up/lane-files.ts';
import { IDLE_PHONE_MS, idlePhoneLines } from '../../src/up/phone-use.ts';
import { upWaker } from '../../src/up/waker.ts';
import { FakeAdb } from '../devices/fake-adb.ts';
import { FakeProbe } from '../support/fakes.ts';
import { driverWorld, until, type DriverWorld } from '../support/driver-world.ts';
import { toolchain } from '../support/up-world.ts';

interface Phones {
  w: DriverWorld;
  adb: FakeAdb;
  states: () => string[];
  cli: (command: string, ...args: string[]) => Promise<{ code: number; out: string; err: string }>;
  tool: (name: string, args: Record<string, unknown>) => Promise<string[]>;
  park: (...args: string[]) => Promise<{ code: number; said: string }>;
  /** Makes the Android phone look as if nothing had called on it for this long. */
  quietFor: (ms: number) => void;
}

/** An iPhone and an Android phone in one lane, or with `only` the Android phone alone, driven through the CLI and MCP. */
async function withPhones(
  body: (p: Phones) => Promise<void>,
  { only = false, env: more = {} }: { only?: boolean; env?: Record<string, string> } = {},
): Promise<void> {
  const w = await driverWorld({
    env: more,
    ...(only ? { platform: 'android', start: 'example-home' } : { beside: { own: 'settings', other: 'example-home' } }),
  });
  const android = w.beside ?? w.lane;
  const env = {
    ...w.env,
    AGENTLANE_STATE_DIR: w.stateDir,
    AGENTLANE_OWNER_PID: String(w.owner.pid),
    AGENTLANE_MAESTRO: w.toolchain.maestro,
    JAVA_HOME: w.toolchain.javaHome,
  };
  const adb = new FakeAdb(android.device?.serial ?? '');
  const deps: EnvDeps = {
    env,
    cwd: w.worktree,
    log: () => undefined,
    processes: systemProcesses,
    ports: new FakeProbe(),
    devices: w.backends,
    sim: null,
    adb: () => adb,
    system: realServiceSystem,
    toolchain: toolchain(),
    startDriver: () => Promise.resolve(),
    clock: systemClock,
  };
  const wake = upWaker(deps);
  const handler = createToolHandler({ env, cwd: w.worktree, processes: systemProcesses, wake });
  try {
    await body({
      w,
      adb,
      states: () => readScreens(w.stateDir, w.lane.id).map(s => `${s.name} ${s.state}`),
      cli: async (command, ...args) => {
        const [out, err]: [string[], string[]] = [[], []];
        const cliDeps: DriverCliDeps = {
          env,
          cwd: w.worktree,
          stdout: text => out.push(text),
          stderr: text => err.push(text),
          stdin: new PassThrough(),
          output: new PassThrough(),
          processes: systemProcesses,
          adb: () => adb,
          wake,
        };
        const code = await runDriverCommand(command, args, cliDeps);
        return { code, out: out.join(''), err: err.join('') };
      },
      tool: async (name, args) => (await handler(name, args)).content.map(c => (c.type === 'text' ? c.text : `<${c.mimeType}>`)),
      park: async (...args) => {
        const said: string[] = [];
        const say = (text: string) => said.push(text);
        const code = await runRegistryCommand('park', args, { ...deps, stdout: say, stderr: say });
        return { code, said: said.join('') };
      },
      quietFor: ms => {
        const using = path.join(laneDir(w.stateDir, android.id), 'using');
        fs.mkdirSync(using, { recursive: true });
        fs.writeFileSync(path.join(using, 'last'), String(Date.now() - ms));
      },
    });
  } finally {
    await w.close();
  }
}

/** Has the Android phone show what a call that waits for `SHOWN` looks for. */
const SHOWN = 'Close sheet';
const TAPS = { FAKE_TAPS: JSON.stringify({ open: 'example-sheet' }) };
async function show({ w }: Phones): Promise<void> {
  assert.ok(w.beside);
  await callEngine({ ...w.target(), lane: w.beside }, { op: 'run', args: { yaml: 'appId: a.b\n---\n- tapOn: open\n' } });
}

test('park refuses a phone that a wait or a recording uses and says which, and then a call without a name reaches no phone', () =>
  withPhones(
    async phones => {
      const { w, adb, cli, tool, park, states } = phones;
      const both = ['ios running', 'android running'];
      const waiting = cli('look', '--on', 'android', '--wait-for', SHOWN, '--timeout', '120');
      await until(() => w.events().some(e => e.event === 'call'), 15_000, 'the wait to look');
      const busy = await park('--on', 'android');
      assert.equal(busy.code, 3, busy.said);
      assert.match(busy.said, /android of lane \w+ is in use by look --wait-for "Close sheet"; it was not put away/);
      await show(phones);
      assert.equal((await waiting).code, 0);

      const notes = laneEvidence(w.stateDir, w.beside?.id ?? '');
      writeInProgress(notes, 'video', { version: 1, target: 'device', startedAt: Date.now(), file: 'a.mp4' });
      const recorded = await park('--on', 'android');
      assert.equal(recorded.code, 3);
      assert.match(recorded.said, /in use by a recording; it was not put away[^]*evidence video stop --on android/);
      assert.deepEqual(states(), both);
      clearInProgress(notes, 'video', 'device');

      assert.equal((await park('--on', 'android')).code, 0);
      assert.deepEqual(states(), ['ios running', 'android put away']);
      const calls = () => w.events().filter(e => e.event === 'call').length;
      const before = calls();
      const unnamed = await cli('look');
      assert.equal(unnamed.code, 2);
      assert.match(unnamed.err, /has ios and android \(put away\); nothing was read or changed/);
      assert.match((await tool('look', {})).join('\n'), /on: "ios" or on: "android"/);
      assert.equal(calls(), before, 'a call without a name reached the phone that is left');

      const back = await cli('look', '--on', 'android');
      assert.equal(back.code, 0, back.err);
      assert.match(back.out, /^android:\n[^]*Close sheet/);
      assert.doesNotMatch(back.err, /lost/);
      assert.deepEqual(states(), both);

      adb.memory = '';
      const restarted = /android came back on its screen, but Android restarted by itself.*is lost.*up --platform android/;
      assert.match((await tool('look', { on: 'android' })).at(-1) ?? '', restarted);
      assert.doesNotMatch((await cli('look', '--on', 'android')).err, restarted);
    },
    { env: TAPS },
  ));

test("park refuses a phone that an agent's tool waits on, or that its driver runs a flow on", () =>
  withPhones(
    async phones => {
      const { w, tool, park, states } = phones;
      const hung = `${w.env.FAKE_LOG ?? ''}.hang`;
      fs.writeFileSync(hung, 'the first flow runs');
      const waiting = tool('look', { on: 'android', waitFor: SHOWN, timeoutSeconds: 120 });
      await until(() => w.events().some(e => e.event === 'call'), 15_000, 'the wait to look');
      const waited = await park('--on', 'android');
      assert.equal(waited.code, 3, waited.said);
      assert.match(waited.said, /android of lane \w+ is in use by look waiting for "Close sheet"; it was not put away/);
      await show(phones);
      await waiting;
      fs.rmSync(hung);

      const android = w.beside;
      assert.ok(android);
      const run = callEngine({ ...w.target(), lane: android }, { op: 'run', args: { yaml: 'appId: a.b\n---\n- back\n' } });
      await until(async () => (await engineFlows(w.stateDir, android)).length === 1, 10_000, 'the flow to start');
      const busy = await park('--on', 'android');
      assert.equal(busy.code, 3, busy.said);
      assert.match(busy.said, /android of lane \w+ is in use by a run of .*; it was not put away/);
      assert.deepEqual(states(), ['ios running', 'android running']);
      assert.equal(await stopEngine(w.stateDir, android, 15_000), true);
      assert.equal((await run).interrupted, 'asked to stop');
    },
    { env: { ...TAPS, FAKE_HANG_TOOL: 'run' } },
  ));

test('an answer mentions a phone without a call for five minutes once, and again only after a call on it', () =>
  withPhones(async ({ cli, tool, quietFor }) => {
    const hint = /android has had no call for 5m.*park --on android frees its memory/;
    quietFor(IDLE_PHONE_MS - 60_000);
    assert.equal((await cli('look', '--on', 'ios')).err, '');
    quietFor(IDLE_PHONE_MS);
    const told = await cli('look', '--on', 'ios');
    assert.match(told.err, hint);
    assert.doesNotMatch(told.out, hint);
    assert.equal((await cli('look', '--on', 'ios')).err, '');
    assert.doesNotMatch((await tool('look', { on: 'ios' })).join('\n'), hint);

    await cli('look', '--on', 'android');
    quietFor(IDLE_PHONE_MS);
    const answer = await tool('look', { on: 'ios' });
    assert.match(answer[0] ?? '', /^ios:/);
    assert.match(answer.at(-1) ?? '', hint);
    assert.equal((await cli('look', '--on', 'ios')).err, '');
  }));

test("a lane's only phone is never mentioned, and a look brings it back", () =>
  withPhones(
    async ({ w, cli, park, quietFor, states }) => {
      quietFor(IDLE_PHONE_MS * 2);
      const site = { stateDir: w.stateDir, processes: systemProcesses };
      assert.deepEqual(idlePhoneLines(site, w.lane.id, readScreens(w.stateDir, w.lane.id)), []);
      assert.equal((await cli('look')).err, '');
      assert.equal((await park()).code, 0);
      const back = await cli('look');
      assert.equal(back.code, 0, back.err);
      assert.match(back.out, /Expo Example/);
      assert.deepEqual(states(), ['android running']);
    },
    { only: true },
  ));
