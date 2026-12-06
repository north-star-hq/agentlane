import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { laneBrowser, hasBrowser } from '../browser/lane-browser.ts';
import { keepFailureEvidence } from '../browser/evidence.ts';
import { realBrowserTools } from '../browser/tools.ts';
import { adbTools } from '../devices/adb.ts';
import { describeRestored, restoreReverse } from '../devices/android.ts';
import { DEVICES_ENV, laneEnvironment, LOAN_ENV, webUrl } from '../hooks/env.ts';
import { CLI, TOOL } from '../name.ts';
import type { MobileConfig, ProjectConfig, ProjectPlatform } from '../project/config.ts';
import { asMobile, findProjectConfig, loadLaneConfig } from '../project/config.ts';
import type { Listed, ProcessInfo, Standing } from '../processes.ts';
import { describeOwner, resolveOwner, sessionChain } from '../registry/owner.ts';
import { stateDir } from '../registry/paths.ts';
import { NotClaimed, Refusal, UsageError } from '../registry/refusal.ts';
import { Registry } from '../registry/registry.ts';
import { keepTouching, recordCall, touchLane } from '../registry/touch.ts';
import { resolveFolder } from '../registry-cli.ts';
import type { LanePark } from '../registry/parks.ts';
import type { Lane } from '../registry/types.ts';
import type { ServiceSystem } from '../services/system.ts';
import { configPlatform, laneDir, readUpRecord } from './lane-files.ts';
import type { EnvDeps } from './deps.ts';
import { reversePorts } from './doctor.ts';
import {
  inheritedDevices,
  lendDevices,
  refuseDevicesBefore,
  refuseDevicesOn,
  type DeviceSetup,
  type Lending,
} from './exec-devices.ts';
import { driverVariables } from './maestro-env.ts';
import { throughDoor, type Door, type LaneSeat } from './exec-up.ts';
import { enterLane } from './wake.ts';
import { upWaker } from './waker.ts';

function lenientConfig(
  file: string | null,
  platform: ProjectPlatform | null | undefined,
  log: (line: string) => void,
): { config: ProjectConfig | null; problem: string | null } {
  if (!file) return { config: null, problem: null };
  try {
    return { config: loadLaneConfig(file, platform), problem: null };
  } catch (error) {
    const problem = (error as Error).message;
    log(`${TOOL} exec: only the lane's own variables are set, and maestro refuses to run, because ${problem}`);
    return { config: null, problem };
  }
}

/** The hygiene and the scheme approval `up` gives the lane's simulator, for the ones `exec --devices` borrows. */
function deviceSetup(config: ProjectConfig | null): DeviceSetup {
  const app = config && asMobile(config)?.app;
  return {
    hygiene: config?.hygiene ?? {},
    approval: app?.platform === 'ios' && app.scheme ? { scheme: app.scheme, bundleId: app.bundleId } : null,
  };
}

/**
 * Puts back the adb reverse rules up set on the lane's emulator. A Maestro session's close can reset the emulator's adb
 * transport, so the next command would run against an app that can't reach its bundler or API.
 */
async function restoreDeviceNetwork(deps: EnvDeps, config: MobileConfig | null, lane: Lane, dir: string): Promise<void> {
  const serial = lane.device?.platform === 'android' ? lane.device.serial : null;
  if (!config || !serial || (readUpRecord(dir)?.reversed ?? []).length === 0) return;
  const wanted = reversePorts(config, lane);
  if (wanted.size === 0) return;
  try {
    const restored = await restoreReverse(adbTools(deps, serial), wanted, 'since the last command');
    if (restored.size > 0) deps.log(`${TOOL} exec: ${describeRestored(restored, serial, 'before the command')}`);
  } catch (error) {
    deps.log(
      `${TOOL} exec: could not restore adb reverse on ${serial} (${(error as Error).message.split('\n')[0] ?? ''}); ${CLI} doctor names the fix`,
    );
  }
}

export const CALLER_POLL_MS = 1000;
export const CALLER_START_CHECK_MS = 10_000;
export const STOP_GRACE_MS = 5000;
const STOP_CHECK_MS = 100;
const CALLER_GONE_EXIT = 128 + os.constants.signals.SIGHUP;

interface Caller {
  gone(): boolean;
}

function callerOf(deps: EnvDeps): Caller {
  const { system, clock } = deps;
  const parentPid = deps.parentPid ?? (() => process.ppid);
  const pid = parentPid();
  const above = sessionChain(system.processes, pid, deps.env).ancestors;
  let startsReadAt = clock.now();
  const startsDue = () => above.length > 0 && clock.now() - startsReadAt >= CALLER_START_CHECK_MS;
  return {
    gone: () => {
      if (parentPid() !== pid || above.some(p => !system.exists(p.pid))) return true;
      if (!startsDue()) return false;
      startsReadAt = clock.now();
      const now = system.runningWithParents(above.map(p => p.pid));
      return now !== undefined && above.some(p => endedOrReplaced(p, now.get(p.pid)));
    },
  };
}

function endedOrReplaced(recorded: ProcessInfo, now: Standing | undefined): boolean {
  return now === undefined || (now.start !== recorded.start && now.ppid !== recorded.ppid);
}

interface Exited {
  kind: 'exited';
  code: number;
  hungUp: boolean;
}

type Ending = Exited | { kind: 'caller-gone' };

export interface ExecOptions {
  /**
   * What the command asks of the lane, and how to bring the lane up when the caller holds none or holds one not up for
   * its platform. Without it, exec refuses a caller with no lane.
   */
  door?: Door;
  /**
   * The simulators the command wants, the lane's own included: exec borrows the rest from the pool for as long as the
   * command runs, takes what it can get at once, and sets AGENTLANE_DEVICES. Refused on a lane with no iOS simulator.
   */
  devices?: number;
}

interface Held {
  lane: Lane;
  park: LanePark | null;
}

function takeHeldLane(deps: EnvDeps, seat: LaneSeat): Held | null {
  const registry = Registry.open({
    dir: seat.state,
    processes: deps.processes,
    ports: deps.ports,
    devices: deps.devices,
    clock: deps.clock,
  });
  try {
    const lane = registry.takeBack(seat.owner, seat.worktree);
    if (!lane) return null;
    recordCall(seat.state, { id: lane.id, token: lane.token }, deps.clock.now());
    return { lane, park: registry.parkOf(lane.id) };
  } finally {
    registry.close();
  }
}

/**
 * Runs a command with the lane's environment and returns its exit code. When the process that started exec, or any
 * process above it, goes away while the command runs, exec ends the command and every process below it, and returns
 * 129 as a hung-up command would.
 */
export async function execInLane(deps: EnvDeps, argv: readonly string[], options: ExecOptions = {}): Promise<number> {
  const [command, ...args] = argv;
  if (command === undefined) throw new UsageError('exec needs a command', `${CLI} exec -- <command> [args...]`);
  const caller = callerOf(deps);
  const folder = resolveFolder(deps.cwd);
  const owner = resolveOwner(deps.env, deps.processes, deps.selfPid);
  const state = stateDir(deps.env);
  const seat: LaneSeat = { state, owner, worktree: folder.worktree };
  let held = takeHeldLane(deps, seat);
  const door = options.door;
  const { devices } = options;
  if (devices !== undefined) refuseDevicesBefore(door?.platform, held?.lane ?? null, deps.cwd);
  if (door) {
    const result = await throughDoor(deps, seat, held?.lane ?? null, door);
    if (result.kind === 'exit') return result.code;
    if (result.changed) held = takeHeldLane(deps, seat);
  }
  if (!held) {
    throw new NotClaimed(`${describeOwner(owner)} holds no lane in ${folder.worktree}`, `${CLI} up   (or ${CLI} claim)`);
  }
  const entry = { stateDir: state, processes: deps.processes, clock: deps.clock };
  const lane = await enterLane(entry, held.lane, held.park, upWaker(deps), line => {
    deps.log(`${TOOL} exec: ${line}`);
  });
  const dir = laneDir(state, lane.id);
  const record = readUpRecord(dir);
  const platform = door?.platform ?? configPlatform(record, lane);
  if (devices !== undefined) refuseDevicesOn(lane, platform);
  const site = { dir: state, processes: deps.processes, clock: deps.clock };
  const ref = { id: lane.id, token: lane.token };
  touchLane(site, ref, `exec: ${command}`);
  const { config, problem } = lenientConfig(record?.config ?? findProjectConfig(deps.cwd), platform, deps.log);
  let env = laneEnvironment(deps.env, lane, config, dir, await driverVariables(deps, config, lane, dir, problem));
  await restoreDeviceNetwork(deps, config && asMobile(config), lane, dir);
  const browser = hasBrowser(lane)
    ? await laneBrowser({
        tools: deps.browser ?? realBrowserTools,
        stateDir: state,
        lane,
        config,
        url: webUrl(config, lane),
        env: deps.env,
        laneEnv: env,
        cwd: config?.dir ?? deps.cwd,
        log: line => {
          deps.log(`${TOOL} exec: ${line}`);
        },
      })
    : null;
  if (browser) env = { ...env, ...browser.vars };

  if (devices !== undefined) {
    const refused = unrunnable(command, env, deps.cwd);
    if (refused) return cannotRun(deps, refused).code;
  }
  const stopTouching = keepTouching(site, ref, `exec: ${command}`, deps.heartbeatMs);
  let lending: Lending | null = null;
  let ending: Ending | null = null;
  try {
    if (devices !== undefined) {
      lending = await lendDevices(deps, state, lane, devices, deviceSetup(config));
      if (lending.kind === 'stopped') return lending.code;
      env = { ...env, [DEVICES_ENV]: lending.ids.join(','), ...(lending.loan === null ? {} : { [LOAN_ENV]: lending.loan }) };
    } else {
      const outer = inheritedDevices(deps, state, lane);
      if (outer) {
        env = { ...env, [DEVICES_ENV]: outer.devices.join(','), ...(outer.loan === null ? {} : { [LOAN_ENV]: outer.loan }) };
      }
    }
    ending = await run(deps, caller, command, args, env, lending?.kind === 'lent' && lending.loan !== null);
  } finally {
    stopTouching();
    if (lending?.kind === 'lent') lending.giveBack(ending !== null && (ending.kind === 'caller-gone' || ending.hungUp));
  }
  if (ending.kind === 'caller-gone') return CALLER_GONE_EXIT;
  const { code } = ending;
  try {
    touchLane(site, ref, `exec: ${command}`);
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
  }
  if (code !== 0 && browser && (await browser.control.isOpen().catch(() => false))) {
    const kept = await keepFailureEvidence(browser.control, browser.setting.paths.evidence, [command, ...args].join(' '));
    deps.log(
      `${TOOL} exec: ${command} exited ${String(code)}; kept the lane's browser as it was in ${kept.dir}: ${kept.files.map(f => path.basename(f)).join(', ') || 'nothing could be read'}${kept.problems.length > 0 ? ` (${kept.problems.join('; ')})` : ''}`,
    );
  }
  return code;
}

/** Why a command can't start, with the code a shell exits with for it: 127 when it isn't there, 126 when it can't run. */
interface Unrunnable {
  code: 126 | 127;
  why: string;
}

const DEFAULT_PATH = '/usr/bin:/bin';

function statOf(file: string): fs.Stats | null {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
}

function executable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Why `command` would not start from `cwd`, found as a shell finds it: as a path from `cwd` when it has a slash, and
 * otherwise as the first executable file of that name in a PATH folder, an empty or relative one taken from `cwd`. Null
 * when it would start.
 */
function unrunnable(command: string, env: NodeJS.ProcessEnv, cwd: string): Unrunnable | null {
  const missing: Unrunnable = { code: 127, why: `${command}: command not found` };
  const denied = (file: string, stat: fs.Stats): Unrunnable => ({
    code: 126,
    why: `${command}: permission denied, because ${file} is ${stat.isFile() ? 'not executable' : 'not a file'}`,
  });
  if (command.includes('/')) {
    const file = path.resolve(cwd, command);
    const stat = statOf(file);
    if (!stat) return missing;
    return stat.isFile() && executable(file) ? null : denied(file, stat);
  }
  let first: Unrunnable | null = null;
  for (const dir of (env.PATH ?? DEFAULT_PATH).split(path.delimiter)) {
    const file = path.resolve(cwd, dir, command);
    const stat = statOf(file);
    if (!stat?.isFile()) continue;
    if (executable(file)) return null;
    first ??= denied(file, stat);
  }
  return first ?? missing;
}

function cannotRun(deps: EnvDeps, refused: Unrunnable): Exited {
  deps.log(`${TOOL} exec: ${refused.why}`);
  return { kind: 'exited', code: refused.code, hungUp: false };
}

/**
 * Runs the command, under `exec --devices` with borrowed simulators in a session of its own (`apart`). There SIGINT,
 * SIGTERM and SIGHUP to exec go to the command's process group, and when the command ends exec stops every process of
 * it still running, in that group or not, before it gives the simulators back. Otherwise the command shares exec's
 * process group, so a terminal's Ctrl-C reaches it directly, and SIGTERM to exec goes to the command.
 */
function run(
  deps: EnvDeps,
  caller: Caller,
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  apart: boolean,
): Promise<Ending> {
  if (caller.gone()) return Promise.resolve({ kind: 'caller-gone' });
  const graceMs = deps.stopGraceMs ?? STOP_GRACE_MS;
  return new Promise((resolve, reject) => {
    const child = apart
      ? spawn('/bin/sh', ['-c', sessionScript(graceMs), 'sh', command, ...args], {
          cwd: deps.cwd,
          env,
          stdio: ['inherit', 'inherit', 'inherit', 'pipe'],
          detached: true,
        })
      : spawn(command, args, { cwd: deps.cwd, env, stdio: 'inherit' });
    const session = apart ? sessionOf(deps.system, child) : null;
    let hungUp = false;
    const forward = (signal: NodeJS.Signals) => {
      if (signal === 'SIGHUP') hungUp = true;
      if (session) {
        session.look();
        session.signal(signal);
      } else {
        child.kill(signal);
      }
    };
    const ignore = () => undefined;
    const onInterrupt = session ? forward : ignore;
    process.on('SIGINT', onInterrupt);
    process.on('SIGTERM', forward);
    if (session) process.on('SIGHUP', forward);
    let stopping: Promise<void> | null = null;
    const watch = setInterval(() => {
      session?.look();
      if (!caller.gone()) return;
      clearInterval(watch);
      stopping = stopTree(deps.system, child, graceMs);
    }, deps.callerPollMs ?? CALLER_POLL_MS);
    const done = () => {
      clearInterval(watch);
      process.off('SIGINT', onInterrupt);
      process.off('SIGTERM', forward);
      process.off('SIGHUP', forward);
    };
    child.once('error', error => {
      done();
      session?.close();
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'EACCES') {
        reject(error);
        return;
      }
      const fallback: Unrunnable =
        code === 'ENOENT'
          ? { code: 127, why: `${command}: command not found` }
          : { code: 126, why: `${command}: permission denied` };
      resolve(cannotRun(deps, unrunnable(command, env, deps.cwd) ?? fallback));
    });
    child.once(session ? 'exit' : 'close', (code: number | null, signal: NodeJS.Signals | null) => {
      done();
      const ended: Promise<Ending> = stopping
        ? stopping.then(() => ({ kind: 'caller-gone' }))
        : Promise.resolve({ kind: 'exited', code: code ?? 128 + (signal ? os.constants.signals[signal] : 0), hungUp });
      if (!session) {
        ended.then(resolve, reject);
        return;
      }
      ended
        .then(async ending => {
          const left = await session.stop(graceMs);
          if (left.length > 0 && ending.kind === 'exited' && !ending.hungUp) {
            deps.log(
              `${TOOL} exec: stopped ${String(left.length)} process${left.length === 1 ? '' : 'es'} the command left running (pid ${left.join(', ')}) before giving back the borrowed simulators`,
            );
          }
          return ending;
        })
        .then(resolve, reject);
    });
  });
}

/**
 * The script that starts a command under `exec --devices` in its session: a watcher, reading fd 3, and the command,
 * which `exec "$@"` runs as the session's leader without fd 3. The other end of fd 3 is exec's, so the watcher reads
 * the end of it once exec has ended by any means, and then stops the command's process group: SIGTERM, then after the
 * grace SIGKILL. It ignores SIGINT, SIGHUP and SIGTERM, so a signal exec forwards to the group leaves it there. Its pid
 * is the first line on fd 3.
 */
function sessionScript(graceMs: number): string {
  const seconds = Math.max(1, Math.ceil(graceMs / 1000));
  const watcher = `trap '' INT HUP TERM; read -r line <&3; kill -TERM 0; sleep ${String(seconds)}; kill -KILL 0`;
  return `( ( ${watcher} ) </dev/null >/dev/null 2>&1 & echo "$!" >&3 ) 3<&3\nexec "$@" 3<&-`;
}

interface Session {
  /** Sends `signal` to the command's process group, as a terminal sends Ctrl-C to the job it runs. */
  signal: (signal: NodeJS.Signals) => void;
  /**
   * Reads the process table, and keeps, by pid and start time, every process in the command's group and every one below
   * a process it keeps, so that one which leaves the group, or whose parent ends, is still the command's.
   */
  look: () => void;
  /** Ends every process of the group and every one it keeps, the watcher last; the pids, other than the watcher's, it found running. */
  stop: (graceMs: number) => Promise<number[]>;
  close: () => void;
}

const KILL_ROUNDS = 5;
const WATCHER_WAIT_MS = 500;

interface Kept {
  start: string;
  pgid: number;
}

function sessionOf(system: ServiceSystem, child: ChildProcess): Session {
  const pgid = child.pid ?? 0;
  const leads = Number.isSafeInteger(pgid) && pgid > 1;
  const end = child.stdio[3];
  const socket = end instanceof Socket ? end : null;
  const kept = new Map<number, Kept>();
  let grouped: number[] = [];
  let watcher: number | null = null;
  let heard = '';
  let watcherKnown: () => void = () => undefined;
  const known = new Promise<void>(resolve => {
    watcherKnown = resolve;
  });
  socket?.setEncoding('utf8');
  socket?.on('data', (chunk: string) => {
    heard += chunk;
    const line = /^(\d+)\n/.exec(heard)?.[1];
    if (watcher === null && line !== undefined && Number(line) > 1) {
      watcher = Number(line);
      kept.delete(watcher);
      watcherKnown();
    }
  });
  socket?.on('error', () => undefined);
  socket?.unref();
  const look = (): boolean => {
    if (!leads) return true;
    const listed = system.allRunning();
    if (!listed) return false;
    const now = new Map(listed.map(p => [p.pid, p]));
    for (const [pid, was] of kept) {
      const is = now.get(pid);
      if (is?.start === was.start) kept.set(pid, { start: is.start, pgid: is.pgid });
      else kept.delete(pid);
    }
    const below = new Map<number, Listed[]>();
    for (const p of listed) {
      const siblings = below.get(p.ppid);
      if (siblings) siblings.push(p);
      else below.set(p.ppid, [p]);
    }
    grouped = listed.filter(p => p.pgid === pgid).map(p => p.pid);
    const queue = listed.filter(p => p.pid !== watcher && (p.pgid === pgid || kept.has(p.pid)));
    for (const p of queue) {
      kept.set(p.pid, { start: p.start, pgid: p.pgid });
      for (const next of below.get(p.pid) ?? []) {
        if (next.pid === watcher || kept.has(next.pid)) continue;
        kept.set(next.pid, { start: next.start, pgid: next.pgid });
        queue.push(next);
      }
    }
    return true;
  };
  const send = (signal: NodeJS.Signals) => {
    if (!leads) return;
    system.signalGroup(pgid, signal);
    for (const [pid, p] of kept) if (p.pgid !== pgid) system.signal(pid, signal);
  };
  const close = () => {
    socket?.destroy();
  };
  return {
    signal: signal => {
      if (leads) system.signalGroup(pgid, signal);
    },
    look: () => {
      look();
    },
    stop: async graceMs => {
      if (socket && watcher === null) {
        await Promise.race([known, new Promise(resolve => setTimeout(resolve, WATCHER_WAIT_MS).unref())]);
      }
      look();
      const found = [...kept.keys()];
      if (found.length > 0) {
        send('SIGTERM');
        const deadline = Date.now() + graceMs;
        while (kept.size > 0 && Date.now() < deadline) {
          await sleep(Math.min(STOP_CHECK_MS, Math.max(0, deadline - Date.now())));
          look();
        }
      }
      for (let round = 0; round < KILL_ROUNDS; round++) {
        if (look() && kept.size === 0 && grouped.length === 0) break;
        send('SIGKILL');
        await sleep(STOP_CHECK_MS);
      }
      close();
      return found;
    },
    close,
  };
}

interface Tracked {
  pid: number;
  start: string | null;
}

function track(system: ServiceSystem, pids: readonly number[]): Tracked[] {
  const starts = system.running(pids);
  if (!starts) return pids.map(pid => ({ pid, start: null }));
  return pids.flatMap(pid => {
    const start = starts.get(pid);
    return start === undefined ? [] : [{ pid, start }];
  });
}

function stillRunning(system: ServiceSystem, tracked: readonly Tracked[]): Tracked[] {
  if (tracked.length === 0) return [];
  const starts = system.running(tracked.map(p => p.pid));
  if (!starts) return [...tracked];
  return tracked.filter(p => {
    const start = starts.get(p.pid);
    return start !== undefined && (p.start === null || start === p.start);
  });
}

async function stopTree(system: ServiceSystem, child: ChildProcess, graceMs: number): Promise<void> {
  const root = child.pid;
  if (root === undefined) return;
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  const below = track(
    system,
    (system.descendants(root) ?? []).map(d => d.pid),
  );
  child.kill('SIGTERM');
  for (const p of below) system.signal(p.pid, 'SIGTERM');
  const deadline = Date.now() + graceMs;
  let left = stillRunning(system, below);
  while ((left.length > 0 || !exited()) && Date.now() < deadline) {
    await sleep(Math.min(STOP_CHECK_MS, Math.max(0, deadline - Date.now())));
    left = stillRunning(system, left);
  }
  if (left.length === 0 && exited()) return;
  const doomed = new Set(left.map(p => p.pid));
  for (const pid of exited() ? [...doomed] : [root, ...doomed]) {
    for (const d of system.descendants(pid) ?? []) doomed.add(d.pid);
  }
  child.kill('SIGKILL');
  for (const pid of doomed) system.signal(pid, 'SIGKILL');
}
