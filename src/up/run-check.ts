import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WEB_URL_ENV, webUrl } from '../hooks/env.ts';
import { CLI, envName, TOOL } from '../name.ts';
import { upIt } from '../printed.ts';
import { startMs, type ProcessTable } from '../processes.ts';
import type { ProjectConfig } from '../project/config.ts';
import { formatTime } from '../registry/format.ts';
import { Refusal } from '../registry/refusal.ts';
import type { LaneInfo } from '../registry/types.ts';
import type { EnvDeps } from './deps.ts';
import {
  addResults,
  BASE_URL_ENV,
  FACTS_FILE,
  JUDGEMENT_SUFFIX,
  portsOpened,
  REPORT_SUFFIX,
  REPORTER_ENV,
  settle,
  whyNotHere,
  type Finding,
  type Judgement,
  type LaneFacts,
  type PlaywrightReport,
} from './playwright.ts';
import {
  freshPortFixes,
  judgeAddress,
  NOTHING_SEEN,
  ownServices,
  seeServices,
  type KnownFolders,
  type ServicePort,
  type ServicesSeen,
} from './right-code.ts';
import { newRunId, runsDir, withoutSecrets, writeRun, type PlaywrightResult, type TreeState } from './runs.ts';
import { readCommand, type CommandTests } from './test-command.ts';
import { treeState, UNKNOWN_TREE } from './tree-state.ts';

/** The folder of the run a command under `exec` belongs to, for its Playwright runs and any `exec` it runs. */
export const RUN_ENV = envName('RUN');
/** What `exec` exits with when the command ran, or would have run, against code that isn't this worktree's. */
export const EXIT_WRONG_CODE = 3;

const OPEN_RUN = 'open-';
/** What a command is taken for when reading what it runs fails. */
const UNREAD: CommandTests = { playwright: false, unreadable: [], opaque: 'this command', session: false };
/** How long a command waits for `git status` to finish before it starts beside it. */
const TREE_WAIT_MS = 300;
/** How long `git status` may take before the run's record goes without it, for a test run and for any other command. */
const TREE_LIMIT_MS = { tests: 2000, other: 500 };
/** How long what was read about the lane's ports stands for them, when exec first had a browser to install. */
const SEEN_FRESH_MS = 3000;
const KNOWN_KEPT = 20;
/** What a run's record calls any test of the command's that isn't a runner known by name, whose own words may hold a secret. */
const UNNAMED = 'a script';
const UNJUDGED: Finding = { verdict: 'unverified', reason: "Playwright's report could not be judged", fix: null };
/** Runners that drive the lane's device, whose app `doctor` checks. */
const ON_DEVICE = ['Maestro', 'Detox', 'xcodebuild', 'Gradle', 'Flutter'];

/** A file of this folder, by the extension it has here: TypeScript in the source, JavaScript once built. */
function besideThis(name: string, extension: 'ts' | 'cts'): string {
  const here = fileURLToPath(import.meta.url);
  return path.join(path.dirname(here), `${name}.${here.endsWith('.ts') ? extension : extension.replace('ts', 'js')}`);
}

function reporterFile(): string {
  return besideThis('playwright-reporter', 'cts');
}

/** The variable a test can read the lane's web address from: Playwright's own where `exec` sets it, else the lane's. */
export function webUrlVariable(config: ProjectConfig | null, lane: LaneInfo, env: NodeJS.ProcessEnv): string | null {
  if (webUrl(config, lane) === null) return null;
  return env[BASE_URL_ENV] === undefined ? WEB_URL_ENV : BASE_URL_ENV;
}

/** The ports of the lane's services that `doctor` checks. */
export function servicePorts(config: ProjectConfig | null, lane: LaneInfo): ServicePort[] {
  return (config?.services ?? []).flatMap(({ name }) => {
    const port = lane.ports.find(p => p.service === name)?.port;
    const leader = lane.processes.find(p => p.service === name)?.pid;
    return port === undefined ? [] : [{ name, port, ...(leader === undefined ? {} : { leader }) }];
  });
}

/** What `work` gives, or `otherwise` when it fails: no trouble with a run's files may stop a command or change its exit code. */
function spared<T>(work: () => T, otherwise: T): T {
  try {
    return work();
  } catch {
    return otherwise;
  }
}

function readJson(file: string): unknown {
  return spared(() => JSON.parse(fs.readFileSync(file, 'utf8')) as unknown, null);
}

function remove(folder: string): void {
  spared(() => {
    fs.rmSync(folder, { recursive: true, force: true });
  }, undefined);
}

function openRun(deps: EnvDeps, dir: string): LaneFacts | null {
  const facts = readJson(path.join(dir, FACTS_FILE)) as Partial<LaneFacts> | null;
  return typeof facts?.pid === 'number' && deps.system.exists(facts.pid) ? (facts as LaneFacts) : null;
}

/** The folder of the run whose command called this `exec` on the same lane; null when this `exec` is a run of its own. */
export function insideRun(deps: EnvDeps, lane: LaneInfo): string | null {
  const dir = deps.env[RUN_ENV];
  return dir !== undefined && openRun(deps, dir)?.lane === lane.id ? dir : null;
}

/**
 * Opens a run's folder with its facts already in it, so another `exec` never takes it for one whose `exec` has ended; false
 * when it can't be made.
 */
function openWith(open: string, facts: LaneFacts): boolean {
  const temp = `${open}.tmp`;
  const opened = spared(() => {
    fs.mkdirSync(path.dirname(open), { recursive: true, mode: 0o700 });
    fs.mkdirSync(temp, { mode: 0o700 });
    fs.writeFileSync(path.join(temp, FACTS_FILE), JSON.stringify(facts), { mode: 0o600 });
    fs.renameSync(temp, open);
    return true;
  }, false);
  if (!opened) remove(temp);
  return opened;
}

/** What the Playwright that `start` starts says of its config, ending before it loads a test; null when it says nothing. */
export async function askPlaywright(
  laneDir: string,
  facts: LaneFacts,
  env: NodeJS.ProcessEnv,
  start: (env: NodeJS.ProcessEnv) => Promise<unknown>,
): Promise<PlaywrightReport | null> {
  const open = path.join(runsDir(laneDir), `${OPEN_RUN}${newRunId(Date.now())}`);
  openWith(open, facts);
  try {
    await start({ ...env, [RUN_ENV]: open, [REPORTER_ENV]: reporterFile() });
    return readReports(open)[0]?.report ?? null;
  } finally {
    remove(open);
  }
}

/** Removes what the runs of `exec`s that were killed left open. */
function dropEndedRuns(deps: EnvDeps, laneDir: string): void {
  const dir = runsDir(laneDir);
  for (const name of spared(() => fs.readdirSync(dir), [])) {
    const open = path.join(dir, name);
    if (name.startsWith(OPEN_RUN) && !name.endsWith('.tmp') && openRun(deps, open) === null) remove(open);
  }
}

function knownFile(laneDir: string): string {
  return path.join(runsDir(laneDir), 'folders.json');
}

function readKnown(laneDir: string): KnownFolders {
  const none: KnownFolders = new Map();
  type Entries = ConstructorParameters<typeof Map<number, { start: string; folder: string }>>[0];
  return spared(() => new Map(readJson(knownFile(laneDir)) as Entries), none);
}

/** Keeps the folders of the servers' processes for the next call, the latest read of them. */
function writeKnown(laneDir: string, known: KnownFolders): void {
  const text = JSON.stringify([...known].slice(-KNOWN_KEPT));
  const file = knownFile(laneDir);
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text) return;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${String(process.pid)}.tmp`;
  fs.writeFileSync(temp, text, { mode: 0o600 });
  fs.renameSync(temp, file);
}

function readReports(open: string): Reported[] {
  return spared(() => fs.readdirSync(open), [])
    .filter(name => name.endsWith(REPORT_SUFFIX))
    .flatMap(name => {
      const file = path.join(open, name);
      const report = readJson(file) as PlaywrightReport | null;
      const judgement = readJson(file.replace(REPORT_SUFFIX, JUDGEMENT_SUFFIX)) as Judgement | null;
      return report ? [{ report, judgement }] : [];
    });
}

/** The refusal of a lane whose service's port another worktree's process answers on; null when none does. */
export function wrongService(processes: Pick<ProcessTable, 'info'>, seen: ServicesSeen, worktree: string): Refusal | null {
  const [first] = seen.elsewhere;
  if (!first) return null;
  const pids = [...new Set(seen.elsewhere.map(s => s.pid))];
  const services = [...new Set(seen.elsewhere.map(s => `${s.name}'s port ${String(s.port)}`))].join(' and ');
  return new Refusal(
    'wrong-code',
    `${services} is answered by pid ${pids.join(', ')} with the code of ${first.folder}, not of this worktree ${worktree}`,
    pids.map(pid => {
      const info = processes.info(pid);
      return {
        who: `pid ${String(pid)}${info ? ` (${info.command.trim().slice(0, 80)})` : ''}`,
        folder: seen.elsewhere.find(s => s.pid === pid)?.folder ?? first.folder,
        since: info ? formatTime(startMs(info.start)) : 'a time that could not be read',
      };
    }),
    freshPortFixes(pids),
  );
}

interface Reported {
  report: PlaywrightReport;
  judgement: Judgement | null;
}

/**
 * One command under `exec`, from before it starts to its record: whether the lane's services run this worktree's code
 * before and after it, and whether its Playwright tests reach them.
 */
export class RunCheck {
  private readonly deps: EnvDeps;
  private readonly lane: LaneInfo;
  private readonly laneDir: string;
  private readonly services: ServicePort[];
  private readonly argv: readonly string[];
  private readonly on: string | null;
  private readonly id: string;
  private readonly startedAt: number;
  private readonly tests: CommandTests;
  private readonly tree: Promise<TreeState>;
  private readonly seen: Promise<ServicesSeen>;
  private readonly open: string;
  private readonly known: KnownFolders;
  private before: ServicesSeen = NOTHING_SEEN;
  private env: NodeJS.ProcessEnv = {};

  /**
   * Starts reading what `begin` waits for, so that reading runs beside the rest of what `exec` does first. `on` is the name
   * of the phone or browser the command is for, when it was given one.
   */
  constructor(
    deps: EnvDeps,
    lane: LaneInfo,
    laneDir: string,
    config: ProjectConfig | null,
    argv: readonly string[],
    on: string | null,
  ) {
    this.on = on;
    this.deps = deps;
    this.lane = lane;
    this.laneDir = laneDir;
    this.argv = argv;
    this.startedAt = deps.clock.now();
    this.id = newRunId(this.startedAt);
    this.open = path.join(runsDir(laneDir), `${OPEN_RUN}${this.id}`);
    this.services = servicePorts(config, lane);
    this.tests = spared(() => readCommand(argv, deps.cwd), UNREAD);
    this.tree = this.treeNow();
    this.known = readKnown(laneDir);
    this.seen = this.see();
    this.seen.catch(() => undefined);
  }

  /** The command's environment; throws a refusal when another worktree's code answers on a port of the lane's. */
  async begin(env: NodeJS.ProcessEnv, urlVariable: string | null): Promise<NodeJS.ProcessEnv> {
    const { deps } = this;
    this.env = env;
    const late = deps.clock.now() - this.startedAt > SEEN_FRESH_MS;
    this.before = await (late ? this.see() : this.seen);
    const wrong = wrongService(this.deps.processes, this.before, this.lane.worktree);
    if (wrong) {
      const finding: Finding = { verdict: 'wrong-code', reason: wrong.summary, fix: null };
      await this.record(null, EXIT_WRONG_CODE, finding, this.expected(), await this.tree);
      throw wrong;
    }
    await Promise.race([this.tree, new Promise(resolve => setTimeout(resolve, TREE_WAIT_MS).unref())]);
    if (this.tests.session) return env;
    dropEndedRuns(deps, this.laneDir);
    const facts: LaneFacts = {
      lane: this.lane.id,
      pid: process.pid,
      worktree: this.lane.worktree,
      services: ownServices(this.before),
      unsure: this.before.unsure,
      ports: this.services.map(s => s.port),
      urlVariable,
      judge: [process.execPath, besideThis('playwright-judge', 'ts')],
    };
    if (!openWith(this.open, facts)) return env;
    return { ...env, [RUN_ENV]: this.open, [REPORTER_ENV]: env[REPORTER_ENV] ?? reporterFile() };
  }

  /** Says what the result of a command that ended by itself is worth, records it, and gives the code `exec` exits with. */
  async end(code: number, started: boolean, quiet: boolean): Promise<{ exit: number; wrong: boolean }> {
    const [after, seen] = await Promise.all([this.treeNow(), this.see()]);
    const reported = readReports(this.open);
    const tests = this.expected(reported.length > 0);
    const finding: Finding = started
      ? await this.judge(seen, reported, tests, code).catch(() => UNJUDGED)
      : { verdict: 'unverified', reason: 'the command did not start', fix: null };
    remove(this.open);
    const wrong = finding.verdict === 'wrong-code';
    if (!quiet && started) this.tell(finding, tests, code);
    const exit = wrong ? EXIT_WRONG_CODE : code;
    const results = spared(() => addResults(reported.map(r => r.report)), null);
    await this.record(started ? code : null, exit, finding, tests, after, results);
    return { exit, wrong };
  }

  private treeNow(): Promise<TreeState> {
    const limit = this.expected() === null ? TREE_LIMIT_MS.other : TREE_LIMIT_MS.tests;
    return treeState(this.lane.worktree, this.deps.env, limit);
  }

  private see(): Promise<ServicesSeen> {
    return seeServices(this.deps.system, this.lane.worktree, this.services, this.known);
  }

  /** Records a command `exec` ended because its caller went away. */
  async cutShort(exit: number): Promise<void> {
    remove(this.open);
    const reason = 'exec ended the command, because the process that ran exec went away';
    await this.record(null, exit, { verdict: 'unverified', reason, fix: null }, this.expected(), UNKNOWN_TREE);
  }

  /** What runs the command's tests, as its record names them; null for a command that runs none. */
  private expected(reported = false): string | null {
    const { playwright, unreadable, opaque } = this.tests;
    const names = [...(playwright || reported ? ['Playwright'] : []), ...unreadable, ...(opaque === null ? [] : [UNNAMED])];
    return names.length > 0 ? names.join(' and ') : null;
  }

  private async judge(seen: ServicesSeen, reported: readonly Reported[], tests: string | null, code: number): Promise<Finding> {
    const { deps, lane, before } = this;
    const service = wrongService(deps.processes, seen, lane.worktree);
    if (service) {
      const fix = service.recovery.join('; or ');
      const verdict = tests === null ? 'unverified' : 'wrong-code';
      return { verdict, reason: `as the command ended, ${service.summary}`, fix };
    }
    const findings: Finding[] = [];
    for (const { report, judgement } of reported) findings.push(await this.judgeReported(report, judgement));
    const wrong = findings.find(f => f.verdict === 'wrong-code');
    if (wrong) return wrong;
    const failure = reported.map(r => r.report.result).find(result => result !== null && result.status !== 'passed');
    if (failure && code === 0) {
      const said = failure.failed > 0 ? `${String(failure.failed)} failed` : `the run as ${failure.status}`;
      return { verdict: 'unverified', reason: `Playwright reported ${said}, and the command exited 0`, fix: null, failed: true };
    }
    if (tests === null) return { verdict: 'unverified', reason: `not a test run ${TOOL} knows`, fix: null };
    const { playwright, unreadable, opaque } = this.tests;
    if (unreadable.length > 0 || opaque !== null) {
      const onDevice = lane.device !== null && opaque === null && unreadable.every(name => ON_DEVICE.includes(name));
      const alone = playwright || reported.length > 0 ? 'run Playwright in an exec of its own' : null;
      const fix = onDevice ? `run ${CLI} doctor, which checks the app on this lane's device and the servers it uses` : alone;
      const cantSee = (unnamed: string | null) =>
        `${TOOL} can't see which server ${[...unreadable, ...(unnamed === null ? [] : [unnamed])].join(' and ')} used`;
      const reason = cantSee(opaque === null ? null : UNNAMED);
      return { verdict: 'unverified', reason, told: cantSee(opaque), fix, unseen: true };
    }
    if (reported.length === 0) {
      const reason = `Playwright did not tell ${TOOL} where its tests point`;
      return { verdict: 'unverified', reason, fix: null };
    }
    const doubtful = findings.find(f => f.verdict === 'unverified');
    if (doubtful) return doubtful;
    const ports = reported.flatMap(({ report }) => portsOpened(report));
    const unsure = [...before.unsure, ...seen.unsure].find(s => ports.includes(s.port));
    if (unsure) return { verdict: 'unverified', reason: `the tests opened ${unsure.name}, and ${unsure.why}`, fix: null };
    const gone = before.answering.find(s => !seen.answering.some(now => now.port === s.port));
    if (gone) {
      const fix = `run ${upIt()}, then the tests again`;
      return { verdict: 'unverified', reason: `${gone.name} stopped answering on ${String(gone.port)} while the tests ran`, fix };
    }
    return findings[0] ?? { verdict: 'unverified', reason: 'no test ran', fix: null };
  }

  private async judgeReported(report: PlaywrightReport, judgement: Judgement | null): Promise<Finding> {
    if (judgement === null)
      return report.phase === 'config' ? { ...UNJUDGED, reason: 'Playwright ended before its first test' } : UNJUDGED;
    const { worktree } = this.lane;
    const finding = settle(report, judgement, worktree);
    if (finding.verdict !== 'verified') return finding;
    for (const url of judgement.recheck) {
      const code = await judgeAddress(this.deps.system, { worktree, services: ownServices(this.before) }, url);
      if (code.kind === 'here' || code.kind === 'silent') continue;
      const verdict = code.kind === 'elsewhere' && !judgement.ownBase ? 'wrong-code' : 'unverified';
      return { verdict, reason: `the tests opened ${url}, ${whyNotHere(code, worktree)} as they ended`, fix: null };
    }
    return finding;
  }

  private tell({ verdict, reason, told, fix, stopped, unseen, failed }: Finding, tests: string | null, code: number): void {
    const { log } = this.deps;
    if (tests === null) {
      if (fix !== null) log(`${TOOL} exec: ${reason}. To fix it: ${fix}`);
    } else if (verdict === 'unverified') {
      const doubt = failed
        ? "that exit doesn't mean that the tests passed"
        : `${unseen ? 'if its tests open the app, their' : 'this'} result doesn't prove that this worktree's code ran`;
      log(`${TOOL} exec: unverified: ${told ?? reason}, so ${doubt}${fix === null ? '' : `. To verify it, ${fix}`}`);
    } else if (verdict === 'wrong-code') {
      log(
        `${TOOL} exec: ${stopped ? `stopped before any test ran: ${reason}` : `wrong code: ${reason}, so the command's exit ${String(code)} says nothing about this worktree`}`,
      );
      if (fix !== null) log(`to fix: ${fix}`);
    }
  }

  private async record(
    commandExit: number | null,
    exit: number,
    finding: Finding,
    tests: string | null,
    after: TreeState,
    playwright: PlaywrightResult | null = null,
  ): Promise<void> {
    const { deps, lane } = this;
    const before = await this.tree;
    spared(() => {
      writeKnown(this.laneDir, this.known);
    }, undefined);
    try {
      writeRun(this.laneDir, {
        version: 1,
        id: this.id,
        lane: lane.id,
        worktree: lane.worktree,
        cwd: deps.cwd,
        ...(this.on === null ? {} : { on: this.on }),
        command: withoutSecrets(this.argv, this.env, deps.cwd),
        commandExit,
        exit,
        startedAt: this.startedAt,
        endedAt: deps.clock.now(),
        tests,
        ...(playwright === null ? {} : { playwright }),
        verdict: finding.verdict,
        reason: withoutSecrets([finding.reason], this.env).join(''),
        before,
        after,
      });
    } catch (error) {
      deps.log(`${TOOL} exec: could not record this run (${error instanceof Error ? error.message : String(error)})`);
    }
  }
}
