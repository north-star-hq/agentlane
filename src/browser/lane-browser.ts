import fs from 'node:fs';
import path from 'node:path';
import type { Clock } from '../clock.ts';
import { DriverError, messageOf } from '../driver/errors.ts';
import { laneEnvironment, webUrl } from '../hooks/env.ts';
import type { ProjectConfig } from '../project/config.ts';
import { loadLaneConfig } from '../project/config.ts';
import { WEB_PLATFORM } from '../project/schema.ts';
import { seenFrom } from '../up/aim.ts';
import { configOf, laneDir, readOnRecord, readRowRecord } from '../up/lane-files.ts';
import { readBeside, readLane, readTie, type Registry } from '../registry/registry.ts';
import { upForRow } from '../up/up-command.ts';
import type { ClaimedBrowser, LaneInfo, EndedBrowser } from '../registry/types.ts';
import type { BrowserControl } from './control.ts';
import { browserVariables, cdpUrl, OWN_CALL, writeDriverFiles, type BrowserSetting } from './env.ts';
import { INSTALL_FIX, describeInstallState, type InstalledDriver } from './install.ts';
import type { BrowserDriverName } from './kinds.ts';
import { browserPaths, type BrowserPaths } from './paths.ts';
import { acceptSavedLogin, describeSavedLogin, isHooksLogin, readKeptLogin, signedOutNote, type SavedLogin } from './signin.ts';
import { describeProcesses, onProfile, stopBrowserProcesses, type BrowserMarks, type BrowserStop } from './stop.ts';
import type { BrowserTools } from './tools.ts';

export interface LaneBrowser {
  setting: BrowserSetting;
  vars: Record<string, string>;
  control: BrowserControl;
}

export interface BrowserContext {
  tools: BrowserTools;
  stateDir: string;
  lane: LaneInfo & { browser: ClaimedBrowser };
  config: ProjectConfig | null;
  url: string | null;
  /** The caller's environment, which the lane's variables are laid over. */
  env: NodeJS.ProcessEnv;
  /** The lane's environment without the browser's variables, which control calls run with. */
  laneEnv: NodeJS.ProcessEnv;
  cwd: string;
  log: (line: string) => void;
}

export const SHIM: Readonly<Record<BrowserDriverName, string>> = {
  playwright: 'playwright-cli',
  'agent-browser': 'agent-browser',
};

export function hasBrowser(lane: LaneInfo): lane is LaneInfo & { browser: ClaimedBrowser } {
  return lane.browser !== null;
}

export function pathsOf(stateDir: string, lane: { id: string; browser: Pick<ClaimedBrowser, 'session'> }): BrowserPaths {
  return browserPaths(stateDir, lane.id, lane.browser.session);
}

function marksOf(stateDir: string, lane: string, session: string): BrowserMarks {
  return { session, paths: browserPaths(stateDir, lane, session) };
}

/**
 * The name of the browser on a lane's row, in a lane where it has a sign-in of its own to keep: every one beside the
 * lane's own, and the lane's own once another is beside it. Null for a lane's only browser.
 */
function amongOthers(stateDir: string, row: string): Pick<BrowserSetting, 'on' | 'beside' | 'app'> {
  const tie = readTie(stateDir, row);
  if (tie) return { on: tie.name, beside: true, app: readOnRecord(laneDir(stateDir, row))?.appName ?? null };
  const others = readBeside(stateDir, row).some(s => s.platform === WEB_PLATFORM);
  return { on: others ? WEB_PLATFORM : null, beside: false, app: null };
}

/** Installs the lane's driver if it must, writes its wrapper and settings, and returns its variables and control. */
export async function laneBrowser(ctx: BrowserContext, install?: InstalledDriver): Promise<LaneBrowser> {
  const { browser } = ctx.lane;
  const installed = install ?? (await ctx.tools.install(browser.driver, ctx.env, ctx.log));
  const setting: BrowserSetting = {
    browser,
    paths: pathsOf(ctx.stateDir, ctx.lane),
    install: installed,
    headed: ctx.config?.web?.browser.headed ?? false,
    url: ctx.url,
    ...amongOthers(ctx.stateDir, ctx.lane.id),
  };
  writeDriverFiles(setting, ctx.lane.id);
  const vars = browserVariables(setting, ctx.laneEnv.PATH ?? ctx.env.PATH ?? '/usr/bin:/bin');
  const control = ctx.tools.control(
    browser.driver,
    path.join(setting.paths.bin, SHIM[browser.driver]),
    { ...ctx.laneEnv, ...vars, ...OWN_CALL },
    ctx.cwd,
    browser.session,
    () => upForRow(ctx.stateDir, ctx.lane, 'browser'),
    setting.on,
  );
  return { setting, vars, control };
}

/**
 * The lane's browser for a command outside `up` (look, screenshot, evidence, release): with the config `up` last ran
 * for it when that config still loads, so the web app's URL and the headed setting carry over.
 */
export async function browserOfLane(
  tools: BrowserTools,
  stateDir: string,
  lane: LaneInfo & { browser: ClaimedBrowser },
  env: NodeJS.ProcessEnv,
  install?: InstalledDriver,
): Promise<LaneBrowser> {
  const record = readRowRecord(laneDir(stateDir, lane.id));
  const config = ((): ProjectConfig | null => {
    if (!record) return null;
    const file = configOf(record, WEB_PLATFORM);
    try {
      return loadLaneConfig(
        file,
        file === record.config ? record.platform : WEB_PLATFORM,
        'name' in record ? record.appName : null,
      );
    } catch {
      return null;
    }
  })();
  const beside = readTie(stateDir, lane.id);
  const whole = beside ? readLane(stateDir, { id: beside.lane }) : null;
  const seen = whole ? seenFrom(whole, { own: false, row: lane }) : lane;
  return laneBrowser(
    {
      tools,
      stateDir,
      lane,
      config,
      url: webUrl(config, seen),
      env,
      laneEnv: laneEnvironment(env, seen, config, laneDir(stateDir, seen.id), {}, laneDir(stateDir, lane.id)),
      cwd: config?.dir ?? lane.worktree,
      log: () => undefined,
    },
    install,
  );
}

/** Stops whatever of the lane's browser runs under the driver it no longer uses, after its driver changed. */
async function stopOtherDriver(ctx: BrowserContext, clock: Clock): Promise<string | null> {
  const stopped = await stopBrowserProcesses(
    ctx.tools.processes,
    marksOf(ctx.stateDir, ctx.lane.id, ctx.lane.browser.session),
    clock,
  );
  return stopped.stopped.length > 0 ? `stopped ${describeProcesses(stopped.stopped)} left from before` : null;
}

export interface OpenedBrowser {
  browser: LaneBrowser;
  detail: string;
}

/** How a browser gets the sign-in it opens with. */
export type SignIn =
  /** The signin hook writes a login for it. */
  | 'hook'
  /** The one the last browser had as it stopped. */
  | 'kept'
  /** None: it stays as it is, and one that has just started is signed out. */
  | 'none';

/** What decides how the browser an `up` opens is signed in. */
export interface SignInWish {
  /** Whether the project has a signin hook. */
  hook: boolean;
  /** Whether `up` was asked to run it on this browser. */
  asked: boolean;
  /** Whether the hook's user already has another browser of the lane, so this one is for someone else. */
  forAnother: boolean;
}

export interface SignInPlan {
  how: SignIn;
  /** Whether a browser that gets no sign-in may be without one: it has just started, or what was kept no longer fits it. */
  maybeSignedOut: boolean;
}

/**
 * How the browser an `up` is about to open gets its sign-in. One that stopped comes back as it was: through the hook when
 * the sign-in it had was the hook's, which makes it a fresh one, and else from what was kept of it. What was kept is
 * dropped once a browser runs, which may have signed in as someone else since. Without it, a browser for another user
 * than the hook's gets none unless the hook was asked for.
 */
export async function planSignIn(browser: LaneBrowser, wish: SignInWish): Promise<SignInPlan> {
  const { paths } = browser.setting;
  const kept = fs.existsSync(paths.keptLogin);
  const usual: SignInPlan = { how: wish.hook ? 'hook' : 'none', maybeSignedOut: false };
  if (!kept && !wish.forAnother) return usual;
  const open = await browser.control.isOpen();
  if (kept && open) fs.rmSync(paths.keptLogin, { force: true });
  if (wish.hook && wish.asked) return usual;
  if (kept && !open) return wish.hook && isHooksLogin(paths) ? usual : { how: 'kept', maybeSignedOut: false };
  return wish.forAnother ? { how: 'none', maybeSignedOut: kept || !open } : usual;
}

/** Readies the lane's driver to open the web app: whatever its last driver left is stopped, and the machine can run it. */
export async function readyBrowser(
  ctx: BrowserContext,
  clock: Clock,
  driverChanged: boolean,
): Promise<{ browser: LaneBrowser; left: string | null }> {
  if (ctx.url === null) throw new Error(`lane ${ctx.lane.id} has no port for the web app's service`);
  const left = driverChanged ? await stopOtherDriver(ctx, clock) : null;
  const browser = await laneBrowser(ctx);
  const libraries = await librariesCheck(ctx.tools, browser.setting.install);
  if (libraries && !libraries.ok) throw new DriverError(libraries.detail, libraries.fix);
  return { browser, left };
}

/**
 * Signs a browser that has just started in as the last one was when it stopped. The profile kept its storage, and of its
 * cookies those that outlast a browser, so this adds the rest. Playwright's `state-load` empties the storage of every
 * site the browser has been on, IndexedDB too, so this runs before the first one is opened.
 */
async function bringBackSignIn({ setting, control }: LaneBrowser): Promise<string> {
  const { keptLogin } = setting.paths;
  const login = readKeptLogin(keptLogin);
  const fresh = `${keptLogin}.new`;
  try {
    fs.writeFileSync(fresh, JSON.stringify({ cookies: login.state.cookies, origins: [] }), { mode: 0o600 });
    await control.open('about:blank');
    await control.loadState(fresh);
  } finally {
    fs.rmSync(fresh, { force: true });
  }
  fs.rmSync(keptLogin, { force: true });
  const cookies = login.cookies === 0 ? '' : ` and ${describeSavedLogin({ ...login, origins: [] })}`;
  return `with the sign-in it had when it stopped: its profile${cookies}`;
}

export interface OpenedWebApp {
  detail: string;
  /** Whether a sign-in that was kept for this browser could not be brought back. */
  lostSignIn: boolean;
}

/** Opens the web app in the lane's browser, started with the lane's profile and, where one was kept, its last sign-in. */
export async function openWebApp(ctx: BrowserContext, browser: LaneBrowser, how: SignIn): Promise<OpenedWebApp> {
  const { session, debugPort, streamPort } = ctx.lane.browser;
  if (ctx.url === null) throw new Error(`lane ${ctx.lane.id} has no port for the web app's service`);
  const kept =
    how === 'kept'
      ? await bringBackSignIn(browser).then(
          detail => ({ detail, lostSignIn: false }),
          (error: unknown) => ({
            detail: `its sign-in could not be brought back: ${messageOf(error).split('\n')[0] ?? ''}`,
            lostSignIn: true,
          }),
        )
      : null;
  await browser.control.open(ctx.url);
  const where = `opened ${ctx.url} (${browser.control.driver} session ${session}, debugging port ${String(debugPort)}${streamPort === null ? '' : `, stream port ${String(streamPort)}`})`;
  return { detail: kept ? `${where}, ${kept.detail}` : where, lostSignIn: kept?.lostSignIn ?? false };
}

/** Starts the lane's browser on the saved login the signin hook wrote, and opens the web app again with it. */
export async function signInBrowser(ctx: BrowserContext, browser: LaneBrowser): Promise<SavedLogin> {
  const { storageState, hookLogin, keptLogin } = browser.setting.paths;
  const login = acceptSavedLogin(storageState, ctx.url);
  await browser.control.loadState(login.file);
  fs.mkdirSync(path.dirname(hookLogin), { recursive: true, mode: 0o700 });
  fs.copyFileSync(storageState, hookLogin);
  fs.chmodSync(hookLogin, 0o600);
  fs.rmSync(keptLogin, { force: true });
  if (ctx.url !== null) await browser.control.open(ctx.url);
  return login;
}

/**
 * Gives a browser for another user than the hook's an empty saved login, unless it has one, so that Playwright tests that
 * start with the lane's saved login start signed out there too.
 */
export function startSignedOut({ setting }: LaneBrowser): void {
  if (!fs.existsSync(setting.paths.storageState))
    fs.writeFileSync(setting.paths.storageState, '{"cookies": [], "origins": []}\n', { mode: 0o600 });
}

export { describeSavedLogin, signedOutNote };

/** Keeps a trace of the driver's actions running, so a failed command run under `exec` can leave it behind. */
export async function startFailureTrace(browser: LaneBrowser): Promise<boolean> {
  if (!browser.control.tracesActions) return false;
  await browser.control.traceStart();
  return true;
}

/** Removes what the lane's browser kept that holds its login: the profile and the saved logins. Evidence stays. */
function forgetLogin(paths: BrowserPaths): void {
  const { profile, storageState, playwrightSessions, output, agentBrowserSockets } = paths;
  for (const target of [profile, storageState, playwrightSessions, output, agentBrowserSockets]) {
    fs.rmSync(target, { recursive: true, force: true });
  }
}

export interface BrowserTeardown {
  notes: string[];
  problems: string[];
}

/** Keeps how the browser is signed in for the next one to start with, in a lane where that is a sign-in of its own. */
async function keepSignIn(control: BrowserControl, stateDir: string, row: string, paths: BrowserPaths): Promise<string | null> {
  if (amongOthers(stateDir, row).on === null) return null;
  const fresh = `${paths.keptLogin}.new`;
  try {
    await control.saveState(fresh);
    fs.chmodSync(fresh, 0o600);
    fs.renameSync(fresh, paths.keptLogin);
    return null;
  } catch (error) {
    for (const file of [fresh, paths.keptLogin]) fs.rmSync(file, { force: true });
    return `its sign-in could not be kept, so its browser comes back signed out: ${messageOf(error).split('\n')[0] ?? ''}`;
  }
}

/**
 * Stops a lane's browser: the driver's own close first, then every process of it the process table still shows, and the
 * sessions a command opened beside it with both. Once nothing of it runs, its login goes too, unless `keepLogin`, for a
 * lane that opens its browser again.
 */
export async function stopLaneBrowser(
  tools: BrowserTools,
  stateDir: string,
  lane: string,
  session: string,
  clock: Clock,
  control: BrowserControl | null,
  keepLogin = false,
): Promise<BrowserTeardown> {
  const result: BrowserTeardown = { notes: [], problems: [] };
  const marks = marksOf(stateDir, lane, session);
  if (control) {
    try {
      const open = await control.sessions();
      if (keepLogin && open.includes(session)) {
        const lost = await keepSignIn(control, stateDir, lane, marks.paths);
        if (lost !== null) result.notes.push(lost);
      }
      if (open.length > 0) {
        await control.close();
        result.notes.push(`closed the ${control.driver} session${open.length === 1 ? '' : 's'} ${open.join(', ')}`);
      }
    } catch (error) {
      result.notes.push(
        `the driver could not close its session (${messageOf(error).split('\n')[0] ?? ''}); stopping its processes`,
      );
    }
  }
  const stopped: BrowserStop = await stopBrowserProcesses(tools.processes, marks, clock);
  if (stopped.stopped.length > 0) result.notes.push(`stopped the browser's processes: ${describeProcesses(stopped.stopped)}`);
  if (stopped.left === undefined)
    result.problems.push(`the process table could not be read, so the browser of lane ${lane} may still run`);
  else if (stopped.left.length > 0)
    result.problems.push(`the browser of lane ${lane} survived SIGKILL: ${describeProcesses(stopped.left)}`);
  else if (!keepLogin) forgetLogin(marks.paths);
  return result;
}

/** What was done to a row beside a lane's own, told of the lane: each line starts with the row's name. */
export function namedLines(name: string, lane: string, row: string, done: BrowserTeardown): BrowserTeardown {
  const told = (line: string) => `${name}: ${line.replaceAll(`lane ${row}`, `lane ${lane}`)}`;
  return { notes: done.notes.map(told), problems: done.problems.map(told) };
}

/** Stops the browsers of lanes that have ended, however they ended, and forgets each once nothing of it runs. */
export async function stopEndedBrowsers(
  tools: BrowserTools,
  registry: Registry,
  stateDir: string,
  clock: Clock,
): Promise<{ lane: string; notes: string[]; problems: string[] }[]> {
  const results: { lane: string; notes: string[]; problems: string[] }[] = [];
  for (const ended of registry.endedBrowsers()) {
    const done = await stopLaneBrowser(tools, stateDir, ended.lane, ended.session, clock, null);
    if (done.problems.length === 0) registry.forgetBrowser(ended.lane);
    if (done.notes.length === 0 && done.problems.length === 0) continue;
    const { of } = ended;
    results.push(of ? { lane: of.lane, ...namedLines(of.name, of.lane, ended.lane, done) } : { lane: ended.lane, ...done });
  }
  return results;
}

export type { EndedBrowser };

export interface BrowserCheck {
  name: string;
  ok: boolean;
  detail: string;
  fix: string;
}

/** Playwright's own command that installs, through apt, the system libraries its Chromium builds need. */
export function installDepsCommand(installed: InstalledDriver, root = process.getuid?.() === 0): string {
  return `${root ? '' : 'sudo '}${process.execPath} ${path.join(installed.playwrightCore, 'cli.js')} install-deps chromium`;
}

/** Whether the machine has the system libraries the lane's browsers link; null where that isn't checked. */
async function librariesCheck(tools: BrowserTools, installed: InstalledDriver): Promise<BrowserCheck | null> {
  const missing = await tools.missingLibraries(installed);
  if (missing === null) return null;
  const ok = missing.length === 0;
  return {
    name: 'browser libraries',
    ok,
    detail: ok
      ? 'Chrome for Testing finds every system library it links'
      : `Chrome for Testing can't start without system libraries this machine lacks: ${missing.join(', ')}`,
    fix: ok
      ? ''
      : `${installDepsCommand(installed)} (apt packages, for Ubuntu and Debian; elsewhere install the packages that provide these libraries)`,
  };
}

/** Whether the lane's browser runs, and is this lane's: its debugging port answers, from a browser on the lane's profile. */
export async function browserChecks(
  tools: BrowserTools,
  stateDir: string,
  lane: LaneInfo & { browser: ClaimedBrowser },
  env: NodeJS.ProcessEnv,
  up: string,
): Promise<BrowserCheck[]> {
  const { browser } = lane;
  const state = tools.state(browser.driver, env);
  const checks: BrowserCheck[] = [
    {
      name: 'browser driver',
      ok: state.kind === 'installed',
      detail: describeInstallState(browser.driver, state),
      fix:
        state.kind === 'installed' ? '' : `${INSTALL_FIX}${browser.driver === 'agent-browser' ? ' --driver agent-browser' : ''}`,
    },
  ];
  if (state.kind === 'installed') {
    const libraries = await librariesCheck(tools, state.driver);
    if (libraries) checks.push(libraries);
  }
  const paths = pathsOf(stateDir, lane);
  const answer = await tools.probe(`${cdpUrl(browser)}/json/version`);
  const table = tools.processes.list();
  const running = table?.filter(e => onProfile(e.args, paths.profile)) ?? [];
  if (answer?.status !== 200) {
    checks.push({
      name: 'browser',
      ok: false,
      detail:
        running.length > 0
          ? `a browser runs on the lane's profile (${describeProcesses(running.slice(0, 1))}), but nothing answers on its debugging port ${String(browser.debugPort)}`
          : `the lane's browser is not running: nothing answers on its debugging port ${String(browser.debugPort)}`,
      fix: `${up} (it opens the web app in the lane's browser)`,
    });
    return checks;
  }
  const version = (() => {
    try {
      return (JSON.parse(answer.body) as { Browser?: string }).Browser ?? 'a browser';
    } catch {
      return 'something that is not a browser';
    }
  })();
  const listening = tools.listeners(browser.debugPort);
  const ours = listening === undefined ? running.length > 0 : listening.some(pid => running.some(e => e.pid === pid));
  checks.push({
    name: 'browser',
    ok: ours,
    detail: ours
      ? `${version} on debugging port ${String(browser.debugPort)}, with this lane's profile ${paths.profile}, ${browser.driver} session ${browser.session}`
      : `${version} answers on debugging port ${String(browser.debugPort)}, but no browser runs on this lane's profile ${paths.profile}: that port is another browser's`,
    fix: ours
      ? ''
      : `stop what listens on ${String(browser.debugPort)} (lsof -nP -iTCP:${String(browser.debugPort)} -sTCP:LISTEN), then ${up}`,
  });
  return checks;
}
