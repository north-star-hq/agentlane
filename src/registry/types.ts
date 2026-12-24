import type { BrowserDriverName } from '../browser/kinds.ts';
import type { Platform } from '../devices/backend.ts';
import type { ProjectPlatform } from '../project/config.ts';
import type { RegistryConfig } from './config.ts';
import type { Owner, OwnerState, ProvenState } from './owner.ts';
import type { LaneHold } from './holds.ts';
import type { DeviceMemory } from './memory.ts';
import type { ParkRestarts, ParkState } from './parks.ts';
import type { LaneScreen, ScreenState } from './screens.ts';
import type { SharedServiceStatus } from './shared.ts';
import type { TemplateState } from './templates.ts';

export interface ServiceRequest {
  name: string;
  type: string;
}

export interface DeviceRequest {
  platform: Platform;
  deviceType?: string | undefined;
  runtime?: string | undefined;
  strict?: boolean | undefined;
  /** The pool device to take when it is free and fits, such as the one a parked lane gave back. */
  prefer?: string | undefined;
  /** The caller takes off what another phone of its lane left on the device; without it, the phone never gets such a device. */
  clears?: boolean | undefined;
  /**
   * The caller finds out with `dataOn` whose app data is on the device before anyone uses it. Else it counts as the phone's
   * own, but in a lane that has another phone of the platform only on a device made for this claim.
   */
  settlesData?: boolean | undefined;
  /** The lane has had another phone of the platform, which counts as having one. */
  company?: boolean | undefined;
  /** Readies the device once the lane holds it, before the claim boots it, and says what to tell the caller. */
  prepare?: ((lane: Lane) => Promise<string[]>) | undefined;
  /** What the device `id`, which the claim has booted, counts for in the memory budget; null for its platform's figure. */
  measure?: ((id: string) => Promise<DeviceMemory | null>) | undefined;
  /** Whether the lane's emulator starts with the memory it chooses itself; asked once `prepare` is done. */
  stock?: ((lane: Lane) => boolean) | undefined;
  /** Readies the device once the claim has booted it, and says what to tell the caller. */
  settle?: ((lane: Lane) => Promise<string[]>) | undefined;
}

export interface BrowserRequest {
  driver: BrowserDriverName;
}

export interface LaneRequest {
  owner: Owner;
  worktree: string;
  projectRoot: string;
  services: readonly ServiceRequest[];
  device: DeviceRequest | null;
  /** A browser for the lane; null leaves the lane's browser, if it has one, as it is. */
  browser?: BrowserRequest | null;
  waitMs: number;
  boot?: boolean;
  action?: string;
}

/** A phone or a browser to add to a lane, or to get back, by the name `--on` takes. */
export type ScreenRequest = {
  name: string;
  /** The app of the project's `apps` it is for. */
  app?: string | null;
  /** How long the lane's first phone waits in line, as a claim does. One beside it never waits. */
  waitMs?: number;
  boot?: boolean;
  action?: string;
} & ({ device: DeviceRequest; browser?: undefined } | { browser: BrowserRequest; device?: undefined });

export interface LaneRef {
  id: string;
  token: string;
}

export interface ClaimedPort {
  service: string;
  type: string;
  port: number;
}

export interface ClaimedDevice {
  platform: Platform;
  id: string;
  name: string;
  deviceType: string;
  deviceTypeName: string;
  runtime: string;
  runtimeName: string;
  serial: string | null;
}

/** The lane's own browser: its driver session, and the ports in the lane's ports. */
export interface ClaimedBrowser {
  driver: BrowserDriverName;
  /** The driver's session name, which no other lane uses. */
  session: string;
  debugPort: number;
  /** agent-browser's live-view stream; null for Playwright. */
  streamPort: number | null;
  createdAt: number;
}

/** A browser whose lane has ended, by release or reap, and whose processes may still run. */
export interface EndedBrowser {
  /** The row it was recorded for: the lane's own, or one beside it, which `of` names. */
  lane: string;
  of: { lane: string; name: string } | null;
  driver: BrowserDriverName;
  session: string;
  worktree: string;
  createdAt: number;
}

export interface ServiceProcess {
  service: string;
  pid: number;
  start: string;
  cwd: string | null;
  /** The last moment, in ms since the epoch, a check found this pid running with this start time. */
  aliveAt?: number;
}

export type ResourceValues = Record<string, string>;

export interface LaneResource {
  name: string;
  /** What create exported; null while its create has not finished: it is running, it failed, or its run died. */
  exports: ResourceValues | null;
}

/** What `up` records when a resource's create starts, so its teardown can run without the config. */
export interface ResourceSpec {
  name: string;
  cwd: string;
  teardown: string;
  timeoutMs: number;
  env: ResourceValues;
  /** Every variable the config's resources export: unset for teardown unless it has a recorded value. */
  cleared: string[];
  /** The shared services its create and teardown use, by name. */
  needs: string[];
}

export type ResourceStart =
  { kind: 'kept'; exports: ResourceValues; createdAt: number } | { kind: 'create'; retry: string | null };

/** A resource of an ended lane, leased to this process to tear down. */
export interface ResourceTeardown extends ResourceSpec {
  lane: string;
  worktree: string;
  /** The repository its lane was in, which its shared services are kept under; null for a row an earlier version made. */
  repository: string | null;
  exports: ResourceValues | null;
  createdAt: number;
  attempts: number;
}

export interface PendingTeardown {
  lane: string;
  name: string;
  worktree: string;
  createdAt: number;
  attempts: number;
  lastAttemptAt: number | null;
  problem: string | null;
}

export interface LaneInfo {
  id: string;
  owner: Owner;
  ownerKey: string;
  projectRoot: string;
  worktree: string;
  createdAt: number;
  lastUsedAt: number;
  lastAction: string;
  device: ClaimedDevice | null;
  browser: ClaimedBrowser | null;
  ports: ClaimedPort[];
  processes: ServiceProcess[];
  resources: LaneResource[];
}

export interface Lane extends LaneInfo {
  token: string;
}

export type EndReason = ProvenState | 'released' | 'forced' | 'taken-over';

export interface EndedLane {
  id: string;
  owner: string;
  worktree: string;
  device: string | null;
  reason: EndReason;
  createdAt: number;
  lastUsedAt: number;
  lastAction: string;
  endedAt: number;
  by: string;
  processes?: ServiceProcess[];
}

export interface LaneOutcome {
  lane: Lane;
  created: boolean;
  notes: string[];
  /** The driver the lane's browser had before this lane changed it; null when it kept its driver. */
  replacedDriver: BrowserDriverName | null;
  /** Whether the pool made the device for this claim, so that nobody has used it. */
  madeDevice: boolean;
}

export interface ScreenOutcome {
  /** The lane's own row. */
  lane: Lane;
  screen: LaneScreen;
  /** Whether the lane had nothing by that name before. */
  created: boolean;
  notes: string[];
  replacedDriver: BrowserDriverName | null;
  /** Whether the pool made the device for this claim, so that nobody has used it. */
  madeDevice: boolean;
}

/** One phone or browser given back with `release --on`, while its lane stays up. */
export interface GivenBack {
  lane: string;
  name: string;
  platform: ProjectPlatform;
  /** The phone that went back to the pool; null for a browser, and for a phone that was put away. */
  device: string | null;
}

export type DeviceState = 'booted' | 'shutdown' | 'missing' | 'unknown';

export type ProcessState = 'running' | 'gone' | 'unknown';

export interface ProcessStatus extends ServiceProcess {
  /**
   * running while a process with this pid and the recorded start time runs; gone when no process has this pid, or
   * another process has taken it since; unknown when ps could not tell.
   */
  state: ProcessState;
}

export interface ParkStatus {
  state: ParkState;
  since: number;
  parkedAt: number | null;
  /** The pid parking or waking the lane; null once it is parked. */
  by: number | null;
  restarts: ParkRestarts;
  problems: string[];
}

export interface ScreenStatus {
  name: string;
  platform: ProjectPlatform;
  app: string | null;
  /** Whether the lane's own row holds it, so that it is put away and brought back with the lane. */
  own: boolean;
  state: ScreenState;
  /** What went wrong as it was put away or brought back; the lane's `park` has those of its own. */
  problems: string[];
  /** The phone it runs on. While it is put away, the one it gave back, which another lane may hold by now. */
  device: ClaimedDevice | null;
  deviceState: DeviceState | null;
  browser: ClaimedBrowser | null;
  /**
   * Set for a phone that `park --on` put away by itself, or is putting away, or a call is bringing back; `used` says whether
   * anyone else was given the phone since, and `known` whether its screen was read, to know it by once it is back.
   */
  alone?: { state: ParkState; since: number; used: boolean; known: boolean };
}

export interface LaneStatus extends LaneInfo {
  /**
   * Every phone and browser of the lane by name, `device` and `browser` included; absent while it has only those two, and
   * none of them was put away by itself.
   */
  phonesAndBrowsers?: ScreenStatus[];
  processes: ProcessStatus[];
  ownerState: OwnerState;
  idleMs: number;
  deviceState: DeviceState | null;
  /** Null while the lane is awake. */
  park: ParkStatus | null;
  /** What keeps the lane up past the park window, and until when; null when nothing does, or its owner is gone. */
  hold: LaneHold | null;
  /** Null unless a check found the lane's owner gone; the lane is then parked until it ends. */
  ownerGone: LaneGone | null;
}

export interface LaneGone {
  /** What the check found: the owner's process dead, its pid taken by another process, or the lane's folder gone. */
  state: ProvenState;
  foundAt: number;
  /** When the lane ends, with what release does, unless `session` comes back before. */
  endsAt: number;
  /**
   * The host's session id (Claude Code's session id, or a Codex thread's id) whose next call from the lane's folder takes
   * the lane back with its data; null when nothing can.
   */
  session: string | null;
  /** The pid ending the lane now that its window has passed; null until one does. */
  by: number | null;
}

/** A pool device lent to a run on a lane, beside the lane's own device. */
export interface PoolBorrow {
  /** The lane it was lent for, which may have ended since. */
  lane: string;
  /** The process that borrowed it; it gives the device back when its run ends. */
  pid: number;
  since: number;
  /** gone once that process has ended without giving it back: the next claim, borrow or release on this Mac, or the sweep, takes it back. */
  holder: ProcessState;
  /** The adb serial a lent emulator runs as, on the console port held for it until it is given back; null for a simulator. */
  serial: string | null;
}

export interface PoolDeviceStatus {
  name: string;
  platform: Platform;
  id: string | null;
  deviceTypeName: string;
  runtimeName: string;
  laneId: string | null;
  /** The name the lane has it under when it is beside the lane's own phone; absent for any other. */
  on?: string;
  /** The adb serial of an emulator that has such a name. */
  serial?: string | null;
  state: DeviceState | 'creating';
  /** The template the device was created to make, for as long as it holds a place; null for any other. */
  template: string | null;
  /** Null unless the device is lent to a run. */
  borrow: PoolBorrow | null;
  /** What it counts for in the memory budget while a lane or a run holds it. */
  memoryMb: number;
}

/** Why a borrow lent fewer devices than it was asked for. */
export type BorrowLimit =
  'no-device' | 'no-tool' | 'unlisted' | 'queued' | 'pool-full' | 'memory-budget' | 'ports-exhausted' | 'create-failed';

export interface BorrowShort {
  limit: BorrowLimit;
  /** A line a person can read, such as "a lane is queued for a device: ...". */
  reason: string;
}

export interface Borrowing {
  /**
   * The devices lent, each of the lane's device type and runtime: free pool devices first, then new ones. A lent
   * emulator's serial names the console port held for it, which it is to boot on.
   */
  devices: ClaimedDevice[];
  /** Why fewer devices than asked were lent; null when all were. */
  short: BorrowShort | null;
  notes: string[];
}

export interface QueueEntry {
  ticket: number;
  owner: string;
  worktree: string;
  enqueuedAt: number;
  waiterPid: number;
}

export interface TemplateStatus {
  platform: Platform;
  deviceTypeName: string;
  runtimeName: string;
  state: TemplateState;
  since: number;
  name: string | null;
  id: string | null;
  /** The process making it. */
  by: number | null;
  /** Whether that process still runs; null when none is making it. */
  maker: ProcessState | null;
  /** Why it was not made last time, and when the sweep may next try. */
  problem: string | null;
  retryAt: number | null;
}

export interface StatusReport {
  stateDir: string;
  now: number;
  config: RegistryConfig;
  lanes: LaneStatus[];
  pool: PoolDeviceStatus[];
  queue: QueueEntry[];
  recent: EndedLane[];
  /** Resources of ended lanes whose teardown has not run, or failed and waits for the next try. */
  teardowns: PendingTeardown[];
  /** The shared services agentlane has started, of every repository, and whether each runs, who needs it and when it stops. */
  shared: SharedServiceStatus[];
  /** The templates new simulators are copied from, those still to be made among them. */
  templates: TemplateStatus[];
}
