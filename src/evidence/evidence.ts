import fs from 'node:fs';
import path from 'node:path';
import { browserOfLane, hasBrowser } from '../browser/lane-browser.ts';
import type { BrowserControl } from '../browser/control.ts';
import type { BrowserTools } from '../browser/tools.ts';
import type { Clock } from '../clock.ts';
import { adbPath } from '../devices/adb.ts';
import type { CallerLane } from '../driver/caller.ts';
import { isPhone } from '../driver/choose.ts';
import { DriverError, messageOf } from '../driver/errors.ts';
import { enginePaths } from '../driver/paths.ts';
import { evidenceDir } from '../hooks/env.ts';
import { CLI } from '../name.ts';
import { onIt } from '../printed.ts';
import { UsageError } from '../registry/refusal.ts';
import { notedTie } from '../registry/screens.ts';
import type { LaneInfo } from '../registry/types.ts';
import { hookLog, laneDir, readRowRecord } from '../up/lane-files.ts';
import { upForRow } from '../up/up-command.ts';
import { startDeviceVideo, stopDeviceVideo, writeDeviceLog, type DeviceTarget, type EvidenceSystem } from './device.ts';
import {
  clearInProgress,
  copyNewer,
  inodeOf,
  newEvidenceFile,
  newEvidenceFolder,
  readFrom,
  readInProgress,
  runsSince,
  sizeOf,
  writeInProgress,
  type EvidenceTarget,
} from './files.ts';

export interface EvidenceContext {
  stateDir: string;
  /** The row that holds the phone or browser, whose folder notes what is being recorded or traced on it. */
  lane: LaneInfo;
  /** The id of the lane, whose evidence folder keeps what comes from each of its phones and browsers. */
  of: string;
  /** The name what is kept goes by, in a lane whose calls need one; else null. */
  on: string | null;
  env: NodeJS.ProcessEnv;
  clock: Clock;
  system: EvidenceSystem;
  browser: BrowserTools;
  /** The device screen as the lane's driver takes it, as JPEG. */
  deviceShot: () => Promise<Buffer>;
}

export interface Kept {
  /** The file or folder written. */
  path: string;
  files: string[];
  notes: string[];
  problems: string[];
}

export function laneEvidence(stateDir: string, laneId: string): string {
  return evidenceDir(laneDir(stateDir, laneId));
}

/**
 * What a verb takes from the phone or browser its call is for. A call that names neither, in a lane with a phone and a
 * browser, is refused: a call that reads a screen takes the phone's there, and evidence has to say whose it is.
 */
export function evidenceTarget({ lane, screen, screens }: CallerLane, named: boolean): EvidenceTarget {
  const [phone, browser] = [screens.find(isPhone), screens.find(s => !isPhone(s))];
  if (!named && phone && browser) {
    throw new UsageError(
      `lane ${lane.id} holds a ${phone.platform === 'ios' ? 'simulator' : 'emulator'} and a browser`,
      'pass --device or --browser',
    );
  }
  return isPhone(screen) ? 'device' : 'browser';
}

function keepsIn(ctx: Pick<EvidenceContext, 'stateDir' | 'of'>): string {
  return laneEvidence(ctx.stateDir, ctx.of);
}

function notesIn(ctx: Pick<EvidenceContext, 'stateDir' | 'lane'>): string {
  return laneEvidence(ctx.stateDir, ctx.lane.id);
}

function labelOf(ctx: Pick<EvidenceContext, 'on'>, what: string, target: EvidenceTarget): string {
  return ctx.on === null ? `${what}-${target}` : what;
}

/** What picks this phone or browser on an evidence command. */
function pick(target: EvidenceTarget): string {
  return onIt() || ` --${target}`;
}

export function deviceTargetOf(ctx: Pick<EvidenceContext, 'stateDir' | 'lane' | 'of' | 'env'>): DeviceTarget {
  const { device } = ctx.lane;
  if (!device) throw new UsageError(`lane ${ctx.of} holds no simulator or emulator`, upForRow(ctx.stateDir, ctx.lane, 'phone'));
  const bundleId = readRowRecord(laneDir(ctx.stateDir, ctx.lane.id))?.bundleId ?? null;
  return device.platform === 'ios'
    ? { platform: 'ios', device: device.id, bundleId }
    : { platform: 'android', device: device.serial ?? device.id, adb: adbPath(ctx.env), bundleId };
}

async function controlOf(ctx: EvidenceContext): Promise<BrowserControl> {
  const { lane } = ctx;
  const up = () => upForRow(ctx.stateDir, lane, 'browser', ' --platform web');
  if (!hasBrowser(lane)) throw new UsageError(`lane ${ctx.of} holds no browser`, up());
  const { control } = await browserOfLane(ctx.browser, ctx.stateDir, lane, ctx.env);
  if (!(await control.isOpen())) {
    throw new DriverError(`the lane's ${control.driver} browser is not open`, `${up()} (it opens the web app in it)`);
  }
  return control;
}

export async function keepScreenshot(ctx: EvidenceContext, target: EvidenceTarget): Promise<Kept> {
  const extension = target === 'browser' ? 'png' : 'jpg';
  const label = labelOf(ctx, 'screenshot', target);
  const file = newEvidenceFile(keepsIn(ctx), label, extension, new Date(ctx.clock.now()), ctx.on);
  if (target === 'browser') {
    await (await controlOf(ctx)).screenshot(file);
    return { path: file, files: [file], notes: [], problems: [] };
  }
  fs.writeFileSync(file, await ctx.deviceShot(), { mode: 0o600 });
  return { path: file, files: [file], notes: [], problems: [] };
}

export async function startVideo(ctx: EvidenceContext, target: EvidenceTarget): Promise<Kept> {
  const notes = notesIn(ctx);
  const running = readInProgress(notes, 'video', target);
  if (running) {
    throw new UsageError(
      `a ${target} recording runs already, into ${running.file ?? 'its file'}`,
      `${CLI} evidence video stop${pick(target)}`,
    );
  }
  const extension = target === 'browser' ? 'webm' : 'mp4';
  const file = newEvidenceFile(keepsIn(ctx), labelOf(ctx, 'video', target), extension, new Date(ctx.clock.now()), ctx.on);
  if (target === 'browser') {
    await (await controlOf(ctx)).videoStart(file);
    writeInProgress(notes, 'video', { version: 1, target, startedAt: ctx.clock.now(), file });
    return { path: file, files: [], notes: [], problems: [] };
  }
  const recording = await startDeviceVideo(ctx.system, deviceTargetOf(ctx), file, ctx.clock);
  writeInProgress(notes, 'video', recording);
  return {
    path: file,
    files: [],
    notes: recording.platform === 'android' ? ['an emulator records at most 3 minutes at a time'] : [],
    problems: [],
  };
}

export async function stopVideo(ctx: EvidenceContext, target: EvidenceTarget): Promise<Kept> {
  const notes = notesIn(ctx);
  const running = readInProgress(notes, 'video', target);
  if (!running?.file)
    throw new UsageError(`no ${target} recording runs for lane ${ctx.of}`, `${CLI} evidence video start${pick(target)}`);
  if (target === 'browser') {
    try {
      await (await controlOf(ctx)).videoStop();
    } finally {
      clearInProgress(notes, 'video', target);
    }
    const exists = fs.existsSync(running.file);
    return {
      path: running.file,
      files: exists ? [running.file] : [],
      notes: [],
      problems: exists ? [] : ['the driver wrote no video'],
    };
  }
  const adb = running.platform === 'android' ? adbPath(ctx.env) : undefined;
  const stopped = await stopDeviceVideo(ctx.system, running, ctx.clock, adb);
  clearInProgress(notes, 'video', target);
  return { path: running.file, files: stopped.file ? [stopped.file] : [], notes: [], problems: stopped.problems };
}

function driverFiles(ctx: Pick<EvidenceContext, 'stateDir' | 'lane'>): { log: string; steps: string; shots: string } {
  const paths = enginePaths(ctx.stateDir, ctx.lane.id);
  return { log: paths.log, steps: paths.steps, shots: paths.shots };
}

/** Restarts the background trace a Playwright browser keeps for failures, so a trace stopped now starts here. */
async function restartTrace(control: BrowserControl, scratch: string): Promise<void> {
  await control.traceStop(scratch).catch(() => []);
  fs.rmSync(scratch, { recursive: true, force: true });
  await control.traceStart();
}

export async function startTrace(ctx: EvidenceContext, target: EvidenceTarget): Promise<Kept> {
  const notes = notesIn(ctx);
  const evidence = keepsIn(ctx);
  const startedAt = ctx.clock.now();
  if (target === 'browser') {
    const control = await controlOf(ctx);
    if (control.tracesActions) await restartTrace(control, path.join(notes, '.trace-scratch'));
    else await control.traceStart();
    writeInProgress(notes, 'trace', { version: 1, target, startedAt });
    return { path: evidence, files: [], notes: [`tracing the ${control.driver} browser's actions`], problems: [] };
  }
  const files = driverFiles(ctx);
  const stepsIno = inodeOf(files.steps);
  writeInProgress(notes, 'trace', {
    version: 1,
    target,
    startedAt,
    driverLogBytes: sizeOf(files.log),
    stepsBytes: sizeOf(files.steps),
    ...(stepsIno === undefined ? {} : { stepsIno }),
  });
  return { path: evidence, files: [], notes: ["tracing the driver's calls, the flows run and the device's log"], problems: [] };
}

/**
 * Stops a trace and keeps it. A browser's is the driver's own: Playwright's action trace (`npx playwright show-trace`
 * opens it), which also runs from `up` on so a stop without a start covers the session so far; agent-browser's is a
 * DevTools performance trace. A device's is what the toolkit saw: the driver's log, the flows that ran, the
 * screenshots they kept, and the device's log, over the traced time.
 */
export async function stopTrace(ctx: EvidenceContext, target: EvidenceTarget): Promise<Kept> {
  const notes = notesIn(ctx);
  const started = readInProgress(notes, 'trace', target);
  const newFolder = () => newEvidenceFolder(keepsIn(ctx), labelOf(ctx, 'trace', target), new Date(ctx.clock.now()), ctx.on);
  if (target === 'browser') {
    const control = await controlOf(ctx);
    if (!started && !control.tracesActions) {
      throw new UsageError(
        'no browser trace runs: agent-browser traces only between a start and a stop',
        `${CLI} evidence trace start${pick(target)}`,
      );
    }
    const dir = newFolder();
    const kept: Kept = { path: dir, files: [], notes: [], problems: [] };
    try {
      kept.files.push(...(await control.traceStop(dir)));
    } finally {
      clearInProgress(notes, 'trace', target);
    }
    if (control.tracesActions) {
      try {
        await control.traceStart();
      } catch (error) {
        kept.problems.push(`could not start the failure trace again: ${messageOf(error).split('\n')[0] ?? ''}`);
      }
    }
    return kept;
  }
  if (!started) throw new UsageError(`no device trace runs for lane ${ctx.of}`, `${CLI} evidence trace start${pick(target)}`);
  const dir = newFolder();
  const kept: Kept = { path: dir, files: [], notes: [], problems: [] };
  const files = driverFiles(ctx);
  const write = (name: string, text: string) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, text, { mode: 0o600 });
    kept.files.push(file);
  };
  write('driver.log', readFrom(files.log, started.driverLogBytes ?? 0));
  write(
    'flows.jsonl',
    runsSince(files.steps, { bytes: started.stepsBytes ?? 0, ino: started.stepsIno, startedAt: started.startedAt }),
  );
  kept.files.push(...copyNewer(files.shots, path.join(dir, 'screenshots'), started.startedAt));
  try {
    const file = path.join(dir, 'device.log');
    const scope = await writeDeviceLog(ctx.system, deviceTargetOf(ctx), ctx.clock.now() - started.startedAt, file, ctx.clock);
    kept.files.push(file);
    kept.notes.push(`device.log holds ${scope}`);
  } catch (error) {
    kept.problems.push(`device log: ${messageOf(error).split('\n')[0] ?? ''}`);
  }
  clearInProgress(notes, 'trace', target);
  return kept;
}

function copyLogs(from: string, into: string, wanted: (name: string) => boolean = () => true): string[] {
  if (!fs.existsSync(from)) return [];
  const copied: string[] = [];
  for (const name of fs.readdirSync(from, { withFileTypes: true })) {
    if (!name.isFile() || !name.name.endsWith('.log') || !wanted(name.name)) continue;
    fs.mkdirSync(into, { recursive: true, mode: 0o700 });
    fs.copyFileSync(path.join(from, name.name), path.join(into, name.name));
    copied.push(path.join(into, name.name));
  }
  return copied;
}

/**
 * Keeps the lane's logs as they are now: the services' logs and the setup hook's, and of each of `from`, a row of the lane
 * and whose logs to take of it, those of the hooks that ran for it, the driver's, the device's over the last `sinceMs`, and
 * the browser's console.
 */
export async function keepLogs(
  ctx: EvidenceContext,
  from: readonly { lane: LaneInfo; target: EvidenceTarget }[],
  sinceMs: number,
): Promise<Kept> {
  const dir = newEvidenceFolder(keepsIn(ctx), 'logs', new Date(ctx.clock.now()), ctx.on);
  const kept: Kept = { path: dir, files: [], notes: [], problems: [] };
  const lane = laneDir(ctx.stateDir, ctx.of);
  kept.files.push(...copyLogs(lane, path.join(dir, 'services')));
  const hooks = path.join(dir, 'hooks');
  const rows = new Set(from.map(({ lane: row }) => row.id));
  const setup = path.basename(hookLog(lane, 'setup'));
  const lanesToo = ![...rows].some(id => fs.existsSync(hookLog(laneDir(ctx.stateDir, id), 'setup')));
  kept.files.push(...copyLogs(path.join(lane, 'hooks'), hooks, name => rows.has(ctx.of) || (lanesToo && name === setup)));
  for (const id of rows) {
    if (id === ctx.of) continue;
    const into = rows.size === 1 ? hooks : path.join(hooks, notedTie(ctx.stateDir, id)?.name ?? id);
    kept.files.push(...copyLogs(path.join(laneDir(ctx.stateDir, id), 'hooks'), into));
  }
  const driven = from.find(({ lane: row, target }) => target === 'device' || (ctx.on === null && row.device !== null));
  const driverLog = driven && driverFiles({ ...ctx, lane: driven.lane }).log;
  if (driverLog !== undefined && fs.existsSync(driverLog)) {
    fs.copyFileSync(driverLog, path.join(dir, 'driver.log'));
    kept.files.push(path.join(dir, 'driver.log'));
  }
  const attempt = async (what: string, work: () => Promise<string>) => {
    try {
      kept.files.push(await work());
    } catch (error) {
      kept.problems.push(`${what}: ${messageOf(error).split('\n')[0] ?? ''}`);
    }
  };
  for (const { lane: row, target } of from) {
    if (target === 'device') {
      await attempt('device log', async () => {
        const file = path.join(dir, 'device.log');
        const scope = await writeDeviceLog(ctx.system, deviceTargetOf({ ...ctx, lane: row }), sinceMs, file, ctx.clock);
        kept.notes.push(`device.log holds ${scope}`);
        return file;
      });
    } else {
      await attempt('browser console', async () => {
        const file = path.join(dir, 'browser-console.txt');
        fs.writeFileSync(file, await (await controlOf({ ...ctx, lane: row })).console(), { mode: 0o600 });
        return file;
      });
    }
  }
  return kept;
}

/** What a failed `run` on the phone of row `rowId` left: the flow, the failure, the screen, and the driver's log over the run. */
export function keepRunFailure(
  stateDir: string,
  rowId: string,
  run: { flow: string; failure: string; screenshot: Buffer | null; driverLogFrom: number },
  { of = rowId, on = null, at = new Date() }: { of?: string; on?: string | null; at?: Date } = {},
): string {
  const dir = newEvidenceFolder(laneEvidence(stateDir, of), 'run-failed', at, on);
  fs.writeFileSync(path.join(dir, 'flow.yaml'), run.flow, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'failure.txt'), `${run.failure.trimEnd()}\n`, { mode: 0o600 });
  if (run.screenshot) fs.writeFileSync(path.join(dir, 'screenshot.jpg'), run.screenshot, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'driver.log'), readFrom(enginePaths(stateDir, rowId).log, run.driverLogFrom), {
    mode: 0o600,
  });
  return dir;
}

/** Ends the lane's recordings of `targets` at its release so each file is complete; the files stay with the evidence. */
export async function stopRecordings(
  ctx: Pick<EvidenceContext, 'stateDir' | 'lane' | 'env' | 'clock' | 'system'>,
  control: BrowserControl | null,
  targets: readonly EvidenceTarget[] = ['browser', 'device'],
): Promise<{ notes: string[]; problems: string[] }> {
  const evidence = laneEvidence(ctx.stateDir, ctx.lane.id);
  const result = { notes: [] as string[], problems: [] as string[] };
  const browser = targets.includes('browser') ? readInProgress(evidence, 'video', 'browser') : null;
  if (browser) {
    try {
      if (control) await control.videoStop();
      result.notes.push(`stopped the browser recording into ${browser.file ?? 'its file'}`);
    } catch (error) {
      result.problems.push(`could not stop the browser recording: ${messageOf(error).split('\n')[0] ?? ''}`);
    }
    clearInProgress(evidence, 'video', 'browser');
  }
  const device = targets.includes('device') ? readInProgress(evidence, 'video', 'device') : null;
  if (device) {
    let adb: string | undefined;
    try {
      adb = device.platform === 'android' ? adbPath(ctx.env) : undefined;
    } catch {
      adb = undefined;
    }
    const stopped = await stopDeviceVideo(ctx.system, device, ctx.clock, adb);
    if (stopped.file) result.notes.push(`stopped the device recording into ${stopped.file}`);
    result.problems.push(...stopped.problems.map(p => `device recording: ${p}`));
    clearInProgress(evidence, 'video', 'device');
  }
  for (const target of targets) clearInProgress(evidence, 'trace', target);
  return result;
}
