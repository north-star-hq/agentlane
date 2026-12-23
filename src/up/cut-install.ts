import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { Socket } from 'node:net';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { tryLock, unlock } from '../driver/lock.ts';
import { CLI, TOOL } from '../name.ts';
import { identityOf, type ProcessIdentity } from '../processes.ts';
import type { ProjectConfig } from '../project/config.ts';
import { readInstallHook } from '../project/install.ts';
import { stateDir } from '../registry/paths.ts';
import type { ServiceSystem } from '../services/system.ts';
import type { EnvDeps } from './deps.ts';

const BEAT_MS = 500;
/** How often an install that runs is asked whether it has made its node_modules yet. */
const LOOK_MS = 50;
const WAIT_MS = 500;
/** How long after an install was last seen to run it may still have written, where nothing noted its end. */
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
 * What an `up` or `setup` keeps from the start of an install in a folder that had none until it succeeds, so a later one
 * can tell one that was cut off. The file's modification time is when the install was last seen to run.
 */
interface Note {
  dir: string;
  started: number;
  /** The command, the shell its install runs in and what that runs, any of which may outlive the others. */
  running: ProcessIdentity[];
  /** Empty until the command saw it, at one of its looks. */
  made: Made[];
  /** Why a command kept what is there, which none after it takes away; unset while it is only an install's. */
  kept?: WhyKept;
}

type WhyKept = 'changed' | 'unseen';

interface Kept {
  note: Note;
  beat: number;
  /** When the command that ran the install ended, however it did; null when that went unnoted, as when the machine stopped. */
  ended: number | null;
}

export interface InstallDeps {
  /** What installs, by the name of its command. */
  command: 'up' | 'setup';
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

const endOf = (file: string) => `${file}.ended`;

function readNote(file: string): Kept | null {
  try {
    const note = JSON.parse(fs.readFileSync(file, 'utf8')) as Note;
    const ended = fs.statSync(endOf(file), { throwIfNoEntry: false })?.mtimeMs ?? null;
    return { note, beat: fs.statSync(file).mtimeMs, ended };
  } catch {
    return null;
  }
}

function dropNote(file: string): void {
  for (const one of [file, endOf(file)]) fs.rmSync(one, { force: true });
}

/**
 * Has a shell note when this process ends, also by a SIGKILL to its whole process group: the pipe the shell reads from
 * closes then. Returns what tells it that the install is done, or that it failed, which is noted as an end too.
 */
function watchEnd(file: string): (done: boolean) => void {
  const script = '( read -r _ <&3 || touch "$0" ) &';
  const shell = spawn('/bin/sh', ['-c', script, endOf(file)], { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
  const pipe = shell.stdio[3] as Socket;
  for (const one of [shell, pipe]) one.on('error', () => undefined);
  return done => {
    pipe.end(done ? '\n' : '');
  };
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

/** Who made what stands in the folder: the install, or perhaps the install, where its command ended before it saw it do so. */
function maker({ note, beat }: Kept, now: readonly Made[]): 'install' | 'perhaps' | 'somebody else' {
  if (note.made.length > 0) return isDeepStrictEqual(now, note.made) ? 'install' : 'somebody else';
  const inTime = now.every(({ born }) => born >= note.started - STAMP_MS && born <= beat + UNSEEN_MS);
  return inTime ? 'perhaps' : 'somebody else';
}

/** Whether nothing in what an install made in `dir`, however deep, has changed since `ended`; false where that can't be read. */
function untouched(dir: string, made: readonly Made[], ended: number): boolean {
  const left = made.map(({ name }) => path.join(dir, name));
  try {
    for (let at = left.pop(); at !== undefined; at = left.pop()) {
      const stat = fs.lstatSync(at);
      if (stat.ctimeMs > ended) return false;
      if (stat.isDirectory()) for (const name of fs.readdirSync(at)) left.push(path.join(at, name));
    }
    return true;
  } catch {
    return false;
  }
}

/** Why what an install left stays; null while it is as that install was seen to leave it, and nobody has kept it yet. */
function whyKept(dir: string, made: readonly Made[], kept: Kept, unseen: boolean, seenRunning: number): WhyKept | null {
  if (kept.note.kept !== undefined) return kept.note.kept;
  if (unseen) return 'unseen';
  const ended = Math.max(kept.ended ?? kept.beat + LATE_MS, seenRunning === 0 ? 0 : seenRunning + LATE_MS);
  return untouched(dir, made, ended) ? null : 'changed';
}

/**
 * What the next step is for `dir`: to wait for an install that runs, to leave what is installed there alone, or to
 * install, on nothing or on what an install that was cut off left. That is taken away first while it's as the install
 * left it, and installed over once somebody has changed it, or where it may be somebody's, until an install succeeds.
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
      dropNote(file);
      return { kind: 'leave', cutOff: kept !== null };
    }
    const base: Note = { dir, started: Date.now(), running: [me], made };
    const why = made.length === 0 || kept === null ? null : whyKept(dir, made, kept, by === 'perhaps', seenRunning);
    const note: Note = why === null ? base : { ...base, kept: why };
    writeNote(file, note);
    fs.rmSync(endOf(file), { force: true });
    return { kind: 'install', note, file, left: made.length === 0 ? 'nothing' : (why ?? 'as it was') };
  } finally {
    unlock(lock, me);
  }
}

/**
 * Runs an install that does nothing where `dir` has a node_modules, after any other `up`'s or `setup`'s install there has
 * ended. One that was cut off, also in the project's own scripts, is run again: `over` what it left where that may hold
 * somebody's.
 */
export async function installPackages<T>(
  deps: InstallDeps,
  dir: string,
  install: (onStart: (pid: number) => void, over: boolean) => Promise<T>,
): Promise<T> {
  const { command, system, me } = deps;
  const say = (line: string) => {
    deps.log(`${TOOL} ${command}: ${line}`);
  };
  const nothing = () => undefined;
  let seenRunning = 0;
  let turn = takeTurn(deps, dir, seenRunning);
  for (; turn.kind === 'wait'; turn = takeTurn(deps, dir, seenRunning)) {
    if (turn.running) {
      if (seenRunning === 0) say(`another install still runs in ${dir}, so this one waits for it`);
      seenRunning = Date.now();
    }
    await new Promise(resolve => setTimeout(resolve, WAIT_MS));
  }
  const cutOff = `an earlier install was cut off in ${dir}`;
  if (turn.kind === 'leave') {
    if (turn.cutOff)
      say(
        `${cutOff}, and ${command} can't tell who made the node_modules there now, so it stays as it is. If the app lacks packages, stop what runs from that folder, delete its node_modules and run ${CLI} up again`,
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
  const finish = watchEnd(file);
  const beat = setInterval(() => {
    lookAround();
    const below = shell ? identities(system, system.descendants(shell.pid) ?? []) : [];
    if (shell && below.length > 0) note.running = [me, shell, ...below];
    writeNote(file, note);
  }, BEAT_MS);
  try {
    if (left === 'as it was') {
      say(`${cutOff}, so ${command} deletes what it left there and installs again`);
      for (const { name } of note.made)
        await fs.promises.rm(path.join(dir, name), { recursive: true, force: true, maxRetries: 3 });
      note.made = [];
      writeNote(file, note);
    } else if (left !== 'nothing') {
      const why =
        left === 'changed'
          ? 'what it left has changed since'
          : `${command} can't tell whether that install made the node_modules there`;
      say(`${cutOff}, and ${why}, so ${command} keeps it and installs again over it`);
    }
    const done = await install(
      pid => {
        [shell] = identities(system, [{ pid }]);
        note.running = shell ? [me, shell] : [me];
        writeNote(file, note);
      },
      left === 'changed' || left === 'unseen',
    );
    finish(true);
    dropNote(file);
    return done;
  } catch (error) {
    note.running = note.running.filter(({ pid }) => pid !== me.pid);
    const nothingLeft = madeIn(dir).length === 0 && runs(system, note) === false;
    finish(nothingLeft);
    if (nothingLeft) dropNote(file);
    else writeNote(file, note);
    throw error;
  } finally {
    clearInterval(look);
    clearInterval(beat);
  }
}

/**
 * Runs the project's setup hook with `run`. One that `up` wrote to install packages runs again when an earlier one was cut
 * off in it, as `installPackages` says; `run` gets the command to run and what to call once its shell runs.
 */
export async function runSetupHook<T>(
  command: InstallDeps['command'],
  deps: Pick<EnvDeps, 'env' | 'log' | 'processes' | 'system'>,
  config: ProjectConfig,
  hook: string,
  run: (command: string, onStart?: (pid: number) => void) => Promise<T>,
): Promise<T> {
  const own = readInstallHook(hook);
  const me = own && identityOf(deps.processes, process.pid);
  if (!own || !me) return run(hook);
  const { env, log, system } = deps;
  return installPackages(
    { command, stateDir: stateDir(env), system, me, log },
    path.resolve(config.dir, own.folder),
    (onStart, over) => run(over ? own.over : hook, onStart),
  );
}
