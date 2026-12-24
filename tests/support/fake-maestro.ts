import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

interface Request {
  id?: number;
  method?: string;
  params?: { name: string; arguments: { device_id: string; yaml?: string; files?: string[]; env?: Record<string, string> } };
}

const env = process.env;
const record = (entry: Record<string, unknown>) => {
  if (env.FAKE_LOG) fs.appendFileSync(env.FAKE_LOG, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
};

if (process.argv.includes('--version')) {
  process.stdout.write('2.11.0-agentenv.fake\n');
  process.exit(0);
}

const screens = path.resolve(import.meta.dirname, '..', 'fixtures', 'ios-26.5');
const screenText = (name: string) => fs.readFileSync(path.join(screens, `${name}.inspect.json`), 'utf8');
const taps = JSON.parse(env.FAKE_TAPS ?? '{}') as Record<string, string>;
let stateFile = env.FAKE_STATE;
let screen = env.FAKE_START ?? 'settings';
const startOn = JSON.parse(env.FAKE_SCREENS ?? '{}') as Record<string, string>;
if (stateFile && fs.existsSync(stateFile)) screen = fs.readFileSync(stateFile, 'utf8').trim() || screen;
/** Shows what FAKE_SCREENS says is on this device, kept apart from what the other devices show. */
let found = false;
const findDevice = (device: string) => {
  const start = startOn[device];
  if (found || start === undefined) return;
  found = true;
  if (stateFile) stateFile = `${stateFile}.${device}`;
  screen = stateFile && fs.existsSync(stateFile) ? fs.readFileSync(stateFile, 'utf8').trim() : start;
};
const setScreen = (name: string) => {
  screen = name;
  if (stateFile) fs.writeFileSync(stateFile, name);
};

record({
  event: 'spawn',
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  token: env.MAESTRO_RUNNER_TOKEN,
  javaHome: env.JAVA_HOME,
  pathHead: (env.PATH ?? '').split(path.delimiter)[0],
  path: env.PATH,
  androidHome: env.ANDROID_HOME,
  opts: env.MAESTRO_OPTS,
});
process.stdout.write('kotlin-logging: initializing... (not JSON, like the real one)\n');

const dieAfter = env.FAKE_DIE_AFTER === undefined ? Infinity : Number(env.FAKE_DIE_AFTER);
const unreachableAfter = env.FAKE_UNREACHABLE_AFTER === undefined ? Infinity : Number(env.FAKE_UNREACHABLE_AFTER);
const notConnectedOn = env.FAKE_NOT_CONNECTED_ON === undefined ? -1 : Number(env.FAKE_NOT_CONNECTED_ON);
const delays = JSON.parse(env.FAKE_DELAYS ?? '[]') as number[];
const notReadyTimes = Number(env.FAKE_NOT_READY_TIMES ?? '0');
const errorOn = env.FAKE_ERROR_ON === undefined ? -1 : Number(env.FAKE_ERROR_ON);
const JPEG =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==';
let calls = 0;
let reads = 0;
let tapCount = 0;
let driver: Promise<void> | undefined;
let xcodebuildPid: number | undefined;
const screenshotOf = (name: string) => {
  const file = path.join(screens, `${name}.screenshot.jpg`);
  return fs.existsSync(file) ? fs.readFileSync(file).toString('base64') : JPEG;
};
const startDriver = (udid: string) =>
  (driver ??= new Promise(resolve => {
    const xcodebuild = spawn(
      process.execPath,
      [path.join(import.meta.dirname, 'fake-driver.ts'), 'xcodebuild', 'test-without-building', '-destination', `id=${udid}`],
      { stdio: ['ignore', 'pipe', 'ignore'], env },
    );
    xcodebuildPid = xcodebuild.pid;
    record({ event: 'xcodebuild', child: xcodebuild.pid });
    createInterface({ input: xcodebuild.stdout }).once('line', line => {
      record({ event: 'runner', child: Number(line) });
      resolve();
    });
  }));

const send = (message: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const text = (value: string, isError = false) => ({ content: [{ type: 'text', text: value }], isError });

const withValues = (yaml: string, values: Record<string, string> = {}) =>
  yaml.replaceAll(/\$\{(\w+)\}/g, (_, name: string) => values[name] ?? 'undefined');

/** Waits, for FAKE_MEET, until another phone's Maestro has been called too, which it never is by calls made one by one. */
async function meet(name: string, device: string): Promise<boolean> {
  if (name !== env.FAKE_MEET) return true;
  const others = () =>
    fs
      .readFileSync(env.FAKE_LOG ?? '', 'utf8')
      .split('\n')
      .some(line => line.includes('"event":"call"') && line.includes(`"name":"${name}"`) && !line.includes(device));
  for (let waited = 0; waited < 15_000; waited += 50) {
    if (others()) return true;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return false;
}

function runFlow(yaml: string) {
  const missing = /missing-[\w-]+/.exec(yaml);
  if (missing && !yaml.includes('assertNotVisible')) {
    return text(`Failed to run flow: Element not found: Id matching regex: ${missing[0]}`, true);
  }
  const workDir = process.argv[process.argv.indexOf('--working-dir') + 1];
  for (const match of yaml.matchAll(/takeScreenshot:\s*"?([\w./-]+)"?/g)) {
    if (workDir && match[1]) {
      const file = path.join(workDir, `${match[1]}.png`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.from(JPEG, 'base64'));
    }
  }
  for (const match of yaml.matchAll(/tapOn:\s*(?:id:\s*|\{\s*id:\s*)?"?([\w.-]+)"?/g)) {
    const next = match[1] === undefined ? undefined : taps[match[1]];
    if (next) setScreen(next);
    if (match[1] === 'home-increment') tapCount += 1;
  }
  return text(JSON.stringify({ success: true, commands_executed: 1, message: 'Flow executed successfully' }));
}

const input = createInterface({ input: process.stdin });
input.on('close', () => {
  record({ event: 'stdin-closed' });
  if (xcodebuildPid !== undefined) process.kill(xcodebuildPid, 'SIGTERM');
  process.exit(0);
});
input.on('line', line => {
  void (async () => {
    const message = JSON.parse(line) as Request;
    if (message.id === undefined) return;
    if (message.method === 'initialize') {
      send({
        id: message.id,
        result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'maestro', version: 'fake' } },
      });
      return;
    }
    if (!message.params) return;
    const { name, arguments: args } = message.params;
    findDevice(args.device_id);
    await startDriver(args.device_id);
    calls += 1;
    record({ event: 'call', name, args, n: calls, screen });
    if (calls > dieAfter) process.exit(3);
    if (calls === notConnectedOn) {
      send({
        id: message.id,
        result: text(`Failed to inspect screen: CliError: Device with id ${args.device_id} is not connected`, true),
      });
      return;
    }
    if (calls > unreachableAfter || args.device_id.startsWith(env.FAKE_UNREACHABLE_ON ?? '\0')) {
      send({ id: message.id, result: text('Failed to inspect screen: Device became unreachable during deviceInfo', true) });
      return;
    }
    const hangMark = `${env.FAKE_LOG ?? ''}.hang`;
    if (name === env.FAKE_HANG_TOOL && (env.FAKE_HANG_ON ?? args.device_id) === args.device_id && !fs.existsSync(hangMark)) {
      fs.writeFileSync(hangMark, String(process.pid));
      return;
    }
    if (!(await meet(name, args.device_id))) {
      send({ id: message.id, result: text('Failed to run: no other phone was called meanwhile', true) });
      return;
    }
    if (env.FAKE_DELAY_MS) await new Promise(resolve => setTimeout(resolve, Number(env.FAKE_DELAY_MS)));
    const delay = delays[calls - 1];
    if (delay !== undefined) await new Promise(resolve => setTimeout(resolve, delay));
    const notReadyMark = `${env.FAKE_LOG ?? ''}.not-ready`;
    const notReadySoFar = fs.existsSync(notReadyMark) ? fs.readFileSync(notReadyMark, 'utf8').length : 0;
    if (calls === 1 && notReadySoFar < notReadyTimes) {
      fs.appendFileSync(notReadyMark, '.');
      const why =
        'iOS driver not ready in time, consider increasing timeout by configuring MAESTRO_DRIVER_STARTUP_TIMEOUT env variable';
      send({ id: message.id, result: text(`Failed to inspect screen: ${why}`, true) });
      return;
    }
    if (calls === errorOn) {
      send({
        id: message.id,
        result: text('Failed to inspect screen: xcodebuild exited with code 65 before the runner started', true),
      });
      return;
    }
    if (name === 'inspect_screen') {
      reads += 1;
      const live = screenText(screen)
        .replace(/Open for \d+ s/g, `Open for ${String(40 + reads)} s`)
        .replace(/Taps: \d+/g, `Taps: ${String(tapCount)}`);
      send({ id: message.id, result: text(live) });
    } else if (name === 'take_screenshot')
      send({ id: message.id, result: { content: [{ type: 'image', data: screenshotOf(screen), mimeType: 'image/jpeg' }] } });
    else if (name === 'run')
      send({
        id: message.id,
        result: runFlow(withValues(args.yaml ?? fs.readFileSync(args.files?.[0] ?? '', 'utf8'), args.env)),
      });
    else send({ id: message.id, result: text(`unknown tool ${name}`, true) });
  })();
});
