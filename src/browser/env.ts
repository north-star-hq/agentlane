import fs from 'node:fs';
import path from 'node:path';
import { envName, TOOL } from '../name.ts';
import { commandAnywhere } from '../printed.ts';
import { STORAGE_STATE_ENV } from '../project/schema.ts';
import { shellQuote } from '../registry/format.ts';
import type { ClaimedBrowser } from '../registry/types.ts';
import type { InstalledDriver } from './install.ts';
import type { BrowserPaths } from './paths.ts';

export const BROWSER_DRIVER_ENV = envName('BROWSER_DRIVER');
export const BROWSER_SESSION_ENV = envName('BROWSER_SESSION');
export const BROWSER_PROFILE_ENV = envName('BROWSER_PROFILE');
export const BROWSER_CDP_ENV = envName('BROWSER_CDP');

/** The variable agent-browser reads the browser it launches from. */
export const EXECUTABLE_PATH_ENV = 'AGENT_BROWSER_EXECUTABLE_PATH';

const PLAYWRIGHT_VARIABLES = [
  'PLAYWRIGHT_CLI_SESSION',
  'PWTEST_DAEMON_SESSION_DIR',
  'PWTEST_CLI_GLOBAL_CONFIG',
  'PLAYWRIGHT_MCP_BROWSER',
  'PLAYWRIGHT_MCP_USER_DATA_DIR',
  'PLAYWRIGHT_MCP_HEADLESS',
  'PLAYWRIGHT_MCP_OUTPUT_DIR',
] as const;
const AGENT_BROWSER_VARIABLES = [
  'AGENT_BROWSER_SESSION',
  'AGENT_BROWSER_SOCKET_DIR',
  'AGENT_BROWSER_PROFILE',
  'AGENT_BROWSER_ARGS',
  'AGENT_BROWSER_SCREENSHOT_DIR',
] as const;

/** The variables `browserVariables` gives a command beside agentlane's own, which bind it to one browser. */
export const BROWSER_BINDINGS: readonly string[] = [
  ...PLAYWRIGHT_VARIABLES,
  ...AGENT_BROWSER_VARIABLES,
  EXECUTABLE_PATH_ENV,
  'AGENT_BROWSER_STREAM_PORT',
  'AGENT_BROWSER_IDLE_TIMEOUT_MS',
  'PLAYWRIGHT_BROWSERS_PATH',
  'PLAYWRIGHT_TEST_BASE_URL',
];

/** The lane's `bin/` file that names the browsers it was set up with, one executable a line. */
const BROWSERS_RECORD = '.browsers';

export interface BrowserSetting {
  browser: ClaimedBrowser;
  paths: BrowserPaths;
  install: InstalledDriver;
  headed: boolean;
  url: string | null;
  /** The name of a browser that keeps a sign-in of its own, as one of a lane's several; null for a lane's only one. */
  on: string | null;
  /** Whether it was added beside its lane's own browser. */
  beside: boolean;
  /** Which website of the config's `apps` it was added for; null where none was named. */
  app?: string | null;
}

/** Marks a driver call as the toolkit's own. It keeps a sign-in itself where it closes a browser, so the wrapper doesn't. */
const OWN_CALL_ENV = envName('BROWSER_OWN_CALL');

/**
 * What the toolkit's own driver calls run with, beside the lane's variables. A Playwright browser that `up` opens stays
 * while no command uses it: by default one closes after an hour, and its session cookies go with it.
 */
export const OWN_CALL: Readonly<Record<string, string>> = { [OWN_CALL_ENV]: '1', PLAYWRIGHT_MCP_IDLE_TIMEOUT: '0' };

export function cdpUrl(browser: Pick<ClaimedBrowser, 'debugPort'>): string {
  return `http://127.0.0.1:${String(browser.debugPort)}`;
}

/** Playwright's global CLI config for the lane: the launch flag that gives the browser the lane's debugging port. */
export function playwrightConfig(browser: ClaimedBrowser): string {
  return `${JSON.stringify({ browser: { launchOptions: { args: [`--remote-debugging-port=${String(browser.debugPort)}`] } } }, null, 2)}\n`;
}

/** What a driver's wrapper is written from: the pinned driver's command line, and the lane's browser it is for. */
export interface Shim {
  cli: readonly string[];
  lane: string;
  session: string;
  paths: Pick<BrowserPaths, 'dir' | 'keptLogin'>;
  /** Whether a command that closes the browser keeps its sign-in for the next one. */
  keepsLogin: boolean;
  /** As `BrowserSetting` has it. */
  app?: string | null | undefined;
}

function keepLogin({ keepsLogin, paths }: Shim, open: string, save: string): string {
  if (!keepsLogin) return '';
  const kept = shellQuote(paths.keptLogin);
  const fresh = shellQuote(`${paths.keptLogin}.new`);
  return `if [ -z "\${${OWN_CALL_ENV}:-}" ]; then
  case "$command $session" in
    ${open}) rm -f ${kept} ;;
    "close $own" | "close-all "*) if ${save} ${fresh} >/dev/null 2>&1; then chmod 600 ${fresh} && mv ${fresh} ${kept}; fi ;;
  esac
fi
`;
}

/** Playwright's tab commands all act on one current tab, also across the contexts that `--isolated-context` keeps apart. */
function oneCurrentTab({ app }: Shim): string {
  const another = app ? `--on <name> --app ${app}` : '--platform web --on <name>';
  return `${TOOL}: the tabs of one browser share one current tab, whatever their context, and every command acts on that tab. For a second signed-in user, open a second browser under a name of its own: ${commandAnywhere()} up ${another}`;
}

/**
 * The lane's `playwright-cli`. A session the caller names is the caller's own: it gets neither the lane's profile nor its
 * debugging port, so it runs beside the lane's browser and never holds what that needs to start.
 */
export function playwrightShim(shim: Shim): string {
  const run = shim.cli.map(shellQuote).join(' ');
  const own = `${run} -s="$own"`;
  return `#!/bin/sh
# ${TOOL}: playwright-cli for lane ${shim.lane}, the toolkit's pinned build.
own=${shellQuote(shim.session)}
session=\${PLAYWRIGHT_CLI_SESSION:-default}
command=
named=
for arg in "$@"; do
  if [ -n "$named" ]; then
    session=$arg
    named=
    continue
  fi
  case "$arg" in
    -s=*|--session=*) session=\${arg#*=} ;;
    -s|--session) named=1 ;;
    --isolated-context|--isolated-context=*) printf '%s\\n' ${shellQuote(oneCurrentTab(shim))} >&2 ;;
    kill-all)
      echo "${TOOL}: playwright-cli kill-all stops every Playwright browser on this Mac, other lanes' too. Run playwright-cli close-all: it closes this lane's sessions." >&2
      exit 2 ;;
    install-browser)
      printf '%s\\n' ${shellQuote(`${TOOL}: the lane's browsers are pinned and installed by ${TOOL} into a folder other lanes share, so playwright-cli install-browser is refused here. To install them: ${commandAnywhere()} browser install`)} >&2
      exit 2 ;;
    -*) ;;
    *) if [ -z "$command" ]; then command=$arg; fi ;;
  esac
done
${keepLogin(shim, '"open $own"', `${own} tab-new about:blank >/dev/null 2>&1 && ${own} state-save`)}if [ "$session" != "$own" ]; then
  unset PLAYWRIGHT_MCP_USER_DATA_DIR
  export PWTEST_CLI_GLOBAL_CONFIG=${shellQuote(shim.paths.dir)}
fi
exec ${run} "$@"
`;
}

/** The lane's `agent-browser`, beside whose browser a session the caller names runs as `playwrightShim`'s does. */
export function agentBrowserShim(shim: Shim, ffmpegDir: string | null, executable: string | null): string {
  const run = shim.cli.map(shellQuote).join(' ');
  const own = `${run} --session "$own"`;
  const isOpen = `${run} --json session list 2>/dev/null | grep -qF "\\"$own\\""`;
  const executableLine =
    executable === null ? '' : `${EXECUTABLE_PATH_ENV}=${shellQuote(executable)}\nexport ${EXECUTABLE_PATH_ENV}\n`;
  const pathLine = ffmpegDir === null ? '' : `PATH=${shellQuote(ffmpegDir)}:"$PATH"\nexport PATH\n`;
  return `#!/bin/sh
# ${TOOL}: agent-browser, the toolkit's pinned build, on the toolkit's Chrome for Testing.
case "$1" in
  install|upgrade)
    printf '%s\\n' "${TOOL}: agent-browser and its Chrome are pinned and installed by ${TOOL}, so agent-browser $1 is refused here. To install them: "${shellQuote(`${commandAnywhere()} browser install`)} >&2
    exit 2 ;;
esac
${executableLine}${pathLine}own=${shellQuote(shim.session)}
session=\${AGENT_BROWSER_SESSION:-default}
command=
named=
for arg in "$@"; do
  if [ -n "$named" ]; then
    session=$arg
    named=
    continue
  fi
  case "$arg" in
    --session) named=1 ;;
    --all) if [ "$command" = close ]; then command=close-all; fi ;;
    -*) ;;
    quit|exit) if [ -z "$command" ]; then command=close; fi ;;
    *) if [ -z "$command" ]; then command=$arg; fi ;;
  esac
done
${keepLogin(shim, '"open $own"|"goto $own"|"navigate $own"', `${isOpen} && ${own} state save`)}if [ "$session" != "$own" ]; then
  unset AGENT_BROWSER_PROFILE AGENT_BROWSER_ARGS AGENT_BROWSER_STREAM_PORT
fi
exec ${run} "$@"
`;
}

/** The browser executables an install gives a lane, one a line. */
function browsersRecord(install: Pick<InstalledDriver, 'chrome' | 'headlessShell' | 'ffmpeg'>): string {
  return [install.chrome, install.headlessShell, install.ffmpeg]
    .filter(file => file !== '')
    .map(file => `${file}\n`)
    .join('');
}

function writeFile(file: string, content: string, mode: number): void {
  const temp = `${file}.${String(process.pid)}.tmp`;
  fs.writeFileSync(temp, content, { mode });
  fs.renameSync(temp, file);
}

function writeExecutable(file: string, content: string): void {
  writeFile(file, content, 0o755);
}

/**
 * Writes the lane's driver wrapper, the files its driver reads and the record of its browsers, and returns the folder
 * that goes first on PATH.
 */
export function writeDriverFiles(setting: BrowserSetting, laneId: string): string {
  const { paths, install, browser } = setting;
  const { session } = browser;
  const shim: Shim = { cli: install.cli, lane: laneId, session, paths, keepsLogin: setting.on !== null, app: setting.app };
  for (const dir of [paths.dir, paths.bin, paths.output, paths.evidence]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFile(path.join(paths.bin, BROWSERS_RECORD), browsersRecord(install), 0o600);
  if (browser.driver === 'playwright') {
    fs.mkdirSync(paths.playwrightSessions, { recursive: true, mode: 0o700 });
    const config = path.join(paths.playwrightConfigHome, '.playwright');
    fs.mkdirSync(config, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(config, 'cli.config.json'), playwrightConfig(browser));
    writeExecutable(path.join(paths.bin, 'playwright-cli'), playwrightShim(shim));
  } else {
    fs.mkdirSync(paths.agentBrowserSockets, { recursive: true, mode: 0o700 });
    let ffmpegDir: string | null = null;
    if (install.ffmpeg !== '') {
      ffmpegDir = path.join(paths.dir, 'ffmpeg');
      fs.mkdirSync(ffmpegDir, { recursive: true, mode: 0o700 });
      const link = path.join(ffmpegDir, 'ffmpeg');
      fs.rmSync(link, { force: true });
      fs.symlinkSync(install.ffmpeg, link);
    }
    const executable = install.headlessShell === '' ? null : install.headlessShell;
    writeExecutable(path.join(paths.bin, 'agent-browser'), agentBrowserShim(shim, ffmpegDir, executable));
  }
  return paths.bin;
}

/**
 * The variables that bind the driver's own CLI, and Playwright tests, to the lane's browser. Both drivers read their
 * session, profile and launch settings from these; playwright-cli's session and config folders are its PWTEST_
 * variables, the only way it takes them.
 */
export function browserVariables(setting: BrowserSetting, basePath: string): Record<string, string> {
  const { browser, paths, install } = setting;
  const vars: Record<string, string> = {
    [BROWSER_DRIVER_ENV]: browser.driver,
    [BROWSER_SESSION_ENV]: browser.session,
    [BROWSER_PROFILE_ENV]: paths.profile,
    [BROWSER_CDP_ENV]: cdpUrl(browser),
    [STORAGE_STATE_ENV]: paths.storageState,
    PLAYWRIGHT_BROWSERS_PATH: install.browsersPath,
    PATH: [paths.bin, basePath].join(path.delimiter),
  };
  if (setting.url !== null) vars.PLAYWRIGHT_TEST_BASE_URL = setting.url;
  if (browser.driver === 'playwright') {
    Object.assign(vars, {
      PLAYWRIGHT_CLI_SESSION: browser.session,
      PWTEST_DAEMON_SESSION_DIR: paths.playwrightSessions,
      PWTEST_CLI_GLOBAL_CONFIG: paths.playwrightConfigHome,
      PLAYWRIGHT_MCP_BROWSER: 'chromium',
      PLAYWRIGHT_MCP_USER_DATA_DIR: paths.profile,
      PLAYWRIGHT_MCP_HEADLESS: setting.headed ? 'false' : 'true',
      PLAYWRIGHT_MCP_OUTPUT_DIR: paths.output,
    } satisfies Record<(typeof PLAYWRIGHT_VARIABLES)[number], string>);
    return vars;
  }
  Object.assign(vars, {
    AGENT_BROWSER_SESSION: browser.session,
    AGENT_BROWSER_SOCKET_DIR: paths.agentBrowserSockets,
    AGENT_BROWSER_PROFILE: paths.profile,
    AGENT_BROWSER_ARGS: `--remote-debugging-port=${String(browser.debugPort)}`,
    AGENT_BROWSER_SCREENSHOT_DIR: paths.output,
  } satisfies Record<(typeof AGENT_BROWSER_VARIABLES)[number], string>);
  if (install.headlessShell !== '') vars[EXECUTABLE_PATH_ENV] = install.headlessShell;
  if (browser.streamPort !== null) vars.AGENT_BROWSER_STREAM_PORT = String(browser.streamPort);
  // agent-browser closes an idle browser after an hour, and restarts it, page and session cookies lost, when a command
  // brings another timeout than it runs with. So only a browser that had this from its start gets it.
  if (setting.beside) vars.AGENT_BROWSER_IDLE_TIMEOUT_MS = '0';
  return vars;
}
