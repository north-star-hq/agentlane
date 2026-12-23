import fs from 'node:fs';
import path from 'node:path';
import { splitCommands } from '../plugin/shell.ts';
import { workspacePackage, workspaceRoot } from './lane-packages.ts';
import {
  COMBINERS,
  PACKAGE_MANAGERS,
  packageCall,
  programName,
  readStart,
  SHELLS,
  shellScript,
  wrappedAt,
} from './script-words.ts';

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

const SESSIONS = new Set([
  ...['tmux', 'screen', 'zellij', 'claude', 'codex', 'gemini', 'grok', 'copilot', 'cursor-agent', 'agy', 'opencode', 'aider'],
]);
const INTERPRETERS = new Set(['node', 'tsx', 'ts-node', 'bun', 'deno', 'python', 'python3', 'ruby', 'perl', 'php']);
export const TASK_RUNNERS: ReadonlySet<string> = new Set([
  ...['turbo', 'nx', 'lerna', 'moon', 'make', 'gmake', 'just', 'task', 'rake', 'gulp', 'mise', 'poe', 'invoke', 'composer'],
]);
/** Task runners that name a task as `project:task`. */
const PROJECT_FIRST = new Set(['nx', 'moon']);
/** Programs whose arguments are names of the package's scripts, or commands. */
const SCRIPT_RUNNERS = new Set([...COMBINERS, 'npm-run-all', 'run-s', 'run-p']);
/** Programs that run a command in a container, where Playwright can't reach the reporter. */
const CONTAINERS = new Set(['docker', 'podman', 'nerdctl', 'kubectl']);
/** The options and variables whose values are secrets. */
export const SECRET_NAME =
  /token|secret|pass|pwd|credential|auth|cookie|session|private|signature|(^|[^a-z])(key|apikey|pin|otp|pw)([^a-z]|$)|key$/i;
/** Options with such a name that take no value. */
const NO_SECRET = new Set(['pass-with-no-tests', 'passWithNoTests']);
const RUNS_NO_TEST = new Set(['--help', '-h', '--version', '--list', '--listTests']);

const PLAYWRIGHT_CLI = /[\\/](@playwright[\\/]test|playwright)[\\/]cli\.js$/;
const ASSIGNMENT = /^\w+=/;
const TEST_NAME = /(^|[^a-z])(e2e|tests?|specs?|smoke|integration|acceptance|verify)([^a-z]|$)/i;
/** Names of runners in the name of a script, a container or a task whose steps aren't here to read. */
const RUNNER_NAME = /(^|[^a-z])(cy|cypress|playwright|pw|vitest|jest|pytest|rspec|wdio|detox|maestro)([^a-z]|$)/i;
/** Words of a name that say it gets something ready for tests, or checks the code without running it. */
const PREPARES =
  /(^|[^a-z])((pre|re)?build|compile|bundle|codegen|gen(erate)?|seed(s|ing)?|fixtures?|reset|set-?up|teardown|prep(are)?|clean(up)?|migrat(e|ions?)|install|start|stop|serve|dev|wait|lint|eslint|format|prettier|type-?check|types|tsc)([^a-z]|$)|:(up|down)$/i;
const PLAIN_NAME = /^[\w@][\w@.-]*(\/[\w.-]+)?(:[\w.-]+)*$/;
const MAX_DEPTH = 8;

/** A program by name, from a path to it or a package npx runs, such as `cypress@15`. */
function runnerName(word: string): string {
  return /^@playwright\/test(@|$)/.test(word) ? 'playwright' : programName(word).replace(/\.(cmd|exe|[cm]?js)$/, '');
}

/** Whether the name of a script, a file or a task says it runs tests; the folders above the first that says so don't count. */
function namesTests(
  name: string,
  says: (part: string) => boolean = part => TEST_NAME.test(part) || RUNNER_NAME.test(part),
): boolean {
  const parts = name.split('/');
  const from = parts.findIndex(says);
  const words = parts
    .slice(from)
    .join('/')
    .replace(/([a-z])([A-Z])/g, '$1-$2');
  return from >= 0 && !PREPARES.test(words);
}

const saysTest = (part: string) => TEST_NAME.test(part);

/** Whether what follows a word is a secret, as the value of an option that is given one. */
export function hidesNext(word = ''): boolean {
  return /^--?[A-Za-z][^=]*$/.test(word) && SECRET_NAME.test(word) && !NO_SECRET.has(word.replace(/^-+/, ''));
}

/** The first word that names a test run and isn't a secret option's value. */
function testNamedIn(args: Args, taskOf = (arg: string) => arg): string | undefined {
  return args.find((arg, index) => PLAIN_NAME.test(arg) && namesTests(taskOf(arg)) && !hidesNext(args[index - 1]));
}

/** The test runner a word names, as `readCommand` calls it; null for any other word. */
export function runnerNamed(word: string): string | null {
  const program = runnerName(word);
  if (program === 'playwright' || PLAYWRIGHT_CLI.test(word)) return 'Playwright';
  return Object.hasOwn(RUNNERS, program) ? (RUNNERS[program]?.name ?? null) : null;
}

/** Whether a word is a program whose arguments are read here. */
export function isKnownProgram(word: string): boolean {
  const program = runnerName(word);
  const sets = [SHELLS, INTERPRETERS, PACKAGE_MANAGERS, TASK_RUNNERS, SCRIPT_RUNNERS];
  return runnerNamed(word) !== null || wrappedAt(program, []) !== null || sets.some(set => set.has(program));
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

const nothing = (): CommandTests => ({ playwright: false, unreadable: [], opaque: null, session: false });

class Reading {
  found = nothing();
  /** A shell script in which no test shows, which counts only when nothing else in the command is a test. */
  shell: string | null = null;
  private cwd: string;
  private inContainer = false;
  private readonly open = new Set<string>();

  constructor(cwd: string) {
    this.cwd = cwd;
  }

  private runner(name: string): void {
    if (!this.found.unreadable.includes(name)) this.found.unreadable.push(name);
  }

  /** Whether `read` finds a test run, which is added to those found before it. */
  private finds(read: () => void): boolean {
    const before = this.found;
    this.found = nothing();
    read();
    const { playwright, unreadable, opaque, session } = this.found;
    this.found = before;
    before.playwright ||= playwright;
    before.session ||= session;
    before.opaque ??= opaque;
    unreadable.forEach(name => {
      this.runner(name);
    });
    return playwright || unreadable.length > 0 || opaque !== null;
  }

  private text(text: string, depth: number): void {
    const { cwd } = this;
    for (const { words } of splitCommands(text)) {
      const command = words.map(word => word.text);
      if (command[0] === 'cd') this.cwd = path.resolve(this.cwd, command[1] ?? '.');
      else this.command(command, depth + 1);
    }
    this.cwd = cwd;
  }

  /** A package's script by name, with what runs before and after it; false when the package has none. */
  private script(name: string, cwd: string, depth: number): boolean {
    const scripts = packageScripts(cwd);
    if (typeof scripts[name] !== 'string') return false;
    const key = `script ${cwd} ${name}`;
    if (this.open.has(key)) return true;
    this.open.add(key);
    const outer = this.cwd;
    this.cwd = cwd;
    for (const each of [`pre${name}`, name, `post${name}`]) {
      const text = scripts[each];
      if (typeof text === 'string') this.text(text, depth);
    }
    this.cwd = outer;
    this.open.delete(key);
    return true;
  }

  private packageManager(program: string, args: Args, depth: number): void {
    const { folder, workspace, at, verb, atRoot, everywhere } = packageCall(program, args);
    const rest = args.slice(at);
    if (verb === 'exec') {
      this.command(rest, depth + 1);
      return;
    }
    const top = path.parse(this.cwd).root;
    const from = atRoot ? workspaceRoot(this.cwd, top) : path.resolve(this.cwd, folder ?? '.');
    const home = workspace === null ? from : workspacePackage(workspace, from, top);
    const [first = ''] = rest;
    const name = program === 'npm' && ['t', 'tst'].includes(first) ? 'test' : first;
    if (name === '' || rest.some(arg => RUNS_NO_TEST.has(arg))) return;
    const isScript = home !== null && typeof packageScripts(home)[name] === 'string';
    const shows = this.finds(() => {
      if (isScript) this.script(name, home, depth);
      else if (program !== 'npm') this.command(rest, depth + 1);
    });
    const mayTest = isScript ? namesTests(name, saysTest) : namesTests(name) && !isKnownProgram(name);
    if (mayTest && (everywhere || !shows)) this.found.opaque ??= `the ${name} script`;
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
    const reads = (index: number) => () => {
      this.command(rest.slice(index), depth + 1);
    };
    const isRead = rest.some((word, index) => isKnownProgram(word) && this.finds(reads(index)));
    const name = isRead || args[at] !== 'run' ? undefined : testNamedIn(rest);
    if (name !== undefined) this.found.opaque ??= `${program} ${name}`;
  }

  private file(word: string, depth: number, shell: boolean): void {
    const file = path.resolve(this.cwd, word);
    const text = shellScript(file, shell);
    if (text !== null) {
      if (this.open.has(file)) return;
      this.open.add(file);
      const shows = this.finds(() => {
        this.text(text, depth);
      });
      this.open.delete(file);
      if (!shows) this.shell ??= `${word} (a shell script)`;
      return;
    }
    if (readStart(file) === null) return;
    const inside = path.relative(this.cwd, file);
    if (namesTests(inside.startsWith('..') ? path.basename(file) : inside, saysTest)) this.found.opaque ??= word;
  }

  command(words: Args, depth: number): void {
    if (depth > MAX_DEPTH) return;
    const from = words.findIndex(word => !ASSIGNMENT.test(word));
    const first = from < 0 ? undefined : words[from];
    if (first === undefined) return;
    const args = words.slice(from + 1);
    const program = runnerName(first);
    const wrapped = wrappedAt(program, args);
    if (wrapped !== null) {
      this.command(args.slice(wrapped), depth + 1);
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
      if (args[0] !== 'test') return;
      if (this.inContainer) this.runner('Playwright in a container');
      else this.found.playwright = true;
      return;
    }
    const runner = Object.hasOwn(RUNNERS, program) ? RUNNERS[program] : undefined;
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
    if (SCRIPT_RUNNERS.has(program)) {
      for (const arg of args) {
        if (arg.startsWith('-')) continue;
        if (!this.script(arg.replace(/^(npm|pnpm|yarn|bun):/, ''), this.cwd, depth) && /\s/.test(arg)) this.text(arg, depth);
      }
      return;
    }
    if (TASK_RUNNERS.has(program) && args[0] !== 'exec') {
      const task = testNamedIn(args, PROJECT_FIRST.has(program) ? arg => /^[^:]+:([^:]+)/.exec(arg)?.[1] ?? arg : undefined);
      if (task !== undefined) this.found.opaque ??= `${program} ${task}`;
      return;
    }
    if (/[./]/.test(first) && !first.includes('node_modules')) this.file(first, depth, false);
    else {
      const outer = this.inContainer;
      this.inContainer ||= CONTAINERS.has(program);
      this.through(program, args, depth);
      this.inContainer = outer;
    }
  }
}

export function readCommand(argv: readonly string[], cwd: string): CommandTests {
  const reading = new Reading(cwd);
  reading.command(argv, 0);
  const { found, shell } = reading;
  const shows = found.playwright || found.unreadable.length > 0 || found.opaque !== null;
  return shows ? found : { ...found, opaque: shell };
}
