import fs from 'node:fs';
import path from 'node:path';
import { hasBrowser, pathsOf } from '../browser/lane-browser.ts';
import { runCommand, tail } from '../driver/exec.ts';
import { laneEnvironment, webUrl } from '../hooks/env.ts';
import { CLI } from '../name.ts';
import type { ProjectConfig } from '../project/config.ts';
import { STORAGE_STATE_ENV } from '../project/schema.ts';
import { shellQuote } from '../registry/format.ts';
import { stateDir } from '../registry/paths.ts';
import type { LaneInfo } from '../registry/types.ts';
import type { EnvDeps } from './deps.ts';
import type { DoctorCheck } from './doctor.ts';
import { laneDir } from './lane-files.ts';
import { BASE_URL_ENV, judgeReport, judgeTargets, whyNotHere, type LaneFacts, type PlaywrightReport } from './playwright.ts';
import { ownServices, seeServices } from './right-code.ts';
import { askPlaywright, servicePorts, webUrlVariable } from './run-check.ts';

const CONFIG_NAME = /(^|\/)playwright[\w.-]*\.config\.[cm]?[jt]s$/;
const MOST_CONFIGS = 5;
const CONFIG_TIMEOUT_MS = 20_000;
const LEAVE_IT = `nothing, if those tests are meant for another server; ${CLI} exec runs them and calls them unverified`;

/** The project's Playwright configs, nearest the top of the worktree first. */
async function playwrightConfigs(worktree: string): Promise<string[]> {
  const ran = await runCommand('git', ['-C', worktree, 'ls-files', '-co', '--exclude-standard', '--', '*playwright*.config.*']);
  const names = ran.code === 0 ? ran.stdout.split('\n') : fs.readdirSync(worktree);
  return names
    .filter(name => CONFIG_NAME.test(name))
    .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))
    .map(name => path.join(worktree, name))
    .filter(file => fs.existsSync(file));
}

const PLAYWRIGHT_CLIS = ['node_modules/@playwright/test/cli.js', 'node_modules/playwright/cli.js'];

/** The nearest of `names` in `dir` or a folder above it. */
function above(dir: string, names: readonly string[]): string | null {
  for (let at = dir; ; at = path.dirname(at)) {
    const found = names.map(name => path.join(at, name)).find(file => fs.existsSync(file));
    if (found) return found;
    if (at === path.dirname(at)) return null;
  }
}

function unchecked(worktree: string, files: readonly string[], why: string): DoctorCheck {
  const names = files.map(file => path.relative(worktree, file)).join(', ');
  const detail = `${names} ${files.length === 1 ? "wasn't" : "weren't"} checked, because ${why}`;
  return {
    name: 'tests',
    ok: true,
    warning: true,
    detail,
    fix: `nothing here; ${CLI} exec checks where tests point as they run`,
  };
}

async function judged(deps: EnvDeps, name: string, facts: LaneFacts, report: PlaywrightReport): Promise<DoctorCheck> {
  const check = { name: `tests ${name}`, ok: true, fix: '' };
  const { targets, without } = await judgeTargets(deps.system, facts, report);
  const wrong = targets.find(t => t.code.kind === 'elsewhere');
  const run: PlaywrightReport = { ...report, phase: 'tests', files: report.testDirs };
  if (wrong?.code.kind === 'elsewhere' && (await judgeReport(deps.system, facts, run)).stop) {
    const detail = `${wrong.says}, ${whyNotHere(wrong.code, facts.worktree)}, so ${CLI} exec refuses to run them`;
    return { ...check, ok: false, detail, fix: wrong.fix ?? '' };
  }
  for (const { code, says, fix } of targets) {
    if (code.kind === 'here' && code.service !== null) continue;
    const why =
      code.kind === 'cant-tell' || code.kind === 'elsewhere'
        ? whyNotHere(code, facts.worktree)
        : 'not to this lane, so a run there tests whatever answers';
    return { ...check, warning: true, detail: `${says}, ${why}`, fix: fix ?? LEAVE_IT };
  }
  if (without.length > 0) {
    const detail = `${name} sets no baseURL, so ${CLI} exec can't tell which server the tests open`;
    return {
      ...check,
      warning: true,
      detail,
      fix: `set use: { baseURL: process.env.${facts.urlVariable ?? BASE_URL_ENV} } in it`,
    };
  }
  return { ...check, detail: `they open this lane, at ${targets.map(t => t.url).join(' and ')}` };
}

/**
 * Where the project's Playwright configs send its tests, read by loading each as Playwright would under `exec`, and
 * judged as `exec` judges a run of them. `row` is the id of the lane's row that holds the browser `lane` is seen with.
 */
export async function testChecks(deps: EnvDeps, config: ProjectConfig, lane: LaneInfo, row = lane.id): Promise<DoctorCheck[]> {
  const url = webUrl(config, lane);
  const files = await playwrightConfigs(lane.worktree);
  if (files.length === 0) return [];
  if (url === null) return [{ ...unchecked(lane.worktree, files, 'this lane runs no web app'), warning: false }];
  const state = stateDir(deps.env);
  const dir = laneDir(state, lane.id);
  const browser = hasBrowser(lane)
    ? { [BASE_URL_ENV]: url, [STORAGE_STATE_ENV]: pathsOf(state, { ...lane, id: row }).storageState }
    : {};
  const env = { ...laneEnvironment(deps.env, lane, config, dir, {}, laneDir(state, row)), ...browser };
  const services = servicePorts(config, lane);
  const seen = await seeServices(deps.system, lane.worktree, services);
  const facts: LaneFacts = {
    lane: lane.id,
    pid: process.pid,
    worktree: lane.worktree,
    services: ownServices(seen),
    unsure: seen.unsure,
    ports: services.map(s => s.port),
    urlVariable: webUrlVariable(config, lane, env),
    judge: null,
  };
  const checks = files.slice(0, MOST_CONFIGS).map(async (file): Promise<DoctorCheck> => {
    const cli = above(path.dirname(file), PLAYWRIGHT_CLIS);
    if (cli === null) return unchecked(lane.worktree, [file], 'no node_modules folder above it holds Playwright');
    const name = path.relative(lane.worktree, file);
    const cwd = path.dirname(above(path.dirname(file), ['package.json']) ?? file);
    const args = [cli, 'test', '--list', '--config', file];
    let output = '';
    const report = await askPlaywright(dir, facts, env, async asked => {
      const ran = await runCommand(process.execPath, args, { cwd, env: asked, timeoutMs: CONFIG_TIMEOUT_MS });
      output = ran.error ?? `${ran.stdout}\n${ran.stderr}`;
    });
    if (report) return judged(deps, name, facts, report);
    const why =
      output
        .split('\n')
        .find(line => /error/i.test(line))
        ?.trim() ??
      (tail(output, 1) || 'Playwright said nothing');
    const playwright = above(deps.cwd, PLAYWRIGHT_CLIS) === cli ? 'npx playwright' : `node ${shellQuote(cli)}`;
    const fix = `run ${CLI} exec -- ${playwright} test --list --config ${shellQuote(file)}   (and fix what it prints)`;
    return { name: `tests ${name}`, ok: true, warning: true, detail: `${name} could not be loaded: ${why}`, fix };
  });
  const rest = files.slice(MOST_CONFIGS);
  const why = `${CLI} doctor loads the ${String(MOST_CONFIGS)} nearest the top of the worktree`;
  return [...(await Promise.all(checks)), ...(rest.length === 0 ? [] : [unchecked(lane.worktree, rest, why)])];
}
