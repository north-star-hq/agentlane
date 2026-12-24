import type { DeviceBackend, DeviceSpec } from '../devices/backend.ts';
import { CLI } from '../name.ts';
import { asMobile, type DeviceConfig, type ProjectPlatform } from '../project/config.ts';
import { listed, shellQuote } from '../registry/format.ts';
import { UsageError } from '../registry/refusal.ts';
import type { LaneScreen } from '../registry/screens.ts';
import type { ClaimedDevice } from '../registry/types.ts';
import { appOption, startIn, type Aim } from './aim.ts';
import type { EnvDeps } from './deps.ts';

/** How simctl's own identifiers of device types begin, which resolve beside the names. */
const SIMCTL_ID = 'com.apple.coresimulator.';

export type Phone = Pick<ClaimedDevice, 'platform' | 'name' | 'deviceType' | 'deviceTypeName' | 'runtime' | 'runtimeName'>;

/** The phone a lane has by a name, or the one it gave back when it was put away. */
export function phoneOf(screen: Pick<LaneScreen, 'row' | 'park' | 'platform'> | null | undefined): Phone | null {
  if (!screen || screen.platform === 'web') return null;
  return screen.row.device ?? screen.park?.restarts.device ?? null;
}

/** What a phone is made as again, for a record of it. */
export function typeOf({ platform, name, deviceType, deviceTypeName, runtime, runtimeName }: ClaimedDevice): Phone {
  return { platform, name, deviceType, deviceTypeName, runtime, runtimeName };
}

/** Refuses an `up` that names a device type for a phone the lane has as another. */
export function refuseOtherType(name: string, phone: Phone | null, asked: DeviceSpec): void {
  if (!phone || phone.deviceType === asked.deviceType) return;
  const { platform } = phone;
  const type = shellQuote(asked.deviceTypeName);
  throw new UsageError(
    `${name} is ${phone.name} (${phone.deviceTypeName}, ${phone.runtimeName}), not the ${asked.deviceTypeName} asked for; nothing was changed`,
    `to have both, give the new one a name of its own: ${CLI} up --platform ${platform} --on <name> --device-type ${platform === 'android' ? asked.deviceType : type}\nor ${CLI} release --on ${name}   (gives ${name} back and frees the name), then ask again`,
  );
}

function typeIn(backend: DeviceBackend, known: readonly string[], asked: string): string | undefined {
  const wanted = asked.trim().toLowerCase();
  const isId = backend.platform === 'ios' && wanted.startsWith(SIMCTL_ID);
  return isId ? asked : known.find(name => name.toLowerCase() === wanted);
}

/** What `--device-type` names on this machine, refused with the names there are when it names none. */
function specOf(backend: DeviceBackend, asked: string, runtime: string | undefined): DeviceSpec {
  const known = backend.deviceTypes({ runtime });
  const type = typeIn(backend, known, asked);
  if (type === undefined) {
    throw new UsageError(
      `this machine can't make a phone of the type '${asked}'; nothing was changed`,
      `pass --device-type with one of: ${known.join(', ')}`,
    );
  }
  return backend.resolveSpec({ deviceType: type, runtime });
}

/** What a phone the lane has by this name is made as again, also once the pool has it no more. */
function keptType(backend: DeviceBackend, { name, config }: Aim, phone: Phone): DeviceConfig {
  const { deviceType, runtime, platform } = phone;
  try {
    backend.resolveSpec({ deviceType, runtime });
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    throw new UsageError(
      `${name} is ${phone.name}, of the type ${phone.deviceTypeName} on ${phone.runtimeName}, which this machine can't make any more; nothing was changed`,
      `${CLI} release --on ${name}   (gives it back and frees the name; the lane keeps its servers and its data), then ${startIn(null, config.file)} up --platform ${platform} --on ${name}${appOption(config, name)}`,
    );
  }
  return { type: deviceType, runtime, strict: true };
}

export interface Typed {
  aim: Aim;
  /** The type `--device-type` names; null without one. */
  asked: DeviceSpec | null;
}

/** What `up` recorded of the phone an `up` is for. */
export interface KnownType {
  /** The type `--device-type` named for the lane's own phone. */
  type?: string | undefined;
  /** The phone a name beside the lane's own had last, which it is made as again when that simulator is gone. */
  phone?: Phone | undefined;
}

/**
 * The phone an `up` is for, with the device type it goes by in its config: the one `--device-type` names, else the one its
 * name has already, else what the project's config asks for. The lane's own phone has a type of its own only once one was
 * named for it, as `recorded` tells, or while the lane has another beside it, its `company`; until then it goes by the config each time, as
 * a lane with one phone does. A type that was named or that a name has is never swapped for another model.
 */
export function withType(
  aim: Aim,
  backend: DeviceBackend | undefined,
  { asked, company = false, recorded = {} }: { asked: string | undefined; company?: boolean; recorded?: KnownType },
): Typed {
  const mobile = asMobile(aim.config);
  if (!mobile) {
    if (asked === undefined) return { aim, asked: null };
    throw new UsageError(
      `--device-type is for a phone, and this up brings up a browser; nothing was changed`,
      `add --platform ios or --platform android, or leave --device-type out`,
    );
  }
  if (!backend) return { aim, asked: null };
  const { runtime } = mobile.app.device;
  const phone = phoneOf(aim.screen) ?? recorded.phone ?? null;
  const spec = asked === undefined ? null : specOf(backend, asked, runtime);
  if (spec) refuseOtherType(aim.name, phone, spec);
  const own = aim.screen?.own === true;
  const isFirst = own || (aim.screen === null && aim.name === mobile.platform);
  const type = spec?.deviceType ?? (isFirst ? recorded.type : undefined);
  let device: DeviceConfig | null = null;
  if (phone && (!own || company)) device = keptType(backend, aim, phone);
  else if (type !== undefined) device = { ...mobile.app.device, type, strict: true };
  if (device === null) return { aim, asked: null };
  return { aim: { ...aim, config: { ...mobile, app: { ...mobile.app, device } } }, asked: spec };
}

/**
 * Refuses a `--device-type` that not every phone an `up` for several is for can have, before any of them is touched. Each
 * of `targets` comes with what its call named it by.
 */
export function refuseTypeForSeveral(
  asked: string,
  targets: readonly { platform: ProjectPlatform | undefined; options: readonly string[] }[],
  backends: EnvDeps['devices'],
): void {
  const platforms = [...new Set(targets.map(t => t.platform))].filter(p => p !== undefined);
  const [first] = targets;
  if (platforms.length < 2 || !first) return;
  const has = ({ platform }: { platform: ProjectPlatform | undefined }) => {
    const backend = platform === undefined || platform === 'web' ? undefined : backends[platform];
    return backend !== undefined && typeIn(backend, backend.deviceTypes({}), asked) !== undefined;
  };
  const example = targets.find(has) ?? first;
  throw new UsageError(
    `--device-type ${asked} is for phones of one platform, and this up is for ${listed(platforms)}; nothing was changed`,
    `bring up each by itself, as in ${[CLI, 'up', ...example.options, '--device-type'].join(' ')} ${shellQuote(asked)}`,
  );
}
