import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Verdict } from './playwright.ts';

/** A worktree's code at one moment; each null where git can't say, or didn't in time. */
export interface TreeState {
  commit: string | null;
  /** Whether the tree had uncommitted changes, untracked files included. */
  dirty: boolean | null;
}

/** One command `exec` ran in a lane, or refused to. */
export interface RunRecord {
  version: 1;
  id: string;
  lane: string;
  worktree: string;
  /** The folder the command ran in. */
  cwd: string;
  /** The command and its arguments, their secrets replaced by `[secret]`. */
  command: string[];
  /** The command's own exit code; null when it never started or `exec` was cut short. */
  commandExit: number | null;
  /** The code `exec` exited with. */
  exit: number;
  /** Milliseconds since the epoch. */
  startedAt: number;
  endedAt: number;
  /** What ran the tests, such as Playwright; null for a command that runs none. */
  tests: string | null;
  verdict: Verdict;
  reason: string;
  before: TreeState;
  after: TreeState;
}

/** How many runs of tests a lane keeps, and how many other commands. */
export const RUNS_KEPT = 50;
const FILE = /^(\d+)-[0-9a-f]+(\.tests)?\.json$/;

export function runsDir(laneDir: string): string {
  return path.join(laneDir, 'runs');
}

export function newRunId(startedAt: number): string {
  return `${String(startedAt)}-${randomBytes(4).toString('hex')}`;
}

function recordFiles(dir: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const at = (name: string) => Number(FILE.exec(name)?.[1]);
  return names.filter(name => FILE.test(name)).sort((a, b) => at(b) - at(a));
}

/** Writes a run's record into the lane's folder, and drops all but the newest RUNS_KEPT of its kind: test runs, or the rest. */
export function writeRun(laneDir: string, record: RunRecord): void {
  const dir = runsDir(laneDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const suffix = record.tests === null ? '.json' : '.tests.json';
  const file = path.join(dir, `${record.id}${suffix}`);
  const temp = `${file}.${String(process.pid)}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
  const alike = recordFiles(dir).filter(name => name.endsWith('.tests.json') === (record.tests !== null));
  for (const old of alike.slice(RUNS_KEPT)) fs.rmSync(path.join(dir, old), { force: true });
}

/** The lane's runs still on record, newest first. */
export function readRuns(laneDir: string): RunRecord[] {
  const dir = runsDir(laneDir);
  return recordFiles(dir).flatMap(name => {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as Partial<RunRecord>;
      return record.version === 1 ? [record as RunRecord] : [];
    } catch {
      return [];
    }
  });
}

const SECRET = '[secret]';
const SECRET_NAME = String.raw`[\w-]*(?:token|secret|passw(?:or)?d|passphrase|api[-_]?key|access[-_]?key|private[-_]?key|credential|authorization|cookie)[\w-]*`;
const VALUE = String.raw`(?:"[^"]*"|'[^']*'|[^\s"'&|;]+)`;
const SHORTEST_SECRET = 6;
const LONGEST_ARGUMENT = 2000;

const PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/(\b\w[\w+.-]*:\/\/[^\s/:@]*:)[^\s/@]+@/g, `$1${SECRET}@`],
  [new RegExp(String.raw`\b(bearer|basic)\s+[\w.~+/=-]{6,}`, 'gi'), `$1 ${SECRET}`],
  [new RegExp(String.raw`(^|[\s"'?&])(${SECRET_NAME}\s*[=:]\s*)${VALUE}`, 'gi'), `$1$2${SECRET}`],
  [new RegExp(String.raw`(^|\s)(--?${SECRET_NAME}\s+)${VALUE}`, 'gi'), `$1$2${SECRET}`],
  [/\b(?:gh[pousr]_|github_pat_|sk-|[sprw]k_(?:live|test)_|xox[abeprs]-|glpat-|npm_|AKIA|AIza)[\w-]{10,}/g, SECRET],
  [/\beyJ[\w-]{8,}\.[\w-]+(?:\.[\w-]*)?/g, SECRET],
];

function isRandom(word: string): boolean {
  return word.length >= 32 && /[a-z]/.test(word) && /[A-Z]/.test(word) && /\d/.test(word);
}

/**
 * The command with its secrets replaced: the values of variables whose names say they are secret, wherever they appear,
 * the values given to options and assignments with such names, passwords in URLs, authorization headers, and words that
 * look like a token. A secret passed under a plain name and with a plain look is kept.
 */
export function withoutSecrets(argv: readonly string[], env: NodeJS.ProcessEnv): string[] {
  const name = new RegExp(`^${SECRET_NAME}$`, 'i');
  const values = Object.entries(env)
    .flatMap(([key, value]) => (value !== undefined && value.length >= SHORTEST_SECRET && name.test(key) ? [value] : []))
    .sort((a, b) => b.length - a.length);
  const option = new RegExp(`^--?${SECRET_NAME}$`, 'i');
  return argv.map((argument, index) => {
    if (index > 1 && option.test(argv[index - 1] ?? '') && !argument.startsWith('-')) return SECRET;
    let text = argument;
    for (const value of values) text = text.replaceAll(value, SECRET);
    for (const [pattern, replacement] of PATTERNS) text = text.replace(pattern, replacement);
    text = text.replace(/[\w+=-]{32,}/g, word => (isRandom(word) ? SECRET : word));
    return text.length > LONGEST_ARGUMENT ? `${text.slice(0, LONGEST_ARGUMENT)}…` : text;
  });
}
