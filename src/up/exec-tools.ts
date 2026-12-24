import fs from 'node:fs';
import path from 'node:path';
import type { LaneBrowser } from '../browser/lane-browser.ts';
import { BROWSER_DRIVERS, type BrowserDriverName } from '../browser/kinds.ts';
import { isPhone, screenNames, UNTOUCHED } from '../driver/choose.ts';
import { RUNNER_TOKEN_ENV } from '../driver/maestro-child.ts';
import { findAndroidSdk } from '../devices/emulator.ts';
import { evidenceDir, EXEC_CALL_ENV } from '../hooks/env.ts';
import { CLI, TOOL } from '../name.ts';
import { commandAnywhere } from '../printed.ts';
import type { ProjectConfig } from '../project/config.ts';
import { STORAGE_STATE_ENV } from '../project/schema.ts';
import { shellQuote } from '../registry/format.ts';
import { stateDir } from '../registry/paths.ts';
import { runnerToken, type LaneScreen } from '../registry/screens.ts';
import type { EnvDeps } from './deps.ts';
import type { CommandLane } from './exec-lane.ts';
import { laneDir } from './lane-files.ts';
import {
  driverVariables,
  maestroBuild,
  maestroOff,
  maestroSettings,
  maestroVariables,
  NO_ADB,
  READ_MAESTRO_ARGUMENTS,
  refusingMaestro,
  writeExecutable,
} from './maestro-env.ts';

const DRIVER_CLI: Readonly<Record<BrowserDriverName, string>> = {
  playwright: 'playwright-cli',
  'agent-browser': 'agent-browser',
};
/** What a project's own Playwright tests take of a browser: its saved sign-in, the web app's URL and the pinned builds. */
const FOR_OWN_TESTS = [STORAGE_STATE_ENV, 'PLAYWRIGHT_TEST_BASE_URL', 'PLAYWRIGHT_BROWSERS_PATH'];
/** adb's options that take a value, and its commands that reach no phone. */
const ADB_VALUE_OPTIONS = ['-H', '-P', '-L', '-p', '--one-device'];
const ADB_WITHOUT_PHONE = ['devices', 'version', 'help', 'start-server', 'keygen', 'mdns', 'track-devices', 'host-features'];

/** The names in `some`, each once: two phones share one only where an older agentlane made the second. */
function namesOf(some: readonly LaneScreen[]): string[] {
  return [...new Set(some.map(s => s.name))];
}

// Gradle's device tasks split ANDROID_SERIAL at each comma, and end with "Connected device with serial '<it>' not found!":
// ConnectedDeviceProvider in https://dl.google.com/dl/android/maven2/com/android/tools/build/gradle/9.5.3/gradle-9.5.3-sources.jar
const NO_SERIAL = 'none - name the Android phone with';

/** The ANDROID_SERIAL of a command that got none of the lane's `android` phones: no phone's, and it says how to name one. */
export function noSerial(android: readonly LaneScreen[]): string {
  const named = namesOf(android).map(name => `--on ${name}`);
  return `${NO_SERIAL} ${CLI} exec ${named.join(' or ')}`;
}

/** Shell that takes the ANDROID_SERIAL of `noSerial` as none. */
const WITHOUT_NO_SERIAL = `case "\${ANDROID_SERIAL:-}" in "${NO_SERIAL}"*) unset ANDROID_SERIAL ;; esac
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
  return shellQuote(`${TOOL}: ${program} needs a name here: lane ${lane} has ${screenNames(some)}; ${UNTOUCHED}`);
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
}

/** The `maestro` of a command that named none of the lane's phones: it runs with the id of one, and otherwise refuses. */
function openMaestro(
  lane: string,
  maestro: string,
  phones: readonly LaneScreen[],
  reached: readonly (Reached & { shim: string; token: string })[],
): string {
  const cases = reached.map(
    ({ id, shim, token }) =>
      `  ${shellQuote(id)}) ${RUNNER_TOKEN_ENV}=${shellQuote(token)}; export ${RUNNER_TOKEN_ENV}; exec ${shellQuote(shim)} "$@" ;;\n`,
  );
  const ids = reached.map(({ name, id }) => [name, id] as const);
  const names = namesOf(phones);
  return `#!/bin/sh
# ${TOOL}: the patched Maestro, for a command that named none of the phones of lane ${lane}.
${WITHOUT_NO_SERIAL}${READ_MAESTRO_ARGUMENTS}case "$named" in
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
  const held = reached.map(({ id }) => shellQuote(id)).join('|');
  const names = namesOf(phones.filter(s => s.platform === 'android'));
  return `#!/bin/sh
# ${TOOL}: adb, for a command that named none of the phones of lane ${lane}.
${WITHOUT_NO_SERIAL}named="\${ANDROID_SERIAL:-}"
sub=''
value=''
for arg in "$@"; do
  if [ "$value" = serial ]; then named="$arg"; fi
  if [ -n "$value" ]; then value=''; continue; fi
  case "$arg" in
    -s) value=serial ;;
    -s?*) named="\${arg#-s}" ;;
    -d|-e|-t*) named='' ; case "$arg" in -t) value=other ;; esac ;;
    ${ADB_VALUE_OPTIONS.join('|')}) value=other ;;
    -*) ;;
    *) sub="$arg"; break ;;
  esac
done
case "$sub" in ''|${ADB_WITHOUT_PHONE.join('|')}) ${real} ;; esac
${held === '' ? '' : `case "$named" in ${held}) ${real} ;; esac\n`}if [ -n "$named" ]; then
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

/** The variables of a command that named none of several phones, or whose only phone was put away. */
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
  const reached = kept.flatMap(phone => {
    const device = phone.row.device;
    const id = device?.platform === 'android' ? device.serial : device?.id;
    return device && phone.name !== null && typeof id === 'string'
      ? [{ phone, id, name: phone.name, platform: device.platform }]
      : [];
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
  const { maestro, javaHome } = await maestroBuild(deps);
  const state = stateDir(deps.env);
  const bound = await Promise.all(
    reached.map(async ({ phone: { row, dir }, id, name }) => {
      const own = `${bin}-${row.id}`;
      await maestroVariables(deps, config, { ...row, id: lane.id }, { row, dir, bin: own, evidence, on: names ? name : null });
      return { name, id, shim: path.join(own, 'maestro'), token: runnerToken(state, row) };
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
  const { lane, phone, openPhones, bin, names, screens } = seen;
  const dir = laneDir(stateDir(deps.env), lane.id);
  if (bin === null) return driverVariables(deps, config, lane, dir, configProblem);
  const evidence = evidenceDir(dir);
  if (openPhones.length > 0) return openPhoneVariables(deps, config, seen, bin, evidence, configProblem);
  const row = phone?.row ?? lane;
  const on = names ? (phone?.name ?? null) : null;
  const place = { row, dir: phone?.dir ?? dir, bin, evidence, on };
  const vars = await maestroVariables(deps, config, lane, place, configProblem);
  const android = screens.filter(s => isPhone(s) && s.platform === 'android');
  if (phone?.name && lane.device?.platform === 'ios' && android.length > 0) {
    writeExecutable(path.join(bin, 'adb'), adbForIphone(lane.id, phone.name, android));
  }
  return vars;
}

/**
 * The browser's variables for a command under `exec`, whose drivers' CLIs are then in its own `bin`. Of several browsers
 * it named none of, it gets what the project's own Playwright tests take of the first, and CLIs that refuse.
 */
export function browserVariablesFor(
  { lane, openBrowsers, bin }: CommandLane,
  { vars, setting }: LaneBrowser,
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
  for (const driver of BROWSER_DRIVERS) {
    const cli = DRIVER_CLI[driver];
    const own = shellQuote(path.join(setting.paths.bin, cli));
    if (driver === setting.browser.driver) writeExecutable(path.join(bin, cli), `#!/bin/sh\nexec ${own} "$@"\n`);
    else fs.rmSync(path.join(bin, cli), { force: true });
  }
  return Object.fromEntries(Object.entries(vars).filter(([name]) => name !== 'PATH'));
}
