import { isPhone } from '../driver/choose.ts';
import { DEVICE_ENV } from '../hooks/env.ts';
import { CLI } from '../name.ts';
import type { LaneScreen } from '../registry/screens.ts';
import type { LaneInfo } from '../registry/types.ts';

/** What stands in a variable that names a phone when it names none starts with this. */
const NONE = 'none';
const REASON = `${NONE} - `;

/** The same for a shell's `case`; the first word alone is what a script that doesn't quote the variable passes on. */
export const NO_PHONE_PATTERN = `${NONE}|'${REASON}'*`;

/** Whether the value of such a variable names no phone, as `noPhoneVariables` gives it. */
export function namesNoPhone(value: string): boolean {
  return value === NONE || value.startsWith(REASON);
}

/** The names in `some`, each once: two phones share one only where an older agentlane made the second. */
export function namesOf(some: readonly Pick<LaneScreen, 'name'>[]): string[] {
  return [...new Set(some.map(s => s.name))];
}

function toName(what: string, some: readonly LaneScreen[]): string {
  const named = namesOf(some).map(name => `--on ${name}`);
  return `${REASON}name the ${what} with ${CLI} exec ${named.join(' or ')}`;
}

// Gradle's device tasks split ANDROID_SERIAL at each comma, and end with "Connected device with serial '<it>' not found!":
// ConnectedDeviceProvider in https://dl.google.com/dl/android/maven2/com/android/tools/build/gradle/9.5.3/gradle-9.5.3-sources.jar
/** The ANDROID_SERIAL of a command or hook that got none of the lane's phones that run Android. */
function noSerial(screens: readonly LaneScreen[]): string {
  const android = screens.filter(s => s.platform === 'android');
  return android.length > 0 ? toName('Android phone', android) : `${REASON}this lane has no Android phone`;
}

/**
 * What stands in for the phone a command or hook in a lane with several didn't get, so that a tool which picks one itself
 * when it is told of none finds none: no phone has it, and it says how to name one.
 */
export function noPhoneVariables(screens: readonly LaneScreen[], { device }: Pick<LaneInfo, 'device'>): Record<string, string> {
  const phones = screens.filter(isPhone);
  return {
    ...(device === null && phones.length > 0 ? { [DEVICE_ENV]: toName('phone', phones) } : {}),
    ...(device?.platform !== 'android' && (phones.length > 1 || phones.some(s => s.platform === 'android'))
      ? { ANDROID_SERIAL: noSerial(screens) }
      : {}),
  };
}

/** What tells a hook or a server of a lane with several phones that it is for no other than `lane` holds; nothing in any other lane. */
export function forNoOther(screens: readonly LaneScreen[], lane: Pick<LaneInfo, 'device'>): Record<string, string> {
  return screens.filter(isPhone).length < 2 ? {} : noPhoneVariables(screens, lane);
}
