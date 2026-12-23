import fs from 'node:fs';
import path from 'node:path';
import { isKnownProgram, packageScripts, readCommand, SHELLS } from './test-command.ts';

const SECRET = '[secret]';
const SECRET_NAME =
  /token|secret|pass|pwd|\bpw\b|credential|auth|cookie|session|private|signature|(^|[^a-z])(key|apikey|pin|otp)([^a-z]|$)|[-_]key$/i;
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
  [new RegExp(String.raw`(^|[\s"'?&])(${NAMED_SECRET}\s*[=:]\s*)${VALUE}`, 'gi'), `$1$2${SECRET}`],
  [new RegExp(String.raw`(^|\s)(--?${NAMED_SECRET}\s+)${VALUE}`, 'gi'), `$1$2${SECRET}`],
  ...TOKENS.map(token => [token, SECRET] as const),
];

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
]);
const TELLING_LETTERS = new Set(['g', 'k', 'm', 't', 'c', 'w', 'j', 'n', 'r', 'F']);
/** Options that take no value, so that the word after one stands for itself. */
const FLAGS = new Set([
  ...['headed', 'headless', 'ui', 'watch', 'component', 'silent', 'verbose', 'quiet', 'coverage', 'bail', 'forbid-only'],
  ...['fully-parallel', 'last-failed', 'pass-with-no-tests', 'passWithNoTests', 'update-snapshots', 'yes', 'y', 'rm', 'x'],
]);

const OPTION = /^--?[A-Za-z][\w.-]*$/;
const SHORT_OPTION = /^-(?:[A-Za-z]{1,3}|[A-Za-z]?\d{1,4})$/;
const ASSIGNED = /^(-{0,2}[A-Za-z_][\w.-]*)=([^]*)$/;
const TELLING_WORD = /^[A-Za-z@.*][\w./:@*?,+[\]-]*$/;
const NUMBER = /^\d{1,5}(?:\.\d+)?(?:%|ms|s|m|h|\/\d{1,5})?$/;
const VARIABLE = /^\$(?:\w*|\{\w+\}|[@*#?])$/;

interface Command {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Whether it runs tests with a runner known by name, whose own words are names and files of tests. */
  tests: boolean;
  /** The project's package scripts, and what names the command as a test run. */
  names: ReadonlySet<string>;
}

function commandOf(words: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Command {
  const { playwright, unreadable, opaque } = readCommand(words, cwd);
  const names = new Set([...Object.keys(packageScripts(cwd)), ...(opaque ?? '').split(' ')]);
  return { cwd, env, tests: playwright || unreadable.length > 0, names };
}

function shownUrl(value: string): string {
  if (!URL.canParse(value)) return SECRET;
  const { protocol, host, pathname, search, username, password } = new URL(value);
  const steps = pathname.split('/').map(step => (/^(?:[a-z._-]{0,30}|v?\d{1,6})$/i.test(step) ? step : SECRET));
  const route = pathname === '/' && !value.endsWith('/') ? '' : steps.join('/');
  return `${protocol}//${username + password === '' ? '' : `${SECRET}@`}${host}${route}${search === '' ? '' : `?${SECRET}`}`;
}

function plain(value: string, command: Command): string | null {
  if (value === '' || VARIABLE.test(value) || NUMBER.test(value) || PLAIN_WORDS.has(value) || command.names.has(value))
    return value;
  if (/^[a-z][\w+.-]*:\/\//i.test(value)) return shownUrl(value);
  if (isKnownProgram(value)) return value;
  return fs.existsSync(path.resolve(command.cwd, value.replace(/(?::\d+){1,2}$/, ''))) ? value : null;
}

function isTelling(option: string, command: Command): boolean {
  const name = option.replace(/^-+/, '');
  return option.startsWith('-') && (TELLING_OPTIONS.has(name) || (command.tests && TELLING_LETTERS.has(name)));
}

function shownValue(value: string, option: string, command: Command): string {
  if (value !== '' && SECRET_NAME.test(option)) return SECRET;
  const shown = plain(value, command);
  if (shown !== null) return shown;
  if (isTelling(option, command)) return value;
  const header = /^([A-Za-z][\w-]*): /.exec(value)?.[1];
  return header === undefined ? SECRET : `${header}: ${SECRET}`;
}

function shownWord(word: string, after: string | null, command: Command): string {
  const [, name, value = ''] = ASSIGNED.exec(word) ?? [];
  if (name !== undefined && (after === null || SECRET_NAME.test(name) || !isTelling(after, command)))
    return `${name}=${shownValue(value, name, command)}`;
  if (word === '-' || word === '--' || SHORT_OPTION.test(word)) return word;
  if (OPTION.test(word) && word.length <= LONGEST_NAME && (word.startsWith('--') || (command.tests && !/\d/.test(word))))
    return word;
  if (word.startsWith('-')) return `${word.slice(0, 2)}${SECRET}`;
  if (after !== null) return shownValue(word, after, command);
  return plain(word, command) ?? (command.tests && TELLING_WORD.test(word) ? word : SECRET);
}

function shownWords(words: readonly string[], cwd: string, env: NodeJS.ProcessEnv): string[] {
  const command = commandOf(words, cwd, env);
  const program = words.findIndex(word => !ASSIGNED.test(word));
  return words.map((word, index) => {
    const before = words[index - 1] ?? '';
    const isScript = /^-\w*c$/.test(before) && words.slice(0, index).some(w => SHELLS.has(path.basename(w)));
    if (isScript) return cleaned(shownScript(word, cwd, env), env);
    const after = index - 1 > program && OPTION.test(before) && !FLAGS.has(before.replace(/^-+/, '')) ? before : null;
    return cleaned(index === program ? word : shownWord(word, after, command), env);
  });
}

function unquoted(word: string): string {
  return word.replace(/"((?:\\[^]|[^"\\])*)"|'([^']*)'|\\([^])/g, (_, a?: string, b?: string, c?: string) => a ?? b ?? c ?? '');
}

/** A shell line with each of its commands' words shown as `shownWords` shows them, and what stands between them kept. */
function shownScript(script: string, cwd: string, env: NodeJS.ProcessEnv): string {
  const pieces = script.match(/(?:"(?:\\[^]|[^"\\])*"|'[^']*'|\\[^]|[^\s"';|&()<>\\])+|[\s;|&()<>]+|["'\\]/g) ?? [];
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
 * exist, addresses without their login and query, words that say what a command does, and the tests a known runner is
 * told to run. Every other word becomes `[secret]`. A single word is text, whose secrets are told by name or look alone.
 */
export function withoutSecrets(argv: readonly string[], env: NodeJS.ProcessEnv, cwd = process.cwd()): string[] {
  return argv.length === 1 ? argv.map(text => cleaned(text, env)) : shownWords(argv, cwd, env);
}
