import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { TOOL } from '../name.ts';
import type { ProcessIdentity } from '../processes.ts';
import type { ServiceSystem } from '../services/system.ts';

const BEAT_MS = 500;
const WAIT_MS = 500;
/** How long after an `up` last noted that it runs its install may still have written, on a machine too busy to note it in time. */
const LATE_MS = 2000;
/** How far behind the clock a file system may stamp a new folder. */
const STAMP_MS = 100;

/** The files npm, pnpm and Yarn write into node_modules as an install ends. */
const LAST_WRITTEN = ['.package-lock.json', '.modules.yaml', '.yarn-integrity', '.yarn-state.yml'];

/**
 * What an `up` keeps while it installs packages in a folder that had none, so a later one can tell a node_modules it left
 * half-written. The file's modification time is when that `up` last ran.
 */
interface Note {
  dir: string;
  started: number;
  by: ProcessIdentity;
  /** The shell the install runs in and what it runs, any of which may outlive the `up`. */
  running: ProcessIdentity[];
}

interface Kept {
  note: Note;
  beat: number;
}

export interface InstallDeps {
  stateDir: string;
  system: Pick<ServiceSystem, 'running' | 'descendants'>;
  me: ProcessIdentity;
  log: (line: string) => void;
}

/** Whether `dir`'s node_modules has a file its package manager writes last. */
export function wholeInstall(dir: string): boolean {
  return LAST_WRITTEN.some(file => fs.existsSync(path.join(dir, 'node_modules', file)));
}

function noteFile(stateDir: string, dir: string): string {
  return path.join(stateDir, 'installs', `${createHash('sha256').update(dir).digest('hex').slice(0, 16)}.json`);
}

function readNote(file: string): Kept | null {
  try {
    const note = JSON.parse(fs.readFileSync(file, 'utf8')) as Note;
    return { note, beat: fs.statSync(file).mtimeMs };
  } catch {
    return null;
  }
}

/** Writes a note where there is none, and says whether it did. */
function addNote(file: string, note: Note): boolean {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(file, JSON.stringify(note), { flag: 'wx', mode: 0o600 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

function replaceNote(file: string, note: Note): void {
  const temp = `${file}.${String(process.pid)}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(note), { mode: 0o600 });
  fs.renameSync(temp, file);
}

function identities(system: InstallDeps['system'], those: readonly { pid: number }[]): ProcessIdentity[] {
  return [...(system.running(those.map(p => p.pid)) ?? [])].map(([pid, start]) => ({ pid, start }));
}

/** Whether the install a note is about still runs; undefined when the process table can't be read. */
function runs(system: InstallDeps['system'], { by, running }: Note): boolean | undefined {
  const those = [by, ...running];
  const starts = system.running(those.map(p => p.pid));
  return starts && those.some(p => starts.get(p.pid) === p.start);
}

/**
 * Whether the node_modules an install was cut off in is as it left it: a folder made while it ran, that it didn't finish
 * and nothing has changed since `ended`. Any other is somebody else's, however unfinished it looks.
 */
function leftHalfWritten(note: Note, ended: number): boolean {
  const modules = path.join(note.dir, 'node_modules');
  try {
    const made = fs.lstatSync(modules);
    if (!made.isDirectory() || made.birthtimeMs < note.started - STAMP_MS || wholeInstall(note.dir)) return false;
    const entries = fs.readdirSync(modules).map(name => fs.lstatSync(path.join(modules, name)).ctimeMs);
    return Math.max(made.ctimeMs, ...entries) <= ended + LATE_MS;
  } catch {
    return false;
  }
}

/**
 * Runs an install that does nothing where `dir` has a node_modules, after any other `up`'s install there has ended. One
 * that an earlier `up` was cut off in is taken away first, so that it runs again, and only when it's still as that left it.
 */
export async function installPackages<T>(
  deps: InstallDeps,
  dir: string,
  install: (onStart: (pid: number) => void) => Promise<T>,
): Promise<T> {
  const file = noteFile(deps.stateDir, dir);
  const modules = path.join(dir, 'node_modules');
  const say = (line: string) => {
    deps.log(`${TOOL} up: ${line}`);
  };
  const nothing = () => undefined;
  for (let seenRunning = 0; ;) {
    const kept = readNote(file);
    const running = kept ? runs(deps.system, kept.note) : false;
    if (running === undefined) return install(nothing);
    if (running) {
      if (seenRunning === 0) say(`an install that another up started still runs in ${dir}, so this one waits for it`);
      seenRunning = Date.now();
      await new Promise(resolve => setTimeout(resolve, WAIT_MS));
      continue;
    }
    const cut = kept !== null && leftHalfWritten(kept.note, Math.max(kept.beat, seenRunning));
    if (kept) fs.rmSync(file, { force: true });
    if (fs.existsSync(modules) && !cut) {
      if (kept)
        say(
          `an earlier up was cut off while it installed packages in ${dir}. The node_modules there now ${wholeInstall(dir) ? 'looks finished' : 'has changed since'}, so up leaves it alone. If the app lacks packages, stop what runs from that folder, delete its node_modules and run up again`,
        );
      return install(nothing);
    }
    const note: Note = { dir, started: cut ? kept.note.started : Date.now(), by: deps.me, running: [] };
    if (!addNote(file, note)) continue;
    let shell: ProcessIdentity | undefined;
    const beat = setInterval(() => {
      const below = shell && note.running.length < 2 ? (deps.system.descendants(shell.pid) ?? []) : [];
      if (shell && below.length > 0) {
        note.running = [shell, ...identities(deps.system, below)];
        replaceNote(file, note);
        return;
      }
      const now = new Date();
      fs.utimes(file, now, now, nothing);
    }, BEAT_MS);
    try {
      if (cut) {
        say(
          `an earlier up was cut off while it installed packages in ${dir}, so up deletes the half-written node_modules it left and installs again`,
        );
        await fs.promises.rm(modules, { recursive: true, force: true, maxRetries: 3 });
      }
      return await install(pid => {
        [shell] = identities(deps.system, [{ pid }]);
        note.running = shell ? [shell] : [];
        replaceNote(file, note);
      });
    } finally {
      clearInterval(beat);
      fs.rmSync(file, { force: true });
    }
  }
}
