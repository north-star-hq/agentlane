import fs from 'node:fs';
import path from 'node:path';
import { TOOL } from '../name.ts';

/** What a command runs, as far as its words, the project's package scripts and its shell scripts show. */
export interface CommandTests {
  /** Playwright Test, which reports where its tests point. */
  playwright: boolean;
  /** Test runners that can't be asked, by name. */
  unreadable: string[];
  /** A script or task whose name or kind says it may run tests, and whose steps don't show which. */
  opaque: string | null;
  /** The command opens a shell or an agent, whose own commands are runs of their own. */
  session: boolean;
}

type Args = readonly string[];

const has =
  (...words: string[]) =>
  (args: Args) =>
    args.some(arg => words.includes(arg));
const always = () => true;
const hasTestTask = (args: Args) =>
  args.some(arg => !arg.startsWith('-') && /test|e2e/i.test(arg) && !arg.startsWith('assemble'));

/** Programs that run tests, each with the arguments that make it do so. */
const RUNNERS: Record<string, { name: string; when: (args: Args) => boolean }> = {
  cypress: { name: 'Cypress', when: has('run', 'open') },
  vitest: { name: 'Vitest', when: always },
  jest: { name: 'Jest', when: always },
  mocha: { name: 'Mocha', when: always },
  ava: { name: 'AVA', when: always },
  wdio: { name: 'WebdriverIO', when: always },
  testcafe: { name: 'TestCafe', when: always },
  nightwatch: { name: 'Nightwatch', when: always },
  codeceptjs: { name: 'CodeceptJS', when: has('run', 'run-workers') },
  cucumber: { name: 'Cucumber', when: always },
  'cucumber-js': { name: 'Cucumber', when: always },
  karma: { name: 'Karma', when: has('start', 'run') },
  'test-storybook': { name: 'the Storybook test runner', when: always },
  detox: { name: 'Detox', when: has('test') },
  maestro: { name: 'Maestro', when: has('test') },
  xcodebuild: { name: 'xcodebuild', when: has('test', 'test-without-building') },
  gradlew: { name: 'Gradle', when: hasTestTask },
  gradle: { name: 'Gradle', when: hasTestTask },
  mvn: { name: 'Maven', when: has('test', 'verify') },
  mvnw: { name: 'Maven', when: has('test', 'verify') },
  flutter: { name: 'Flutter', when: has('test', 'drive') },
  swift: { name: 'Swift', when: has('test') },
  go: { name: 'Go', when: has('test') },
  cargo: { name: 'Cargo', when: has('test', 'nextest') },
  dotnet: { name: '.NET', when: has('test') },
  mix: { name: 'ExUnit', when: has('test') },
  pytest: { name: 'pytest', when: always },
  'py.test': { name: 'pytest', when: always },
  tox: { name: 'tox', when: always },
  rspec: { name: 'RSpec', when: always },
  rails: { name: 'Rails', when: hasTestTask },
  phpunit: { name: 'PHPUnit', when: always },
  pest: { name: 'Pest', when: always },
  bats: { name: 'Bats', when: always },
  k6: { name: 'k6', when: has('run') },
  newman: { name: 'Newman', when: has('run') },
  hurl: { name: 'Hurl', when: has('--test') },
  robot: { name: 'Robot Framework', when: always },
  behave: { name: 'behave', when: always },
  jasmine: { name: 'Jasmine', when: always },
  wtr: { name: 'Web Test Runner', when: always },
  'web-test-runner': { name: 'Web Test Runner', when: always },
  ng: { name: 'the Angular CLI', when: has('test', 'e2e') },
  bazel: { name: 'Bazel', when: has('test', 'coverage') },
};

export const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
const SESSIONS = new Set([
  ...['tmux', 'screen', 'zellij', 'claude', 'codex', 'gemini', 'grok', 'copilot', 'cursor-agent', 'agy', 'opencode', 'aider'],
]);
const INTERPRETERS = new Set(['node', 'tsx', 'ts-node', 'bun', 'deno', 'python', 'python3', 'ruby', 'perl', 'php']);
export const PACKAGE_MANAGERS: ReadonlySet<string> = new Set(['npm', 'pnpm', 'yarn', 'bun']);
export const TASK_RUNNERS: ReadonlySet<string> = new Set([
  'turbo',
  'nx',
  'lerna',
  'moon',
  'make',
  'gmake',
  'just',
  'task',
  'rake',
  'gulp',
  'mise',
  'poe',
  'invoke',
  'composer',
]);
/** Programs whose arguments are commands, or names of the package's scripts. */
const COMBINERS = new Set([
  'concurrently',
  'conc',
  'npm-run-all',
  'run-s',
  'run-p',
  'start-server-and-test',
  'start-test',
  'server-test',
]);
/** Programs that run the command after their own options; those options that take a value of their own. */
const WRAPPERS: Record<string, readonly string[]> = {
  env: ['-u', '-C', '-S'],
  'cross-env': [],
  'cross-env-shell': [],
  dotenv: ['-e', '-v', '-p', '-c'],
  dotenvx: ['-f', '--env-file'],
  npx: ['-p', '--package'],
  pnpx: ['--package'],
  bunx: ['-p', '--package'],
  corepack: [],
  command: [],
  exec: [],
  time: [],
  nice: ['-n'],
  nohup: [],
  sudo: ['-u'],
  caffeinate: ['-t', '-w'],
  timeout: ['-s', '-k'],
  gtimeout: ['-s', '-k'],
  stdbuf: ['-i', '-o', '-e'],
  'xvfb-run': ['-n', '-s', '-e'],
  nyc: ['-r', '--reporter'],
  c8: ['-r', '--reporter'],
};
const FOLDER_OPTIONS = ['--prefix', '-C', '--dir', '--cwd'];
const WORKSPACE_OPTIONS = ['-w', '--workspace', '--filter', '-F'];
/** The options of package managers that name a folder or a workspace. */
export const MANAGER_OPTIONS: ReadonlySet<string> = new Set([...FOLDER_OPTIONS, ...WORKSPACE_OPTIONS]);
/** Where a workspace's package usually is, from the folder of the project. */
const WORKSPACE_FOLDERS = ['.', 'node_modules', 'apps', 'packages'];
const RUNS_NO_TEST = new Set(['--help', '-h', '--version', '--list', '--listTests']);

const PLAYWRIGHT_CLI = /[\\/](@playwright[\\/]test|playwright)[\\/]cli\.js$/;
const ASSIGNMENT = /^\w+=/;
const TEST_NAME = /(^|[^a-z])(e2e|tests?|specs?|smoke|integration|acceptance|verify)([^a-z]|$)/i;
/** Names of runners in the name of a script, a container or a task whose steps aren't here to read. */
const RUNNER_NAME = /(^|[^a-z])(cy|cypress|playwright|pw|vitest|jest|pytest|rspec|wdio|detox|maestro)([^a-z]|$)/i;
const PLAIN_NAME = /^[\w@][\w@.-]*(\/[\w.-]+)?(:[\w.-]+)*$/;
const MAX_DEPTH = 8;
const MAX_SCRIPT_BYTES = 64 * 1024;

/** A shell line's commands, each as its words: split at the operators outside quotes, the quotes taken off. */
export function shellCommands(text: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word: string | null = null;
  let quote: string | null = null;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text.charAt(i);
    if (quote !== null) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"') word = (word ?? '') + text.charAt(++i);
      else word = (word ?? '') + c;
    } else if (c === '"' || c === "'") {
      quote = c;
      word ??= '';
    } else if (c === '\\') {
      if (text.charAt(++i) !== '\n') word = (word ?? '') + text.charAt(i);
    } else if (c === '#' && word === null) {
      while (i + 1 < text.length && text.charAt(i + 1) !== '\n') i++;
    } else if (/[;&|()\n`]/.test(c)) endCommand();
    else if (/\s/.test(c)) endWord();
    else word = (word ?? '') + c;
  }
  endCommand();
  return commands;
}

/** A program by name, from a path to it or a package npx runs, such as `cypress@15`. */
function programName(word: string): string {
  if (/^@playwright\/test(@|$)/.test(word)) return 'playwright';
  return path
    .basename(word)
    .replace(/(?<=.)@[\w.^~-]+$/, '')
    .replace(/\.(cmd|exe|[cm]?js)$/, '');
}

function namesTests(name: string): boolean {
  return TEST_NAME.test(name) || RUNNER_NAME.test(name);
}

/** The test runner a word names, as `readCommand` calls it; null for any other word. */
export function runnerNamed(word: string): string | null {
  const program = programName(word);
  if (program === 'playwright' || PLAYWRIGHT_CLI.test(word)) return 'Playwright';
  return Object.hasOwn(RUNNERS, program) ? (RUNNERS[program]?.name ?? null) : null;
}

/** Whether a word is a program whose arguments are read here. */
export function isKnownProgram(word: string): boolean {
  const program = programName(word);
  const sets = [SHELLS, INTERPRETERS, PACKAGE_MANAGERS, TASK_RUNNERS, COMBINERS];
  return program === 'playwright' || program in RUNNERS || program in WRAPPERS || sets.some(set => set.has(program));
}

export function packageScripts(cwd: string): Record<string, unknown> {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    try {
      const { scripts } = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
        scripts?: Record<string, unknown>;
      };
      return scripts ?? {};
    } catch {
      if (dir === path.dirname(dir)) return {};
    }
  }
}

function scriptText(file: string): string | null {
  let fd: number;
  try {
    if (!fs.statSync(file).isFile()) return null;
    fd = fs.openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    const bytes = Buffer.alloc(MAX_SCRIPT_BYTES);
    return bytes.toString('utf8', 0, fs.readSync(fd, bytes));
  } finally {
    fs.closeSync(fd);
  }
}

class Reading {
  readonly found: CommandTests = { playwright: false, unreadable: [], opaque: null, session: false };
  private cwd: string;
  private readonly open = new Set<string>();

  constructor(cwd: string) {
    this.cwd = cwd;
  }

  private runner(name: string): void {
    if (!this.found.unreadable.includes(name)) this.found.unreadable.push(name);
  }

  private text(text: string, depth: number): void {
    const { cwd } = this;
    for (const command of shellCommands(text)) {
      if (command[0] === 'cd') this.cwd = path.resolve(this.cwd, command[1] ?? '.');
      else this.command(command, depth + 1);
    }
    this.cwd = cwd;
  }

  /** A package's script by name, with what runs before and after it; false when the package has none. */
  private script(name: string, cwd: string, depth: number): boolean {
    const scripts = packageScripts(cwd);
    if (typeof scripts[name] !== 'string') return false;
    const key = `script ${name}`;
    if (this.open.has(key)) return true;
    this.open.add(key);
    for (const each of [`pre${name}`, name, `post${name}`]) {
      const text = scripts[each];
      if (typeof text === 'string') this.text(text, depth);
    }
    this.open.delete(key);
    return true;
  }

  private packageManager(program: string, args: Args, depth: number): void {
    let at = 0;
    let cwd = this.cwd;
    const inWorkspace = (workspace: string) => {
      const name = workspace.replace(/^[.^]*\/?|\.{3}$/g, '');
      const places = WORKSPACE_FOLDERS.flatMap(folder => [name, path.basename(name)].map(n => path.resolve(this.cwd, folder, n)));
      cwd = places.find(place => fs.existsSync(path.join(place, 'package.json'))) ?? cwd;
    };
    const options = () => {
      for (; args[at]?.startsWith('-'); at++) {
        const [option = '', joined] = (args[at] ?? '').split('=', 2);
        const ofFolder = FOLDER_OPTIONS.includes(option);
        if (!ofFolder && !WORKSPACE_OPTIONS.includes(option)) continue;
        const value = joined ?? args[++at] ?? '.';
        if (ofFolder) cwd = path.resolve(this.cwd, value);
        else inWorkspace(value);
      }
    };
    options();
    if (args[at] === 'workspace') {
      inWorkspace(args[at + 1] ?? '');
      at += 2;
    } else if (args[at] === 'workspaces') at = Math.max(at, args.indexOf('run', at));
    let name = args[at] ?? '';
    if (['exec', 'x', 'dlx'].includes(name)) {
      at++;
      options();
      this.command(args.slice(at), depth + 1);
      return;
    }
    if (['run', 'run-script', 'rum', 'urn'].includes(name)) {
      at++;
      options();
      name = args[at] ?? '';
    } else if (program === 'npm') name = ['t', 'tst'].includes(name) ? 'test' : name;
    if (name === '' || args.slice(at).some(arg => RUNS_NO_TEST.has(arg))) return;
    const read = this.script(name, cwd, depth);
    if (!read && program !== 'npm') this.command(args.slice(at), depth + 1);
    if (read ? TEST_NAME.test(name) : namesTests(name) && !isKnownProgram(name)) this.found.opaque ??= `the ${name} script`;
  }

  /** What another tool runs, such as `uv run pytest`, `percy exec -- cypress run` or `docker compose run e2e`. */
  private through(program: string, args: Args, depth: number): void {
    const at = args.findIndex(arg => arg === 'run' || arg === 'exec');
    if (at < 0 || program === 'gh') return;
    const rest = args.slice(at + 1);
    const after = rest.indexOf('--');
    if (after >= 0) {
      this.command(rest.slice(after + 1), depth + 1);
      return;
    }
    for (const [index, word] of rest.entries()) {
      if (isKnownProgram(word)) this.command(rest.slice(index), depth + 1);
      if (this.found.playwright || this.found.unreadable.length > 0 || this.found.opaque !== null) return;
    }
    const name = args[at] === 'run' ? rest.find(arg => PLAIN_NAME.test(arg) && namesTests(arg)) : undefined;
    if (name !== undefined) this.found.opaque = `${program} ${name}`;
  }

  private file(word: string, depth: number, shell: boolean): void {
    const file = path.resolve(this.cwd, word);
    const text = scriptText(file);
    if (text === null) return;
    const shebang = /^#!.*?\b(\w+)\s*(?:-\S+\s*)*$/m.exec(text.split('\n', 1)[0] ?? '')?.[1] ?? '';
    if (shell || SHELLS.has(shebang) || /\.(sh|bash|zsh)$/.test(file)) {
      if (this.open.has(file)) return;
      this.open.add(file);
      this.text(text, depth);
      this.open.delete(file);
      this.found.opaque ??= `${word} (a shell script)`;
      return;
    }
    const inside = path.relative(this.cwd, file);
    if (TEST_NAME.test(inside.startsWith('..') ? path.basename(file) : inside)) this.found.opaque ??= word;
  }

  command(words: Args, depth: number): void {
    if (depth > MAX_DEPTH) return;
    const from = words.findIndex(word => !ASSIGNMENT.test(word));
    const first = from < 0 ? undefined : words[from];
    if (first === undefined) return;
    const args = words.slice(from + 1);
    const program = programName(first);
    const options = WRAPPERS[program];
    if (options !== undefined) {
      let at = 0;
      while (at < args.length && (args[at]?.startsWith('-') || ASSIGNMENT.test(args[at] ?? '')))
        at += options.includes(args[at] ?? '') ? 2 : 1;
      if (program.endsWith('timeout') || (program === 'dotenvx' && args[at] === 'run')) at++;
      while (args[at] === '--' || ASSIGNMENT.test(args[at] ?? '')) at++;
      this.command(args.slice(at), depth + 1);
      return;
    }
    if (program === TOOL && args[0] === 'exec') {
      const at = args.indexOf('--');
      this.command(args.slice(at < 0 ? 1 : at + 1), depth + 1);
      return;
    }
    if (SHELLS.has(program)) {
      const inline = args.findIndex(arg => /^-\w*c$/.test(arg));
      const script = args.find(arg => !arg.startsWith('-'));
      if (inline >= 0) this.text(args[inline + 1] ?? '', depth);
      else if (script !== undefined) this.file(script, depth, true);
      else if (depth === 0) this.found.session = true;
      return;
    }
    if (SESSIONS.has(program)) {
      this.found.session ||= depth === 0;
      return;
    }
    if (args.some(arg => RUNS_NO_TEST.has(arg))) return;
    if (runnerNamed(first) === 'Playwright') {
      this.found.playwright ||= args[0] === 'test';
      return;
    }
    const runner = RUNNERS[program];
    if (runner) {
      if (runner.when(args)) this.runner(runner.name);
      return;
    }
    if (INTERPRETERS.has(program)) {
      if (program === 'node' ? args.includes('--test') : args[0] === 'test' || args[1] === 'test') {
        if (!PACKAGE_MANAGERS.has(program) || args[0] === 'test') {
          this.runner(program === 'node' ? "Node's test runner" : `${program} test`);
          return;
        }
      }
      if (args[0] === '-m') {
        if (args[1] === 'pytest' || args[1] === 'unittest') this.runner(args[1]);
        return;
      }
      if (!PACKAGE_MANAGERS.has(program) || /[./]/.test(args[0] ?? '')) {
        const at = args.findIndex(arg => !arg.startsWith('-'));
        if (at >= 0) this.command(args.slice(at), depth + 1);
        return;
      }
    }
    if (PACKAGE_MANAGERS.has(program)) {
      this.packageManager(program, args, depth);
      return;
    }
    if (COMBINERS.has(program)) {
      for (const arg of args) {
        if (arg.startsWith('-')) continue;
        if (!this.script(arg.replace(/^(npm|pnpm|yarn|bun):/, ''), this.cwd, depth) && /\s/.test(arg)) this.text(arg, depth);
      }
      return;
    }
    if (TASK_RUNNERS.has(program) && args[0] !== 'exec') {
      const task = args.find(arg => PLAIN_NAME.test(arg) && namesTests(arg));
      if (task !== undefined) this.found.opaque ??= `${program} ${task}`;
      return;
    }
    if (/[./]/.test(first) && !first.includes('node_modules')) this.file(first, depth, false);
    else this.through(program, args, depth);
  }
}

export function readCommand(argv: readonly string[], cwd: string): CommandTests {
  const reading = new Reading(cwd);
  reading.command(argv, 0);
  return reading.found;
}
