import fs from 'node:fs';
import path from 'node:path';
import { BROWSER_BINDINGS, BROWSER_SESSION_ENV } from '../browser/env.ts';
import type { LaneBrowser } from '../browser/lane-browser.ts';
import { BROWSER_DRIVERS, type BrowserDriverName } from '../browser/kinds.ts';
import { isPhone, screenNames, UNTOUCHED } from '../driver/choose.ts';
import { RUNNER_TOKEN_ENV } from '../driver/maestro-child.ts';
import { findAndroidSdk } from '../devices/emulator.ts';
import { evidenceDir, EXEC_CALL_ENV } from '../hooks/env.ts';
import { TOOL } from '../name.ts';
import { commandAnywhere } from '../printed.ts';
import type { ProjectConfig } from '../project/config.ts';
import { STORAGE_STATE_ENV } from '../project/schema.ts';
import { shellQuote } from '../registry/format.ts';
import { lanesRoot, stateDir } from '../registry/paths.ts';
import { runnerToken, type LaneScreen } from '../registry/screens.ts';
import type { EnvDeps } from './deps.ts';
import type { CommandLane, CommandPhone } from './exec-lane.ts';
import { laneDir } from './lane-files.ts';
import { loansDir } from './loans.ts';
import {
  driverVariables,
  maestroBuild,
  maestroOff,
  maestroSettings,
  maestroVariables,
  NO_ADB,
  READ_LENT,
  READ_MAESTRO_ARGUMENTS,
  refusingMaestro,
  writeExecutable,
} from './maestro-env.ts';
import { namesOf, NO_PHONE_PATTERN } from './no-phone.ts';
import { usePhoneInShell } from './phone-use.ts';

const DRIVER_CLI: Readonly<Record<BrowserDriverName, string>> = {
  playwright: 'playwright-cli',
  'agent-browser': 'agent-browser',
};
/** What a project's own Playwright tests take of a browser: its saved sign-in, the web app's URL and the pinned builds. */
const FOR_OWN_TESTS = [STORAGE_STATE_ENV, 'PLAYWRIGHT_TEST_BASE_URL', 'PLAYWRIGHT_BROWSERS_PATH'];
/** adb's options that take a value, and its commands that reach no phone. */
const ADB_VALUE_OPTIONS = ['-H', '-P', '-L', '-p', '--one-device'];
const ADB_WITHOUT_PHONE = ['devices', 'version', 'help', 'start-server', 'keygen', 'mdns', 'track-devices', 'host-features'];

/** Shell that takes a serial or an id that stands for no phone as none. */
const WITHOUT_NO_PHONE = `case "$named" in ${NO_PHONE_PATTERN}) named='' ;; esac
`;

/** Reads the arguments of an `adb`: the phone `named`, the option it `picks` one with in place of a name, and the `sub` command. */
const READ_ADB_ARGUMENTS = `named="\${ANDROID_SERIAL:-}"
picks=''
sub=''
value=''
for arg in "$@"; do
  if [ "$value" = serial ]; then named="$arg"; fi
  if [ -n "$value" ]; then value=''; continue; fi
  case "$arg" in
    -s) value=serial ;;
    -s?*) named="\${arg#-s}" ;;
    -d|-e|-t*) named=''; picks="$arg"; case "$arg" in -t) value=other ;; esac ;;
    ${ADB_VALUE_OPTIONS.join('|')}) value=other ;;
    -*) ;;
    *) sub="$arg"; break ;;
  esac
done
${WITHOUT_NO_PHONE}case "\${ANDROID_SERIAL:-}" in ${NO_PHONE_PATTERN}) unset ANDROID_SERIAL ;; esac
`;

/** Shell that refuses with `problem`, and says to run the command again for each of `names`. */
function refuses(problem: string, names: readonly string[]): string {
  return `start=${shellQuote(`${commandAnywhere()} exec`)}
command='<command>'
if [ -n "\${${EXEC_CALL_ENV}:-}" ]; then
  start="\${${EXEC_CALL_ENV}%%
*}"
  command="\${${EXEC_CALL_ENV}#*
}"
fi
{
  printf '%s\\n' ${problem}
  echo 'to fix: ${names.length === 1 ? `run it for ${names.join('')}` : 'say which one'}:'
  for on in ${names.join(' ')}; do printf '  %s --on %s -- %s\\n' "$start" "$on" "$command"; done
} >&2
exit 2
`;
}

function needsName(program: string, lane: string, some: readonly LaneScreen[]): string {
  const what = some.length === 1 ? 'got no phone here' : 'needs a name here';
  return shellQuote(`${TOOL}: ${program} ${what}: lane ${lane} has ${screenNames(some)}; ${UNTOUCHED}`);
}

/** The problem of a call that names a phone the lane doesn't hold, for shell in which `named` is that phone's id. */
function notHeld(program: string, lane: string, ids: readonly (readonly [string, string])[]): string {
  const held = ids.length === 0 ? 'none that runs' : ids.map(([name, id]) => `${name} (${id})`).join(' and ');
  return `"${TOOL}: ${program} was told to use $named, and lane ${lane} has ${held}; ${UNTOUCHED}"`;
}

interface Reached {
  name: string;
  /** The id Maestro and adb know it by. */
  id: string;
  /** Shell that notes, for a program of that name, that it is at work on the phone. */
  uses: (program: string) => string;
}

/** What `Reached.uses` is for the phone `name` on row `row`: nothing for an iPhone, which is never put away. */
function usesOf(state: string, lane: string, { row, name, platform }: { row: string; name: string; platform: string }) {
  if (platform !== 'android') return () => '';
  return (program: string) => {
    const leaving = `${TOOL}: ${name} of lane ${lane} is being put away; ${UNTOUCHED}`;
    return usePhoneInShell(state, row, `${program} under exec`, refuses(shellQuote(leaving), [name]));
  };
}

/** The `maestro` of a command that named none of the lane's phones: it runs with the id of one, and otherwise refuses. */
function openMaestro(
  lane: string,
  maestro: string,
  phones: readonly LaneScreen[],
  reached: readonly (Reached & { shim: string; token: string })[],
): string {
  const cases = reached.map(
    ({ id, shim, token, uses }) =>
      `  ${shellQuote(id)}) ${uses('maestro')}${RUNNER_TOKEN_ENV}=${shellQuote(token)}; export ${RUNNER_TOKEN_ENV}; exec ${shellQuote(shim)} "$@" ;;\n`,
  );
  const ids = reached.map(({ name, id }) => [name, id] as const);
  const names = namesOf(phones);
  return `#!/bin/sh
# ${TOOL}: the patched Maestro, for a command that named none of the phones of lane ${lane}.
${READ_MAESTRO_ARGUMENTS}${WITHOUT_NO_PHONE}case "$named" in
${cases.join('')}  '') case "$sub" in ''|check-syntax) exec ${shellQuote(maestro)} "$@" ;; esac ;;
esac
if [ -n "$named" ]; then
  ${refuses(notHeld('maestro', lane, ids), names)}fi
${refuses(needsName('maestro', lane, phones), names)}`;
}

/** The SDK's `adb` for a command that named none of the lane's phones: it runs with the serial of one, and otherwise refuses. */
function openAdb(lane: string, adb: string | null, phones: readonly LaneScreen[], reached: readonly Reached[]): string {
  const real =
    adb === null ? `echo '${TOOL}: no Android SDK was found, so there is no adb' >&2; exit 1` : `exec ${shellQuote(adb)} "$@"`;
  const held = reached.map(({ id, uses }) => `  ${shellQuote(id)}) ${uses('adb')}${real} ;;\n`).join('');
  const names = namesOf(phones.filter(s => s.platform === 'android'));
  return `#!/bin/sh
# ${TOOL}: adb, for a command that named none of the phones of lane ${lane}.
${READ_ADB_ARGUMENTS}case "$sub" in ''|${ADB_WITHOUT_PHONE.join('|')}) ${real} ;; esac
${held === '' ? '' : `case "$named" in\n${held}esac\n`}if [ -n "$named" ]; then
  ${refuses(
    notHeld(
      'adb',
      lane,
      reached.map(({ name, id }) => [name, id]),
    ),
    names,
  )}fi
${refuses(needsName('adb', lane, phones), names)}`;
}

/**
 * The `adb` of a command for an iPhone in a lane that has an Android phone too. It fails like the one of a lane without,
 * and says so for anything but the calls Maestro makes to look for Android phones.
 */
function adbForIphone(lane: string, on: string, android: readonly LaneScreen[]): string {
  return `#!/bin/sh
case "\${1:-}" in ''|${ADB_WITHOUT_PHONE.join('|')}) exit 1 ;; esac
${refuses(shellQuote(`${TOOL}: this command is for ${on} of lane ${lane}, which adb can't reach; ${UNTOUCHED}`), namesOf(android))}`;
}

/**
 * The SDK's `adb` for a command that is for one of the lane's several phones: it reaches that one, or one lent to the
 * command under `exec --devices`, and refuses the serial of any other. `others` are the lane's others that run Android.
 */
function aimedAdb(
  lane: string,
  adb: string,
  { on, serial, loans }: { on: string; serial: string; loans: string },
  others: readonly LaneScreen[],
): string {
  const problem = (told: string) =>
    `"${TOOL}: adb was told to use ${told}, and this command is for ${on} of lane ${lane}, ${serial}; ${UNTOUCHED}"`;
  return `#!/bin/sh
# ${TOOL}: adb, for a command that is for ${on} of lane ${lane}.
device=${shellQuote(serial)}
loans=${shellQuote(loans)}
${READ_ADB_ARGUMENTS}case "$sub" in ''|${ADB_WITHOUT_PHONE.join('|')}) exec ${shellQuote(adb)} "$@" ;; esac
${READ_LENT}if [ -n "$mine" ]; then exec ${shellQuote(adb)} "$@"; fi
if [ -z "$named$picks" ]; then
  ANDROID_SERIAL="$device"
  export ANDROID_SERIAL
  exec ${shellQuote(adb)} "$@"
fi
{
  if [ -n "$named" ]; then printf '%s\\n' ${problem('$named')}; else printf '%s\\n' ${problem('whatever $picks picks')}; fi
  echo 'to fix: leave out what picks a phone, since adb is for ${on} here'
${
  others.length === 0
    ? ''
    : `  echo 'or run the command for another:'\n${namesOf(others)
        .map(name => `  printf '%s\\n' ${shellQuote(`  ${commandAnywhere()} exec --on ${name} -- <command>`)}\n`)
        .join('')}`
}} >&2
exit 2
`;
}

/** The variables of a command that named none of several phones, or whose only phone is not there. */
async function openPhoneVariables(
  deps: EnvDeps,
  config: ProjectConfig | null,
  { lane, openPhones, kept, names }: CommandLane,
  bin: string,
  evidence: string,
  configProblem: string | null,
): Promise<Record<string, string>> {
  const base = deps.env.PATH ?? '/usr/bin:/bin';
  const android = openPhones.filter(s => s.platform === 'android');
  const sdk = android.length > 0 ? findAndroidSdk(deps.env) : null;
  fs.mkdirSync(bin, { recursive: true, mode: 0o700 });
  const state = stateDir(deps.env);
  const reached = kept.flatMap(phone => {
    const { row, name } = phone;
    const id = row.device?.platform === 'android' ? row.device.serial : row.device?.id;
    if (!row.device || name === null || typeof id !== 'string') return [];
    const { platform } = row.device;
    return [{ phone, id, name, platform, uses: usesOf(state, lane.id, { row: row.id, name, platform }) }];
  });
  const adb = openAdb(
    lane.id,
    sdk?.adb ?? null,
    openPhones,
    reached.filter(r => r.platform === 'android'),
  );
  writeExecutable(path.join(bin, 'adb'), android.length > 0 ? adb : NO_ADB);
  const tools = sdk ? [path.dirname(sdk.adb)] : [];
  const off = maestroOff(config, configProblem, lane.worktree);
  if (off !== null) {
    writeExecutable(path.join(bin, 'maestro'), refusingMaestro(lane.id, off));
    return { PATH: [bin, ...tools, base].join(path.delimiter) };
  }
  if (reached.length === 0 && !names) {
    const shim = `#!/bin/sh\n${refuses(needsName('maestro', lane.id, openPhones), namesOf(openPhones))}`;
    writeExecutable(path.join(bin, 'maestro'), shim);
    return { PATH: [bin, ...tools, base].join(path.delimiter) };
  }
  const { maestro, javaHome } = await maestroBuild(deps);
  const bound = await Promise.all(
    reached.map(async ({ phone: { row, dir }, id, name, uses }) => {
      const own = `${bin}-${row.id}`;
      await maestroVariables(deps, config, { ...row, id: lane.id }, { row, dir, bin: own, evidence, on: names ? name : null });
      return { name, id, uses, shim: path.join(own, 'maestro'), token: runnerToken(state, row) };
    }),
  );
  writeExecutable(path.join(bin, 'maestro'), openMaestro(lane.id, maestro, openPhones, bound), 0o700);
  return { PATH: [bin, path.join(javaHome, 'bin'), ...tools, base].join(path.delimiter), ...maestroSettings(javaHome) };
}

/** What a command under `exec` needs to run `maestro` and `adb` on the phone it got, or to be refused where it got none. */
export async function phoneVariables(
  deps: EnvDeps,
  config: ProjectConfig | null,
  seen: CommandLane,
  configProblem: string | null,
): Promise<Record<string, string>> {
  const { lane, phone, openPhones, bin, names } = seen;
  const dir = laneDir(stateDir(deps.env), lane.id);
  if (bin === null) return driverVariables(deps, config, lane, dir, configProblem);
  const evidence = evidenceDir(dir);
  if (openPhones.length > 0) return openPhoneVariables(deps, config, seen, bin, evidence, configProblem);
  const row = phone?.row ?? lane;
  const on = names ? (phone?.name ?? null) : null;
  const place = { row, dir: phone?.dir ?? dir, bin, evidence, on, adb: phone && ownAdb(deps, seen, phone) };
  return maestroVariables(deps, config, lane, place, configProblem);
}

/** The `adb` of a command that is for `phone`, in a lane where it could reach another; null where the usual one does. */
function ownAdb(deps: EnvDeps, { lane, screens }: CommandLane, { name, dir }: CommandPhone): string | null {
  const phones = screens.filter(isPhone);
  const others = phones.filter(s => s.platform === 'android' && s.name !== name);
  const device = lane.device;
  if (name === null || phones.length < 2 || !device) return null;
  if (device.platform === 'ios') return others.length > 0 ? adbForIphone(lane.id, name, others) : null;
  const sdk = findAndroidSdk(deps.env);
  if (sdk === null || device.serial === null) return null;
  return aimedAdb(lane.id, sdk.adb, { on: name, serial: device.serial, loans: loansDir(dir) }, others);
}

/** The caller's environment for a command that isn't for what an `exec` around this one is for: without what that one set. */
export function withoutOuter(
  env: NodeJS.ProcessEnv,
  state: string,
  { bin, browser, openBrowsers }: CommandLane,
): NodeJS.ProcessEnv {
  const own = openBrowsers.length === 0 ? browser?.browser?.session : undefined;
  const otherBrowser = env[STORAGE_STATE_ENV] !== undefined && (own === undefined || env[BROWSER_SESSION_ENV] !== own);
  if (bin === null && !otherBrowser) return env;
  const lanes = `${lanesRoot(state)}${path.sep}`;
  const dropped = [...(bin === null ? [] : [RUNNER_TOKEN_ENV]), ...(otherBrowser ? BROWSER_BINDINGS : [])];
  const kept = Object.fromEntries(Object.entries(env).filter(([name]) => !dropped.includes(name)));
  const { PATH } = env;
  if (PATH === undefined) return kept;
  const folders = PATH.split(path.delimiter).filter(folder => !folder.startsWith(lanes));
  return { ...kept, PATH: folders.join(path.delimiter) };
}

/**
 * The browser's variables for a command under `exec`, whose drivers' CLIs are then in its own `bin`. Of several browsers
 * it named none of, it gets what the project's own Playwright tests take of the first, and CLIs that refuse. The CLI of a
 * driver that isn't its browser's refuses too, once it named the browser or the lane has another.
 */
export function browserVariablesFor(
  { lane, openBrowsers, bin, screens }: CommandLane,
  { vars, setting }: LaneBrowser,
  named: LaneScreen | null,
): Record<string, string> {
  if (bin === null) return vars;
  fs.mkdirSync(bin, { recursive: true, mode: 0o700 });
  if (openBrowsers.length > 0) {
    for (const driver of BROWSER_DRIVERS) {
      const cli = DRIVER_CLI[driver];
      const text = `#!/bin/sh\n${refuses(needsName(cli, lane.id, openBrowsers), namesOf(openBrowsers))}`;
      writeExecutable(path.join(bin, cli), text);
    }
    return Object.fromEntries(Object.entries(vars).filter(([name]) => FOR_OWN_TESTS.includes(name)));
  }
  const browsers = screens.filter(s => !isPhone(s));
  const mine = browsers.find(s => s.row.browser?.session === setting.browser.session);
  const refusesOther = browsers.length > 1 || (named !== null && !isPhone(named));
  for (const driver of BROWSER_DRIVERS) {
    const cli = DRIVER_CLI[driver];
    const own = shellQuote(path.join(setting.paths.bin, cli));
    if (driver === setting.browser.driver) writeExecutable(path.join(bin, cli), `#!/bin/sh\nexec ${own} "$@"\n`);
    else if (refusesOther) {
      const theirs = browsers.filter(s => s.row.browser?.driver === driver);
      const problem = `${TOOL}: ${cli} doesn't drive ${mine?.name ?? 'the browser'} of lane ${lane.id}, whose driver is ${setting.browser.driver}; ${UNTOUCHED}`;
      const use = `to fix: use ${DRIVER_CLI[setting.browser.driver]}`;
      writeExecutable(
        path.join(bin, cli),
        theirs.length > 0
          ? `#!/bin/sh\n${refuses(shellQuote(problem), namesOf(theirs))}`
          : `#!/bin/sh\nprintf '%s\\n' ${shellQuote(problem)} ${shellQuote(use)} >&2\nexit 2\n`,
      );
    } else fs.rmSync(path.join(bin, cli), { force: true });
  }
  return Object.fromEntries(Object.entries(vars).filter(([name]) => name !== 'PATH'));
}
