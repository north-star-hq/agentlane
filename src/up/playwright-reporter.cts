import type { Judgement, LaneFacts, PlaywrightReport } from './playwright.ts' with { 'resolution-mode': 'import' };
import type { PlaywrightResult } from './runs.ts' with { 'resolution-mode': 'import' };
import type { AddressCode } from './right-code.ts' with { 'resolution-mode': 'import' };

const childProcess = require('node:child_process') as typeof import('node:child_process');
const fs = require('node:fs') as typeof import('node:fs');
const path = require('node:path') as typeof import('node:path');

/**
 * A reporter `exec` adds to every Playwright run through PW_TEST_REPORTER. Playwright loads it with the project's Node
 * and calls it with the config as that run resolved it, so it imports nothing of the toolkit and leaves the judging to a
 * process of the toolkit's own. It is CommonJS because Playwright 1.52 on Node 24 hangs on a reporter that is an ES
 * module, and it has every method because Playwright 1.36 to 1.42 calls each without checking that it is there.
 */

interface Project {
  name?: string;
  testDir?: string;
  use?: { baseURL?: unknown };
}

interface Config {
  version?: string;
  configFile?: string;
  projects?: Project[];
  webServer?: unknown;
}

interface TestCase {
  location: { file: string };
  expectedStatus?: string;
  results?: { status?: string }[];
  outcome?: () => 'expected' | 'unexpected' | 'flaky' | 'skipped';
}

interface Suite {
  suites: { project?: () => Project | undefined }[];
  allTests: () => TestCase[];
}

interface Location {
  file: string;
  line: number;
  column?: number;
}

interface Test {
  location?: Location;
  parent?: { project?: () => Project | undefined };
}

interface Step {
  category?: string;
  title?: string;
  params?: { url?: unknown };
  location?: Location;
}

const RUN_FOLDER_ENV = 'AGENTLANE_RUN';
const STOPPED_EXIT = 3;
const JUDGE_TIMEOUT_MS = 30_000;
/** How Playwright up to 1.52 titles a step that opens an address. */
const ADDRESS_IN_TITLE =
  /^(?:page|frame|apiRequestContext)\.(?:goto|get|post|put|patch|delete|head|fetch|addScriptTag|addStyleTag)\((.*)\)$/s;
/**
 * How Playwright 1.53 to 1.62 title one: they name its path alone, a request's method as the test wrote it, or not at
 * all, and for a tag not even whether it has an address.
 */
const PATHS_ONLY = /^1\.(?:5[3-9]|6[0-2])\./;
const PATH_IN_TITLE = /^(?:Navigate to|\{method\}|[A-Z]+|[a-z]+|Get|Post|Put|Patch|Delete|Head|) "(.*)"$/s;
const TAG_TITLE = /^Add (?:script|style) tag$/;
const LOOPBACK = /^(?:localhost|127\.0\.0\.1|\[::1\])$/;
/** The step of a test file's own baseURL, which Playwright reports since 1.55. */
const OWN_BASE = 'Fixture "baseURL"';
/** Stands for the server that a path leads to when a test file may have set a baseURL. */
const UNKNOWN_BASE = 'http://base.invalid';
const NO_SERVER = /^(?:about|blob|chrome|chrome-extension|data|edge|javascript):/i;

function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function parsed(address: string, base?: string): URL | null {
  try {
    return new URL(address, base);
  } catch {
    return null;
  }
}

/** Stands for an address that names no server, whose text may hold anything. */
const NO_ADDRESS = 'not an address';

/** What says whose code answers at an address: its server, or a file's path. No user, password, query or other path. */
function placeOf(address: URL): string {
  return address.protocol === 'file:' ? `file://${address.host}${address.pathname}` : `${address.protocol}//${address.host}`;
}

/** An address of the config as the report holds it; null when it sets none. */
function placeIn(value: unknown): string | null {
  const address = text(value);
  const at = address === null ? null : parsed(address);
  return address === null ? null : at === null || (at.host === '' && at.protocol !== 'file:') ? NO_ADDRESS : placeOf(at);
}

/** A path a step opened, with a mark where its query was. */
function withoutQuery(path: string): string {
  return path.replace(/[?#].*$/s, '?…');
}

class LaneReporter {
  private readonly dir: string | undefined = process.env[RUN_FOLDER_ENV];
  private facts: LaneFacts | null = null;
  private config: Config = {};
  private report: PlaywrightReport | null = null;
  private suite: Suite | null = null;
  private judgement: Judgement | null = null;
  private readonly judged = new Set<string>();

  constructor() {
    if (this.dir === undefined) return;
    try {
      const facts = JSON.parse(fs.readFileSync(path.join(this.dir, 'lane.json'), 'utf8')) as LaneFacts;
      const runs = !process.argv.some(arg => arg === '--list' || arg === 'merge-reports');
      if (facts.judge === null || runs) this.facts = facts;
    } catch {
      this.facts = null;
    }
  }

  version(): string {
    return 'v2';
  }

  printsToStdio(): boolean {
    return false;
  }

  onConfigure(config: Config): void {
    this.config = config;
    this.say('config', config.projects ?? [], []);
  }

  onBegin(first: Config | Suite, second?: Suite): void {
    const suite = second ?? (first as Suite);
    this.suite = suite;
    if (second) this.config = first as Config;
    const projects = suite.suites.map(s => s.project?.()).filter(p => p !== undefined);
    const files = [...new Set(suite.allTests().map(test => test.location.file))];
    this.say('tests', projects.length > 0 ? projects : (this.config.projects ?? []), files);
  }

  onStepBegin(test: Test, _result: unknown, step: Step): void {
    if (!this.report) return;
    const title = step.title ?? '';
    const { file, line, column } = step.location ?? test.location ?? { file: this.report.configFile ?? '', line: 1 };
    const at = `${file}:${String(line)}`;
    if (step.category === 'fixture' && title === OWN_BASE) this.report.ownBase ??= at;
    if (step.category !== 'pw:api') return;
    const address = text(step.params?.url) ?? ADDRESS_IN_TITLE.exec(title)?.[1];
    if (address !== undefined) {
      this.opened(address, at, test);
      return;
    }
    if (!PATHS_ONLY.test(this.report.version)) return;
    const path = PATH_IN_TITLE.exec(title)?.[1] ?? null;
    if (path === null ? !TAG_TITLE.test(title) : NO_SERVER.test(path)) return;
    this.report.opens ||= path !== null;
    const opened = { path, at, column: column ?? 0 };
    const isWritten = this.judgement?.written.some(w => w.at === at && w.column === opened.column && w.path === path);
    const key = JSON.stringify(opened);
    if (isWritten !== true && !this.judged.has(key))
      this.report.paths.push({ ...opened, path: path === null ? null : withoutQuery(path) });
    this.judged.add(key);
  }

  onEnd({ status }: Pick<PlaywrightResult, 'status'>): void {
    if (this.report?.phase !== 'tests') return;
    const result = { status, passed: 0, failed: 0, flaky: 0, skipped: 0, notRun: 0 };
    for (const test of this.suite?.allTests() ?? []) {
      const outcome = test.outcome?.();
      if (outcome === 'expected') result.passed++;
      else if (outcome === 'unexpected') result.failed++;
      else if (outcome === 'flaky') result.flaky++;
      else if (test.expectedStatus === 'skipped' && test.results?.some(r => r.status === 'skipped')) result.skipped++;
      else result.notRun++;
    }
    this.report.phase = 'ended';
    this.report.result = result;
    this.write(this.report);
  }

  onTestBegin(): void {
    return;
  }

  onStepEnd(): void {
    return;
  }

  onTestEnd(): void {
    return;
  }

  onStdOut(): void {
    return;
  }

  onStdErr(): void {
    return;
  }

  onError(): void {
    return;
  }

  onExit(): Promise<void> {
    return Promise.resolve();
  }

  private write(report: PlaywrightReport): string | null {
    try {
      const file = path.join(this.dir ?? '', `${String(process.pid)}.report.json`);
      fs.writeFileSync(file, JSON.stringify(report), { mode: 0o600 });
      return file;
    } catch {
      return null;
    }
  }

  private opened(address: string, at: string, test: Test): void {
    const { report, facts } = this;
    if (!report || !facts || NO_SERVER.test(address)) return;
    const base = text(test.parent?.project?.()?.use?.baseURL) ?? report.environmentURL ?? undefined;
    const to = parsed(address, this.judgement?.ownBase === false ? base : UNKNOWN_BASE);
    if (!to) return;
    report.opens = true;
    const isFile = to.protocol === 'file:';
    const url = placeOf(to);
    if (this.judged.has(url) || url === UNKNOWN_BASE) return;
    this.judged.add(url);
    const service = LOOPBACK.test(to.hostname) ? facts.services.find(s => String(s.port) === to.port) : undefined;
    const seen: AddressCode | undefined = service
      ? { kind: 'here', service: service.name, pid: null }
      : this.judgement?.known[url];
    const file = seen ? null : this.write(report);
    const code = file === null ? (seen ?? null) : (this.ask([file, url]) as AddressCode | null);
    report.opened.push({ url: isFile ? 'a file' : url, at, code });
    this.write(report);
  }

  /** What the judge answers to `args`; null when it can't. */
  private ask(args: readonly string[]): unknown {
    const [command = '', ...rest] = this.facts?.judge ?? [];
    const judged = childProcess.spawnSync(command, [...rest, ...args], {
      encoding: 'utf8',
      env: { ...process.env, NODE_OPTIONS: '' },
      timeout: JUDGE_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    try {
      return JSON.parse(judged.stdout) as unknown;
    } catch {
      return null;
    }
  }

  private say(phase: 'config' | 'tests', projects: readonly Project[], files: string[]): void {
    const facts = this.facts;
    if (!facts) return;
    const { config } = this;
    const servers = config.webServer === null || config.webServer === undefined ? [] : [config.webServer].flat();
    const environmentURL = placeIn(process.env.PLAYWRIGHT_TEST_BASE_URL);
    this.report = {
      phase,
      version: config.version ?? 'unknown',
      configFile: text(config.configFile),
      projects: projects.map(p => ({ name: p.name ?? '', baseURL: placeIn(p.use?.baseURL) })),
      testDirs: [...new Set(projects.map(p => p.testDir).filter(dir => dir !== undefined))],
      environmentURL,
      servers: servers.map(s => {
        const { url, port } = s as { url?: unknown; port?: unknown };
        return { url: placeIn(url), port: typeof port === 'number' ? port : null };
      }),
      files,
      ownBase: null,
      opens: false,
      opened: [],
      paths: [],
      result: null,
    };
    const file = this.write(this.report);
    if (facts.judge === null) process.exit(0);
    const lanePorts = facts.services.map(s => String(s.port));
    const onLane = this.report.projects.every(p =>
      lanePorts.includes(/:(\d+)(\/|$)/.exec(p.baseURL ?? environmentURL ?? '')?.[1] ?? ''),
    );
    if (file === null || (phase === 'config' && onLane)) return;
    this.judgement = this.ask([file]) as Judgement | null;
    if (this.judgement?.stop) process.exit(STOPPED_EXIT);
  }
}

module.exports = LaneReporter;
