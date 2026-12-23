import type { Judgement, LaneFacts, PlaywrightReport } from './playwright.ts' with { 'resolution-mode': 'import' };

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
  use?: { baseURL?: unknown };
}

interface Config {
  version?: string;
  configFile?: string;
  rootDir?: string;
  projects?: Project[];
  webServer?: unknown;
}

interface Suite {
  suites: { project?: () => Project | undefined }[];
  allTests: () => { location: { file: string } }[];
}

interface Step {
  location?: { file: string; line: number };
}

const RUN_FOLDER_ENV = 'AGENTLANE_RUN';
const STOPPED_EXIT = 3;
const JUDGE_TIMEOUT_MS = 30_000;

function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

class LaneReporter {
  private readonly dir: string | undefined = process.env[RUN_FOLDER_ENV];
  private facts: LaneFacts | null = null;
  private config: Config = {};
  private report: PlaywrightReport | null = null;
  private readonly watched = new Set<string>();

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
    if (second) this.config = first as Config;
    const projects = suite.suites.map(s => s.project?.()).filter(p => p !== undefined);
    const files = [...new Set(suite.allTests().map(test => test.location.file))];
    this.say('tests', projects.length > 0 ? projects : (this.config.projects ?? []), files);
  }

  onStepBegin(_test: unknown, _result: unknown, step: Step): void {
    if (this.watched.size === 0 || !step.location) return;
    const at = `${step.location.file}:${String(step.location.line)}`;
    if (this.watched.has(at) && this.report && !this.report.ran.includes(at)) this.report.ran.push(at);
  }

  onEnd(): void {
    if (this.report?.phase !== 'tests') return;
    this.report.phase = 'ended';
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

  private say(phase: 'config' | 'tests', projects: readonly Project[], files: string[]): void {
    const facts = this.facts;
    if (!facts) return;
    const { config } = this;
    const servers = config.webServer === null || config.webServer === undefined ? [] : [config.webServer].flat();
    const environmentURL = text(process.env.PLAYWRIGHT_TEST_BASE_URL);
    this.report = {
      phase,
      version: config.version ?? 'unknown',
      configFile: text(config.configFile),
      configDir: text(config.configFile) === null ? text(config.rootDir) : path.dirname(config.configFile ?? ''),
      projects: projects.map(p => ({ name: p.name ?? '', baseURL: text(p.use?.baseURL) })),
      environmentURL,
      servers: servers.map(s => {
        const { url, port } = s as { url?: unknown; port?: unknown };
        return { url: text(url), port: typeof port === 'number' ? port : null };
      }),
      files,
      ran: [],
    };
    const file = this.write(this.report);
    if (facts.judge === null) process.exit(0);
    const lanePorts = facts.services.map(s => String(s.port));
    const onLane = this.report.projects.every(p =>
      lanePorts.includes(/:(\d+)(\/|$)/.exec(p.baseURL ?? environmentURL ?? '')?.[1] ?? ''),
    );
    if (file === null || (phase === 'config' && onLane)) return;
    const [command = '', ...args] = facts.judge;
    const judged = childProcess.spawnSync(command, [...args, file], {
      encoding: 'utf8',
      env: { ...process.env, NODE_OPTIONS: '' },
      timeout: JUDGE_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let judgement: Judgement;
    try {
      judgement = JSON.parse(judged.stdout) as Judgement;
    } catch {
      return;
    }
    for (const { at } of judgement.watch) this.watched.add(at);
    if (judgement.stop) process.exit(STOPPED_EXIT);
  }
}

module.exports = LaneReporter;
