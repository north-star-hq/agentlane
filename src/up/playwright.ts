import fs from 'node:fs';
import path from 'node:path';
import { CLI, envName, TOOL } from '../name.ts';
import type { ServiceSystem } from '../services/system.ts';
import { judgeAddress, repositoryOf, type AddressCode, type ServicePort } from './right-code.ts';
import { readMentions } from './test-sources.ts';

/** The variable Playwright reads the path of one more reporter from. */
export const REPORTER_ENV = 'PW_TEST_REPORTER';
export const BASE_URL_ENV = 'PLAYWRIGHT_TEST_BASE_URL';
/** The names of the files a run's folder holds: the lane's facts, and each Playwright process's report and its judgement. */
export const FACTS_FILE = 'lane.json';
export const REPORT_SUFFIX = '.report.json';
export const JUDGEMENT_SUFFIX = '.judgement.json';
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
  /** The variable that holds the lane's web address for a test, or null when the lane has none. */
  urlVariable: string | null;
  /** The command that judges a report; without it, the reporter reports the config and ends Playwright. */
  judge: string[] | null;
}

/** What one Playwright process says of its run. */
export interface PlaywrightReport {
  /** `config` before any server or test starts, `tests` once every server is up and the first test is next, then `ended`. */
  phase: 'config' | 'tests' | 'ended';
  version: string;
  configFile: string | null;
  configDir: string | null;
  projects: { name: string; baseURL: string | null }[];
  /** Playwright's base address for a project that sets none. */
  environmentURL: string | null;
  servers: { url: string | null; port: number | null }[];
  files: string[];
  /** The source lines the judgement watches that a test's step ran, as `file:line`. */
  ran: string[];
}

export interface Judgement {
  verdict: Verdict;
  reason: string;
  fix: string | null;
  /** End Playwright now. */
  stop: boolean;
  /** Source lines that name another worktree's server: the run is of that code once a test runs one. */
  watch: { at: string; reason: string }[];
  /** Addresses outside the lane to look at again once the command ends. */
  recheck: string[];
}

interface Setting {
  /** The config's file and line, as a person reads them. */
  where: string;
  name: 'baseURL' | 'webServer';
  value: string | null;
}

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
  const setting = new RegExp(`\\b${name}\\b\\s*:\\s*(.*?)\\s*(?:,?\\s*(?:\\}.*)?)$`);
  const set = lines.flatMap((text, index) => {
    const value = /^\s*(\/\/|\*)/.test(text) ? undefined : setting.exec(text)?.[1];
    return value === undefined ? [] : [{ line: index + 1, value, exact: names.some(name => text.includes(name)) }];
  });
  const best = set.find(s => s.exact) ?? (set.length === 1 ? set[0] : undefined);
  if (!best) return { where: file, name, value: null };
  const simple = /^(['"])[^'"]*\1$|^`[^`]*`$|^[\w.]+$/.test(best.value);
  return { where: `${file}:${String(best.line)}`, name, value: simple ? best.value : null };
}

function fixFor(setting: Setting, report: PlaywrightReport, facts: LaneFacts): string {
  const variable = facts.urlVariable ?? envName('WEB_URL');
  const first = facts.urlVariable === null ? `run ${CLI} up to start the web app in this lane, and ` : '';
  const server = `webServer: process.env.${variable} ? undefined : { ... }`;
  if (setting.name === 'webServer') return `${first}change ${setting.where} to ${server}, because the lane already runs the app`;
  const change = `${first}change ${setting.where} to baseURL: process.env.${variable} ?? ${setting.value ?? '(its value now)'}`;
  const starts = report.servers.length > 0 || configLines(report).some(line => /^\s*webServer\b/.test(line));
  return starts ? `${change}, and ${server}, because the lane already runs the app` : change;
}

interface Target {
  url: string;
  /** The first project that uses it, named when the config has several. */
  project: string | null;
  setting: 'baseURL' | 'webServer';
}

function targetsOf(report: PlaywrightReport): { targets: Target[]; without: string[] } {
  const targets: Target[] = [];
  const without: string[] = [];
  for (const project of report.projects) {
    const url = project.baseURL ?? report.environmentURL;
    if (url === null) {
      without.push(project.name);
      continue;
    }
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

export interface JudgedTarget extends Target {
  code: AddressCode;
  /** The config's setting that sends tests there, in words. */
  says: string;
  fix: string;
}

export async function judgeTargets(
  system: ServiceSystem,
  facts: LaneFacts,
  report: PlaywrightReport,
): Promise<{ targets: JudgedTarget[]; without: string[] }> {
  const { targets, without } = targetsOf(report);
  const judged: JudgedTarget[] = [];
  for (const target of targets) {
    const setting = configLine(report, facts.worktree, target.url, target.setting);
    judged.push({
      ...target,
      code: await judgeAddress(system, facts, target.url),
      says: `${setting.where} sets ${setting.name} to ${target.url}${target.project === null ? '' : ` for project ${target.project}`}`,
      fix: fixFor(setting, report, facts),
    });
  }
  return { targets: judged, without };
}

export function describeElsewhere(pid: number, folder: string, worktree: string): string {
  return `pid ${String(pid)} answers there with the code of ${folder}, not of this worktree ${worktree}`;
}

/** A server the config starts without saying where it answers can take a port over from another process. */
function mayReplaceServers(report: PlaywrightReport): boolean {
  return report.servers.some(s => s.url === null && s.port === null);
}

interface Sources {
  watch: Judgement['watch'];
  doubt: string | null;
}

async function judgeSources(system: ServiceSystem, facts: LaneFacts, report: PlaywrightReport): Promise<Sources> {
  const roots = [...new Set([report.configDir, report.configDir && path.join(report.configDir, 'src'), facts.worktree])];
  const mentions = readMentions(
    report.files,
    report.configFile,
    roots.filter(root => root !== null),
    { ...process.env, ...(report.environmentURL === null ? {} : { [BASE_URL_ENV]: report.environmentURL }) },
  );
  const codes = new Map<string, AddressCode>();
  const sources: Sources = { watch: [], doubt: null };
  const own = repositoryOf(facts.worktree);
  for (const { file, line, url, base } of mentions) {
    const where = `${path.relative(facts.worktree, file)}:${String(line)}`;
    if (url === null) {
      sources.doubt ??= `${where} ${base ? 'sets baseURL to' : 'names'} an address ${TOOL} can't read before the test runs`;
      continue;
    }
    const code = codes.get(url) ?? (await judgeAddress(system, facts, url));
    codes.set(url, code);
    if (code.kind === 'elsewhere') {
      const reason = `${where} ${base ? 'sets baseURL to' : 'names'} ${url}, and ${describeElsewhere(code.pid, code.folder, facts.worktree)}`;
      sources.doubt ??= reason;
      if (own !== null && repositoryOf(code.folder) === own) {
        for (const at of [line, line - 1]) sources.watch.push({ at: `${file}:${String(at)}`, reason });
      }
    } else if (base && code.kind === 'cant-tell') sources.doubt ??= `${where} sets baseURL to ${url}, and ${code.why}`;
  }
  return sources;
}

/** Whether a Playwright run's tests reach this worktree's code, from what its process reported. */
export async function judgeReport(system: ServiceSystem, facts: LaneFacts, report: PlaywrightReport): Promise<Judgement> {
  const { targets, without } = await judgeTargets(system, facts, report);
  const starting = report.phase === 'config';
  const wrong = targets.find(t => t.code.kind === 'elsewhere');
  const base: Judgement = { verdict: 'unverified', reason: '', fix: null, stop: false, watch: [], recheck: [] };
  const every = without.length === 0 && targets.every(t => t.code.kind === 'elsewhere');
  if (wrong?.code.kind === 'elsewhere' && (!starting || (every && !mayReplaceServers(report)))) {
    return {
      ...base,
      verdict: 'wrong-code',
      reason: `${wrong.says}, and ${describeElsewhere(wrong.code.pid, wrong.code.folder, facts.worktree)}`,
      fix: wrong.fix,
      stop: true,
    };
  }
  if (starting) return { ...base, reason: 'Playwright ended before its first test' };
  if (report.files.length === 0) {
    const off = targets.find(t => t.code.kind !== 'here' || t.code.service === null);
    return { ...base, reason: 'Playwright ran no test', fix: off?.fix ?? null };
  }
  const { watch, doubt } = await judgeSources(system, facts, report);
  const recheck = targets
    .filter(t => t.code.kind === 'here' && t.code.service === null && !report.servers.some(s => servesAt(s, t.url)))
    .map(t => t.url);
  const judged = { ...base, watch, recheck };
  for (const { says, code, fix } of targets) {
    if (code.kind === 'cant-tell') return { ...judged, reason: `${says}, and ${code.why}`, fix };
    if (code.kind === 'silent') return { ...judged, reason: `${says}, where nothing answered as the tests started`, fix };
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
  if (doubt !== null) return { ...judged, reason: doubt, fix: OPEN_A_PATH };
  const [first] = targets;
  const by =
    first?.code.kind === 'here' && first.code.service !== null
      ? `this lane's ${first.code.service}`
      : 'a server of this worktree';
  return { ...judged, verdict: 'verified', reason: `the tests opened ${targets.map(t => t.url).join(' and ')}, ${by}` };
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
