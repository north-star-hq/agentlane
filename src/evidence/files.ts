import fs from 'node:fs';
import path from 'node:path';

const NEWLINE = 0x0a;

export type EvidenceTarget = 'device' | 'browser';

export function evidenceStamp(at: Date = new Date()): string {
  return at
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
}

export function evidenceLabel(text: string): string {
  return (
    text
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'run'
  );
}

/** When, what, and in a lane with several phones or browsers from which: `<stamp>-<label>`, or `<stamp>-<name>-<label>`. */
function evidenceName(label: string, at: Date, on: string | null): string {
  return [evidenceStamp(at), ...(on === null ? [] : [on]), evidenceLabel(label)].join('-');
}

const KEPT = [
  String.raw`(?:screenshot|video|trace|logs|run-failed)(?:-\d+)?(?:\.\w+)?`,
  String.raw`maestro-test-\d+(?:-failed)?`,
  String.raw`exec-[\w.-]*-failed(?:-\d+)?`,
].join('|');

/** Whether `entry` of the evidence folder is what was kept from the phone or browser called `on`. */
export function keptFrom(entry: string, on: string): boolean {
  return keptUnder(on).test(entry);
}

/** Whether the name of `entry` says which phone or browser it was kept from. */
export function keptByName(entry: string): boolean {
  return keptUnder('[a-z][a-z0-9-]*').test(entry);
}

function keptUnder(name: string): RegExp {
  return new RegExp(`^\\d{8}T\\d{6}Z-${name}-(?:${KEPT})$`);
}

/** A new folder in the lane's evidence folder, named by when, what and `on`, never one that exists. */
export function newEvidenceFolder(evidence: string, label: string, at: Date = new Date(), on: string | null = null): string {
  const base = path.join(evidence, evidenceName(label, at, on));
  let dir = base;
  for (let n = 2; fs.existsSync(dir); n += 1) dir = `${base}-${String(n)}`;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** A new file name in the lane's evidence folder, never one that exists. */
export function newEvidenceFile(
  evidence: string,
  label: string,
  extension: string,
  at: Date = new Date(),
  on: string | null = null,
): string {
  fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
  const base = path.join(evidence, evidenceName(label, at, on));
  let file = `${base}.${extension}`;
  for (let n = 2; fs.existsSync(file); n += 1) file = `${base}-${String(n)}.${extension}`;
  return file;
}

/** What a recording or a trace in progress needs at its stop: kept beside the evidence, one per target. */
export interface InProgress {
  version: 1;
  target: EvidenceTarget;
  startedAt: number;
  /** The file a recording writes. */
  file?: string;
  /** The process that records, for a device recording. */
  pid?: number;
  /** What `pid` ran, so a stop never signals a process that reused it. */
  command?: string;
  /** When `pid` started, as ps prints it, so a sweep after the lane has ended can prove the recorder is that process. */
  start?: string;
  /** When a sweep last left the recorder of an ended lane running, because it could not prove it was the recorder. */
  leftAt?: number;
  platform?: 'ios' | 'android';
  device?: string;
  /** Where an emulator's recording sits on the emulator until it is pulled. */
  remote?: string;
  /** How far the driver's log and recorded steps reached when a device trace began. */
  driverLogBytes?: number;
  stepsBytes?: number;
  /** The recorded steps' inode then, so a stop can tell the file was replaced. */
  stepsIno?: number;
}

function stateFile(evidence: string, kind: 'video' | 'trace', target: EvidenceTarget): string {
  return path.join(evidence, `.${kind}-${target}.json`);
}

export function readInProgress(evidence: string, kind: 'video' | 'trace', target: EvidenceTarget): InProgress | null {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile(evidence, kind, target), 'utf8')) as Partial<InProgress>;
    return raw.version === 1 && raw.target === target && typeof raw.startedAt === 'number' ? (raw as InProgress) : null;
  } catch {
    return null;
  }
}

export function writeInProgress(evidence: string, kind: 'video' | 'trace', state: InProgress): void {
  fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
  fs.writeFileSync(stateFile(evidence, kind, state.target), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

/** Whether a device recording in the evidence folder is marked as running: its recorder may still write there. */
export function deviceRecordingMarked(evidence: string): boolean {
  return fs.existsSync(stateFile(evidence, 'video', 'device'));
}

export function clearInProgress(evidence: string, kind: 'video' | 'trace', target: EvidenceTarget): void {
  fs.rmSync(stateFile(evidence, kind, target), { force: true });
}

/** The bytes a file grew by since `from`, or all of it when it is shorter than that (it was replaced). */
export function readFrom(file: string, from: number): string {
  let data: Buffer;
  try {
    data = fs.readFileSync(file);
  } catch {
    return '';
  }
  return data.subarray(data.length >= from ? from : 0).toString('utf8');
}

/** Where a device trace began in the recorded steps: their size and inode then, and the trace's start time. */
export interface StepsMark {
  bytes: number;
  ino?: number | undefined;
  startedAt: number;
}

/**
 * The recorded runs, one JSON line each, that were recorded since `mark`. While the file is the one the trace saw,
 * those are the lines past its offset. Once it was replaced (a cut, a clear), they are the whole lines after the last
 * one whose `at` is before the trace's start; with none before it, the lines from the first that has an `at`, or every
 * line when none has one, since a 0.4.1 engine of the lane records no `at`.
 */
export function runsSince(file: string, mark: StepsMark): string {
  let data: Buffer;
  let ino: number;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      ino = fs.fstatSync(fd).ino;
      data = fs.readFileSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
  const same =
    (mark.ino === undefined || mark.ino === ino) &&
    data.length >= mark.bytes &&
    (mark.bytes === 0 || data[mark.bytes - 1] === NEWLINE);
  if (same) return data.subarray(mark.bytes).toString('utf8');
  const runs = data
    .toString('utf8')
    .split('\n')
    .slice(0, -1)
    .flatMap(line => {
      const at = recordedAt(line);
      return at === null ? [] : [{ line, at }];
    });
  const before = runs.findLastIndex(run => run.at !== undefined && run.at < mark.startedAt);
  const timed = runs.findIndex(run => run.at !== undefined);
  const from = before !== -1 ? before + 1 : Math.max(timed, 0);
  return runs
    .slice(from)
    .map(run => `${run.line}\n`)
    .join('');
}

function recordedAt(line: string): number | undefined | null {
  try {
    const run = JSON.parse(line) as unknown;
    if (typeof run !== 'object' || run === null) return null;
    const { at } = run as { at?: unknown };
    return typeof at === 'number' ? at : undefined;
  } catch {
    return null;
  }
}

export function inodeOf(file: string): number | undefined {
  try {
    return fs.statSync(file).ino;
  } catch {
    return undefined;
  }
}

export function sizeOf(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/** Copies the files a folder holds that changed at or after `since` into `into`; returns what it copied. */
export function copyNewer(from: string, into: string, since: number): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(from);
  } catch {
    return [];
  }
  const copied: string[] = [];
  for (const name of names) {
    const file = path.join(from, name);
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.mtimeMs < since) continue;
    fs.mkdirSync(into, { recursive: true, mode: 0o700 });
    const target = path.join(into, name);
    fs.copyFileSync(file, target);
    copied.push(target);
  }
  return copied;
}
