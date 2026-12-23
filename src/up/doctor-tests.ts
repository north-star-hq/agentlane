import fs from 'node:fs';
import path from 'node:path';
import { hasBrowser, pathsOf } from '../browser/lane-browser.ts';
import { runCommand, tail } from '../driver/exec.ts';
import { laneEnvironment, webUrl } from '../hooks/env.ts';
import { CLI } from '../name.ts';
import type { ProjectConfig } from '../project/config.ts';
import { STORAGE_STATE_ENV } from '../project/schema.ts';
import { stateDir } from '../registry/paths.ts';
import type { LaneInfo } from '../registry/types.ts';
import type { EnvDeps } from './deps.ts';
import type { DoctorCheck } from './doctor.ts';
import { laneDir } from './lane-files.ts';
import { BASE_URL_ENV, judgeTargets, whyNotHere, type LaneFacts } from './playwright.ts';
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
    .slice(0, MOST_CONFIGS)
    .map(name => path.join(worktree, name))
    .filter(file => fs.existsSync(file));
}

/** The nearest of `names` in `dir` or a folder above it. */
function above(dir: string, names: readonly string[]): string | null {
  for (let at = dir; ; at = path.dirname(at)) {
    const found = names.map(name => path.join(at, name)).find(file => fs.existsSync(file));
    if (found) return found;
    if (at === path.dirname(at)) return null;
  }
}

function judged(name: string, facts: LaneFacts, { targets, without }: Awaited<ReturnType<typeof judgeTargets>>): DoctorCheck {
  const check = { name: `tests ${name}`, ok: true, fix: '' };
  for (const { code, says, fix } of targets) {
    if (code.kind !== 'elsewhere') continue;
    const detail = `${says}, ${whyNotHere(code, facts.worktree)}, so ${CLI} exec refuses to run them`;
    return { ...check, ok: false, detail, fix: fix ?? '' };
  }
  for (const { code, says, fix } of targets) {
    if (code.kind === 'here' && code.service !== null) continue;
    const why = code.kind === 'cant-tell' ? `and ${code.why}` : 'not to this lane, so a run there tests whatever answers';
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
 * judged as `exec` judges a run of them.
 */
export async function testChecks(deps: EnvDeps, config: ProjectConfig, lane: LaneInfo): Promise<DoctorCheck[]> {
  const url = webUrl(config, lane);
  if (url === null) return [];
  const state = stateDir(deps.env);
  const dir = laneDir(state, lane.id);
  const browser = hasBrowser(lane) ? { [BASE_URL_ENV]: url, [STORAGE_STATE_ENV]: pathsOf(state, lane).storageState } : {};
  const env = { ...laneEnvironment(deps.env, lane, config, dir), ...browser };
  const configs = await playwrightConfigs(lane.worktree);
  if (configs.length === 0) return [];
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
  const checks = configs.map(async (file): Promise<DoctorCheck[]> => {
    const cli = above(path.dirname(file), ['node_modules/@playwright/test/cli.js', 'node_modules/playwright/cli.js']);
    if (cli === null) return [];
    const name = path.relative(lane.worktree, file);
    const cwd = path.dirname(above(path.dirname(file), ['package.json']) ?? file);
    const args = [cli, 'test', '--list', '--config', file];
    let output = '';
    const report = await askPlaywright(dir, facts, env, async asked => {
      const ran = await runCommand(process.execPath, args, { cwd, env: asked, timeoutMs: CONFIG_TIMEOUT_MS });
      output = ran.error ?? `${ran.stdout}\n${ran.stderr}`;
    });
    if (report) return [judged(name, facts, await judgeTargets(deps.system, facts, report))];
    const why =
      output
        .split('\n')
        .find(line => /error/i.test(line))
        ?.trim() ??
      (tail(output, 1) || 'Playwright said nothing');
    const fix = `run ${CLI} exec -- npx playwright test --list --config ${name}, and fix what it prints`;
    return [{ name: `tests ${name}`, ok: true, warning: true, detail: `${name} could not be loaded: ${why}`, fix }];
  });
  return (await Promise.all(checks)).flat();
}
