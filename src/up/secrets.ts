import fs from 'node:fs';
import path from 'node:path';
import { isLoopback } from './address.ts';
import { MANAGER_OPTIONS, PACKAGE_MANAGERS, SHELLS } from './script-words.ts';
import {
  hidesNext,
  isKnownProgram,
  packageScripts,
  readCommand,
  runnerNamed,
  SECRET_NAME,
  TASK_RUNNERS,
} from './test-command.ts';

const SECRET = '[secret]';
const NAMED_SECRET = String.raw`[\w-]*(?:token|secret|passw(?:or)?d|passphrase|api[-_]?key|access[-_]?key|private[-_]?key|credential|authorization|cookie)[\w-]*`;
const VALUE = String.raw`(?:"[^"]*"|'[^']*'|[^\s"'&|;]+)`;
const SHORTEST_SECRET = 6;
const LONGEST_ARGUMENT = 2000;
const LONGEST_NAME = 40;

const TOKENS: readonly RegExp[] = [
  /\b(?:gh[pousr]_|github_pat_|sk-|[sprw]k_(?:live|test)_|whsec_|xox[abeprs]-|glpat-|npm_|AKIA|AIza)[\w-]{10,}/g,
  /\beyJ[\w-]{8,}\.[\w-]+(?:\.[\w-]*)?/g,
];
const PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/(\b[a-z][\w+.-]*:\/\/)[^\s/'"]*@/gi, `$1${SECRET}@`],
  [/\b(bearer|basic)\s+[\w.~+/=-]{6,}/gi, `$1 ${SECRET}`],
  [new RegExp(String.raw`(^|[\s"'?&])(${NAMED_SECRET}["']?\s*[=:]\s*)${VALUE}`, 'gi'), `$1$2${SECRET}`],
  [new RegExp(String.raw`(^|\s)(--?${NAMED_SECRET}\s+)${VALUE}`, 'gi'), `$1$2${SECRET}`],
  ...TOKENS.map(token => [token, SECRET] as const),
];
/** What an address says past its scheme, login, host and port. */
const PATH = /(\b[a-z][\w+.-]*:\/\/(?:[^\s/?#'"@]*@)?([^\s/?#'"]+))[/?#](?:(?!&&)[^\s'"|;<>()])+/gi;

function isRandom(word: string): boolean {
  return word.length >= 32 && /[a-z]/.test(word) && /[A-Z]/.test(word) && /\d/.test(word);
}

/** Text without the secrets that can be told by their name, their look or a variable that holds them. */
function cleaned(text: string, env: NodeJS.ProcessEnv): string {
  const name = new RegExp(`^${NAMED_SECRET}$`, 'i');
  const values = Object.entries(env)
    .flatMap(([key, value]) => (value !== undefined && value.length >= SHORTEST_SECRET && name.test(key) ? [value] : []))
    .sort((a, b) => b.length - a.length);
  let clean = text;
  for (const value of values) clean = clean.replaceAll(value, SECRET);
  for (const [pattern, replacement] of PATTERNS) clean = clean.replace(pattern, replacement);
  clean = clean.replace(PATH, (url, origin: string, host: string) => (isLoopback(host) ? url : `${origin}/${SECRET}`));
  clean = clean.replace(/[\w+=-]{32,}/g, word => (isRandom(word) ? SECRET : word));
  return clean.length > LONGEST_ARGUMENT ? `${clean.slice(0, LONGEST_ARGUMENT)}…` : clean;
}

/** Words that say what a command does and never hold a value of someone's. */
const PLAIN_WORDS = new Set([
  ...['test', 'tests', 'e2e', 'run', 'exec', 'open', 'start', 'stop', 'dev', 'build', 'lint', 'install', 'ci', 'list', 'show'],
  ...['compose', 'workspace', 'workspaces', 'dlx', 'x', 'status', 'log', 'diff', 'checkout', 'add', 'commit', 'push', 'pull'],
  ...['true', 'false', 'yes', 'no', 'on', 'off', 'always', 'never', 'auto', 'none', 'only-on-failure', 'retain-on-failure'],
  ...['development', 'production', 'staging', 'local', 'debug', 'info', 'warn', 'error', 'chrome', 'chromium', 'firefox'],
  ...['webkit', 'safari', 'edge', 'electron', 'ios', 'android', 'web', 'html', 'json', 'junit', 'line', 'dot', 'github', 'blob'],
  ...['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'localhost', '127.0.0.1'],
]);

/** Options of test runners and package managers whose value names a test, a file, a target or a number. */
const TELLING_OPTIONS = new Set([
  ...['config', 'project', 'browser', 'reporter', 'reporters', 'workers', 'maxWorkers', 'shard', 'retries', 'repeat-each'],
  ...['timeout', 'global-timeout', 'max-failures', 'output', 'trace', 'spec', 'specs', 'grep', 'grep-invert', 'tag', 'tags'],
  ...['testNamePattern', 'test-name-pattern', 'testPathPattern', 'testPathPatterns', 'only-changed', 'pool', 'environment'],
  ...['filter', 'workspace', 'prefix', 'dir', 'cwd', 'mode', 'format', 'include', 'exclude', 'marker', 'durations', 'package'],
  ...['scheme', 'destination', 'only-testing', 'skip-testing', 'configuration', 'sdk', 'testPlan', 'device', 'platform'],
  ...['include-tags', 'exclude-tags'],
]);
const TELLING_LETTERS = new Set(['g', 'k', 'm', 't', 'c', 'w', 'j', 'n', 'r', 'F']);
/** Options that take no value, so that the word after one stands for itself. */
const FLAGS = new Set([
  ...['headed', 'headless', 'ui', 'watch', 'component', 'silent', 'verbose', 'quiet', 'coverage', 'bail', 'forbid-only'],
  ...['fully-parallel', 'last-failed', 'pass-with-no-tests', 'passWithNoTests', 'update-snapshots', 'yes', 'y', 'rm', 'x'],
  ...['debug', 'no-deps', 'ignore-snapshots', 'fail-on-flaky-tests', 'runInBand', 'detectOpenHandles', 'forceExit'],
]);

/** The options of test runners whose value is the text of a test's name, by the runner as `readCommand` calls it. */
const TEST_NAME_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  Playwright: ['g', 'grep', 'gv', 'grep-invert'],
  Vitest: ['t', 'testNamePattern'],
  Jest: ['t', 'testNamePattern'],
  Detox: ['t', 'testNamePattern'],
  Mocha: ['g', 'grep', 'f', 'fgrep'],
  pytest: ['k', 'm'],
  RSpec: ['e', 'example'],
  Cucumber: ['t', 'tags', 'name'],
  AVA: ['m', 'match'],
  Go: ['run', 'bench', 'skip'],
  Gradle: ['tests'],
  Flutter: ['name', 'plain-name'],
  "Node's test runner": ['test-name-pattern', 'test-skip-pattern'],
  'bun test': ['t', 'test-name-pattern'],
};
/** The single letters with which a runner names a browser, a file of tests, a reporter or a configuration. */
const NAMING_LETTERS: Readonly<Record<string, readonly string[]>> = { Cypress: ['b', 's', 'r'], Detox: ['c'] };
const NAMES_A_TEST = new Set(Object.values(TEST_NAME_OPTIONS).flat());
/** Long options that some runners write with one dash. */
const ONE_DASH = new Set(['count', 'race', 'short', 'cover', 'resultBundlePath', 'derivedDataPath']);

const OPTION = /^--?[A-Za-z][\w.-]*$/;
const SHORT_OPTION = /^-(?:[A-Za-z]|[cwjnrFABCUOv]?\d{1,4})$/;
/** Single letters that take no value, written as one word, such as `-it` or `-xvs`. */
const SHORT_FLAGS = /^-[acefhilnoqrstuvxES]{2,3}$/;
const PROPERTY = /^-[DP][A-Za-z][\w.-]*$/;
const ASSIGNED = /^(-{0,2}[A-Za-z_][\w.-]*)=([^]*)$/;
const PAIR = /^([A-Za-z_][\w.-]*)=([^=][^]*)$/;
const PROGRAM = /^[\w./@~+:-]+$/;
const TELLING_WORD = /^[A-Za-z@.*][\w./:@*?,+[\]-]*$/;
const NAME = /^[\w@.*/][\w ./:@*?,+()[\]{}!|^~-]*$/;
const TEST_NAME = /^[^={}"]+$/;
const NUMBER = /^\d{1,5}(?:\.\d+)?(?:%|ms|s|m|h|\/\d{1,5})?$/;
const VARIABLE = /^\$(?:\w*|\{\w+\}|[@*#?])$/;
/** Options whose value is a setting or more, each `name=value`. */
const TAKES_PAIRS = /^-[ecdFDobE]$|^--?[\w.-]*(?:env|var|conf|data|form|opt|set|def|arg|param|label|prop|destination)/i;
const SAYS_WHICH = /(?:^|_)(?:env|mode|browser|level)$|^-X$|^--(?:request|method)$/i;

interface Command {
  words: readonly string[];
  cwd: string;
  /** The place of the program, after the variables set for it. */
  program: number;
  /** The place of the test runner known by name, or of the package script that runs it; what follows is the runner's. */
  runnerAt: number;
  runners: readonly string[];
  /** The project's package scripts, and what names the command as a test run. */
  names: ReadonlySet<string>;
}

function commandOf(words: readonly string[], cwd: string): Command {
  const { playwright, unreadable, opaque } = readCommand(words, cwd);
  const scripts = Object.keys(packageScripts(cwd));
  const run = [...(playwright ? ['Playwright'] : []), ...unreadable];
  const isScript = (word: string, index: number) =>
    scripts.includes(word) && words.slice(0, index).some(before => PACKAGE_MANAGERS.has(before));
  const named = words.findIndex((word, index) => runnerNamed(word) !== null || isScript(word, index));
  const at = named >= 0 ? named : words.findIndex(word => /^(?:--test|test|unittest)$/.test(word));
  const runnerAt = run.length === 0 || at < 0 ? Infinity : at;
  const runner = runnerNamed(words[runnerAt] ?? '');
  const [by = '', ...task] = (opaque ?? '').split(' ');
  return {
    ...{ words, cwd, runnerAt, runners: runner === null ? run : [runner] },
    program: words.findIndex(word => !ASSIGNED.test(word)),
    names: new Set([...scripts, ...(by === 'the' || TASK_RUNNERS.has(by) ? task : [])]),
  };
}

function shownUrl(value: string): string {
  if (!URL.canParse(value)) return SECRET;
  const { protocol, host, pathname, search, username, password } = new URL(value);
  const steps = pathname.split('/').map(step => (/^(?:[a-z._-]{0,30}|v?\d{1,6})$/i.test(step) ? step : SECRET));
  const route = pathname === '/' && !value.endsWith('/') ? '' : steps.join('/');
  return `${protocol}//${username + password === '' ? '' : `${SECRET}@`}${host}${route}${search === '' ? '' : `?${SECRET}`}`;
}

const isUrl = (value: string) => /^[a-z][\w+.-]*:\/\//i.test(value);

function isFile(value: string, { cwd }: Command): boolean {
  return fs.existsSync(path.resolve(cwd, value.replace(/(?::\d+){1,2}$/, '')));
}

function plain(value: string, command: Command): string | null {
  if (value === '' || VARIABLE.test(value) || NUMBER.test(value) || PLAIN_WORDS.has(value) || command.names.has(value))
    return value;
  if (isUrl(value)) return shownUrl(value);
  return isKnownProgram(value) || isFile(value, command) ? value : null;
}

/** The value of an option or a variable that is plain whatever `name` means; null for any other. */
function evident(value: string, name: string, command: Command): string | null {
  const letter = /^-([A-Za-z])$/.exec(name)?.[1];
  const counts = letter === undefined || (TELLING_LETTERS.has(letter) && !NAMES_A_TEST.has(letter));
  if (SECRET_NAME.test(name)) return null;
  if (VARIABLE.test(value) || value === 'true' || value === 'false' || (counts && (NUMBER.test(value) || value === 'auto')))
    return value;
  if (isUrl(value)) return shownUrl(value);
  if (SAYS_WHICH.test(name) && PLAIN_WORDS.has(value)) return value;
  return /[./]/.test(value) && isFile(value, command) ? value : null;
}

const PROGRAMS_OF_PACKAGES = new Set([...PACKAGE_MANAGERS, ...TASK_RUNNERS]);

/** Whether an option at `index` is one whose value names a project, a browser, a file or the like. */
function isNaming(option: string, index: number, { words, runnerAt, runners }: Command): boolean {
  const name = option.replace(/^-+/, '');
  if (MANAGER_OPTIONS.has(option) && index <= runnerAt) {
    const managers = words.slice(option.startsWith('--') ? 0 : index - 1, index);
    if (managers.some(word => PROGRAMS_OF_PACKAGES.has(word))) return true;
  }
  if (index <= runnerAt) return false;
  return (
    (name.length > 1 && name !== 'config' && TELLING_OPTIONS.has(name)) || runners.some(r => NAMING_LETTERS[r]?.includes(name))
  );
}

/** Whether the word after an option that may take no value goes on to say what runs, as in `pnpm -r test`. */
function saysWhatRuns(index: number, { words, runnerAt, names }: Command): boolean {
  const word = words[index] ?? '';
  if (index < runnerAt && runnerAt < Infinity && /^[\w-]+$/.test(word) && isKnownProgram(word)) return true;
  const program = words.slice(0, index).findLast(isKnownProgram);
  return PACKAGE_MANAGERS.has(program ?? '') && (names.has(word) || PLAIN_WORDS.has(word));
}

/** What follows an option or a variable's name, shown only when it is known to be plain. */
function shownValue(value: string, option: string, index: number, command: Command): string {
  if (value === '') return value;
  if (SECRET_NAME.test(option)) return SECRET;
  const naming = option.startsWith('-') && isNaming(option, index, command);
  if (naming && NAME.test(value)) return value;
  const testNames = index > command.runnerAt ? command.runners.flatMap(runner => TEST_NAME_OPTIONS[runner] ?? []) : [];
  if (testNames.includes(option.replace(/^-+/, '')) && TEST_NAME.test(value)) return value;
  const shown = evident(value, option, command);
  if (shown !== null) return shown;
  const pairs = value.split(',').map(pair => PAIR.exec(pair));
  const [, first] = pairs[0] ?? [];
  if (first !== undefined && TAKES_PAIRS.test(option)) {
    const isPlain = (name: string, part: string) => (naming && NAME.test(part)) || evident(part, name, command) === part;
    const all = pairs.every(pair => pair !== null && !SECRET_NAME.test(pair[1] ?? '') && isPlain(pair[1] ?? '', pair[2] ?? ''));
    return all ? value : `${first}=${SECRET}`;
  }
  const header = /^(?:-H|--header)$/.test(option) ? /^([A-Za-z][\w-]*): /.exec(value)?.[1] : undefined;
  return header === undefined ? SECRET : `${header}: ${SECRET}`;
}

function shownOption(word: string, index: number, command: Command): string {
  const [, option, value = ''] = ASSIGNED.exec(word) ?? [];
  if (option !== undefined) {
    const name = PROPERTY.test(option) ? option : shownOption(option, index, command);
    return `${name}=${shownValue(value, option, index, command)}`;
  }
  if (word === '-' || word === '--' || SHORT_OPTION.test(word) || SHORT_FLAGS.test(word)) return word;
  const name = word.replace(/^-+/, '');
  const known = [TELLING_OPTIONS, FLAGS, ONE_DASH, NAMES_A_TEST].some(options => options.has(name));
  const isName =
    OPTION.test(word) && word.length <= LONGEST_NAME && (word.startsWith('--') || (index > command.runnerAt && known));
  return isName ? word : `${word.slice(0, 2)}${SECRET}`;
}

function shownWord(index: number, command: Command): string {
  const { words, program, runnerAt } = command;
  const word = words[index] ?? '';
  if (index === program && PROGRAM.test(word)) return word;
  const before = words[index - 1] ?? '';
  if (hidesNext(before)) return SECRET;
  if (word.startsWith('-')) return shownOption(word, index, command);
  const isWhole = SHORT_FLAGS.test(before) || (SHORT_OPTION.test(before) && before.length > 2);
  const takesValue = OPTION.test(before) && !isWhole && !FLAGS.has(before.replace(/^-+/, ''));
  if (index - 1 > program && (takesValue || NAMES_A_TEST.has(before.slice(1))))
    return saysWhatRuns(index, command) ? word : shownValue(word, before, index - 1, command);
  const [, name, value = ''] = (index < program ? ASSIGNED : PAIR).exec(word) ?? [];
  if (name !== undefined) return `${name}=${shownValue(value, name, index, command)}`;
  return plain(word, command) ?? (index > runnerAt && TELLING_WORD.test(word) ? word : SECRET);
}

function shownWords(words: readonly string[], cwd: string, env: NodeJS.ProcessEnv): string[] {
  const command = commandOf(words, cwd);
  return words.map((word, index) => {
    const isScript = /^-\w*c$/.test(words[index - 1] ?? '') && words.slice(0, index).some(w => SHELLS.has(path.basename(w)));
    return cleaned(isScript ? shownScript(word, cwd, env) : shownWord(index, command), env);
  });
}

function unquoted(word: string): string {
  return word.replace(/"((?:\\[^]|[^"\\])*)"|'([^']*)'|\\([^])/g, (_, a?: string, b?: string, c?: string) => a ?? b ?? c ?? '');
}

/** The lines a shell command is given in place of a file, up to the word that ends them. */
const GIVEN_LINES = /(<<-?\s*(['"]?)(\w+)\2[^\n]*\n)[^]*?(\n\s*\3\b|$)/g;

/** A shell line with each of its commands' words shown as `shownWords` shows them, and what stands between them kept. */
function shownScript(script: string, cwd: string, env: NodeJS.ProcessEnv): string {
  const pieces =
    script
      .replace(GIVEN_LINES, `$1${SECRET}$4`)
      .match(/(?:"(?:\\[^]|[^"\\])*"|'[^']*'|\\[^]|[^\s"';|&()<>\\])+|[\s;|&()<>]+|["'\\]/g) ?? [];
  const isBetween = (piece: string) => /^[\s;|&()<>]+$/.test(piece);
  const shown = [...pieces];
  let from = 0;
  for (let at = 0; at <= pieces.length; at++) {
    const piece = pieces[at];
    if (piece !== undefined && !(isBetween(piece) && /[;|&()\n]/.test(piece))) continue;
    const places = [...pieces.keys()].slice(from, at).filter(index => !isBetween(pieces[index] ?? ''));
    const words = places.map(index => unquoted(pieces[index] ?? ''));
    shownWords(words, cwd, env).forEach((word, index) => {
      const place = places[index];
      if (place !== undefined && word !== words[index]) shown[place] = word;
    });
    from = at + 1;
  }
  return shown.join('');
}

/**
 * A command with only what is known to be plain: the program, the names of options and variables, numbers, files that
 * exist, addresses on this machine without their login and query, the origin of any other address, words that say what a
 * command does, and the tests a known runner is told to run. Every other word becomes `[secret]`. A single word is text, whose secrets are told by name or look alone.
 */
export function withoutSecrets(argv: readonly string[], env: NodeJS.ProcessEnv, cwd = process.cwd()): string[] {
  return argv.length === 1 ? argv.map(text => cleaned(text, env)) : shownWords(argv, cwd, env);
}
