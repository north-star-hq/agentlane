import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { CLI, TOOL } from '../name.ts';
import { commandFrom, commandIn, onIt } from '../printed.ts';
import { identityOf, systemProcesses, type ProcessIdentity, type ProcessTable } from '../processes.ts';
import { NotClaimed } from '../registry/refusal.ts';
import type { Platform } from '../devices/backend.ts';
import { tcpProbe } from '../registry/ports.ts';
import { Registry } from '../registry/registry.ts';
import { describeRow, notedTie, runnerToken, type LaneScreen } from '../registry/screens.ts';
import type { Lane } from '../registry/types.ts';
import { isEnding, laneDir } from '../up/lane-files.ts';
import { addCommand } from './add-command.ts';
import type { EngineConfig, EngineRequest, EngineResponse, RunningFlow } from './engine.ts';
import { isPhone } from './choose.ts';
import { DriverError, messageOf } from './errors.ts';
import { isAlive, tail } from './exec.ts';
import { describeIdle, readDriverSettings, takeIdleStop, type IdleStop } from './idle.ts';
import { ensureMaestro, findJdk17, MAESTRO_OVERRIDE_ENV, type InstallOptions } from './install.ts';
import { holdsLock, liveHolder, lockHolder, tryLock, unlock } from './lock.ts';
import { engineProtocol, enginePaths, ensurePrivateDir, FLOWS_PROTOCOL, type EnginePaths } from './paths.ts';
import { longestIosCallMs, warmCallMs } from './supervisor.ts';

export const ENGINE_MAIN = path.join(import.meta.dirname, `engine-main${path.extname(import.meta.filename)}`);

export interface Toolchain {
  maestro: string;
  javaHome: string;
}

export interface EngineTarget {
  stateDir: string;
  /** The registry row that holds the phone: a lane's own, or one beside it. */
  lane: Lane;
  /** The name of the phone the call chose, which its driver checks against its own; the row's when nothing chose. */
  on?: string;
  env: NodeJS.ProcessEnv;
  /** Progress lines for a slow first start (the first-use Maestro download). */
  progress?: (line: string) => void;
  /** Skips the install and JDK lookup; for tests. */
  toolchain?: Toolchain;
  /** A JDK 17 home the caller already found, which skips the JDK lookup. */
  javaHome?: string;
  /** The Maestro release, its download and the JDK search; for tests. */
  install?: Pick<InstallOptions, 'release' | 'download' | 'searchJdk17'>;
  /** Engine timings; for tests. `idleMs` overrides the Mac's driver.json. */
  tuning?: Pick<
    EngineConfig,
    | 'lanePollMs'
    | 'ownerPollMs'
    | 'touchEveryMs'
    | 'heartbeatMs'
    | 'runnerWatchMs'
    | 'idleSampleMs'
    | 'idleMs'
    | 'callTimeouts'
    | 'runnerStartupMs'
  >;
  /** How long to wait for an answer, in place of the operation's own limit. */
  answerWithinMs?: number;
  /** For judging whether a release in progress still runs; the system's process table when absent. */
  processes?: ProcessTable;
}

export const START_TIMEOUT_MS = 20_000;
export const PING_TIMEOUT_MS = 5000;
const STOP_WAIT_MS = 35_000;
const ROUNDS = 3;
const MARGIN_MS = 60_000;
type DeviceOp = 'look' | 'screenshot' | 'run';
const CONTROL_TIMEOUT_MS: Record<Exclude<EngineRequest['op'], DeviceOp>, number> = {
  ping: 10_000,
  status: 30_000,
  stop: 30_000,
  record: 30_000,
  flows: 10_000,
};
const firstIosRead = longestIosCallMs('inspect_screen', { retry: true });
const DEVICE_TIMEOUT_MS: Record<Platform, Record<DeviceOp, number>> = {
  ios: {
    look: firstIosRead + warmCallMs('take_screenshot') + MARGIN_MS,
    screenshot: longestIosCallMs('take_screenshot', { retry: true }) + warmCallMs('inspect_screen') + MARGIN_MS,
    run: firstIosRead + warmCallMs('run') + firstIosRead + warmCallMs('take_screenshot') + MARGIN_MS,
  },
  android: { look: 150_000, screenshot: 150_000, run: 900_000 },
};

/** The slowest answer a client waits for, on any platform. */
export const LONGEST_ANSWER_MS = Math.max(
  ...Object.values(CONTROL_TIMEOUT_MS),
  ...Object.values(DEVICE_TIMEOUT_MS).flatMap(ops => Object.values(ops)),
);

/** How long a client waits for the engine to answer one request on a lane of this platform. */
export function responseTimeoutMs(op: EngineRequest['op'], platform: Platform): number {
  switch (op) {
    case 'look':
    case 'screenshot':
    case 'run':
      return DEVICE_TIMEOUT_MS[platform][op];
    default:
      return CONTROL_TIMEOUT_MS[op];
  }
}

/** How long a client waits for the engine to answer one request on this lane. */
export function laneTimeoutMs(lane: Pick<Lane, 'device'>, op: EngineRequest['op']): number {
  return responseTimeoutMs(op, lane.device?.platform ?? 'ios');
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function logTail(file: string): string {
  try {
    return tail(fs.readFileSync(file, 'utf8'), 15);
  } catch {
    return '(no log)';
  }
}

function answerIn(buffer: string): EngineResponse | undefined {
  const end = buffer.indexOf('\n');
  if (end < 0) return undefined;
  try {
    return JSON.parse(buffer.slice(0, end)) as EngineResponse;
  } catch {
    return undefined;
  }
}

/**
 * Sends one request; resolves undefined when no engine took it: nothing listens on the socket, or the connection broke
 * before any answer with a reset (Linux resets a connection whose peer closes with the request unread) or a broken
 * pipe (the request could not be written at all). An answer received in full stands, whatever the connection does next.
 */
function send(paths: EnginePaths, request: EngineRequest, timeoutMs: number): Promise<EngineResponse | undefined> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(paths.socket);
    let buffer = '';
    let connected = false;
    const timer = setTimeout(() => {
      socket.destroy();
      reject(
        new DriverError(
          `the driver didn't answer ${request.op} within ${String(Math.round(timeoutMs / 1000))} s`,
          `read its log, ${paths.log}; '${CLI} driver stop${onIt()}' restarts it on the next call`,
        ),
      );
    }, timeoutMs);
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      connected = true;
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.on('data', (chunk: string) => {
      buffer += chunk;
    });
    socket.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      const answer = answerIn(buffer);
      if (answer) resolve(answer);
      else if (!connected || (buffer === '' && (error.code === 'ECONNRESET' || error.code === 'EPIPE'))) resolve(undefined);
      else reject(new DriverError(`lost the driver mid-call (${error.message})`, `read its log, ${paths.log}`));
    });
    socket.on('close', () => {
      clearTimeout(timer);
      if (!connected) return;
      const answer = answerIn(`${buffer}\n`);
      if (answer) resolve(answer);
      else
        reject(
          new DriverError(
            `the driver closed without answering ${request.op}`,
            `read its log, ${paths.log}:\n${logTail(paths.log)}`,
          ),
        );
    });
  });
}

export async function resolveToolchain(target: EngineTarget): Promise<Toolchain> {
  if (target.toolchain) return target.toolchain;
  const javaHome = target.javaHome ?? (await findJdk17(target.env, target.install?.searchJdk17)).javaHome;
  const override = target.env[MAESTRO_OVERRIDE_ENV];
  if (override) return { maestro: override, javaHome };
  const installed = await ensureMaestro({
    ...target.install,
    env: target.javaHome === undefined ? target.env : { ...target.env, JAVA_HOME: javaHome },
    ...(target.progress ? { log: target.progress } : {}),
  });
  return { maestro: installed.binary, javaHome };
}

function refOf(lane: Lane): { id: string; token: string } {
  return { id: lane.id, token: lane.token };
}

/** The phone a row holds, by the name `--on` takes, and the lane it belongs to. */
function phoneOf({ stateDir, lane }: Pick<EngineTarget, 'stateDir' | 'lane'>): { name: string; lane: string } {
  return notedTie(stateDir, lane.id) ?? { name: lane.device?.platform ?? 'ios', lane: lane.id };
}

function inWords({ stateDir, lane }: Pick<EngineTarget, 'stateDir' | 'lane'>): string {
  return describeRow(lane.id, notedTie(stateDir, lane.id));
}

/** The command that gives the lane this row's phone again. */
function phoneAgain(target: Pick<EngineTarget, 'stateDir' | 'lane'>): string {
  const { name, lane } = phoneOf(target);
  const known = lane !== target.lane.id || target.lane.device !== null;
  return addCommand(target.stateDir, { id: lane, worktree: target.lane.worktree }, known ? name : null);
}

async function startEngine(target: EngineTarget, paths: EnginePaths): Promise<void> {
  const device = target.lane.device;
  const what = inWords(target);
  if (!device) throw new DriverError(`${what} holds no device`, phoneAgain(target));
  if (device.platform === 'android' && device.serial === null) {
    throw new DriverError(`${what}'s emulator ${device.name} has no adb serial, so it isn't running`, phoneAgain(target));
  }
  const toolchain = await resolveToolchain(target);
  const { idleMs } = readDriverSettings(target.stateDir);
  const config: EngineConfig = {
    laneId: target.lane.id,
    token: target.lane.token,
    runnerToken: runnerToken(target.stateDir, target.lane),
    phone: phoneOf(target),
    cli: commandFrom(target.lane.worktree),
    platform: device.platform,
    deviceId: device.id,
    serial: device.platform === 'android' ? device.serial : null,
    owner: target.lane.owner,
    worktree: target.lane.worktree,
    stateDir: target.stateDir,
    maestro: toolchain.maestro,
    javaHome: toolchain.javaHome,
    env: target.env,
    idleMs,
    ...target.tuning,
  };
  ensurePrivateDir(paths.dir);
  const spawnEngine = (): (() => string | undefined) => {
    const out = fs.openSync(paths.log, 'a', 0o600);
    let exit: string | undefined;
    try {
      const engine = spawn(process.execPath, [ENGINE_MAIN], {
        cwd: paths.dir,
        env: target.env,
        detached: true,
        stdio: ['pipe', out, out],
      });
      engine.on('error', error => {
        exit = error.message;
      });
      engine.on('exit', (code, signal) => {
        exit = signal ?? `code ${String(code)}`;
      });
      engine.stdin?.on('error', () => undefined);
      engine.stdin?.end(JSON.stringify(config));
      engine.unref();
    } finally {
      fs.closeSync(out);
    }
    return () => exit;
  };
  let exited = spawnEngine();
  let waitedOnHolder = false;
  let respawned = false;
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const answer = await send(paths, { op: 'ping', lane: refOf(target.lane) }, PING_TIMEOUT_MS).catch(() => undefined);
    if (answer && answer.stopping === undefined) return;
    const exit = exited();
    if (exit !== undefined) {
      const holder = lockHolder(paths.lock);
      if (holder && holder.pid !== process.pid && isAlive(holder.pid)) {
        waitedOnHolder = true;
        await sleep(50);
        continue;
      }
      if (waitedOnHolder && !respawned) {
        respawned = true;
        exited = spawnEngine();
        continue;
      }
      throw new DriverError(
        `the driver for ${what} exited while starting (${exit})`,
        `read its log, ${paths.log}:\n${logTail(paths.log)}`,
      );
    }
    await sleep(25);
  }
  throw new DriverError(
    `the driver for ${what} didn't open ${paths.socket} within ${String(START_TIMEOUT_MS / 1000)} s`,
    `read its log, ${paths.log}`,
  );
}

export type ToolRequest = Exclude<EngineRequest, { op: 'ping' | 'status' | 'stop' | 'flows' }>;

function refuseWhileReleasing(target: EngineTarget, paths: EnginePaths): void {
  const processes = target.processes ?? systemProcesses;
  const releaser = liveHolder(paths.releasing, processes);
  if (!releaser) return;
  const { name, lane } = phoneOf(target);
  const by = `(by pid ${String(releaser.pid)})`;
  if (isEnding(laneDir(target.stateDir, lane), { running: pids => processes.startTimes(pids) })) {
    throw new NotClaimed(
      `lane ${lane} in ${target.lane.worktree} has ended: it is being released ${by}`,
      `${commandIn(target.lane.worktree)} claim --boot   (it claims a simulator for this session), then call again`,
    );
  }
  throw new NotClaimed(`lane ${lane} in ${target.lane.worktree} is giving back ${name} ${by}`, phoneAgain(target));
}

async function untilUnlocked(paths: EnginePaths, waitMs: number): Promise<void> {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const holder = lockHolder(paths.lock);
    if (!holder || !isAlive(holder.pid)) return;
    await sleep(50);
  }
}

function coldStartNote(ms: number, idleStop: IdleStop): string {
  return `The driver had stopped after ${describeIdle(idleStop.idleMs)} without a call; this call started it again (${(ms / 1000).toFixed(1)} s).`;
}

function screensOfLane({ stateDir, processes = systemProcesses }: EngineTarget, laneId: string): LaneScreen[] {
  const registry = Registry.open({ dir: stateDir, processes, ports: tcpProbe, devices: {} });
  try {
    return registry.screens(laneId);
  } finally {
    registry.close();
  }
}

/**
 * Puts an engine of this version in the place of one an older agentlane started on the lane's own phone, once the lane has
 * another phone: the older one answers a call that doesn't say which phone it is for, and this one refuses it. An engine
 * that runs a flow is left until the next call.
 */
async function replaceOlder(target: EngineTarget): Promise<void> {
  const { stateDir, lane } = target;
  const { lane: laneId } = phoneOf(target);
  const paths = enginePaths(stateDir, laneId);
  if (engineProtocol(paths.lock) !== FLOWS_PROTOCOL) return;
  try {
    const screens = screensOfLane(target, laneId);
    const own = screens.find(screen => screen.own)?.row;
    if (screens.filter(isPhone).length < 2 || !own || (await engineFlows(stateDir, own)).length > 0) return;
    if ((await stopEngine(stateDir, own)) && own.id !== lane.id) await startEngine({ ...target, lane: own }, paths);
  } catch (error) {
    target.progress?.(`left the driver an older ${TOOL} started for lane ${laneId} running: ${messageOf(error)}`);
  }
}

/** Sends a tool call to a phone's engine, starting the engine (and installing Maestro) first if none is running. */
export async function callEngine(
  target: EngineTarget,
  request: Omit<ToolRequest, 'lane'> | { op: 'status' },
): Promise<EngineResponse> {
  const paths = enginePaths(target.stateDir, target.lane.id);
  const full = { ...request, on: target.on ?? phoneOf(target).name, lane: refOf(target.lane) } as EngineRequest;
  const timeoutMs = target.answerWithinMs ?? laneTimeoutMs(target.lane, full.op);
  await replaceOlder(target);
  for (let round = 0; round < ROUNDS; round++) {
    refuseWhileReleasing(target, paths);
    let response = await send(paths, full, timeoutMs);
    let coldStart: EngineResponse['coldStart'];
    if (!response) {
      const idleStop = takeIdleStop(paths.idle);
      const started = Date.now();
      try {
        await startEngine(target, paths);
      } catch (error) {
        refuseWhileReleasing(target, paths);
        throw error;
      }
      response = await send(paths, full, timeoutMs);
      if (response) {
        const ms = Date.now() - started;
        coldStart = { ms, ...(idleStop ? { idleStop: { stoppedAt: idleStop.stoppedAt, idleMs: idleStop.idleMs } } : {}) };
        if (idleStop && full.op !== 'status') response.text = [coldStartNote(ms, idleStop), response.text ?? ''].join('\n');
      }
    }
    if (response?.stopping !== undefined) {
      await untilUnlocked(paths, STOP_WAIT_MS);
      continue;
    }
    if (response) return coldStart ? { ...response, coldStart } : response;
  }
  refuseWhileReleasing(target, paths);
  throw new DriverError(`couldn't reach the driver for ${inWords(target)}`, `read its log, ${paths.log}`);
}

/** Starts the lane's engine if it isn't running and reads the screen once, so the next call is warm. */
export async function prewarmEngine(target: EngineTarget): Promise<EngineResponse> {
  const response = await callEngine(target, { op: 'look', args: { interactiveOnly: true } });
  if (!response.ok)
    throw new DriverError(
      `the driver's first read failed: ${response.error ?? response.text ?? ''}`,
      `read its log, ${enginePaths(target.stateDir, target.lane.id).log}`,
    );
  return response;
}

/** Asks a running engine about itself; undefined when none runs. */
export async function engineStatus(stateDir: string, lane: Lane): Promise<EngineResponse | undefined> {
  return send(enginePaths(stateDir, lane.id), { op: 'status', lane: refOf(lane) }, CONTROL_TIMEOUT_MS.status);
}

/**
 * The runs the lane's engine is running or has queued, without starting an engine; none when no engine runs. An
 * engine that is stopping is waited out, since its stop ends the runs it had.
 */
export async function engineFlows(stateDir: string, lane: Lane): Promise<RunningFlow[]> {
  const paths = enginePaths(stateDir, lane.id);
  if (liveHolder(paths.lock, systemProcesses) && (engineProtocol(paths.lock) ?? FLOWS_PROTOCOL) < FLOWS_PROTOCOL) {
    throw new DriverError(
      `${inWords({ stateDir, lane })}'s driver predates reset-app: an older agentlane started it, and it can't say whether it is running a flow`,
      `${CLI} driver stop${onIt()}   (it ends any flow the driver is running; the next look or run starts a current driver), then call again`,
    );
  }
  const answer = await send(paths, { op: 'flows', lane: refOf(lane) }, CONTROL_TIMEOUT_MS.flows);
  if (!answer) return [];
  if (answer.stopping !== undefined) {
    await untilUnlocked(paths, STOP_WAIT_MS);
    return [];
  }
  if (!answer.ok || !answer.flows) {
    throw new DriverError(
      `the driver didn't say which flows it is running: ${answer.error ?? 'its answer has no flows'}`,
      `${CLI} driver stop${onIt()}, then call again`,
    );
  }
  return answer.flows;
}

function exited(engine: ProcessIdentity, processes: ProcessTable): boolean {
  if (!isAlive(engine.pid)) return true;
  const starts = processes.startTimes([engine.pid]);
  return starts !== undefined && starts.get(engine.pid) !== engine.start;
}

/** Stops a lane's engine and waits until its process has exited; false when none was running. */
export async function stopEngine(stateDir: string, lane: Lane, waitMs = 30_000): Promise<boolean> {
  const paths = enginePaths(stateDir, lane.id);
  const answer = await send(paths, { op: 'stop', lane: refOf(lane) }, CONTROL_TIMEOUT_MS.stop).catch(() => undefined);
  if (!answer) return false;
  const engine = identityOf(systemProcesses, answer.pid);
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const holder = lockHolder(paths.lock);
    if ((!holder || !isAlive(holder.pid)) && (!engine || exited(engine, systemProcesses))) return true;
    await sleep(100);
  }
  throw new DriverError(
    `the driver (pid ${String(answer.pid)}) didn't stop within ${String(waitMs / 1000)} s`,
    `read its log, ${paths.log}`,
  );
}

export interface StopForLane {
  processes: ProcessTable;
  waitMs?: number;
  /** The lane is ending: hold off new engines until this process exits, and forget what the engine learned. */
  ending?: boolean;
}

/**
 * Stops a lane's engine without its token, by signalling the process its lock names (pid and start time both
 * checked). With `ending`, it first marks the lane as being released, so no engine starts for it while this
 * process lives, and afterwards drops the lane's learned state. Resolves true when an engine was stopped, once its
 * process has exited.
 */
export async function stopLaneEngine(stateDir: string, laneId: string, options: StopForLane): Promise<boolean> {
  const paths = enginePaths(stateDir, laneId);
  if (!fs.existsSync(paths.dir)) return false;
  if (options.ending) {
    const me = identityOf(options.processes, process.pid);
    if (me) tryLock(paths.releasing, me, options.processes);
  }
  const deadline = Date.now() + (options.waitMs ?? 30_000);
  const signalled: ProcessIdentity[] = [];
  for (;;) {
    const holder = liveHolder(paths.lock, options.processes);
    const lingering = holder ?? signalled.find(engine => !exited(engine, options.processes));
    if (!lingering) break;
    if (holder && !signalled.some(engine => engine.pid === holder.pid && engine.start === holder.start)) {
      try {
        process.kill(holder.pid, 'SIGTERM');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
      signalled.push(holder);
    }
    if (Date.now() > deadline) {
      throw new DriverError(
        `the driver of ${describeRow(laneId, notedTie(stateDir, laneId))} (pid ${String(lingering.pid)}) didn't stop within ${String(Math.round((options.waitMs ?? 30_000) / 1000))} s`,
        `read its log, ${paths.log}`,
      );
    }
    await sleep(100);
  }
  if (options.ending) forgetLaneState(paths);
  return signalled.length > 0;
}

/**
 * Lets engines start for a lane that goes on, once `stopLaneEngine` with `ending` has seen its phone given back. The steps
 * recorded on that phone go: the next one in its row starts a recording of its own.
 */
export function letEnginesStart(stateDir: string, laneId: string, processes: ProcessTable): void {
  const me = identityOf(processes, process.pid);
  const { releasing, steps } = enginePaths(stateDir, laneId);
  if (!me || !holdsLock(releasing, me)) return;
  fs.rmSync(steps, { force: true });
  unlock(releasing, me);
}

/** Drops what the engines of an ended lane learned; the log and recorded steps stay until they are pruned. */
export function forgetLaneState(paths: EnginePaths): void {
  for (const file of [paths.volatile, paths.idle]) fs.rmSync(file, { force: true });
}
