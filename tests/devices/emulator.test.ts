import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Clock } from '../../src/clock.ts';
import { DeviceBackendError, DeviceRunningError } from '../../src/devices/backend.ts';
import {
  createEmulatorBackend,
  EMULATOR_LOG_MAX_BYTES,
  deviceProfileName,
  findAndroidSdk,
  parseAdbDevices,
  parseRunningEmulators,
  phoneProfiles,
  readAvds,
  readSystemImages,
  resolveAndroidSpec,
  sysdirToImage,
} from '../../src/devices/emulator.ts';
import { identityOf, systemProcesses } from '../../src/processes.ts';
import { watchedStarts } from '../../src/devices/watched-start.ts';
import { STOCK_EMULATOR_MB } from '../../src/registry/config.ts';
import { UsageError } from '../../src/registry/refusal.ts';
import { tempDir, untilGate } from '../support/fakes.ts';
import { ownerEnv } from '../support/isolate.ts';
import { isolatedEnv } from '../support/isolated-env.ts';
import { signalProcess } from '../support/signals.ts';
import { alive, until } from '../support/up-world.ts';

const LIVE = process.env.AGENTLANE_LIVE_EMULATOR === '1';

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function fakeSdk(): string {
  const root = tempDir('sdk');
  const image = (api: string, tag: string, abi: string) => {
    write(
      path.join(root, 'system-images', `android-${api}`, tag, abi, 'source.properties'),
      `AndroidVersion.ApiLevel=${api}\nSystemImage.Abi=${abi}\nSystemImage.TagId=${tag}\nSystemImage.TagDisplay=${tag === 'google_apis' ? 'Google APIs' : 'Google Play'}\n`,
    );
  };
  image('34', 'google_apis', 'arm64-v8a');
  image('36', 'google_apis', 'arm64-v8a');
  image('36', 'google_apis_playstore', 'arm64-v8a');
  image('37', 'google_apis', 'x86_64');
  write(path.join(root, 'platform-tools', 'adb'), '');
  write(path.join(root, 'emulator', 'emulator'), '');
  write(path.join(root, 'cmdline-tools', 'latest', 'bin', 'avdmanager'), '');
  return root;
}

test('the default Android spec is pixel_8 on the newest Google APIs image for the CPU, and a wrong runtime lists the choices', () => {
  const images = readSystemImages(fakeSdk());
  assert.equal(images.length, 4);
  const spec = resolveAndroidSpec(images, {}, 'arm64-v8a');
  assert.deepEqual(spec, {
    deviceType: 'pixel_8',
    deviceTypeName: 'Pixel 8',
    runtime: 'system-images;android-36;google_apis;arm64-v8a',
    runtimeName: 'Android API 36 (Google APIs, arm64-v8a)',
  });
  assert.equal(
    resolveAndroidSpec(images, { runtime: '34' }, 'arm64-v8a').runtime,
    'system-images;android-34;google_apis;arm64-v8a',
  );
  assert.equal(
    resolveAndroidSpec(images, { runtime: 'system-images;android-36;google_apis_playstore;arm64-v8a' }, 'arm64-v8a').runtimeName,
    'Android API 36 (Google Play, arm64-v8a)',
  );
  assert.equal(resolveAndroidSpec(images, { deviceType: 'pixel_9_pro' }, 'arm64-v8a').deviceTypeName, 'Pixel 9 Pro');
  assert.throws(
    () => resolveAndroidSpec(images, { runtime: 'android-99' }, 'arm64-v8a'),
    (error: unknown) => {
      assert.ok(error instanceof UsageError);
      assert.match(error.message, /system-images;android-36;google_apis;arm64-v8a/);
      return true;
    },
  );
  assert.throws(() => resolveAndroidSpec([], {}, 'arm64-v8a'), /sdkmanager/);
  assert.throws(() => resolveAndroidSpec(images, { deviceType: 'pixel 8; rm' }, 'arm64-v8a'), UsageError);
  assert.equal(deviceProfileName('medium_phone'), 'Medium Phone');
});

test('the Android types to choose from are the phones and tablets whose ids an emulator can be made with', () => {
  const printed =
    'wearos_square\ntv_1080p\nautomotive_portrait\nNexus 5\nmedium_tablet\npixel_9_pro_fold\nsmall_phone\n7in WSVGA (Tablet)\n';
  assert.deepEqual(phoneProfiles(printed), ['medium_tablet', 'pixel_9_pro_fold', 'small_phone']);
});

test("the AVD list reads each AVD's device profile and system image from its files", () => {
  const home = tempDir('avd');
  write(path.join(home, 'agentlane-emu-0a1b2c.ini'), `avd.ini.encoding=UTF-8\npath=${home}/agentlane-emu-0a1b2c.avd\n`);
  write(
    path.join(home, 'agentlane-emu-0a1b2c.avd', 'config.ini'),
    'hw.device.name=pixel_8\nimage.sysdir.1=system-images/android-36/google_apis/arm64-v8a/\n',
  );
  write(path.join(home, 'my-pixel-api36.ini'), 'path.rel=avd/my-pixel-api36.avd\n');
  write(path.join(home, 'my-pixel-api36.avd', 'config.ini'), 'hw.device.name=pixel_7\n');
  assert.deepEqual(
    readAvds(home).sort((a, b) => a.name.localeCompare(b.name)),
    [
      {
        name: 'agentlane-emu-0a1b2c',
        deviceType: 'pixel_8',
        runtime: 'system-images;android-36;google_apis;arm64-v8a',
        ini: path.join(home, 'agentlane-emu-0a1b2c.ini'),
        dir: `${home}/agentlane-emu-0a1b2c.avd`,
      },
      {
        name: 'my-pixel-api36',
        deviceType: 'pixel_7',
        runtime: '',
        ini: path.join(home, 'my-pixel-api36.ini'),
        dir: path.join(home, 'my-pixel-api36.avd'),
      },
    ],
  );
  assert.equal(
    sysdirToImage('system-images/android-35/google_apis/arm64-v8a/'),
    'system-images;android-35;google_apis;arm64-v8a',
  );
  assert.deepEqual(readAvds(path.join(home, 'missing')), []);
});

test('running emulators are read from the process list, with their console port when it was given', () => {
  const running = parseRunningEmulators([
    '/Users/x/Library/Android/sdk/emulator/emulator -avd agentlane-emu-0a1b2c -port 5584 -no-window -no-audio -no-boot-anim',
    '/Users/x/Library/Android/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64-headless -netdelay none -avd agentlane-emu-0a1b2c -port 5584',
    '/Users/x/Library/Android/sdk/emulator/emulator @my-pixel-api36',
    '/usr/bin/vim notes-about -avd x',
    'grep -avd',
  ]);
  assert.deepEqual(
    [...running],
    [
      ['agentlane-emu-0a1b2c', 5584],
      ['my-pixel-api36', null],
    ],
  );
  assert.deepEqual(
    parseAdbDevices('List of devices attached\nemulator-5584\tdevice\nemulator-5556\toffline\nR58M123\tdevice\n\n'),
    ['emulator-5584', 'emulator-5556'],
  );
});

test('the emulator backend refuses to boot, stop or delete an AVD it did not create, before running anything', async () => {
  const root = fakeSdk();
  const sdk = findAndroidSdk({ ANDROID_HOME: root, HOME: tempDir('home') });
  assert.ok(sdk);
  assert.equal(sdk.avdmanager, path.join(root, 'cmdline-tools', 'latest', 'bin', 'avdmanager'));
  const backend = createEmulatorBackend({ env: {}, logDir: tempDir('emulator-logs'), sdk });
  for (const name of ['my-pixel-api36', 'agentlane-emu-a', 'agentlane-emu-b', 'agentlane-pool-0a1b2c']) {
    await assert.rejects(backend.boot(name, 5584), DeviceBackendError);
    assert.throws(() => {
      backend.shutdown(name);
    }, DeviceBackendError);
    assert.throws(() => {
      backend.delete(name);
    }, DeviceBackendError);
    assert.throws(() => backend.create(name, backend.resolveSpec({})), DeviceBackendError);
  }
  const missing = createEmulatorBackend({ env: { HOME: tempDir('nosdk') }, logDir: tempDir('emulator-logs'), sdk: null });
  assert.throws(() => missing.resolveSpec({}), UsageError);
});

test('deleting an AVD that is running, when the caller refuses to stop it, stops and deletes nothing', async () => {
  const root = tempDir('emulator-refuse');
  const env = { ...isolatedEnv(root), PATH: '/usr/bin:/bin', ANDROID_HOME: fakeSdk() };
  const sdk = findAndroidSdk(env);
  assert.ok(sdk);
  const name = `agentlane-emu-${randomBytes(3).toString('hex')}`;
  const seen = path.join(root, 'stand-in-env.json');
  const emulator = spawn(
    process.execPath,
    [
      '-e',
      `require('fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.env)); setTimeout(() => {}, 30_000)`,
      '--',
      '-avd',
      name,
    ],
    { argv0: path.join(root, 'bin', 'emulator'), stdio: 'ignore', env },
  );
  try {
    const listed = () =>
      fs.existsSync(seen) &&
      parseRunningEmulators(spawnSync('ps', ['-A', '-o', 'args='], { encoding: 'utf8', env }).stdout.split('\n')).has(name);
    await until(listed);
    assert.ok(listed(), 'the stand-in emulator never showed in ps');
    const theirs = JSON.parse(fs.readFileSync(seen, 'utf8')) as Record<string, string>;
    assert.deepEqual(Object.fromEntries(Object.keys(env).map(key => [key, theirs[key]])), env);
    const backend = createEmulatorBackend({ env, logDir: path.join(root, 'emulator-logs'), sdk });
    assert.throws(() => {
      backend.delete(name, 'refuse');
    }, DeviceRunningError);
  } finally {
    emulator.kill();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  'live emulator: the defaults resolve on this Mac and the list sees every AVD',
  { skip: !LIVE && 'set AGENTLANE_LIVE_EMULATOR=1 to run against the Android SDK' },
  () => {
    const backend = createEmulatorBackend({ env: ownerEnv(), logDir: tempDir('emulator-logs') });
    const spec = backend.resolveSpec({});
    assert.equal(spec.deviceType, 'pixel_8');
    assert.match(spec.runtime, /^system-images;android-\d+(\.\d+)?;google_apis;(arm64-v8a|x86_64)$/);
    const names = backend.list().map(d => d.name);
    assert.ok(names.length > 0, 'at least one AVD on this Mac');
  },
);

test("a pool emulator's log past its limit moves to .1 at the next boot, and the boot's error still quotes the new log", async () => {
  const root = fakeSdk();
  for (const [tool, body] of [
    ['emulator/emulator', 'echo "fake emulator for $2"\nexit 3'],
    ['platform-tools/adb', 'exit 1'],
  ] as const) {
    fs.writeFileSync(path.join(root, tool), `#!/bin/sh\n${body}\n`);
    fs.chmodSync(path.join(root, tool), 0o755);
  }
  const home = tempDir('emulator-home');
  const sdk = findAndroidSdk({ ANDROID_HOME: root, HOME: home });
  assert.ok(sdk);
  const logDir = tempDir('emulator-logs');
  const name = 'agentlane-emu-c0ffee';
  const log = path.join(logDir, `${name}.log`);
  const earlier = `earlier boots\n${'x'.repeat(EMULATOR_LOG_MAX_BYTES)}\n`;
  fs.writeFileSync(log, earlier);
  const clock: Clock = { now: () => Date.now(), sleep: () => new Promise(resolve => setTimeout(resolve, 2)) };
  const backend = createEmulatorBackend({ env: { HOME: home }, logDir, sdk, host: 'linux', clock });
  try {
    await assert.rejects(backend.boot(name, 5584), (error: unknown) => {
      assert.ok(error instanceof DeviceBackendError);
      assert.match(error.message, /exited before it booted \(exit code 3\)/);
      assert.match(error.message, /fake emulator for agentlane-emu-c0ffee/);
      assert.doesNotMatch(error.message, /xxxx/);
      return true;
    });
    assert.equal(fs.readFileSync(`${log}.1`, 'utf8'), earlier);
    assert.equal(fs.readFileSync(log, 'utf8'), 'fake emulator for agentlane-emu-c0ffee\n');
  } finally {
    for (const dir of [root, home, logDir]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

const HEADLESS = '-no-window -no-audio -no-boot-anim';

/** What a stand-in emulator does, in seconds since it started: when its Android answers adb, falls silent and has booted. */
interface Course {
  answers?: number;
  silent?: number;
  boots?: number;
  /** A shell command that ends it as it starts. */
  ends?: string;
}

interface BootOptions {
  host?: NodeJS.Platform;
  /** The lane's project keeps the emulator as it comes. */
  stock?: boolean;
  /** The boot's lane ends this many seconds from now. */
  heldFor?: number;
}

interface Emulators {
  readonly logDir: string;
  /** Boots as a claim's own process does, and gives back what the caller heard once it had booted and while it waited. */
  boot(name: string, port: number, options?: BootOptions): Promise<{ told: string[]; slow: string[] }>;
  shutdown(name: string): void;
  /** Leaves the AVD with the state an emulator saved that was started with these arguments. */
  saved(name: string, args: string): void;
  memoryMb(name: string): number | null;
  startsWithout(): string | null;
  /** What adb was called with, oldest first. */
  adbCalls(): string[];
  /** Each start's arguments, oldest first. */
  starts(): string[];
  /** The process ids of the starts, oldest first. */
  pids(): number[];
  setVersion(version: string): void;
  /** Lets the seconds go by with no claim waiting. */
  pass(seconds: number): void;
  /** The Mac sleeps for the seconds: the clock runs on and the emulators don't. */
  sleep(seconds: number): void;
  /** The seconds gone by, less those the Mac slept. */
  passed(): number;
}

/** Whether the process has got as far as being the stand-in emulator its script turns into. */
function isEmulator(pid = 0): boolean {
  return /^\s*emulator /.test(systemProcesses.info(pid)?.command ?? '');
}

/** What the stand-ins' SDKs run, each reading its own test's folder in HOME. */
const STAND_INS = {
  'emulator/emulator': `rm -f "$HOME/emulator-$4"
echo "$$ $*" >> "$HOME/starts"
case "$*" in *"-gpu host"*) . "$HOME/on-gpu";; *) . "$HOME/without";; esac
case "$*" in *"-qemu -m"*) . "$HOME/small";; esac
exec -a emulator /bin/bash -c 'read -r -t 300 <>"$0"' "$HOME/never" "$@"`,
  'platform-tools/adb': `echo "$*" >> "$HOME/adb"
up="$HOME/$2"
[ -f "$up" ] || exit 1
case "$*" in
  *sys.boot_completed) [ ! -s "$up" ] || echo 1;;
  *"emu avd name") read -r name < "$up"; echo "$name";;
  *"packages -d") cat "$HOME/off";;
  *"emu kill") [ ! -f "$HOME/stops" ] || { kill "$(tail -1 "$HOME/starts" | cut -d' ' -f1)"; rm "$up"; };;
esac`,
};
let written: Record<string, string> | undefined;

/** Their files, made once, because macOS takes a tenth of a second to check each script that is new to it. */
function standIns(): Record<string, string> {
  if (written) return written;
  const dir = tempDir('emulator-stand-ins');
  written = Object.fromEntries(
    Object.entries(STAND_INS).map(([tool, body]) => {
      const file = path.join(dir, path.basename(tool));
      fs.writeFileSync(file, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
      return [tool, file];
    }),
  );
  return written;
}

/** How many seconds pass between two looks of a claim: fewer while it has only begun. */
const turnAfter = (seconds: number) => (seconds < 30 ? 10 : 20);

/**
 * An SDK whose emulators take one course on the Mac's GPU and another without it, end as they start with the smaller memory
 * when `small` says how, and stop when told to with `stops`, which most of these tests are about their not doing.
 * Time passes only while the last emulator started is up and hasn't booted, so a slow machine can't run a boot out of it, and it passes in
 * steps that end where a course or a lane does, so that a claim of minutes takes few of them.
 */
function emulators(
  t: TestContext,
  onGpu: Course,
  without: Course = { boots: 0 },
  { small = ':', stops = false, off = [] }: { small?: string; stops?: boolean; off?: readonly string[] } = {},
): Emulators {
  const root = fakeSdk();
  const home = tempDir('emulator-home');
  const logDir = tempDir('emulator-logs');
  const log = path.join(home, 'starts');
  assert.equal(spawnSync('mkfifo', [path.join(home, 'never')]).status, 0);
  fs.writeFileSync(path.join(home, 'on-gpu'), onGpu.ends ?? ':');
  fs.writeFileSync(path.join(home, 'without'), without.ends ?? ':');
  fs.writeFileSync(path.join(home, 'small'), small);
  fs.writeFileSync(path.join(home, 'off'), off.map(pkg => `package:${pkg}\n`).join(''));
  if (stops) fs.writeFileSync(path.join(home, 'stops'), '');
  for (const [tool, script] of Object.entries(standIns())) {
    fs.rmSync(path.join(root, tool));
    fs.symlinkSync(script, path.join(root, tool));
  }
  const lines = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
  const pids = () => lines().map(line => Number(line.split(' ')[0]));
  const starts = () => lines().map(line => line.slice(line.indexOf(' ') + 1));
  const setVersion = (version: string) => {
    write(path.join(root, 'emulator', 'source.properties'), `Pkg.Revision=${version}\n`);
  };
  setVersion('37.1.11');
  t.after(() => {
    for (const pid of pids()) signalProcess(pid, 'SIGKILL');
    for (const dir of [root, home, logDir]) fs.rmSync(dir, { recursive: true, force: true });
  });
  const sdk = findAndroidSdk({ ANDROID_HOME: root, HOME: home });
  assert.ok(sdk);

  const began = Date.now();
  let awake = 0;
  let slept = 0;
  let wokeAt = 0;
  let claimed = 0;
  let endsAt = Infinity;
  const up = new Set<number>();
  const startedAt = new Map<number, number>();
  const kill = process.kill.bind(process);
  const isThere = (pid: number) => {
    try {
      return pid > 1 && kill(pid, 0);
    } catch {
      return false;
    }
  };
  const pass = (seconds: number) => {
    awake += seconds;
    for (const [i, start] of starts().entries()) {
      const pid = pids()[i] ?? 0;
      if (!startedAt.has(pid)) startedAt.set(pid, awake - seconds);
      if (!isThere(pid)) continue;
      const age = awake - (startedAt.get(pid) ?? 0);
      const course = start.includes('-gpu host') ? onGpu : without;
      const [, name = '', , port = ''] = start.split(' ');
      const up = path.join(home, `emulator-${port}`);
      if (age >= (course.boots ?? Infinity)) fs.writeFileSync(up, `${name}\n`);
      else if (age >= (course.silent ?? Infinity)) fs.rmSync(up, { force: true });
      else if (age >= (course.answers ?? Infinity)) fs.writeFileSync(up, '');
    }
  };
  const untilNext = () => {
    const courses = starts().flatMap((start, i) => {
      const { answers = Infinity, silent = Infinity, boots = Infinity } = start.includes('-gpu host') ? onGpu : without;
      return [answers, silent, boots].map(at => (startedAt.get(pids()[i] ?? 0) ?? awake) + at);
    });
    return Math.min(turnAfter(awake - claimed), ...[...courses, endsAt].filter(at => at > awake).map(at => at - awake));
  };
  /** Whether the last emulator started has booted, so that its claim only has to look again. */
  const booted = () => {
    const [start = '', pid = 0] = [starts().at(-1), pids().at(-1)];
    const { boots = Infinity } = start.includes('-gpu host') ? onGpu : without;
    const from = startedAt.get(pid);
    return from !== undefined && awake > from && awake - from >= boots;
  };
  const clock: Clock = {
    now: () => began + (awake + slept) * 1000,
    async sleep(ms) {
      await new Promise(resolve => setTimeout(resolve, 2));
      const last = pids().at(-1) ?? 0;
      if (ms < 1000) awake += ms / 1000;
      else if (isThere(last) && !booted() && (up.has(last) || isEmulator(last))) {
        up.add(last);
        pass(untilNext());
      }
    },
  };
  let killed = false;
  t.mock.method(process, 'kill', (pid: number, signal?: NodeJS.Signals | 0) => {
    if (signal === 'SIGKILL' && pids().includes(pid)) killed = true;
    return kill(pid, signal);
  });
  /** A shutdown's own wait: one that has sent SIGKILL ends when the process does, any other runs out at once. */
  const pause = () => {
    if (!killed) awake += 60;
  };
  const backend = (host: NodeJS.Platform = 'darwin') =>
    createEmulatorBackend({
      env: { HOME: home, PATH: '/usr/bin:/bin' },
      logDir,
      sdk,
      host,
      clock,
      wokeAt: () => wokeAt,
      pause,
    });
  return {
    logDir,
    starts,
    pids,
    setVersion,
    pass,
    sleep(seconds) {
      slept += seconds;
      wokeAt = clock.now();
    },
    passed: () => awake,
    memoryMb: name => backend().measure?.(name)?.memoryMb ?? null,
    startsWithout: () => backend().startsWithout?.() ?? null,
    adbCalls: () => fs.readFileSync(path.join(home, 'adb'), 'utf8').trim().split('\n'),
    async boot(name, port, { host, heldFor = Infinity, stock = false } = {}) {
      const told: string[] = [];
      const slow: string[] = [];
      claimed = awake;
      endsAt = awake + heldFor;
      await backend(host).boot(name, port, note => told.push(note), {
        slow: note => slow.push(note),
        held: () => awake < endsAt,
        stock,
      });
      return { told, slow };
    },
    shutdown(name) {
      backend().shutdown(name);
    },
    saved(name, args) {
      const dir = path.join(sdk.avdHome, `${name}.avd`);
      write(path.join(sdk.avdHome, `${name}.ini`), `path=${dir}\n`);
      write(path.join(dir, 'snapshots', 'default_boot', 'snapshot.pb'), `\x08\x01${args.split(' ').join('\x1a')}\x1a`);
    },
  };
}

function avdNames(count: number): string[] {
  return Array.from({ length: count }, () => `agentlane-emu-${randomBytes(3).toString('hex')}`);
}

const PACKETS = '-append vmw_vsock_virtio_transport_common.virtio_transport_max_vsock_pkt_buf_size=16384';
const plain = (name: string, port: number) => `-avd ${name} -port ${String(port)} ${HEADLESS}`;
const drawn = (name: string, port: number) => `${plain(name, port)} -gpu host -qemu ${PACKETS}`;
const small = (name: string, port: number) => `${plain(name, port)} -qemu -m 1536 ${PACKETS}`;
const light = (name: string, port: number) => `${plain(name, port)} -gpu host -qemu -m 1536 ${PACKETS}`;
const LANE_ENDED = /^DeviceBackendError: the lane ended while emulator/;

test("an emulator draws on the Mac's GPU and has less memory, and on Linux starts as it always has", async t => {
  const e = emulators(t, { boots: 0 });
  const [mac = '', linux = ''] = avdNames(2);
  assert.deepEqual(await e.boot(mac, 5584), { told: [], slow: [] });
  assert.deepEqual(await e.boot(linux, 5582, { host: 'linux' }), { told: [], slow: [] });
  assert.deepEqual(e.starts(), [light(mac, 5584), plain(linux, 5582)]);
});

test('an emulator whose saved state has large adb packets starts from cold, and from its saved state once that has small ones', async t => {
  const e = emulators(t, { boots: 0 }, { boots: 0 }, { stops: true });
  const [mac = '', linux = ''] = avdNames(2);
  e.saved(mac, `${plain(mac, 5584)} -gpu host -qemu -m 1536`);
  await e.boot(mac, 5584);
  const cold = `${plain(mac, 5584)} -no-snapshot-load -gpu host -qemu -m 1536 ${PACKETS}`;
  assert.deepEqual(e.starts(), [cold]);
  e.shutdown(mac);
  e.saved(mac, cold);
  await e.boot(mac, 5584);
  e.saved(linux, plain(linux, 5582));
  await e.boot(linux, 5582, { host: 'linux' });
  assert.deepEqual(e.starts().slice(1), [light(mac, 5584), plain(linux, 5582)]);
});

test("an emulator that exits when it starts on the Mac's GPU starts again without it and says so, and later ones skip the GPU until the emulator is updated", async t => {
  const e = emulators(t, { ends: 'exit 1' });
  const [first = '', second = '', updated = ''] = avdNames(3);
  const { told } = await e.boot(first, 5584);
  assert.equal(told.length, 1);
  assert.match(
    told[0] ?? '',
    new RegExp(
      `^emulator ${first} exited before it booted \\(exit code 1\\).*started again without it.*until the Android emulator`,
    ),
  );
  assert.deepEqual((await e.boot(second, 5582)).told, [], 'the next lane neither pays for the failed start nor hears of it');
  e.setVersion('38.0.0');
  assert.equal((await e.boot(updated, 5580)).told.length, 1);
  assert.deepEqual(e.starts(), [
    light(first, 5584),
    drawn(first, 5584),
    plain(first, 5584),
    small(second, 5582),
    light(updated, 5580),
    drawn(updated, 5580),
    plain(updated, 5580),
  ]);
});

test("an emulator that won't start with less memory starts again with its own and says so, and later ones start that way", async t => {
  const e = emulators(t, { boots: 0 }, { boots: 0 }, { small: 'exit 1' });
  const [first = '', second = ''] = avdNames(2);
  const { told } = await e.boot(first, 5584);
  assert.equal(told.length, 1);
  assert.match(
    told[0] ?? '',
    new RegExp(
      `^emulator ${first} exited before it booted .*started again with the emulator's own memory.*until the Android emul`,
    ),
  );
  assert.equal(e.memoryMb(first), STOCK_EMULATOR_MB);
  assert.deepEqual((await e.boot(second, 5582)).told, []);
  assert.deepEqual(e.starts(), [light(first, 5584), drawn(first, 5584), drawn(second, 5582)]);
  const file = path.join(e.logDir, 'no-small-memory.json');
  assert.equal(
    e.startsWithout(),
    `emulators on this Mac start with their own memory until the Android emulator is updated or ${file} is deleted, because emulator ${first} exited before it booted (exit code 1)`,
  );
  fs.rmSync(file);
  assert.equal(e.startsWithout(), null);
});

test('an emulator that answers but never boots with less memory fails its claim, and the next claim starts it again with its own', async t => {
  const e = emulators(t, { answers: 20 }, { answers: 20, boots: 40 });
  const [name = ''] = avdNames(1);
  await assert.rejects(
    e.boot(name, 5584),
    /did not finish booting .*The next claim starts it again without the GPU and with the emulator's own memory, which is more$/,
  );
  const { told } = await e.boot(name, 5584);
  assert.match(told.join('\n'), /^emulator \S+ had not booted 3\d\d s after it started\. .*started again without it and with/);
  assert.deepEqual(e.starts(), [light(name, 5584), plain(name, 5584)]);
  assert.equal(alive(e.pids()[0] ?? 0), false);
  assert.match(told.join('\n'), /can lose its adb connection under load\. /);
  assert.match(
    e.startsWithout() ?? '',
    /adb connection .* until .*did not finish booting as emulator-5584 within 3\d\d s$/,
    'the first failure stands',
  );
});

test('an emulator that booted after its claim gave up on it is kept by the next claim', async t => {
  const e = emulators(t, { answers: 20, boots: 320 });
  const [name = ''] = avdNames(1);
  await assert.rejects(e.boot(name, 5584), /did not finish booting/);
  e.pass(40);
  assert.deepEqual((await e.boot(name, 5584)).told, []);
  assert.deepEqual([e.starts(), alive(e.pids()[0] ?? 0)], [[light(name, 5584)], true]);
});

test("a running emulator starts again with its own memory when the lane's project asks for that, and counts for it", async t => {
  const e = emulators(t, { boots: 0 }, { boots: 0 }, { stops: true });
  const [name = ''] = avdNames(1);
  await e.boot(name, 5584);
  assert.equal(e.memoryMb(name), null);
  await e.boot(name, 5584, { stock: true });
  await e.boot(name, 5584, { stock: true });
  assert.deepEqual(e.starts(), [light(name, 5584), drawn(name, 5584)]);
  assert.equal(e.memoryMb(name), STOCK_EMULATOR_MB);
});

test('an emulator that goes back to the pool has the apps agentlane turned off on again, for a project on an older agentlane', async t => {
  const off = ['com.google.android.tts', 'com.google.android.apps.wellbeing', 'com.example.off'];
  const e = emulators(t, { boots: 0 }, { boots: 0 }, { stops: true, off });
  const [name = ''] = avdNames(1);
  await e.boot(name, 5584);
  e.shutdown(name);
  const ran = e.adbCalls();
  const on = ran.find(call => call.includes('pm enable')) ?? '';
  assert.match(on, /^-s emulator-5584 shell pm enable --user 0 com\.google\.android\.tts & pm enable .*wellbeing & wait/);
  assert.match(on, /; pm install-existing --user 0 com\.google\.android\.apps\.wellbeing$/, 'a cold boot would lose it');
  assert.equal(on.includes('com.example.off'), false);
  assert.ok(ran.indexOf(on) < ran.findIndex(call => call.endsWith('emu kill')));
});

for (const [end, how] of [
  ['exit 0', 'exit code 0'],
  ['kill -TERM $$', 'signal SIGTERM'],
  ['kill -INT $$', 'signal SIGINT'],
  ['kill -HUP $$', 'signal SIGHUP'],
  ['kill -KILL $$', 'signal SIGKILL'],
] as const) {
  test(`an emulator something else stops while it boots, by ${how}, stays stopped`, async t => {
    const e = emulators(t, { ends: end });
    const [name = ''] = avdNames(1);
    await assert.rejects(e.boot(name, 5584), (error: Error) => error.message.includes(`exited before it booted (${how})`));
    assert.deepEqual(e.starts(), [light(name, 5584)]);
  });
}

test("an emulator that hangs when it starts on the Mac's GPU is killed and starts again without it, and the next one skips the GPU", async t => {
  const e = emulators(t, {});
  const [first = '', second = ''] = avdNames(2);
  const { told } = await e.boot(first, 5584);
  assert.equal(told.length, 1);
  assert.match(told[0] ?? '', new RegExp(`^emulator ${first} did not answer adb in the 150 s after .*started again without it`));
  const [hung = 0, again = 0] = e.pids();
  assert.deepEqual([alive(hung), alive(again)], [false, true]);
  assert.deepEqual((await e.boot(second, 5582)).told, []);
  assert.deepEqual(e.starts(), [light(first, 5584), plain(first, 5584), plain(second, 5582)]);
});

test("a healthy emulator on the Mac's GPU that takes minutes to answer and to boot is left to finish, and its caller hears once that it is slow", async t => {
  const e = emulators(t, { answers: 140, boots: 280 });
  const [name = ''] = avdNames(1);
  const { told, slow } = await e.boot(name, 5584);
  assert.deepEqual(told, []);
  assert.equal(slow.length, 1);
  assert.match(slow[0] ?? '', new RegExp(`^emulator ${name} is still booting after 30 s`));
  assert.deepEqual(e.starts(), [light(name, 5584)]);
});

test('an emulator whose Android answers but has not booted in 300 s fails its claim and is left alone, and the next start skips the GPU', async t => {
  const e = emulators(t, { answers: 40 });
  const [first = '', second = ''] = avdNames(2);
  await assert.rejects(e.boot(first, 5584), /did not finish booting as emulator-5584 within 300 s.*start without the GPU/);
  assert.equal(alive(e.pids()[0] ?? 0), true);
  await e.boot(second, 5582);
  assert.deepEqual(e.starts(), [light(first, 5584), plain(second, 5582)]);
});

test("when the start without the GPU doesn't boot either, the claim ends within its 300 s and the GPU isn't blamed", async t => {
  const e = emulators(t, {}, {});
  const [first = '', second = ''] = avdNames(2);
  await assert.rejects(
    e.boot(first, 5584),
    /did not finish booting .*\nBefore that, with -gpu host -qemu -m 1536 -append \S+=16384: emulator .* did not answer/,
  );
  assert.ok(e.passed() < 320, `the claim took ${String(e.passed())} s`);
  await assert.rejects(e.boot(second, 5582, { heldFor: 20 }), LANE_ENDED);
  await until(() => e.starts().length === 3);
  assert.equal(e.starts().at(-1), light(second, 5582));
});

test('a hung emulator whose claim was cut short is killed by the next claim that waits for it, and starts again without the GPU', async t => {
  const e = emulators(t, {});
  const [name = ''] = avdNames(1);
  await assert.rejects(e.boot(name, 5584, { heldFor: 80 }), LANE_ENDED);
  assert.deepEqual([e.starts().length, alive(e.pids()[0] ?? 0)], [1, true], 'a claim whose lane has ended starts nothing more');
  const { told } = await e.boot(name, 5584);
  assert.match(told.join('\n'), /did not answer adb in the 1[5-7]\d s after it started\..*started again without it/);
  assert.ok(e.passed() < 200, `the two claims took ${String(e.passed())} s`);
  assert.equal(alive(e.pids()[0] ?? 0), false);
  assert.deepEqual(e.starts(), [light(name, 5584), plain(name, 5584)]);
});

test('a claim that dies as it kills a hung emulator leaves it to the next claim, and none other kills it before', async t => {
  const e = emulators(t, {});
  const [name = ''] = avdNames(1);
  await assert.rejects(e.boot(name, 5584, { heldFor: 40 }), LANE_ENDED);
  const source = JSON.stringify(path.resolve(import.meta.dirname, '../../src/devices/watched-start.ts'));
  const take = `import { watchedStarts } from ${source};
const starts = watchedStarts(${JSON.stringify(e.logDir)});
process.stdout.write(String(starts.take('${name}', starts.read('${name}'))));
setTimeout(() => {}, 300_000);`;
  const start = watchedStarts(e.logDir).read(name);
  assert.ok(start);
  const taker = spawn(process.execPath, ['--input-type=module', '-e', take], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => taker.kill('SIGKILL'));
  const [said] = (await once(taker.stdout, 'data')) as [Buffer];
  assert.equal(said.toString(), 'true');
  assert.deepEqual([watchedStarts(e.logDir).read(name), watchedStarts(e.logDir).take(name, start)], [null, false]);
  taker.kill('SIGKILL');
  await once(taker, 'exit');
  const { told } = await e.boot(name, 5584);
  assert.match(told.join('\n'), /did not answer adb .*started again without it/);
  assert.equal(alive(e.pids()[0] ?? 0), false);
  assert.deepEqual(e.starts(), [light(name, 5584), plain(name, 5584)]);
});

test('a hung emulator that could not be killed is killed by the next claim', async t => {
  const e = emulators(t, {});
  const [name = ''] = avdNames(1);
  const kill = process.kill.bind(process);
  const refused = t.mock.method(process, 'kill', (pid: number, signal?: NodeJS.Signals | 0) => {
    if (signal === 'SIGKILL') throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    return kill(pid, signal);
  });
  await assert.rejects(e.boot(name, 5584), /kill EPERM/);
  refused.mock.restore();
  assert.equal((await e.boot(name, 5584)).told.length, 1);
  assert.deepEqual([e.starts().length, alive(e.pids()[0] ?? 0)], [2, false]);
});

for (const [what, course, meanwhile] of [
  ['is still slow to answer', { answers: 140, boots: 200 }, () => undefined],
  [
    'booted with no claim there, and adb is slow to find',
    { answers: 1040, boots: 1040 },
    e => {
      e.pass(980);
    },
  ],
  ['answered that claim and has been silent since', { answers: 10, silent: 30, boots: 300 }, () => undefined],
  [
    'slept with the Mac',
    { answers: 120, boots: 120 },
    e => {
      e.sleep(8 * 3600);
    },
  ],
] as const satisfies readonly (readonly [string, Course, (e: Emulators) => void])[]) {
  test(`a healthy emulator whose claim was cut short, and which ${what}, is left to finish by the next claim`, async t => {
    const e = emulators(t, course);
    const [name = ''] = avdNames(1);
    await assert.rejects(e.boot(name, 5584, { heldFor: 40 }), LANE_ENDED);
    meanwhile(e);
    assert.deepEqual((await e.boot(name, 5584)).told, []);
    assert.deepEqual([e.starts().length, alive(e.pids()[0] ?? 0)], [1, true]);
  });
}

test('the hours the Mac sleeps while an emulator boots are not held against it', async t => {
  const e = emulators(t, { answers: 40, boots: 60 });
  const [name = ''] = avdNames(1);
  const booting = e.boot(name, 5584);
  e.sleep(8 * 3600);
  assert.deepEqual((await booting).told, []);
  assert.deepEqual(e.starts(), [light(name, 5584)]);
});

for (const [what, flags, startOf] of [
  ['another AVD', `-avd other -gpu host`, (start: string) => start],
  ['neither setting', '-avd NAME', (start: string) => start],
  ['another start time', '-avd NAME -gpu host', () => 'Mon Oct 12 00:00:00 2026'],
] as const) {
  test(`a process that has a hung emulator's pid but ${what} is never killed for it`, async t => {
    const e = emulators(t, {});
    const [name = ''] = avdNames(1);
    await assert.rejects(e.boot(name, 5584, { heldFor: 40 }), LANE_ENDED);
    const args = ['-e', 'setTimeout(()=>{},300000)', '--', ...flags.replace('NAME', name).split(' ')];
    const bystander = spawn(process.execPath, args, { stdio: 'ignore' });
    t.after(() => bystander.kill('SIGKILL'));
    const pid = bystander.pid ?? 0;
    const start = startOf(identityOf(systemProcesses, pid)?.start ?? '');
    fs.writeFileSync(path.join(e.logDir, `${name}.starting.json`), JSON.stringify({ pid, start, answered: false }));
    await assert.rejects(e.boot(name, 5584), /did not finish booting/);
    assert.deepEqual([alive(pid), alive(e.pids()[0] ?? 0)], [true, true]);
  });
}

test('no second emulator starts on an AVD that another process runs once the start on the GPU has ended, and that one is left alone', async t => {
  const gate = path.join(tempDir('emulator-gate'), 'open');
  const e = emulators(t, { ends: `${untilGate(gate)}; exit 1` });
  const [name = ''] = avdNames(1);
  const args = ['-c', `exec -a emulator "${process.execPath}" -e "setTimeout(()=>{},300000)" -- -avd ${name} -port 5582`];
  const booting = e.boot(name, 5584);
  const other = spawn('/bin/bash', args, { stdio: 'ignore' });
  t.after(() => other.kill('SIGKILL'));
  await until(() => isEmulator(other.pid));
  fs.writeFileSync(gate, '');
  await assert.rejects(booting, /exited before it booted \(exit code 1\), and another process runs/);
  assert.deepEqual([e.starts(), alive(other.pid ?? 0)], [[light(name, 5584)], true]);
});

test('a claim whose emulator boots without the GPU succeeds when that can not be written down, and says so in its one line', async t => {
  const e = emulators(t, { ends: 'exit 1' });
  fs.mkdirSync(path.join(e.logDir, 'no-gpu.json'));
  const [name = ''] = avdNames(1);
  const { told } = await e.boot(name, 5584);
  assert.equal(told.length, 1);
  assert.match(told[0] ?? '', /started again without it.*The next emulator here tries the GPU again, because .*EISDIR/);
});

test('shutting down a start on the GPU that ignores it kills one whose Android never answered, and no other', async t => {
  const hung = emulators(t, {});
  const answering = emulators(t, { answers: 10 });
  const [silent = '', talking = ''] = avdNames(2);
  await assert.rejects(hung.boot(silent, 5584, { heldFor: 40 }), LANE_ENDED);
  await assert.rejects(answering.boot(talking, 5582, { heldFor: 40 }), LANE_ENDED);
  hung.shutdown(silent);
  assert.throws(() => {
    answering.shutdown(talking);
  }, /did not stop within/);
  assert.deepEqual([alive(hung.pids()[0] ?? 0), alive(answering.pids()[0] ?? 0)], [false, true]);
});
