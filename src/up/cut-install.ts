import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { tryLock, unlock } from '../driver/lock.ts';
import { CLI, TOOL } from '../name.ts';
import type { ProcessIdentity } from '../processes.ts';
import type { ServiceSystem } from '../services/system.ts';

const BEAT_MS = 500;
/** How often an install that runs is asked whether it has made its node_modules yet. */
const LOOK_MS = 50;
const WAIT_MS = 500;
/** How long after an `up` last noted that it runs its install may still have written, on a machine too busy to note it in time. */
const LATE_MS = 2000;
/** How long after its last look an `up` may have been killed, on a machine too busy to look in time. */
const UNSEEN_MS = 500;
/** How far behind the clock a file system may stamp a new folder. */
const STAMP_MS = 100;

/** The files npm, pnpm and Yarn write into node_modules once its packages are there, before the project's own scripts run. */
const LAST_WRITTEN = ['.package-lock.json', '.modules.yaml', '.yarn-integrity', '.yarn-state.yml'];

/** What an install makes in its folder, either of which says to the setup hook that there is nothing to install. */
const MAKES = ['node_modules', '.pnp.cjs'];

/** One thing an install made, told apart from another by the same name that somebody put there since. */
interface Made {
  name: string;
  inode: number;
  born: number;
}

/**
 * What an `up` keeps from the start of an install in a folder that had none until it succeeds, so a later one can tell
 * one that was cut off. The file's modification time is when the install was last seen to run.
 */
interface Note {
  dir: string;
  started: number;
  /** The `up`, the shell its install runs in and what that runs, any of which may outlive the others. */
  running: ProcessIdentity[];
  /** Empty until the `up` saw it, at one of its looks. */
  made: Made[];
  /** Why an `up` kept what is there, which none after it takes away; unset while it is only an install's. */
  kept?: WhyKept;
}

type WhyKept = 'changed' | 'unseen';

interface Kept {
  note: Note;
  beat: number;
}

export interface InstallDeps {
  stateDir: string;
  system: Pick<ServiceSystem, 'processes' | 'running' | 'descendants'>;
  me: ProcessIdentity;
  log: (line: string) => void;
}

/** Whether `dir`'s node_modules has a file its package manager writes once the packages are in it. */
export function wholeInstall(dir: string): boolean {
  return LAST_WRITTEN.some(file => fs.existsSync(path.join(dir, 'node_modules', file)));
}

function madeIn(dir: string): Made[] {
  return MAKES.flatMap(name => {
    const found = fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false });
    return found === undefined ? [] : [{ name, inode: found.ino, born: found.birthtimeMs }];
  });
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

function writeNote(file: string, note: Note): void {
  const temp = `${file}.${String(process.pid)}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(note), { mode: 0o600 });
  fs.renameSync(temp, file);
}

function identities(system: InstallDeps['system'], those: readonly { pid: number }[]): ProcessIdentity[] {
  return [...(system.running(those.map(p => p.pid)) ?? [])].map(([pid, start]) => ({ pid, start }));
}

/** Whether the install a note is about still runs; undefined when the process table can't be read. */
function runs(system: InstallDeps['system'], { running }: Note): boolean | undefined {
  const starts = system.running(running.map(p => p.pid));
  return starts && running.some(p => starts.get(p.pid) === p.start);
}

/** Who made what stands in the folder: the install, or perhaps the install, where the `up` ended before it saw it do so. */
function maker({ note, beat }: Kept, now: readonly Made[]): 'install' | 'perhaps' | 'somebody else' {
  if (note.made.length > 0) return isDeepStrictEqual(now, note.made) ? 'install' : 'somebody else';
  const inTime = now.every(({ born }) => born >= note.started - STAMP_MS && born <= beat + UNSEEN_MS);
  return inTime ? 'perhaps' : 'somebody else';
}

/** Whether nothing at the top of what an install made in `dir` has changed since `ended`. */
function untouched(dir: string, made: readonly Made[], ended: number): boolean {
  try {
    const changes = made.flatMap(({ name }) => {
      const at = path.join(dir, name);
      const inside = fs.statSync(at).isDirectory() ? fs.readdirSync(at).map(entry => path.join(at, entry)) : [];
      return [at, ...inside].map(file => fs.lstatSync(file).ctimeMs);
    });
    return Math.max(...changes) <= ended + LATE_MS;
  } catch {
    return false;
  }
}

/** Why what an install left stays; null while it is as an `up` saw that install leave it, and no `up` has kept it yet. */
function whyKept(dir: string, made: readonly Made[], { note, beat }: Kept, unseen: boolean, seenRunning: number): WhyKept | null {
  if (note.kept !== undefined) return note.kept;
  if (unseen) return 'unseen';
  return untouched(dir, made, Math.max(beat, seenRunning)) ? null : 'changed';
}

/**
 * What the next step is for `dir`: to wait for an install that runs, to leave what is installed there alone, or to
 * install, on nothing or on what an `up` that was cut off left. That is taken away first while it's as the `up` left it,
 * and installed over once somebody has changed it, or where it may be somebody's, by every `up` until one succeeds.
 */
type Turn =
  | { kind: 'wait'; running: boolean }
  | { kind: 'leave'; cutOff: boolean }
  | { kind: 'install'; note: Note; file: string; left: 'nothing' | 'as it was' | 'changed' | 'unseen' };

function takeTurn({ stateDir, system, me }: InstallDeps, dir: string, seenRunning: number): Turn {
  const file = noteFile(stateDir, dir);
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (!tryLock(lock, me, system.processes).acquired) return { kind: 'wait', running: false };
  try {
    const kept = readNote(file);
    const running = kept ? runs(system, kept.note) : false;
    if (running === undefined) return { kind: 'leave', cutOff: false };
    if (running) return { kind: 'wait', running };
    const made = madeIn(dir);
    const by = kept && maker(kept, made);
    if (made.length > 0 && (by === null || by === 'somebody else')) {
      fs.rmSync(file, { force: true });
      return { kind: 'leave', cutOff: kept !== null };
    }
    const base: Note = { dir, started: Date.now(), running: [me], made };
    const why = made.length === 0 || kept === null ? null : whyKept(dir, made, kept, by === 'perhaps', seenRunning);
    const note: Note = why === null ? base : { ...base, kept: why };
    writeNote(file, note);
    return { kind: 'install', note, file, left: made.length === 0 ? 'nothing' : (why ?? 'as it was') };
  } finally {
    unlock(lock, me);
  }
}

/**
 * Runs an install that does nothing where `dir` has a node_modules, after any other `up`'s install there has ended. One
 * that was cut off, also in the project's own scripts, is run again: `over` what it left where that may hold somebody's.
 */
export async function installPackages<T>(
  deps: InstallDeps,
  dir: string,
  install: (onStart: (pid: number) => void, over: boolean) => Promise<T>,
): Promise<T> {
  const { system, me } = deps;
  const say = (line: string) => {
    deps.log(`${TOOL} up: ${line}`);
  };
  const nothing = () => undefined;
  let seenRunning = 0;
  let turn = takeTurn(deps, dir, seenRunning);
  for (; turn.kind === 'wait'; turn = takeTurn(deps, dir, seenRunning)) {
    if (turn.running) {
      if (seenRunning === 0) say(`an install that another up started still runs in ${dir}, so this one waits for it`);
      seenRunning = Date.now();
    }
    await new Promise(resolve => setTimeout(resolve, WAIT_MS));
  }
  const cutOff = `an earlier up was cut off while it installed packages in ${dir}`;
  if (turn.kind === 'leave') {
    if (turn.cutOff)
      say(
        `${cutOff}, and up can't tell who made the node_modules there now, so it stays as it is. If the app lacks packages, stop what runs from that folder, delete its node_modules and run ${CLI} up again`,
      );
    return install(nothing, false);
  }

  const { note, file, left } = turn;
  let shell: ProcessIdentity | undefined;
  const lookAround = () => {
    const made = shell ? madeIn(dir) : [];
    if (made.length === 0 || isDeepStrictEqual(made, note.made)) return;
    note.made = made;
    writeNote(file, note);
  };
  const look = setInterval(() => {
    if (note.made.length > 0) return;
    const now = new Date();
    fs.utimes(file, now, now, nothing);
    lookAround();
  }, LOOK_MS);
  const beat = setInterval(() => {
    lookAround();
    const below = shell ? identities(system, system.descendants(shell.pid) ?? []) : [];
    if (shell && below.length > 0) note.running = [me, shell, ...below];
    writeNote(file, note);
  }, BEAT_MS);
  try {
    if (left === 'as it was') {
      say(`${cutOff}, so up deletes what it left there and installs again`);
      for (const { name } of note.made)
        await fs.promises.rm(path.join(dir, name), { recursive: true, force: true, maxRetries: 3 });
      note.made = [];
      writeNote(file, note);
    } else if (left !== 'nothing') {
      const why =
        left === 'changed' ? 'what it left has changed since' : "up can't tell whether that install made the node_modules there";
      say(`${cutOff}, and ${why}, so up keeps it and installs again over it`);
    }
    const done = await install(
      pid => {
        [shell] = identities(system, [{ pid }]);
        note.running = shell ? [me, shell] : [me];
        writeNote(file, note);
      },
      left === 'changed' || left === 'unseen',
    );
    fs.rmSync(file, { force: true });
    return done;
  } catch (error) {
    note.running = note.running.filter(({ pid }) => pid !== me.pid);
    if (madeIn(dir).length === 0 && runs(system, note) === false) fs.rmSync(file, { force: true });
    else writeNote(file, note);
    throw error;
  } finally {
    clearInterval(look);
    clearInterval(beat);
  }
}
