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
import type { ProjectConfig } from '../project/config.ts';
import { UsageError } from '../registry/refusal.ts';
import { runnerToken } from '../registry/screens.ts';
import type { Lane } from '../registry/types.ts';
import { stateDir } from '../registry/paths.ts';
import { shellQuote } from '../registry/format.ts';
import type { EnvDeps } from './deps.ts';
import { loansDir } from './loans.ts';

/** Maestro's root options that take a value (`App` in maestro-cli), so the word after one is not the subcommand. */
export const MAESTRO_VALUE_OPTIONS = ['-p', '--platform', '--host', '--port', '--driver-host-port', '--device', '--udid'];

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
  const { laneId } = lane;
  return `#!/bin/sh
# ${TOOL}: the patched Maestro, bound to lane ${laneId}'s device ${lane.device}.
maestro=${shellQuote(lane.maestro)}
device=${shellQuote(lane.device)}
evidence=${shellQuote(lane.evidence)}
runs=${shellQuote(lane.runs)}
loans=${shellQuote(lane.loans)}
prev=''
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
ours="$device"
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
if [ -n "$named" ] && [ -z "$mine" ]; then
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
    echo "${TOOL}: this maestro drives lane ${laneId}'s device $device, not $named. Drop --udid/--device, or run it from the worktree that holds $named." >&2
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
      run="$evidence/$(date -u +%Y%m%dT%H%M%SZ)-maestro-test-$$"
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

function writeExecutable(file: string, content: string): void {
  const temp = `${file}.${String(process.pid)}.tmp`;
  fs.writeFileSync(temp, content, { mode: 0o755 });
  fs.renameSync(temp, file);
}

/** The id the lane's Maestro drives, or why the lane can't have its own Maestro, as the problem and its fix. */
function maestroDevice(
  config: ProjectConfig | null,
  configProblem: string | null,
  lane: Lane,
): { device: string; platform: Platform } | { refusal: string } {
  if (configProblem !== null) return { refusal: configProblem };
  if (!config) {
    return {
      refusal: `no ${CONFIG_FILE} at or above ${lane.worktree} turns it on\nto fix: add ${CONFIG_FILE} with a driver block ("driver": {})`,
    };
  }
  if (!config.driver) return { refusal: `${config.file} has no driver block\nto fix: add "driver": {} to ${config.file}` };
  const held = lane.device;
  if (!held) {
    const fix =
      config.platform === null
        ? `${commandAnywhere()} up   (it brings the app up in this lane, which has the project's data only)`
        : `${commandAnywhere()} release, then ${commandAnywhere()} up`;
    return { refusal: `the lane holds no simulator or emulator\nto fix: ${fix}` };
  }
  if (held.platform !== 'android') return { device: held.id, platform: held.platform };
  if (held.serial === null) {
    return {
      refusal: `its emulator ${held.name} isn't running (adb has no serial for it)\nto fix: ${commandAnywhere()} release, then ${commandAnywhere()} up`,
    };
  }
  return { device: held.serial, platform: held.platform };
}

/** On a lane that holds an emulator, the folder of the SDK's adb; null on any other lane, or with no SDK found. */
function emulatorTools(env: NodeJS.ProcessEnv, lane: Lane): string | null {
  const sdk = lane.device?.platform === 'android' ? findAndroidSdk(env) : null;
  return sdk ? path.dirname(sdk.adb) : null;
}

/**
 * What a hook or `exec` needs to run `maestro` on the lane's device: our Maestro build first on PATH, bound to the
 * device, JDK 17, the device's runner token, and an adb: on a simulator one that fails fast, since Maestro lists adb
 * devices even when it drives iOS, and on an emulator the SDK's, with ANDROID_SERIAL naming the emulator. When the lane
 * can't have its own Maestro (an invalid config, no `driver` block, no running device), the `maestro` first on PATH
 * says why and runs nothing. `row` is the lane's row that holds the device, which its runner token goes by.
 */
export async function driverVariables(
  deps: Pick<EnvDeps, 'env' | 'toolchain' | 'log'>,
  config: ProjectConfig | null,
  lane: Lane,
  laneDirPath: string,
  configProblem: string | null = null,
  row: Pick<Lane, 'id' | 'token'> = lane,
): Promise<Record<string, string>> {
  const bin = path.join(laneDirPath, 'bin');
  const base = deps.env.PATH ?? '/usr/bin:/bin';
  const adb = emulatorTools(deps.env, lane);
  const target = maestroDevice(config, configProblem, lane);
  if ('refusal' in target) {
    fs.mkdirSync(bin, { recursive: true, mode: 0o700 });
    writeExecutable(path.join(bin, 'maestro'), refusingMaestro(lane.id, target.refusal));
    fs.rmSync(path.join(bin, 'adb'), { force: true });
    return { PATH: [bin, ...(adb === null ? [] : [adb]), base].join(path.delimiter), ...emulatorSerial(lane) };
  }
  const { device, platform } = target;
  const java = await deps.toolchain.findJava17(deps.env);
  if (!java) {
    throw new UsageError(
      'Maestro needs JDK 17, and none was found',
      `install it ('brew install openjdk@17'), or set JAVA_HOME to a JDK 17 home`,
    );
  }
  const maestro =
    deps.env[MAESTRO_OVERRIDE_ENV] ?? (await ensureMaestro({ env: { ...deps.env, JAVA_HOME: java.home }, log: deps.log })).binary;
  fs.mkdirSync(bin, { recursive: true, mode: 0o700 });
  writeExecutable(
    path.join(bin, 'maestro'),
    maestroShim({
      maestro,
      device,
      platform,
      laneId: lane.id,
      evidence: evidenceDir(laneDirPath),
      runs: maestroRunsDir(deps.env),
      loans: loansDir(laneDirPath),
    }),
  );
  if (platform === 'ios') writeExecutable(path.join(bin, 'adb'), '#!/bin/sh\nexit 1\n');
  else fs.rmSync(path.join(bin, 'adb'), { force: true });
  return {
    PATH: [bin, path.join(java.home, 'bin'), ...(adb === null ? [] : [adb]), base].join(path.delimiter),
    JAVA_HOME: java.home,
    [RUNNER_TOKEN_ENV]: runnerToken(stateDir(deps.env), row),
    MAESTRO_CLI_NO_ANALYTICS: '1',
    MAESTRO_DISABLE_UPDATE_CHECK: 'true',
    ...emulatorSerial(lane),
  };
}
