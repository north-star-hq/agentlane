import fs from 'node:fs';
import path from 'node:path';
import { CLI, envName, TOOL } from '../name.ts';
import type { ServiceSystem } from '../services/system.ts';
import { judgeAddress, type AddressCode, type AddressSite, type ServicePort, type UnsureService } from './right-code.ts';
import { originOf } from './address.ts';
import type { PlaywrightResult } from './runs.ts';
import { readSources, type OpenedPath } from './test-sources.ts';

/** The variable Playwright reads the path of one more reporter from. */
export const REPORTER_ENV = 'PW_TEST_REPORTER';
export const BASE_URL_ENV = 'PLAYWRIGHT_TEST_BASE_URL';
/** The names of the files a run's folder holds: the lane's facts, and each Playwright process's report and its judgement. */
export const FACTS_FILE = 'lane.json';
export const REPORT_SUFFIX = '.report.json';
export const JUDGEMENT_SUFFIX = '.judgement.json';
/** The minor version of Playwright 1 since which a boxed fixture's steps are left out of its report. */
const FIRST_TO_HIDE_BOXED = 53;
export const OPEN_A_PATH = "open a path such as '/' there, which Playwright adds to baseURL";

export type Verdict = 'verified' | 'unverified' | 'wrong-code';

/** What the reporter needs of the lane a Playwright run belongs to, kept in the run's folder while the command runs. */
export interface LaneFacts {
  lane: string;
  /** The process of the `exec` that runs the command. */
  pid: number;
  worktree: string;
  /** The lane's services whose listeners were found to run this worktree's code. */
  services: ServicePort[];
  unsure: UnsureService[];
  /** The ports of all the lane's services. */
  ports: number[];
  /** The variable that holds the lane's web address for a test, or null when the lane has none. */
  urlVariable: string | null;
  /** The command that judges a report; without it, the reporter reports the config and ends Playwright. */
  judge: string[] | null;
}

/** The lane's facts beside the Playwright process that asks. */
export type RunFacts = LaneFacts & Pick<AddressSite, 'runner'>;

/** What one Playwright process says of its run. */
export interface PlaywrightReport {
  /** `config` before any server or test starts, `tests` once every server is up and the first test is next, then `ended`. */
  phase: 'config' | 'tests' | 'ended';
  version: string;
  configFile: string | null;
  projects: { name: string; baseURL: string | null }[];
  /** The folders its projects take tests from. */
  testDirs: string[];
  /** Playwright's base address for a project that sets none. */
  environmentURL: string | null;
  servers: { url: string | null; port: number | null }[];
  files: string[];
  /** Where a test file was seen to set a baseURL of its own; Playwright says so since 1.55. */
  ownBase: string | null;
  /** Whether a step opened a page or sent a request. */
  opens: boolean;
  /** The servers its steps opened, each once: the origin, the line that opened it first, and whose code answered then. */
  opened: { url: string; at: string; code: AddressCode | null }[];
  /** What steps opened that name no server, as Playwright 1.53 to 1.62 leave it out of every address. */
  paths: OpenedPath[];
  /** How the run ended; null until it does. */
  result: PlaywrightResult | null;
}

export interface Judgement {
  verdict: Verdict;
  reason: string;
  fix: string | null;
  /** End Playwright now. */
  stop: boolean;
  /** Whether the tests' files set a baseURL of their own, or may, so that a path can lead to another server than the config's. */
  ownBase: boolean;
  /** Whose code answers at each address the config sets, by its origin. */
  known: Record<string, AddressCode>;
  /** The paths of baseURL's server the sources open, written out in full, for a step that names none. */
  written: OpenedPath[];
  /** Addresses outside the lane to look at again once the command ends. */
  recheck: string[];
}

/** What a run's tests are worth, with the way to a run that proves more. */
export interface Finding {
  verdict: Verdict;
  reason: string;
  fix: string | null;
  /** Playwright was ended before its first test. */
  stopped?: boolean;
  /** Nothing is known of the tests, not even whether they open the app. */
  unseen?: boolean;
  /** Playwright reported that its tests didn't pass, and the command exited 0. */
  failed?: boolean;
  /** What is printed in place of the reason: it names words of the command, which its record leaves out. */
  told?: string;
}

interface Setting {
  /** The config's file and line, as a person reads them. */
  where: string;
  name: 'baseURL' | 'webServer';
  /** What stands before the value there. */
  before: string;
  /** What to repeat of the value; null for one that is long, or an address with more than its server. */
  value: string | null;
}

const NAMES_A_VALUE = /^[\w.]+$/;
const NAMES_A_SERVER = /^(['"`])[a-z][a-z\d+.-]*:\/\/(?:\$\{[^{}'"`@?#]*\}|[^\s'"`/?#@$\\])+\/?\1$/i;

function configLines(report: PlaywrightReport): string[] {
  try {
    return report.configFile === null ? [] : fs.readFileSync(report.configFile, 'utf8').split('\n');
  } catch {
    return [];
  }
}

function configLine(report: PlaywrightReport, worktree: string, url: string, name: Setting['name']): Setting {
  const { configFile } = report;
  const file = configFile === null ? 'the Playwright config' : path.relative(worktree, configFile);
  const lines = configLines(report);
  const at = URL.canParse(url) ? new URL(url) : null;
  const names = at === null ? [url] : [at.host, ...(at.port === '' ? [] : [at.port])];
  const setting = new RegExp(`\\b(${name}\\s*:|(?:const|let|var)\\s+${name}\\b[^=]*=)\\s*(.*?)\\s*(?:[,;]?\\s*(?:\\}.*)?)$`);
  const set = lines.flatMap((text, index) => {
    const [, before = '', value] = (/^\s*(\/\/|\*)/.test(text) ? null : setting.exec(text)) ?? [];
    return value === undefined ? [] : [{ line: index + 1, before, value, exact: names.some(name => text.includes(name)) }];
  });
  const best = set.find(s => s.exact) ?? (set.length === 1 ? set[0] : undefined);
  if (!best) return { where: file, name, before: `${name}:`, value: null };
  const simple = NAMES_A_VALUE.test(best.value) || NAMES_A_SERVER.test(best.value);
  return { where: `${file}:${String(best.line)}`, name, before: best.before, value: simple ? best.value : null };
}

function fixFor(setting: Setting, report: PlaywrightReport, facts: LaneFacts): string {
  const variable = facts.urlVariable ?? envName('WEB_URL');
  const first = facts.urlVariable === null ? `run ${CLI} up to start the web app in this lane, and ` : '';
  const server = `webServer: process.env.${variable} ? undefined : { ... }`;
  if (setting.name === 'webServer') return `${first}change ${setting.where} to ${server}, because the lane already runs the app`;
  const change = `${first}change ${setting.where} to ${setting.before} process.env.${variable} ?? ${setting.value ?? '(its value now)'}`;
  const starts = report.servers.length > 0 || configLines(report).some(line => /^\s*webServer\b/.test(line));
  return starts ? `${change}, and ${server}, because the lane already runs the app` : change;
}

interface Target {
  /** Its origin, or a file's address without a query. */
  url: string;
  /** The first project that uses it, named when the config has several. */
  project: string | null;
  setting: 'baseURL' | 'webServer';
}

function targetsOf(report: PlaywrightReport): { targets: Target[]; without: string[] } {
  const targets: Target[] = [];
  const without: string[] = [];
  for (const project of report.projects) {
    const address = project.baseURL ?? report.environmentURL;
    if (address === null) {
      without.push(project.name);
      continue;
    }
    const url = address.startsWith('file:')
      ? address.replace(/[?#].*$/s, '')
      : (originOf(address) ?? 'an address with no server');
    if (targets.some(t => t.url === url)) continue;
    const served = project.baseURL === null && report.servers.some(s => s.port !== null && url.endsWith(`:${String(s.port)}`));
    targets.push({
      url,
      project: report.projects.length > 1 && project.name !== '' ? project.name : null,
      setting: served ? 'webServer' : 'baseURL',
    });
  }
  return { targets, without };
}

/** An address in words that hold no path. */
function shown(url: string): string {
  return url.startsWith('file:') ? 'a file' : url;
}

export interface JudgedTarget extends Target {
  code: AddressCode;
  /** The config's setting that sends tests there, in words. */
  says: string;
  /** Null when the config sends other tests to the lane, so that these are meant to go elsewhere. */
  fix: string | null;
}

export async function judgeTargets(
  system: ServiceSystem,
  facts: RunFacts,
  report: PlaywrightReport,
): Promise<{ targets: JudgedTarget[]; without: string[] }> {
  const { targets, without } = targetsOf(report);
  const codes: AddressCode[] = [];
  for (const { url } of targets) codes.push(await judgeAddress(system, facts, url));
  const reachesLane = codes.some(code => code.kind === 'here' && code.service !== null);
  const judged = targets.flatMap((target, index): JudgedTarget[] => {
    const code = codes[index];
    if (!code) return [];
    const setting = configLine(report, facts.worktree, target.url, target.setting);
    const says = `${setting.where} sets ${setting.name} to ${shown(target.url)}${target.project === null ? '' : ` for project ${target.project}`}`;
    const change = fixFor(setting, report, facts);
    const mayBeMeant = code.kind === 'cant-tell' && code.of === 'server';
    const fix = facts.ports.some(port => target.url.endsWith(`:${String(port)}`))
      ? `get this lane's own server back on that port; ${CLI} doctor says how`
      : mayBeMeant
        ? `point them at this lane if that is what they are for: ${change}`
        : change;
    return [{ ...target, code, says, fix: reachesLane && code.kind !== 'elsewhere' ? null : fix }];
  });
  return { targets: judged, without };
}

/** Why an address isn't this worktree's, to follow what names it. */
export function whyNotHere(code: Exclude<AddressCode, { kind: 'here' }>, worktree: string): string {
  if (code.kind === 'silent') return 'where nothing answered';
  if (code.kind === 'cant-tell') return `and ${code.why}`;
  return `and pid ${String(code.pid)} answers there with the code of ${code.folder}, not of this worktree ${worktree}`;
}

/** A server the config starts without saying where it answers can take a port over from another process. */
function mayReplaceServers(report: PlaywrightReport): boolean {
  return report.servers.some(s => s.url === null && s.port === null);
}

/** What the tests' files say of the servers they open. */
interface SourcesJudged extends Pick<Judgement, 'ownBase' | 'written'> {
  /** Whether their tests may leave the config's address alone: they set another, or open no path but name a server of this worktree. */
  mayLeaveBase: boolean;
  doubt: Pick<Judgement, 'reason' | 'fix'> | null;
}

async function judgeSources(
  system: ServiceSystem,
  facts: RunFacts,
  report: PlaywrightReport,
  places: readonly string[],
): Promise<SourcesJudged> {
  const env = { ...process.env, ...(report.environmentURL === null ? {} : { [BASE_URL_ENV]: report.environmentURL }) };
  const { mentions, opens, boxed, unfollowed, cutAt } = readSources(places, report.configFile, env);
  const placeOf = (file: string, line: number) => `${path.relative(facts.worktree, file)}:${String(line)}`;
  const doubts: Pick<Judgement, 'reason' | 'fix'>[] = [];
  if (cutAt !== null) {
    const reason = `the tests' files are more than ${TOOL} reads, up to ${path.relative(facts.worktree, cutAt)}`;
    doubts.push({ reason, fix: null });
  }
  const codes = new Map<string, AddressCode>();
  for (const { file, line, url, base, away } of mentions) {
    if (away && !base) continue;
    const names = `${placeOf(file, line)} ${base ? 'sets baseURL to' : 'names'}`;
    if (url === null) {
      doubts.push({ reason: `${names} an address ${TOOL} can't read`, fix: base ? null : OPEN_A_PATH });
      continue;
    }
    const code = codes.get(url) ?? (await judgeAddress(system, facts, url));
    codes.set(url, code);
    if (code.kind === 'here' || !(base || code.kind === 'elsewhere' || (code.kind === 'cant-tell' && code.of !== 'machine')))
      continue;
    const fix = code.kind === 'elsewhere' && !base ? OPEN_A_PATH : null;
    doubts.push({ reason: `${names} ${url}, ${whyNotHere(code, facts.worktree)}`, fix });
  }
  const [hidden] = boxed;
  if (hidden && Number(/^1\.(\d+)/.exec(report.version)?.[1]) >= FIRST_TO_HIDE_BOXED) {
    const reason = `${placeOf(hidden.file, hidden.line)} boxes a fixture, so Playwright doesn't say what it opens`;
    doubts.push({ reason, fix: 'take box off that fixture' });
  }
  const [lost] = unfollowed;
  if (lost) {
    const reason = `${placeOf(lost.file, lost.line)} imports ${lost.name}, which ${TOOL} can't find to read`;
    doubts.push({ reason, fix: null });
  }
  const ownBase = cutAt !== null || mentions.some(m => m.base);
  const mayLeaveBase = ownBase || (opens.length === 0 && [...codes.values()].some(code => code.kind === 'here'));
  return { ownBase, mayLeaveBase, written: opens, doubt: doubts[0] ?? null };
}

/**
 * Whether a Playwright run's tests reach this worktree's code, from what its process reported. The config's address stops
 * the run where it is another worktree's, unless the tests' files may send them somewhere else.
 */
export async function judgeReport(system: ServiceSystem, facts: RunFacts, report: PlaywrightReport): Promise<Judgement> {
  const { targets, without } = await judgeTargets(system, facts, report);
  const starting = report.phase === 'config';
  const wrong = targets.find(t => t.code.kind === 'elsewhere');
  const known = Object.fromEntries(targets.map(t => [t.url, t.code]));
  const base: Judgement = {
    ...{ verdict: 'unverified', reason: 'Playwright ended before its first test', fix: null, stop: false },
    ...{ ownBase: false, known, written: [], recheck: [] },
  };
  const every = without.length === 0 && targets.every(t => t.code.kind === 'elsewhere');
  if (starting && (!every || mayReplaceServers(report))) return base;
  const { ownBase, mayLeaveBase, written, doubt } = await judgeSources(
    system,
    facts,
    report,
    starting ? report.testDirs : report.files,
  );
  if (wrong?.code.kind === 'elsewhere' && !mayLeaveBase) {
    const reason = `${wrong.says}, ${whyNotHere(wrong.code, facts.worktree)}`;
    return { ...base, verdict: 'wrong-code', reason, fix: wrong.fix, stop: true };
  }
  if (starting) return base;
  if (report.files.length === 0) {
    const off = targets.find(t => t.code.kind !== 'here' || t.code.service === null);
    return { ...base, reason: 'Playwright ran no test', fix: off?.fix ?? null };
  }
  const recheck = targets
    .filter(t => t.code.kind === 'here' && t.code.service === null && !report.servers.some(s => servesAt(s, t.url)))
    .map(t => t.url);
  const judged = { ...base, ownBase, written, recheck };
  for (const { says, code, fix } of targets) {
    if (code.kind !== 'here') return { ...judged, reason: `${says}, ${whyNotHere(code, facts.worktree)}`, fix };
  }
  if (without.length > 0) {
    const config =
      report.configFile === null
        ? 'there is no Playwright config'
        : `${path.relative(facts.worktree, report.configFile)} sets no baseURL`;
    const fix =
      facts.urlVariable === null
        ? null
        : `set use: { baseURL: process.env.${facts.urlVariable} } in it, and open paths such as '/'`;
    return { ...judged, reason: `${config}, so ${TOOL} can't see which server the tests open`, fix };
  }
  if (doubt !== null) return { ...judged, ...doubt };
  const [first] = targets;
  const by =
    first?.code.kind === 'here' && first.code.service !== null
      ? `this lane's ${first.code.service}`
      : 'a server of this worktree';
  return { ...judged, verdict: 'verified', reason: `the tests opened ${targets.map(t => shown(t.url)).join(' and ')}, ${by}` };
}

/** What a finished Playwright run is worth: how its process was judged, and what its steps then opened. */
export function settle(report: PlaywrightReport, judgement: Judgement, worktree: string): Finding {
  const { verdict, reason, fix, ownBase, known } = judgement;
  if (verdict === 'wrong-code') return { verdict, reason, fix, stopped: true };
  const placed = (at: string) => path.relative(worktree, at);
  const says = report.opened.flatMap(({ url, at, code }) => {
    if (code?.kind === 'here') return [];
    const why = code === null ? `and ${TOOL} couldn't tell whose code answered` : whyNotHere(code, worktree);
    return [{ url, wrong: code?.kind === 'elsewhere', reason: `${placed(at)} opened ${url}, ${why}` }];
  });
  const wrong = says.find(s => s.wrong);
  if (wrong) return { verdict: 'wrong-code', reason: wrong.reason, fix: wrong.url in known ? fix : OPEN_A_PATH };
  if (verdict === 'unverified') return { verdict, reason, fix };
  const [doubt] = says;
  if (doubt) return { verdict: 'unverified', reason: doubt.reason, fix: null };
  if (report.ownBase !== null && !ownBase)
    return {
      verdict: 'unverified',
      reason: `${placed(report.ownBase)} sets baseURL to an address ${TOOL} can't read`,
      fix: null,
    };
  const isWritten = ({ at, column, path }: OpenedPath) =>
    judgement.written.some(w => w.at === at && w.column === column && w.path === path);
  const hidden = report.paths.find(opened => !isWritten(opened));
  if (hidden) {
    const why = `Playwright ${report.version} doesn't say which server ${placed(hidden.at)} opened`;
    return { verdict: 'unverified', reason: why, fix: 'update it to 1.63 or later, which does' };
  }
  if (report.result === null) return { verdict: 'unverified', reason: 'Playwright ended before its tests did', fix: null };
  const { passed, failed, flaky } = report.result;
  if (passed + failed + flaky === 0) return { verdict: 'unverified', reason: 'Playwright ran no test', fix: null };
  if (!report.opens)
    return { verdict: 'unverified', reason: 'Playwright reported no page or request that a test opened', fix: null };
  return { verdict, reason, fix };
}

const STATUSES = ['interrupted', 'timedout', 'failed', 'passed'] as const;

/** The results of a command's Playwright runs as one, with the worst status; null unless each ran to its end. */
export function addResults(reports: readonly PlaywrightReport[]): PlaywrightResult | null {
  const results = reports.flatMap(r => r.result ?? []);
  if (results.length === 0 || results.length < reports.length) return null;
  const sum = (count: Exclude<keyof PlaywrightResult, 'status'>) => results.reduce((total, r) => total + r[count], 0);
  return {
    status: STATUSES.find(status => results.some(r => r.status === status)) ?? 'failed',
    passed: sum('passed'),
    failed: sum('failed'),
    flaky: sum('flaky'),
    skipped: sum('skipped'),
    notRun: sum('notRun'),
  };
}

/** The ports that a run's tests opened. */
export function portsOpened(report: PlaywrightReport): number[] {
  const urls = [...report.projects.map(p => p.baseURL ?? report.environmentURL ?? ''), ...report.opened.map(o => o.url)];
  return urls.flatMap(url => (URL.canParse(url) ? [Number(new URL(url).port)] : []));
}

function servesAt(server: PlaywrightReport['servers'][number], url: string): boolean {
  const at = (address: string) => {
    try {
      return new URL(address).port;
    } catch {
      return null;
    }
  };
  const port = server.port === null ? (server.url === null ? null : at(server.url)) : String(server.port);
  return port !== null && port === at(url);
}
