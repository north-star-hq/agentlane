import fs from 'node:fs';
import path from 'node:path';

const DEVICES_PAGE = path.join(import.meta.dirname, '..', '..', 'site', 'docs', 'devices.md');

export type PageScript = 'ui-tests.sh' | 'ui-test-shard.sh';

/** A script the devices page prints, as printed. */
export function pageScript(name: PageScript): string {
  const page = fs.readFileSync(DEVICES_PAGE, 'utf8');
  const fence = '```';
  const start = page.indexOf(`${fence}sh title="scripts/${name}"\n`);
  if (start < 0) throw new Error(`the devices page has no scripts/${name}`);
  const body = page.indexOf('\n', start) + 1;
  return page.slice(body, page.indexOf(fence, body));
}

/** Writes the devices page's two scripts into `dir/scripts`, the shard script replaced by `shard` when given. */
export function writePageScripts(dir: string, shard: string = pageScript('ui-test-shard.sh')): void {
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'scripts', 'ui-tests.sh'), pageScript('ui-tests.sh'), { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'scripts', 'ui-test-shard.sh'), shard, { mode: 0o755 });
}

/** Writes Maestro flows into `dir/.maestro`, by file name. */
export function writeFlows(dir: string, names: readonly string[]): void {
  fs.mkdirSync(path.join(dir, '.maestro'), { recursive: true });
  for (const name of names) fs.writeFileSync(path.join(dir, '.maestro', name), '- launchApp\n');
}

/**
 * The environment the fake test tools read: the folder they keep what they did in, the build each device needs, and the
 * device that runs that build already, as the lane's own does.
 */
export const STATE_ENV = 'PAGE_TOOLS_STATE';
export const BUILD_ENV = 'PAGE_TOOLS_BUILD';
export const READY_ENV = 'PAGE_TOOLS_READY';

/** Marks `app` as on `device` from its last use, in `$PAGE_TOOLS_STATE/apps/<device>`, which the fake tools read. */
export function placeApp(state: string, device: string, app: string): void {
  fs.mkdirSync(path.join(state, 'apps'), { recursive: true });
  fs.appendFileSync(path.join(state, 'apps', device), `${app}\n`);
}

/** Makes every uninstall on `device` fail, as when the device won't let the app go. */
export function blockUninstall(state: string, device: string): void {
  fs.mkdirSync(path.join(state, 'stuck'), { recursive: true });
  fs.writeFileSync(path.join(state, 'stuck', device), '');
}

/**
 * The lines of a fake tool's `uninstall`: it fails when the app isn't on the device, or `blockUninstall` blocked the
 * device; otherwise it takes the app off the device, adds its id to `$PAGE_TOOLS_STATE/uninstalled/<device>` and drops
 * what it installed there.
 */
function uninstalls(tool: string, device: string, app: string): string {
  return `if ! grep -qx "${app}" "$${STATE_ENV}/apps/${device}" 2>/dev/null; then echo "${tool}: ${app} is not installed on ${device}" >&2; exit 1; fi
  if [ -f "$${STATE_ENV}/stuck/${device}" ]; then echo "${tool}: ${app} could not be removed from ${device}" >&2; exit 1; fi
  grep -vx "${app}" "$${STATE_ENV}/apps/${device}" > "$${STATE_ENV}/apps/${device}.left"
  mv "$${STATE_ENV}/apps/${device}.left" "$${STATE_ENV}/apps/${device}"
  mkdir -p "$${STATE_ENV}/uninstalled"
  printf '%s\\n' "${app}" >> "$${STATE_ENV}/uninstalled/${device}"
  rm -f "$${STATE_ENV}/installed/${device}"
  exit 0`;
}

/**
 * `adb -s <serial> install [-r] <apk>` that writes the APK's text to `$PAGE_TOOLS_STATE/installed/<serial>`, and fails
 * when the APK isn't there; `adb -s <serial> shell pm list packages <package>` that lists it when `placeApp` put it on
 * the emulator; `adb -s <serial> uninstall <package>` as `uninstalls` says.
 */
export const FAKE_ADB = `#!/bin/sh
if [ "$1" != -s ]; then exit 1; fi
device=$2
case "$3" in
  install) ;;
  shell)
  if [ "$4 $5 $6" != "pm list packages" ]; then exit 1; fi
  grep -x "$7" "$${STATE_ENV}/apps/$device" 2>/dev/null | sed 's/^/package:/'
  exit 0 ;;
  uninstall)
  ${uninstalls('adb', '$device', '$4')} ;;
  *) exit 1 ;;
esac
shift 3
if [ "$1" = -r ]; then shift; fi
if [ ! -f "$1" ]; then echo "adb: $1: no such APK" >&2; exit 1; fi
mkdir -p "$${STATE_ENV}/installed"
cat "$1" > "$${STATE_ENV}/installed/$device"
`;

/**
 * `xcrun simctl install <udid> <app>` that writes the text of the app's bundle-id file to
 * `$PAGE_TOOLS_STATE/installed/<udid>`, and fails when the app isn't there; `xcrun simctl get_app_container <udid>
 * <bundle id>` that fails unless `placeApp` put the app on the simulator; `xcrun simctl uninstall <udid> <bundle id>`
 * as `uninstalls` says.
 */
export const FAKE_XCRUN = `#!/bin/sh
if [ "$1" != simctl ]; then exit 1; fi
case "$2" in
  install) ;;
  get_app_container)
  if grep -qx "$4" "$${STATE_ENV}/apps/$3" 2>/dev/null; then echo "/containers/$4"; exit 0; fi
  echo "xcrun: $4 is not installed on $3" >&2
  exit 2 ;;
  uninstall)
  ${uninstalls('xcrun', '$3', '$4')} ;;
  *) exit 1 ;;
esac
if [ ! -f "$4/bundle-id" ]; then echo "xcrun: $4 is not an app" >&2; exit 1; fi
mkdir -p "$${STATE_ENV}/installed"
cat "$4/bundle-id" > "$${STATE_ENV}/installed/$3"
`;

/**
 * `maestro --udid <device> test [--debug-output <dir>] <flows...>` that fails unless the device is $PAGE_TOOLS_READY or
 * has the build $PAGE_TOOLS_BUILD installed, and otherwise appends each flow it was given to
 * `$PAGE_TOOLS_STATE/ran/<device>`, one per line.
 */
export const FAKE_MAESTRO = `#!/bin/sh
device=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --udid) device=$2; shift 2 ;;
    --debug-output) shift 2 ;;
    test) shift ;;
    *) break ;;
  esac
done
if [ "$device" != "$${READY_ENV}" ] && [ "$(cat "$${STATE_ENV}/installed/$device" 2>/dev/null)" != "$${BUILD_ENV}" ]; then
  echo "maestro: the app is not installed on $device" >&2
  exit 1
fi
mkdir -p "$${STATE_ENV}/ran"
for flow in "$@"; do printf '%s\\n' "$flow" >> "$${STATE_ENV}/ran/$device"; done
`;

/** What the fake test tools did: the build installed on each device they installed one on, and the flows run on each, in order. */
export interface ToolsRecord {
  installed: Record<string, string>;
  ran: Record<string, string[]>;
}

function files(dir: string): string[] {
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

/** The app ids the fake test tools removed from each device, in order. */
export function uninstalled(state: string): Record<string, string[]> {
  const dir = path.join(state, 'uninstalled');
  return Object.fromEntries(
    files(dir).map(name => [name, fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean)]),
  );
}

export function toolsRecord(state: string): ToolsRecord {
  const installed: Record<string, string> = {};
  const ran: Record<string, string[]> = {};
  for (const name of files(path.join(state, 'installed')))
    installed[name] = fs.readFileSync(path.join(state, 'installed', name), 'utf8').trim();
  for (const name of files(path.join(state, 'ran')))
    ran[name] = fs
      .readFileSync(path.join(state, 'ran', name), 'utf8')
      .split('\n')
      .filter(Boolean);
  return { installed, ran };
}
