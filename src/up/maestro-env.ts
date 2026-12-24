import fs from 'node:fs';
import path from 'node:path';
import { RUNNER_TOKEN_ENV } from '../driver/maestro-child.ts';
import { ensureMaestro, MAESTRO_OVERRIDE_ENV } from '../driver/install.ts';
import { maestroRunsDir } from '../driver/maestro-runs.ts';
import { DEVICES_ENV, emulatorSerial, evidenceDir, LOAN_ENV } from '../hooks/env.ts';
import { CONFIG_FILE, TOOL } from '../name.ts';
import { commandAnywhere } from '../printed.ts';
import type { Platform } from '../devices/backend.ts';
import { findAndroidSdk } from '../devices/emulator.ts';
import { declaredPlatforms, type ProjectConfig } from '../project/config.ts';
import { WEB_PLATFORM } from '../project/schema.ts';
import { UsageError } from '../registry/refusal.ts';
import { runnerToken } from '../registry/screens.ts';
import type { Lane } from '../registry/types.ts';
import { stateDir } from '../registry/paths.ts';
import { shellQuote } from '../registry/format.ts';
import type { EnvDeps } from './deps.ts';
import { loansDir } from './loans.ts';
import { upForRowAnywhere } from './up-command.ts';

/** The `adb` of a command for a simulator. */
export const NO_ADB = '#!/bin/sh\nexit 1\n';

/** Maestro's root options that take a value (`App` in maestro-cli), so the word after one is not the subcommand. */
export const MAESTRO_VALUE_OPTIONS = ['-p', '--platform', '--host', '--port', '--driver-host-port', '--device', '--udid'];

/** Reads the arguments of a `maestro`: the device `named`, the `sub` command and its place `at`, and any folder for output. */
export const READ_MAESTRO_ARGUMENTS = `prev=''
named=''
output=''
value=''
sub=''
at=0
i=0
for arg in "$@"; do
  i=$((i + 1))
  case "$prev" in --udid|--device) named="$arg" ;; esac
  case "$arg" in
    --udid=*|--device=*) named="\${arg#*=}" ;;
    --debug-output|--debug-output=*|--test-output-dir|--test-output-dir=*) output=given ;;
  esac
  prev="$arg"
  if [ -n "$sub" ]; then continue; fi
  if [ -n "$value" ]; then value=''; continue; fi
  case "$arg" in
    ${MAESTRO_VALUE_OPTIONS.join('|')}) value=1 ;;
    -*) ;;
    *) sub="$arg"; at=$i ;;
  esac
done
`;

/**
 * Shell that finds whether the phone `named` is `mine`: the `device` itself, or one lent to the command under
 * `exec --devices` whose loan, a file in `loans`, is live. `ours` is all of them.
 */
export const READ_LENT = `ours="$device"
loan="\${${LOAN_ENV}:-}"
if [ -z "$named" ] || [ "$named" = "$device" ]; then loan=''; fi
case "$loan" in
  ''|*[!0-9a-f]*) ;;
  *)
    if [ -f "$loans/$loan" ] && { read -r holder; read -r since; read -r lent; } < "$loans/$loan"; then
      case "$holder" in
        ''|*[!0-9]*) ;;
        *)
          now=$(LC_ALL=C TZ=UTC ps -o stat=,lstart= -p "$holder" 2>/dev/null | tr -s ' ')
          now="\${now# }"
          now="\${now% }"
          case "$now" in
            ''|Z*) ;;
            *) if [ "\${now#* }" = "$since" ]; then ours="$lent"; fi ;;
          esac
          ;;
      esac
    fi
    ;;
esac
mine=''
case "$named" in
  *,*) ;;
  *) case ",$ours," in *",$named,"*) mine=1 ;; esac ;;
esac
`;

export interface LaneMaestro {
  /** Our Maestro build. */
  maestro: string;
  /** The id Maestro knows the lane's device by: a simulator's UDID or an emulator's adb serial. */
  device: string;
  platform: Platform;
  laneId: string;
  evidence: string;
  runs: string;
  /** The lane's loans folder, where `exec --devices` records the devices it lends a command while the loan lasts. */
  loans: string;
  /** What the lane calls the device, in a lane whose calls need names; what a test leaves is then named for it. */
  on?: string | null;
}

/**
 * The lane's `maestro`: our build, bound to the lane's device, and under `exec --devices` to the simulators or
 * emulators lent to the command too, for as long as the loan AGENTLANE_LOAN names is live: its file is in the lane's
 * loans folder and the `exec` holding it still runs. `maestro mcp` takes its device from each tool call, so it can't
 * be bound, and is refused. Unless the caller names its own output folder, `maestro test` writes its output into the
 * lane's evidence folder, which outlives release: `<stamp>-maestro-test-<pid>` when the test passes and
 * `<stamp>-maestro-test-<pid>-failed` when it fails. Each run in it is linked into `runs`, where Maestro would have
 * written it, so tooling that reads Maestro's own folder finds it there too.
 */
export function maestroShim(lane: LaneMaestro): string {
  const { laneId, on = null } = lane;
  const label = on === null ? '' : `${on}-`;
  const drives = on === null ? `lane ${laneId}'s device $device` : `${on} of lane ${laneId}, $device`;
  const others =
    on === null ? 'run it from the worktree that holds $named' : 'if the lane has $named, run the command for it with exec --on';
  return `#!/bin/sh
# ${TOOL}: the patched Maestro, bound to lane ${laneId}'s device ${lane.device}.
maestro=${shellQuote(lane.maestro)}
device=${shellQuote(lane.device)}
evidence=${shellQuote(lane.evidence)}
runs=${shellQuote(lane.runs)}
loans=${shellQuote(lane.loans)}
${READ_MAESTRO_ARGUMENTS}${READ_LENT}if [ -n "$named" ] && [ -z "$mine" ]; then
  if [ "$ours" != "$device" ]; then
    echo "${TOOL}: this maestro drives lane ${laneId}'s ${lane.platform === 'ios' ? 'simulators' : 'emulators'} in ${DEVICES_ENV}, $ours, not $named. Name one of them with --udid, or drop --udid/--device for the lane's own." >&2
    exit 2
  fi
  ended=''
  case "$named" in
    *,*) ;;
    *) case "\${${DEVICES_ENV}:-}" in "$device",*) case ",$${DEVICES_ENV}," in *",$named,"*) ended=1 ;; esac ;; esac ;;
  esac
  if [ -n "$ended" ]; then
    echo "${TOOL}: $named was lent to the run on lane ${laneId} that started this command, and that run has given it back. This maestro drives lane ${laneId}'s device $device now; drop --udid/--device." >&2
  else
    echo "${TOOL}: this maestro drives ${drives}, not $named. Drop --udid/--device, or ${others}." >&2
  fi
  exit 2
fi
if [ "$sub" = mcp ]; then
  printf '%s\\n' "${TOOL}: maestro mcp takes its device from each tool call, so it can't be held to lane ${laneId}'s device $device. The look, run and screenshot commands drive the same device from a shell, and this is the lane's own MCP server: "${shellQuote(`${commandAnywhere()} mcp`)} >&2
  exit 2
fi
run=''
if [ -z "$output" ] && [ "$sub" = test ]; then
  i=0
  for arg in "$@"; do
    i=$((i + 1))
    if [ "$i" -eq 1 ]; then set --; fi
    set -- "$@" "$arg"
    if [ "$i" -eq "$at" ]; then
      run="$evidence/$(date -u +%Y%m%dT%H%M%SZ)-${label}maestro-test-$$"
      set -- "$@" --debug-output "$run-failed"
    fi
  done
fi
if [ -z "$named" ]; then set -- --udid "$device" "$@"; fi
if [ -z "$run" ]; then exec "$maestro" "$@"; fi
kept="$run-failed"
mkdir -p "$kept"
"$maestro" "$@"
code=$?
if [ -z "$(ls -A "$kept")" ]; then
  rmdir "$kept"
  if [ "$code" -ne 0 ]; then echo "${TOOL}: maestro test exited $code before it wrote any output" >&2; fi
  exit "$code"
fi
if [ "$code" -eq 0 ] && [ ! -e "$run" ] && mv "$kept" "$run"; then kept="$run"; fi
linked=''
for made in "$kept"/.maestro/tests/*; do
  if [ ! -d "$made" ]; then continue; fi
  name="\${made##*/}"
  if [ -e "$runs/$name" ] || [ -L "$runs/$name" ]; then name="$name-$$"; fi
  if mkdir -p "$runs" 2>/dev/null && ln -s "$made" "$runs/$name" 2>/dev/null; then linked="$linked $runs/$name"; fi
done
if [ -n "$linked" ]; then linked="; linked where Maestro writes its runs:$linked"; fi
if [ "$code" -eq 0 ]; then
  echo "${TOOL}: maestro test passed; its output, takeScreenshot files included, is kept (after release too) in $kept$linked" >&2
else
  echo "${TOOL}: maestro test exited $code; its debug output is kept (after release too) in $kept$linked" >&2
fi
exit "$code"
`;
}

/** A `maestro` for a lane that has none of its own: it says why and exits 2, so no other Maestro on PATH runs. */
export function refusingMaestro(laneId: string, reason: string): string {
  return `#!/bin/sh
# ${TOOL}: lane ${laneId} has no Maestro of its own.
printf '%s\\n' ${shellQuote(`${TOOL}: maestro is off in lane ${laneId}, because ${reason}`)} >&2
exit 2
`;
}

export function writeExecutable(file: string, content: string, mode = 0o755): void {
  const temp = `${file}.${String(process.pid)}.tmp`;
  fs.writeFileSync(temp, content, { mode });
  fs.renameSync(temp, file);
}

/** Why no phone of the lane can have its own Maestro, as the problem and its fix; null when one can. */
export function maestroOff(config: ProjectConfig | null, configProblem: string | null, worktree: string): string | null {
  if (configProblem !== null) return configProblem;
  if (!config) {
    return `no ${CONFIG_FILE} at or above ${worktree} turns it on\nto fix: add ${CONFIG_FILE} with a driver block ("driver": {})`;
  }
  return config.driver ? null : `${config.file} has no driver block\nto fix: add "driver": {} to ${config.file}`;
}

/** What to do for a lane without a phone, which keeps its servers and its data. */
function phoneFix(config: ProjectConfig): string {
  if (config.platform === null) {
    return `${commandAnywhere()} up   (it brings the app up in this lane, which has the project's data only)`;
  }
  const platform = [config.platform, ...declaredPlatforms(config)].find(p => p !== WEB_PLATFORM);
  const add = platform === undefined ? `add the phone app to ${config.file}, then ` : '';
  return `${add}${commandAnywhere()} up --platform ${platform ?? 'ios'}   (it brings a phone up in this lane, whose servers and data stay)`;
}

/** The id the lane's Maestro drives, or why the lane can't have its own Maestro, as the problem and its fix. */
function maestroDevice(
  config: ProjectConfig | null,
  configProblem: string | null,
  lane: Lane,
  up: () => string,
): { device: string; platform: Platform } | { refusal: string } {
  const off = maestroOff(config, configProblem, lane.worktree);
  if (off !== null || !config) return { refusal: off ?? '' };
  const held = lane.device;
  if (!held) return { refusal: `the lane holds no simulator or emulator\nto fix: ${phoneFix(config)}` };
  if (held.platform !== 'android') return { device: held.id, platform: held.platform };
  if (held.serial === null) {
    return {
      refusal: `its emulator ${held.name} isn't running (adb has no serial for it)\nto fix: ${up()}   (it starts it again, and the lane's servers and data stay)`,
    };
  }
  return { device: held.serial, platform: held.platform };
}

/** On a lane that holds an emulator, the folder of the SDK's adb; null on any other lane, or with no SDK found. */
function emulatorTools(env: NodeJS.ProcessEnv, lane: Lane): string | null {
  const sdk = lane.device?.platform === 'android' ? findAndroidSdk(env) : null;
  return sdk ? path.dirname(sdk.adb) : null;
}

/** Our Maestro build, installed if it must be, and the JDK 17 it runs on. */
export async function maestroBuild(
  deps: Pick<EnvDeps, 'env' | 'toolchain' | 'log'>,
): Promise<{ maestro: string; javaHome: string }> {
  const java = await deps.toolchain.findJava17(deps.env);
  if (!java) {
    throw new UsageError(
      'Maestro needs JDK 17, and none was found',
      `install it ('brew install openjdk@17'), or set JAVA_HOME to a JDK 17 home`,
    );
  }
  const override = deps.env[MAESTRO_OVERRIDE_ENV];
  const env = { ...deps.env, JAVA_HOME: java.home };
  return { maestro: override ?? (await ensureMaestro({ env, log: deps.log })).binary, javaHome: java.home };
}

/** What Maestro needs of the environment beside its PATH, whichever phone it drives. */
export function maestroSettings(javaHome: string): Record<string, string> {
  return { JAVA_HOME: javaHome, MAESTRO_CLI_NO_ANALYTICS: '1', MAESTRO_DISABLE_UPDATE_CHECK: 'true' };
}

/** The phone a `maestro` is bound to, and where its files are. */
export interface MaestroPlace {
  /** The row that holds the phone, whose runner token its Maestro takes. */
  row: Pick<Lane, 'id' | 'token'>;
  /** The folder of that row, with the loans made to it. */
  dir: string;
  /** The folder the `maestro` is written to, which goes first on PATH. */
  bin: string;
  /** Where the lane keeps evidence. */
  evidence: string;
  /** What the lane calls the phone, in a lane whose calls need names. */
  on: string | null;
  /** The `adb` that goes first on PATH, in place of the SDK's for an emulator and of the one that fails for a simulator. */
  adb?: string | null;
}

/**
 * What a hook or `exec` needs to run `maestro` on the lane's device: our Maestro build first on PATH, bound to the
 * device, JDK 17, the device's runner token, and an adb: on a simulator one that fails fast, since Maestro lists adb
 * devices even when it drives iOS, and on an emulator the SDK's, with ANDROID_SERIAL naming the emulator. When the lane
 * can't have its own Maestro (an invalid config, no `driver` block, no running device), the `maestro` first on PATH
 * says why and runs nothing.
 */
export async function maestroVariables(
  deps: Pick<EnvDeps, 'env' | 'toolchain' | 'log'>,
  config: ProjectConfig | null,
  lane: Lane,
  { row, dir, bin, evidence, on, adb: ownAdb = null }: MaestroPlace,
  configProblem: string | null = null,
): Promise<Record<string, string>> {
  const base = deps.env.PATH ?? '/usr/bin:/bin';
  const adb = emulatorTools(deps.env, lane);
  const target = maestroDevice(config, configProblem, lane, () =>
    upForRowAnywhere(stateDir(deps.env), { ...lane, id: row.id }, 'phone'),
  );
  if ('refusal' in target) {
    fs.mkdirSync(bin, { recursive: true, mode: 0o700 });
    writeExecutable(path.join(bin, 'maestro'), refusingMaestro(lane.id, target.refusal));
    if (ownAdb === null) fs.rmSync(path.join(bin, 'adb'), { force: true });
    else writeExecutable(path.join(bin, 'adb'), ownAdb);
    return { PATH: [bin, ...(adb === null ? [] : [adb]), base].join(path.delimiter), ...emulatorSerial(lane) };
  }
  const { device, platform } = target;
  const { maestro, javaHome } = await maestroBuild(deps);
  fs.mkdirSync(bin, { recursive: true, mode: 0o700 });
  const runs = maestroRunsDir(deps.env);
  writeExecutable(
    path.join(bin, 'maestro'),
    maestroShim({ maestro, device, platform, laneId: lane.id, evidence, runs, loans: loansDir(dir), on }),
  );
  if (ownAdb !== null || platform === 'ios') writeExecutable(path.join(bin, 'adb'), ownAdb ?? NO_ADB);
  else fs.rmSync(path.join(bin, 'adb'), { force: true });
  return {
    PATH: [bin, path.join(javaHome, 'bin'), ...(adb === null ? [] : [adb]), base].join(path.delimiter),
    [RUNNER_TOKEN_ENV]: runnerToken(stateDir(deps.env), row),
    ...maestroSettings(javaHome),
    ...emulatorSerial(lane),
  };
}

/** The same for the phone in the lane's own row, or in the `row` beside it whose folder `dir` is, with its files there. */
export function driverVariables(
  deps: Pick<EnvDeps, 'env' | 'toolchain' | 'log'>,
  config: ProjectConfig | null,
  lane: Lane,
  dir: string,
  configProblem: string | null = null,
  row: Pick<Lane, 'id' | 'token'> = lane,
): Promise<Record<string, string>> {
  const place = { row, dir, bin: path.join(dir, 'bin'), evidence: evidenceDir(dir), on: null };
  return maestroVariables(deps, config, lane, place, configProblem);
}
