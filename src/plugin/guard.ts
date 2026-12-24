import { CLI, CONFIG_FILE, TOOL } from '../name.ts';
import { formatAge, formatTime } from '../registry/format.ts';
import { describeOwner, isProven } from '../registry/owner.ts';
import type { ClaimedBrowser, DeviceState, LaneStatus, PoolDeviceStatus } from '../registry/types.ts';
import type { Aim, AimedCommand, BrowserDriver, DevicePlatform } from './aims.ts';
import { aimsOf, ALLOW_CONTAINER_ENV } from './aims.ts';

export interface GuardContext {
  self: string | null;
  cwd: string;
  lanes: readonly LaneStatus[];
  /** The pool's devices: one lent to a run on a lane counts as that lane's while the run lasts. */
  pool: readonly PoolDeviceStatus[];
  now: number;
  worktreeOf: (dir: string) => string | null;
  sessionName: (lane: LaneStatus) => string | null;
}

export type Verdict = { allow: true } | { allow: false; reason: string };

const KIND: Record<DevicePlatform, string> = { ios: 'simulator', android: 'emulator' };

/** The run a pool device is lent to: its pid, the lane it borrowed it for, and since when. */
interface LentTo {
  pid: number;
  lane: string;
  since: number;
}

/** A browser of a lane, with the name `--on` takes in a lane with more than its own phone and browser. */
interface HeldBrowser {
  lane: LaneStatus;
  browser: ClaimedBrowser;
  on: string | null;
}

/** A device a lane holds, its own or a pool device lent to a run on the lane, or one agentlane makes a template on. */
interface HeldDevice {
  platform: DevicePlatform;
  id: string;
  name: string;
  serial: string | null;
  state: DeviceState | 'creating' | null;
  /** The name `--on` takes, in a lane with more than its own phone and browser; null in any other. */
  on: string | null;
  /** The run the pool lent it to; null for the lane's own device. */
  lentTo: LentTo | null;
  /** The template it was created to make, for new devices to be copied from; null for a lane's or run's. */
  template: string | null;
  /** The ended lane that left it behind, until the sweep gives it back; null for any other. */
  leftBy: string | null;
}

/**
 * A lane a command aims at, with the device or browser it aims at. A device lent to a run whose lane no live
 * session holds, released or with its owner gone, has no lane: the run holds it until it ends. Neither has one an ended
 * lane left behind, nor one a template is made on, which would pass on to every later device what a command left there.
 */
interface Holder {
  lane: LaneStatus | null;
  device: HeldDevice | null;
  browser: HeldBrowser | null;
}

type DeviceHolder = Holder & { device: HeldDevice };

function deviceLabel(device: HeldDevice | null): string {
  if (!device) return 'a device';
  return `${KIND[device.platform]} ${device.name} (${device.serial ?? device.id})`;
}

const DRIVER: Record<BrowserDriver, string> = { playwright: 'playwright-cli', 'agent-browser': 'agent-browser' };

function browserLabel(browser: ClaimedBrowser): string {
  return `${DRIVER[browser.driver]} session ${browser.session} (debugging port ${String(browser.debugPort)})`;
}

function isBrowserAim(aim: Aim): aim is Extract<Aim, { kind: 'browser-session' | 'browser-port' | 'every-browser' }> {
  return aim.kind === 'browser-session' || aim.kind === 'browser-port' || aim.kind === 'every-browser';
}

function matches(device: HeldDevice, platform: DevicePlatform, ref: string): boolean {
  if (device.platform !== platform) return false;
  return device.id.toLowerCase() === ref.toLowerCase() || device.name === ref || device.serial === ref;
}

const NOBODY = { on: null, lentTo: null, template: null, leftBy: null };

/** The devices of `lanes`, whose owners may live, and those of the pool that are in use without being theirs. */
function heldDevices(lanes: readonly LaneStatus[], ctx: GuardContext): DeviceHolder[] {
  const held = (lane: LaneStatus | null, device: HeldDevice): DeviceHolder => ({ lane, device, browser: null });
  const own = lanes.flatMap((lane): DeviceHolder[] => {
    const all = lane.phonesAndBrowsers ?? [{ name: null, state: 'running', device: lane.device, deviceState: lane.deviceState }];
    return all.flatMap(({ name: on, state: use, device, deviceState }) => {
      if (!device || use !== 'running') return [];
      const { platform, id, name, serial } = device;
      return [held(lane, { ...NOBODY, platform, id, name, serial, state: deviceState, on })];
    });
  });
  const others = ctx.pool.flatMap((device): DeviceHolder[] => {
    const { platform, id, name, state, borrow, template, laneId, on } = device;
    if (template !== null) return [held(null, { ...NOBODY, platform, id: id ?? name, name, serial: null, state, template })];
    if (on !== undefined && laneId !== null && id !== null && !ctx.lanes.some(c => c.id === laneId))
      return [held(null, { ...NOBODY, platform, id, name, serial: device.serial ?? null, state, on, leftBy: laneId })];
    if (!borrow || borrow.holder === 'gone' || id === null) return [];
    const lane = lanes.find(c => c.id === borrow.lane) ?? null;
    const lentTo = { pid: borrow.pid, lane: borrow.lane, since: borrow.since };
    return [held(lane, { ...NOBODY, platform, id, name, serial: borrow.serial, state, lentTo })];
  });
  return [...own, ...others];
}

function heldBrowsers(lanes: readonly LaneStatus[]): HeldBrowser[] {
  return lanes.flatMap((lane): HeldBrowser[] => {
    const all = lane.phonesAndBrowsers ?? [{ name: null, browser: lane.browser }];
    return all.flatMap(({ name: on, browser }) => (browser ? [{ lane, browser, on }] : []));
  });
}

/** A lane in words, with the name of the phone or browser meant when it has more than its own. */
function laneLabel(lane: LaneStatus, on: string | null): string {
  return on === null ? `lane ${lane.id}` : `${on} of lane ${lane.id}`;
}

class Judge {
  private readonly ctx: GuardContext;
  private readonly held: DeviceHolder[];
  private readonly browsers: HeldBrowser[];
  private readonly worktrees = new Map<string, string | null>();

  constructor(ctx: GuardContext) {
    this.ctx = ctx;
    const live = ctx.lanes.filter(c => !isProven(c.ownerState));
    this.held = heldDevices(live, ctx);
    this.browsers = heldBrowsers(live);
  }

  private worktree(cwd: string | null): string | null {
    if (cwd === null) return null;
    if (!this.worktrees.has(cwd)) this.worktrees.set(cwd, this.ctx.worktreeOf(cwd));
    return this.worktrees.get(cwd) ?? null;
  }

  private mine(lane: LaneStatus | null, cwd: string | null): boolean {
    if (lane === null || this.ctx.self === null || lane.ownerKey !== this.ctx.self) return false;
    const folder = this.worktree(cwd);
    return folder === null || lane.worktree === folder;
  }

  own(platform: DevicePlatform, cwd: string | null): DeviceHolder[] {
    return this.held.filter(h => h.device.platform === platform && h.device.lentTo === null && this.mine(h.lane, cwd));
  }

  ownBrowsers(cwd: string | null): HeldBrowser[] {
    return this.browsers.filter(b => this.mine(b.lane, cwd));
  }

  private devicesAimedAt(aim: Aim): DeviceHolder[] {
    switch (aim.kind) {
      case 'device':
        return this.held.filter(h => matches(h.device, aim.platform, aim.ref));
      case 'booted':
        return this.held.filter(h => h.device.platform === 'ios');
      case 'every':
        return this.held.filter(h => h.device.platform === aim.platform);
      case 'unselected':
        return this.held.filter(h => h.device.platform === 'android');
      default:
        return [];
    }
  }

  private browsersAimedAt(aim: Aim): HeldBrowser[] {
    switch (aim.kind) {
      case 'browser-session':
        return this.browsers.filter(b => b.browser.session === aim.session);
      case 'browser-port':
        return this.browsers.filter(b => b.browser.debugPort === aim.port || b.browser.streamPort === aim.port);
      case 'every-browser':
        return this.browsers.filter(b => b.browser.driver === aim.driver);
      default:
        return [];
    }
  }

  others(aimed: AimedCommand): Holder[] {
    const { aim, cwd } = aimed;
    const theirs = (c: LaneStatus | null) => !this.mine(c, cwd);
    const devices = this.devicesAimedAt(aim).filter(
      h => theirs(h.lane) && (aim.kind !== 'booted' || h.device.state === 'booted' || h.device.state === 'unknown'),
    );
    return [
      ...devices,
      ...this.browsersAimedAt(aim)
        .filter(b => theirs(b.lane))
        .map(browser => ({ lane: browser.lane, device: null, browser })),
    ];
  }

  /** The caller's own lanes the command aims at, here. */
  aimedOwn(aimed: AimedCommand): LaneStatus[] {
    const { aim, cwd } = aimed;
    return [...this.devicesAimedAt(aim), ...this.browsersAimedAt(aim)]
      .map(h => h.lane)
      .filter((c): c is LaneStatus => this.mine(c, cwd));
  }

  /** The ids of the caller's own phones the command aims at, here. */
  aimedOwnPhones({ aim, cwd }: AimedCommand): string[] {
    return this.devicesAimedAt(aim).flatMap(h => (h.device.lentTo === null && this.mine(h.lane, cwd) ? [h.device.id] : []));
  }

  holder({ lane, device, browser }: Holder): string {
    const lentTo = device?.lentTo ?? null;
    if (device && device.leftBy !== null) {
      return `  left behind by lane ${device.leftBy}, which has ended, as its ${device.on ?? 'phone'}; ${deviceLabel(device)}, which the next sweep gives back to the pool`;
    }
    if (device && device.template !== null) {
      return `  held by ${TOOL} itself; ${deviceLabel(device)}, on which it makes ${device.template}, the template new ${KIND[device.platform]}s are copied from`;
    }
    if (lane === null) {
      const run = lentTo ? `a run (pid ${String(lentTo.pid)}) on lane ${lentTo.lane}, which no live session holds` : 'a run';
      const since = lentTo ? `, since ${formatTime(lentTo.since)}` : '';
      return `  held by ${run}${since}; ${deviceLabel(device)}, lent from the pool to that run until it ends`;
    }
    const name = this.ctx.sessionName(lane);
    const who = `${describeOwner(lane.owner)}${name ? ` "${name}"` : ''}`;
    const sibling = this.ctx.self !== null && lane.ownerKey === this.ctx.self ? ' (this session, for another folder)' : '';
    const lent = lentTo === null ? '' : `, lent from the pool to a run (pid ${String(lentTo.pid)})`;
    const label = browser ? `its browser, ${browserLabel(browser.browser)}` : `${deviceLabel(device)}${lent}`;
    const which = laneLabel(lane, (browser ?? device)?.on ?? null);
    return `  held by ${who}${sibling} in ${lane.worktree}, since ${formatTime(lane.createdAt)}; ${label}, ${which}, last used ${formatAge(this.ctx.now - lane.lastUsedAt)} ago (${lane.lastAction})`;
  }
}

function summary(aimed: AimedCommand, holders: readonly Holder[]): string {
  const quoted = aimed.command.length > 120 ? `${aimed.command.slice(0, 117)}...` : aimed.command;
  const [first] = holders;
  switch (aimed.aim.kind) {
    case 'device':
      return `\`${quoted}\` aims at ${deviceLabel(first?.device ?? null)}, which this session doesn't hold here`;
    case 'booted':
      return `\`${quoted}\` aims at "booted", and a simulator this session doesn't hold here is booted`;
    case 'every':
      return `\`${quoted}\` acts on every ${KIND[aimed.aim.platform]}, and ${holders.some(h => h.lane ?? h.device?.lentTo) ? 'other lanes hold' : `${TOOL} uses`} some`;
    case 'unselected':
      return `\`${quoted}\` names no device, so adb picks the only one running, and other lanes hold emulators`;
    case 'browser-session':
      return `\`${quoted}\` aims at the ${DRIVER[aimed.aim.driver]} session ${aimed.aim.session}, another lane's browser`;
    case 'browser-port':
      return `\`${quoted}\` attaches to port ${String(aimed.aim.port)}, another lane's browser`;
    case 'every-browser':
      return `\`${quoted}\` stops every Playwright browser on this Mac, and other lanes hold some`;
    case 'container':
      return `\`${quoted}\` starts a container that keeps running after the command ends, and no lane will stop it`;
  }
}

/** One line per holder on how to get past it, each said once. */
function holderRecovery(holders: readonly Holder[], self: string | null): string[] {
  const lines = holders.flatMap(({ lane, device }) => {
    if (lane && self !== null && lane.ownerKey === self)
      return [`cd ${lane.worktree}   (that lane is this session's, for that folder)`];
    if (device && device.leftBy !== null) return [`${CLI} reap   (gives ${device.name} back to the pool now)`];
    if (device && device.template !== null)
      return [`wait a minute or two   (${TOOL} deletes ${device.name} once its template is made)`];
    const lentTo = device?.lentTo ?? null;
    if (device && lentTo !== null)
      return [
        `wait for the run on lane ${lentTo.lane} (pid ${String(lentTo.pid)}) to end   (it gives ${device.name} back to the pool)`,
      ];
    return lane ? [`${CLI} release --lane ${lane.id} --force   (only if you know that session no longer needs it)`] : [];
  });
  return [...new Set(lines)];
}

function browserRecovery(aimed: AimedCommand, holders: readonly Holder[], judge: Judge, self: string | null): string[] {
  const [own, ...more] = judge.ownBrowsers(aimed.cwd);
  const lines: string[] = [];
  if (aimed.aim.kind === 'every-browser') lines.push(`${CLI} release   (stops this lane's browser and nothing else)`);
  if (own && more.length > 0)
    lines.push(
      `aim at a browser of your own: ${[own, ...more].map(b => `${b.on ?? 'web'} is ${browserLabel(b.browser)}`).join(', ')}`,
    );
  else if (own)
    lines.push(
      `drop the session and port flags and run it under ${CLI} exec, which binds the driver to your own browser (${own.browser.session}, "$AGENTLANE_BROWSER_SESSION")`,
    );
  else lines.push(`${CLI} up --platform web   (claims a browser of your own; then run the driver under ${CLI} exec)`);
  lines.push(...holderRecovery(holders, self));
  lines.push(`${CLI} status   (every lane with its owner)`);
  return lines;
}

function recovery(aimed: AimedCommand, holders: readonly Holder[], judge: Judge, self: string | null): string[] {
  if (isBrowserAim(aimed.aim)) return browserRecovery(aimed, holders, judge, self);
  const platform: DevicePlatform = aimed.aim.kind === 'device' || aimed.aim.kind === 'every' ? aimed.aim.platform : 'ios';
  const effective = aimed.aim.kind === 'unselected' ? 'android' : platform;
  const [own, ...more] = judge.own(effective, aimed.cwd);
  const lines: string[] = [];
  const how = effective === 'android' ? 'adb -s <serial>' : 'its UDID instead of "booted" or "all"';
  if (own && own.device.on !== null)
    lines.push(
      `aim at your own ${KIND[effective]}${more.length > 0 ? 's' : ''}: ${[own, ...more].map(h => `${h.device.on ?? ''} is ${h.device.serial ?? h.device.id}`).join(', ')} (${how})`,
    );
  else if (own)
    lines.push(
      `aim at your own ${KIND[effective]}: ${own.device.serial ?? own.device.id} (${how}; "$AGENTLANE_DEVICE" under ${CLI} exec)`,
    );
  else
    lines.push(
      `${CLI} up   (or ${CLI} claim: get a ${KIND[effective]} of your own, then aim at "$AGENTLANE_DEVICE" with ${how})`,
    );
  lines.push(...holderRecovery(holders, self));
  lines.push(`${CLI} status   (every lane with its owner)`);
  return lines;
}

/**
 * The denial of the first command among `aims` that starts a container which outlives it, such as `docker run -d` or
 * `docker compose up -d`. It needs no lane to judge, so it can be given before the registry is read.
 */
export function containerBlock(aims: readonly AimedCommand[]): Verdict {
  const aimed = aims.find(a => a.aim.kind === 'container');
  if (!aimed) return { allow: true };
  const lines = [
    `${TOOL}: blocked: ${summary(aimed, [])}.`,
    'to recover:',
    `  declare the server under "shared" in ${CONFIG_FILE} (or its data as a resource), then ${CLI} up, or ${CLI} up --no-app for the data alone`,
    `  ${CLI} exec -- <command>   (runs the work with that lane's servers and data)`,
    `  ${ALLOW_CONTAINER_ENV}=1 ${aimed.command}   (only if the user has asked, in this conversation, for a container outside lanes; ${TOOL} won't track or stop it)`,
  ];
  return { allow: false, reason: lines.join('\n') };
}

/** The caller's own lanes a command the guard allows aims at: the command is a call on each of them. */
export function aimedOwnLanes(script: string, env: NodeJS.ProcessEnv, ctx: GuardContext): LaneStatus[] {
  const judge = new Judge(ctx);
  const found = new Map<string, LaneStatus>();
  for (const aimed of aimsOf(script, env, ctx.cwd)) for (const lane of judge.aimedOwn(aimed)) found.set(lane.id, lane);
  return [...found.values()];
}

/** The ids of the caller's own phones it aims at, for the same. */
export function aimedOwnPhones(script: string, env: NodeJS.ProcessEnv, ctx: GuardContext): Set<string> {
  const judge = new Judge(ctx);
  return new Set(aimsOf(script, env, ctx.cwd).flatMap(aimed => judge.aimedOwnPhones(aimed)));
}

export function guard(script: string, env: NodeJS.ProcessEnv, ctx: GuardContext): Verdict {
  const aims = aimsOf(script, env, ctx.cwd);
  if (aims.length === 0) return { allow: true };
  const container = containerBlock(aims);
  if (!container.allow) return container;
  const judge = new Judge(ctx);
  for (const aimed of aims) {
    const holders = judge.others(aimed);
    if (holders.length === 0) continue;
    const lines = [`${TOOL}: blocked: ${summary(aimed, holders)}.`, ...holders.map(c => judge.holder(c)), 'to recover:'];
    for (const line of recovery(aimed, holders, judge, ctx.self)) lines.push(`  ${line}`);
    return { allow: false, reason: lines.join('\n') };
  }
  return { allow: true };
}
