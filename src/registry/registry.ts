import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { BrowserDriverName } from '../browser/kinds.ts';
import { BROWSER_DEBUG_SERVICE, BROWSER_PORT_TYPE, BROWSER_SERVICES, BROWSER_STREAM_SERVICE } from '../browser/kinds.ts';
import type { Clock } from '../clock.ts';
import { systemClock } from '../clock.ts';
import type { BackendDevice, DeviceBackend, DeviceSpec, DeviceTemplate, Platform } from '../devices/backend.ts';
import { DEVICE_NOUN, TemplateUnfit } from '../devices/backend.ts';
import { liveHolder, readHolder, tryLock, unlock } from '../driver/lock.ts';
import { CLI, TOOL } from '../name.ts';
import { commandIn } from '../printed.ts';
import type { ProcessIdentity, ProcessTable } from '../processes.ts';
import { identityOf, ownIdentity } from '../processes.ts';
import type { RegistryConfig } from './config.ts';
import {
  consolePortOf,
  DEVICE_MEMORY_MB,
  EMULATOR_PORTS,
  EMULATOR_SERVICE,
  emulatorPorts,
  emulatorSerial,
  loadConfig,
  poolCap,
} from './config.ts';
import { endingBy } from './ending.ts';
import { formatAge, formatTime } from './format.ts';
import type { DeviceLease, DeviceWork, LeaseOutcome } from './leases.ts';
import {
  allLeases,
  borrowsOf,
  endLease,
  handOver,
  heldBy,
  KEEPER_PID,
  leaseDevice,
  leasedConsolePorts,
  leaseReservations,
  sameProcess,
} from './leases.ts';
import type { Owner, ProvenState } from './owner.ts';
import {
  describeOwner,
  describeState,
  hostSession,
  isProven,
  judgeProcess,
  ownerKey,
  ownerState,
  worktreeState,
} from './owner.ts';
import type { OwnerGone } from './owner-checks.ts';
import { dropCheck, noteChecked, noteGone, readCheck, RETURN_WINDOW_MS, startReap, stopReap } from './owner-checks.ts';
import type { DataOn } from './hands.ts';
import { dataHolder, dataOn, hadLast, leaveData, noteHolder, takeData } from './hands.ts';
import type { LaneHold } from './holds.ts';
import { dropHold, readHold, writeHold } from './holds.ts';
import type { LanePark, ParkRef, ParkRestarts, ParkWrite } from './parks.ts';
import {
  dropPark,
  dropPhonePark,
  notBrought,
  NOTHING_TO_RESTART,
  parkRef,
  readPark,
  readPhonePark,
  savedPhones,
  writePark,
  writePhonePark,
} from './parks.ts';
import { configPath, diskNames, lanesRoot, templatePlaceName, templateSetupName } from './paths.ts';
import type { PortProbe } from './ports.ts';
import type { FreePoolDevice, PrunableTemplate, PruneListing, PruneResult } from './prune.ts';
import { deleteHalfMade, deletePoolDevice, deleteTemplate, listPrunable } from './prune.ts';
import type { Holder } from './refusal.ts';
import { describeHolder, NotClaimed, Refusal, UsageError } from './refusal.ts';
import type { TeardownChoice } from './resources.ts';
import {
  endTeardown,
  failResource,
  failTeardown,
  finishResource,
  followResourceNeeds,
  holdersBeforeLock,
  pendingTeardowns,
  startResource,
  takeTeardowns,
} from './resources.ts';
import type { ProjectPlatform } from '../project/config.ts';
import type { DeviceMemory } from './memory.ts';
import { memoryOf, memoryPids, platformMemory, recordMemory } from './memory.ts';
import { isBeside, laneBeside, loadLane, ownerFromRow, processesOf, untiedKey } from './rows.ts';
import type { LaneScreen, ScreenTie } from './screens.ts';
import {
  besideRows,
  checkName,
  countedScreens,
  describeRow,
  heldAs,
  insertTie,
  leftRows,
  notedTie,
  noteTie,
  phoneName,
  screensOf,
  sharedName,
  tieFrom,
  tieOf,
} from './screens.ts';
import type {
  SharedCommands,
  SharedKey,
  SharedNeed,
  SharedServiceStatus,
  SharedStartClaim,
  SharedStopClaim,
  StoppedRecord,
} from './shared.ts';
import {
  beginStart,
  beginStop,
  endCommand,
  failStart,
  failStop,
  finishStart,
  finishStop,
  laneActive,
  laneNeeds,
  markNeedsUnneeded,
  noteCommand,
  readShared,
  recordLaneNeeds,
  SHARED_IDLE_MS,
  SHARED_STOP_RETRY_MS,
  sharedHoldersBeforeLock,
  stopCandidates,
  stopIdleRecordsEverywhere,
  stopsDue,
} from './shared.ts';
import { readsAsIs, readStatus } from './status.ts';
import type { Row } from './store.ts';
import { int, optInt, optText, Store, text, UNIDENTIFIED } from './store.ts';
import type { TemplateRow } from './templates.ts';
import {
  allTemplates,
  beginLaneStart,
  clearSoon,
  deviceWorkUnderWay,
  discardTemplate,
  endMaking,
  endLaneStart,
  finishTemplate,
  forgetLeftovers,
  forgetStale,
  forgetTemplate,
  forgetWanted,
  isMaking,
  laneStarts,
  leavePlace,
  putOffLeftovers,
  readyTemplate,
  replaceTemplate,
  setDue,
  staleTemplates,
  takeTemplate,
  TEMPLATE_PAUSE_MS,
  TEMPLATE_PLACES,
  TEMPLATE_RETRY_MS,
  wantedTemplates,
  wantTemplate,
} from './templates.ts';
import type {
  Lane,
  BorrowLimit,
  Borrowing,
  BorrowShort,
  ClaimedDevice,
  ClaimedPort,
  DeviceRequest,
  LaneOutcome,
  LaneRef,
  LaneRequest,
  EndedBrowser,
  EndedLane,
  EndReason,
  GivenBack,
  PendingTeardown,
  ResourceSpec,
  ResourceStart,
  ResourceTeardown,
  ResourceValues,
  ScreenOutcome,
  ScreenRequest,
  ServiceProcess,
  ServiceRequest,
  StatusReport,
} from './types.ts';

export const STEPS = [
  'claim:inspected',
  'claim:locked',
  'claim:swept',
  'claim:lease-committed',
  'claim:stopped-device',
  'claim:ticketed',
  'claim:reserved',
  'claim:reserve-committed',
  'claim:retired-device',
  'claim:created-device',
  'claim:inserted',
  'claim:committed',
  'claim:waiting',
  'claim:booted',
  'release:locked',
  'release:ended',
  'release:committed',
  'release:stopped-device',
  'park:committed',
  'park:stopped-device',
  'touch:locked',
] as const;

export type Step = (typeof STEPS)[number];

export interface RegistryOptions {
  dir: string;
  processes: ProcessTable;
  ports: PortProbe;
  devices?: Partial<Record<Platform, DeviceBackend>>;
  config?: RegistryConfig;
  clock?: Clock;
  pollMs?: number;
  lockWaitMs?: number;
  self?: ProcessIdentity;
  onStep?: (step: Step) => void;
  /**
   * Called when a claim finds work for the sweep: a lane whose owner it found gone, which the sweep parks, a phone an
   * older version left as it ended its lane, a wait in the queue for a device, which such a park may free, or a template
   * to make, once the lane's own device has booted.
   */
  sweepSoon?: () => void;
  /**
   * Called when a claim that will wait for a pool device begins to, and again whenever what it waits on changes; a
   * claim that gives up at once, with no time left to wait, is not called. Called once more when the lane's emulator is
   * taking a while to boot. A call that waits TURN_SAY_MS for another at the same phone or browser says so once.
   */
  onWait?: (wait: PoolWait | SlowBoot | TurnWait) => void;
}

/** What a claim waiting for a pool device waits on: who holds the pool, and the pool's counts. */
export interface PoolWait {
  platform: Platform;
  /** The lanes queued ahead of the claim, when they take every device that is free or can be made; 0 when none is. */
  queuedAhead: number;
  holders: readonly Holder[];
  pool: string;
}

/** What a claim waiting for its lane's emulator to boot says of it. */
export interface SlowBoot {
  slowBoot: string;
}

/** What a call says of another call it waits for, which is at the same phone or browser of its lane. */
export interface TurnWait {
  turn: string;
}

/** The lines a call prints when it begins to wait for a pool device or another call, or finds its emulator slow to boot. */
export function describeWait(wait: PoolWait | SlowBoot | TurnWait): string {
  if ('slowBoot' in wait) return wait.slowBoot;
  if ('turn' in wait) return wait.turn;
  const ahead = wait.queuedAhead;
  const why =
    ahead > 0
      ? `${String(ahead)} ${ahead === 1 ? 'lane' : 'lanes'} queued ahead of this one ${ahead === 1 ? 'goes' : 'go'} first`
      : 'none is free and none can be made';
  return [
    `waiting for a pool ${NOUN[wait.platform]}: ${why} (${wait.pool})`,
    ...wait.holders.map(h => `  ${describeHolder(h)}`),
  ].join('\n');
}

interface Verdicts {
  table: ReadonlyMap<number, string> | undefined;
  /** Each lane's owner process as the snapshot judged it. */
  lanes: ReadonlyMap<string, ProcessIdentity | null>;
  reservations: ReadonlyMap<string, ProcessIdentity>;
  leases: ReadonlyMap<string, ProcessIdentity>;
  tickets: ReadonlySet<number>;
  known: ReadonlyMap<string, string>;
  free: ReadonlyMap<string, string>;
  ended: number;
}

type Listings = Map<Platform, BackendDevice[] | Error>;

interface Recovery {
  verdicts: Verdicts;
  listings: Listings;
}

interface Creation {
  kind: 'create';
  backend: DeviceBackend;
  name: string;
  spec: DeviceSpec;
  retire: DeviceLease | null;
}

type Settlement = { kind: 'created'; name: string; id: string } | { kind: 'lease'; lease: DeviceLease; outcome: LeaseOutcome };

interface Work {
  own: DeviceLease[];
  others: DeviceLease[];
}

interface Caller {
  key: string;
  label: string;
  worktree: string;
}

/** The phone or browser a claim is for, when it is asked for by name. */
interface Place {
  lane: LaneRef;
  name: string;
  app: string | null;
  platform: ProjectPlatform;
  /** The process that was putting it away or bringing it back when it was looked at, once proven gone. */
  dead: ProcessIdentity | null;
}

/** Where the registry keeps what a `Place` asks for. */
interface Seat {
  lane: Row;
  /** The row beside the lane's own that has the name; undefined before it is made, and when the lane's own row has it. */
  row: Row | undefined;
  own: boolean;
  /** Whether it may wait in line for a phone, as a lane's first does. */
  queues: boolean;
}

type ClaimRequest = LaneRequest & { place?: Place };

/**
 * What one claim has taken in the registry, which records takers by process: the places it holds in the pool, by the name
 * each is recorded under, and its place in the queue. Other claims of the same process leave these alone.
 */
interface Taken {
  names: Set<string>;
  ticket: number | null;
}

interface Progress {
  taken: Taken;
  notes: string[];
  /** The claim found work for the sweep: a lane's owner gone, or a phone an older agentlane left as it ended its lane. */
  found: boolean;
  replacedDriver: BrowserDriverName | null;
  /** The pool device this claim has made. */
  made: string | null;
}

/** The templates whose making a claim or borrow ended, to have the place each holds once its device is gone. */
interface GivenUp {
  kind: 'given-up';
  templates: TemplateRow[];
}

interface Wait extends PoolWait {
  kind: 'wait';
  holders: Holder[];
  /** Whether every holder is a run with borrowed devices, which a release of any lane would not free. */
  onlyRuns: boolean;
}

/** What an emulator borrow picks its console ports from: the emulators listed, and the ports found listening. */
interface PortSight {
  listed: ReadonlyMap<string, BackendDevice>;
  listening: ReadonlySet<number>;
}

interface BorrowPlan {
  kind: 'plan';
  lent: DeviceLease[];
  /**
   * The devices to create and then lend, each already reserved under its name; for emulators, what their console ports
   * are picked from once they are made.
   */
  making: { backend: DeviceBackend; spec: DeviceSpec; names: string[]; ports: PortSight | null } | null;
  short: BorrowShort | null;
}

/** A borrow's plan, or the device work it finishes first, as a claim does: chiefly shutting down devices it took back. */
type BorrowStep = BorrowPlan | GivenUp | { kind: 'leased'; leases: DeviceLease[] };

type AttemptResult =
  | { kind: 'done'; lane: Lane; created: boolean; /** Whether it got a device it did not have. */ given: boolean }
  | Creation
  | { kind: 'leased'; leases: DeviceLease[] }
  | GivenUp
  | { kind: 'relist' }
  | Wait
  | { kind: 'refused'; refusal: Refusal };

type DevicePlan = { kind: 'assign'; name: string } | Creation | GivenUp | Wait;

/** A phone as a row records it, or as its park does. */
type HeldPhone = Pick<ClaimedDevice, 'platform' | 'name' | 'deviceType' | 'deviceTypeName' | 'runtime' | 'runtimeName'>;

interface EmulatorPortPlan {
  add: number | null;
  drop: number | null;
}

interface PortPlan {
  picks: ClaimedPort[];
}

export const HISTORY_KEEP_MS = 7 * 24 * 3_600_000;

/** A row beside a lane's own, as the sweep reads it. */
export interface BesideRow {
  ref: LaneRef;
  name: string;
  park: LanePark | null;
  /** It holds a phone: it was never parked, or its last park could not give the phone back. */
  running: boolean;
}

export interface ParkCandidate {
  ref: LaneRef;
  lastUsedAt: number;
  owner: Owner;
  ownerKey: string;
  worktree: string;
  park: LanePark | null;
  /** The hold the lane's owner placed that has not ended; the sweep honours it only while that owner is not proven gone. */
  hold: LaneHold | null;
  beside: BesideRow[];
}

export interface Kept {
  lane: Lane;
  hold: LaneHold;
  /** The hold this one replaced, while it still held the lane. */
  replaced: LaneHold | null;
  park: LanePark | null;
}

/**
 * How a phone takes a free pool device: `freely`, as the `last` that is to be had, or `never`, as one that isn't for it. One
 * that is `awaited` isn't either, and makes way for a new device only when no other can.
 */
type Taking = 'freely' | 'last' | 'never' | 'awaited';

export type WakeStart =
  { kind: 'awake' } | { kind: 'busy'; park: LanePark; worktree: string } | { kind: 'taken'; park: LanePark };

/** A lane as the sweep reads it: its owner, what the checks of that owner found, and its park and hold. */
export interface SweptLane {
  ref: LaneRef;
  owner: Owner;
  ownerKey: string;
  worktree: string;
  lastUsedAt: number;
  checkedAt: number | null;
  gone: OwnerGone | null;
  park: LanePark | null;
  hold: LaneHold | null;
  /** The lane records a service process: one its last park could not stop, or it was never parked. */
  running: boolean;
  beside: BesideRow[];
}

export interface LaneProcess {
  lane: string;
  process: ServiceProcess;
}

/** A lane's owner as a check judged it: the owner key and the process the check looked at. */
export interface JudgedOwner {
  id: string;
  ownerKey: string;
  process: ProcessIdentity | null;
}

export type ReapStart = { kind: 'taken'; lane: Lane; gone: OwnerGone } | { kind: 'left'; reason: string };

const NOUN: Readonly<Record<Platform, string>> = { ios: 'simulator', android: 'emulator' };

/** The phone a call asked for by name was put away after the call looked, so it has to be brought back first. */
class PutAwayMeanwhile extends Error {}

/** Another call is putting the phone or browser away, or bringing it back; `wait` says so to a call that waits for it. */
class PhoneBusy extends Refusal {
  readonly wait: string;

  constructor(wait: string, ...refusal: ConstructorParameters<typeof Refusal>) {
    super(...refusal);
    this.wait = wait;
  }
}

function emulatorConsolePorts(): number[] {
  const ports: number[] = [];
  for (let p = EMULATOR_PORTS.last - 1; p >= EMULATOR_PORTS.first; p -= 2) ports.push(p);
  return ports;
}

const EMULATOR_RANGE = `${String(EMULATOR_PORTS.first)}-${String(EMULATOR_PORTS.last)}`;

/** Why a borrow lent no more emulators: no console and adb port pair is free, or no other one is. */
function emulatorPortsShort(which: 'free' | 'other'): BorrowShort {
  return {
    limit: 'ports-exhausted',
    reason: `no ${which === 'free' ? '' : 'other '}emulator console and adb port pair is free in ${EMULATOR_RANGE}, the only ports a running adb server scans`,
  };
}

function gigabytes(mb: number): string {
  return `${String(Math.round(mb / 100) / 10)} GB`;
}

function byId(devices: readonly BackendDevice[]): Map<string, BackendDevice> {
  return new Map(devices.map(d => [d.id, d]));
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** An error as one line a person can read: a refusal's summary and holders, or the message's lines joined. */
function oneLine(error: unknown): string {
  if (error instanceof Refusal) return [error.summary, ...error.holders.map(describeHolder)].join('; ');
  return asError(error)
    .message.split('\n')
    .map(l => l.trim())
    .filter(l => l !== '')
    .join('; ');
}

function sameIdentity(a: ProcessIdentity | null, b: ProcessIdentity | null): boolean {
  return a === null || b === null ? a === b : a.pid === b.pid && a.start === b.start;
}

function settlementKey(s: Settlement): string {
  return s.kind === 'lease' ? s.lease.reservation : s.name;
}

const DEFAULT_LOCK_WAIT_MS = 120_000;
/** How long a call that adds or gives back a phone or browser waits on another at the same one, and how often it looks. */
const TURN_WAIT_MS = 10 * 60_000;
const TURN_POLL_MS = 200;
/** How long such a call waits before it says what it waits for. */
const TURN_SAY_MS = 2000;
const TURN_FILE = /^adding-(.+)\.lock$/;

const unsettled = new Map<string, Settlement[]>();
/** What the claims under way in this process have taken, by registry and process identity as `processKey` writes them. */
const claimsUnderWay = new Map<string, Set<Taken>>();
/** The locks calls of this process hold in `inTurn`, by file and process identity: a lock file lets its own process in. */
const turnsHere = new Set<string>();

/** A turn of `inTurn` while its work runs, and the last call made inside it at the same phone or browser. */
interface Turn {
  open: boolean;
  last: Promise<unknown>;
}

/** The turns the call that is running has, by the keys of `turnsHere`. */
const turnsOfCall = new AsyncLocalStorage<ReadonlyMap<string, Turn>>();

async function withTurn<T>(key: string, work: () => Promise<T>): Promise<T> {
  const turn: Turn = { open: true, last: Promise.resolve() };
  try {
    return await turnsOfCall.run(new Map([...(turnsOfCall.getStore() ?? []), [key, turn]]), work);
  } finally {
    turn.open = false;
    await turn.last;
  }
}

function turnKey(file: string, me: ProcessIdentity): string {
  return `${file}\0${String(me.pid)}\0${me.start}`;
}

/** Hands `say` the first line it is given once TURN_SAY_MS have passed, and none after it. */
function sayOnce(say: (wait: TurnWait) => void): (line: string) => void {
  const began = Date.now();
  let said = false;
  return line => {
    if (said || Date.now() - began < TURN_SAY_MS) return;
    said = true;
    say({ turn: line });
  };
}

/**
 * Waits until no call is adding a phone or browser to lane `laneId` or giving one back, once `noteEnding` keeps another
 * from beginning. Returns a line for each it stopped waiting for after TURN_WAIT_MS.
 */
export async function untilTurnsEnd(
  dir: string,
  laneId: string,
  processes: ProcessTable,
  onWait: (wait: TurnWait) => void = () => undefined,
): Promise<string[]> {
  const folder = path.join(lanesRoot(dir), laneId);
  const me = identityOf(processes, process.pid);
  const until = Date.now() + TURN_WAIT_MS;
  const say = sayOnce(onWait);
  for (;;) {
    const at = (fs.existsSync(folder) ? fs.readdirSync(folder) : []).flatMap(found => {
      const file = path.join(folder, found);
      const name = TURN_FILE.exec(found)?.[1];
      if (name === undefined || (me && turnsOfCall.getStore()?.get(turnKey(file, me))?.open)) return [];
      const holder = liveHolder(file, processes);
      return holder ? [{ name, pid: String(holder.pid) }] : [];
    });
    const [first] = at;
    if (!first) return [];
    if (Date.now() >= until) {
      return at.map(
        ({ name, pid }) =>
          `pid ${pid} was still adding or giving back ${name} after ${formatAge(TURN_WAIT_MS)}, so it was cleaned up under that call`,
      );
    }
    say(`waiting for pid ${first.pid}, which is adding or giving back ${first.name} of lane ${laneId}, before the lane ends`);
    await new Promise(resolve => setTimeout(resolve, TURN_POLL_MS));
  }
}

const unreadableKeepers = new WeakSet<ProcessTable>();

export class Registry {
  readonly dir: string;
  readonly config: RegistryConfig;
  private readonly store: Store;
  private readonly processes: ProcessTable;
  private readonly probe: PortProbe;
  private readonly backends: Partial<Record<Platform, DeviceBackend>>;
  private readonly clock: Clock;
  private readonly pollMs: number;
  private readonly onStep: (step: Step) => void;
  private readonly sweepSoon: (() => void) | null;
  private readonly onWait: (wait: PoolWait | SlowBoot | TurnWait) => void;
  private selfIdentity: ProcessIdentity | undefined;
  private keeperIdentity: ProcessIdentity | null | undefined;

  private constructor(options: RegistryOptions, config: RegistryConfig, store: Store) {
    this.dir = options.dir;
    this.config = config;
    this.store = store;
    this.processes = options.processes;
    this.probe = options.ports;
    this.backends = options.devices ?? {};
    this.clock = options.clock ?? systemClock;
    this.pollMs = options.pollMs ?? 500;
    this.onStep = options.onStep ?? (() => undefined);
    this.sweepSoon = options.sweepSoon ?? null;
    this.onWait = options.onWait ?? (() => undefined);
    this.selfIdentity = options.self;
  }

  static open(options: RegistryOptions): Registry {
    const config = options.config ?? loadConfig(options.dir);
    return new Registry(options, config, Store.open(options.dir, options.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS));
  }

  close(): void {
    this.store.close();
  }

  private step(step: Step): void {
    this.onStep(step);
  }

  private identities(): void {
    if (this.keeperIdentity === undefined && unreadableKeepers.has(this.processes)) this.keeperIdentity = null;
    if (this.selfIdentity !== undefined && this.keeperIdentity !== undefined) return;
    const pids = [...(this.selfIdentity ? [] : [process.pid]), ...(this.keeperIdentity === undefined ? [KEEPER_PID] : [])];
    const table = this.processes.startTimes(pids);
    const own = table?.get(process.pid);
    if (!this.selfIdentity && own !== undefined) this.selfIdentity = { pid: process.pid, start: own };
    if (this.keeperIdentity !== undefined) return;
    const start = table?.get(KEEPER_PID);
    this.keeperIdentity = start === undefined ? null : { pid: KEEPER_PID, start };
    if (start === undefined) unreadableKeepers.add(this.processes);
  }

  private self(): ProcessIdentity {
    this.identities();
    this.selfIdentity ??= ownIdentity(this.processes);
    return this.selfIdentity;
  }

  private keeper(): ProcessIdentity | null {
    this.identities();
    return this.keeperIdentity ?? null;
  }

  private processKey(me: ProcessIdentity): string {
    return `${this.dir}\0${String(me.pid)}\0${me.start}`;
  }

  /** Notes that a claim of this process begins, and returns what it takes and how to note that it is done. */
  private beginClaim(me: ProcessIdentity): { taken: Taken; end: () => void } {
    const key = this.processKey(me);
    const all = claimsUnderWay.get(key) ?? new Set<Taken>();
    const taken: Taken = { names: new Set(), ticket: null };
    claimsUnderWay.set(key, all.add(taken));
    return {
      taken,
      end: () => {
        all.delete(taken);
        if (all.size === 0 && claimsUnderWay.get(key) === all) claimsUnderWay.delete(key);
      },
    };
  }

  /** What this process's claims under way have taken, besides the claim that took `mine`. */
  private takenByOthers(me: ProcessIdentity, mine: Taken | null): { names: ReadonlySet<string>; tickets: number[] } {
    const others = [...(claimsUnderWay.get(this.processKey(me)) ?? [])].filter(t => t !== mine);
    return {
      names: new Set(others.flatMap(t => [...t.names])),
      tickets: others.flatMap(t => (t.ticket === null ? [] : [t.ticket])),
    };
  }

  private stash(me: ProcessIdentity, settlements: readonly Settlement[]): void {
    if (settlements.length === 0) return;
    const key = this.processKey(me);
    const kept = unsettled.get(key) ?? [];
    const known = new Set(kept.map(settlementKey));
    unsettled.set(key, [...kept, ...settlements.filter(s => !known.has(settlementKey(s)))]);
  }

  private unstash(me: ProcessIdentity): Settlement[] {
    const key = this.processKey(me);
    const kept = unsettled.get(key) ?? [];
    unsettled.delete(key);
    return kept;
  }

  private backend(platform: Platform): DeviceBackend {
    const backend = this.backends[platform];
    if (backend) return backend;
    throw new UsageError(
      platform === 'ios' ? 'iOS simulators are unavailable on this machine' : 'Android emulators are unavailable on this machine',
      'claim without a device (--no-device)',
    );
  }

  private caller(owner: Owner, worktree: string): Caller {
    const caller = { key: ownerKey(owner), label: describeOwner(owner), worktree };
    this.store.actor = { who: caller.label, folder: worktree };
    return caller;
  }

  private snapshotBeforeLock(): Verdicts {
    const db = this.store.db;
    const pids: number[] = memoryPids(db);
    const lanes = new Map<string, ProcessIdentity | null>();
    for (const row of db.prepare('SELECT * FROM claims').all()) {
      const owner = ownerFromRow(row).process;
      lanes.set(text(row, 'id'), owner);
      if (owner) pids.push(owner.pid);
    }
    const reservations = new Map<string, ProcessIdentity>();
    const known = new Map<string, string>();
    const free = new Map<string, string>();
    const devices = db.prepare(
      `SELECT name, device_id, claim_id, creator_pid, creator_start, EXISTS (SELECT 1 FROM device_leases l WHERE l.reservation = devices.name) AS leased
         FROM devices`,
    );
    for (const row of devices.all()) {
      const id = optText(row, 'device_id');
      if (id !== null) {
        known.set(text(row, 'name'), id);
        if (optText(row, 'claim_id') === null) free.set(text(row, 'name'), id);
        continue;
      }
      if (int(row, 'leased') === 1) continue;
      reservations.set(text(row, 'name'), { pid: int(row, 'creator_pid'), start: text(row, 'creator_start') });
      pids.push(int(row, 'creator_pid'));
    }
    const leases = new Map<string, ProcessIdentity>();
    for (const row of db.prepare('SELECT reservation, holder_pid, holder_start FROM device_leases').all()) {
      leases.set(text(row, 'reservation'), { pid: int(row, 'holder_pid'), start: text(row, 'holder_start') });
      pids.push(int(row, 'holder_pid'));
    }
    const ended = db.prepare('SELECT MAX(seq) AS seq FROM history').get();
    const tickets = new Set<number>();
    for (const row of db.prepare('SELECT ticket, waiter_pid FROM queue').all()) {
      tickets.add(int(row, 'ticket'));
      pids.push(int(row, 'waiter_pid'));
    }
    return {
      table: pids.length === 0 ? new Map() : this.processes.startTimes(pids),
      lanes,
      reservations,
      leases,
      tickets,
      known,
      free,
      ended: (ended ? optInt(ended, 'seq') : null) ?? 0,
    };
  }

  private hasDeviceRecords(platform: Platform): boolean {
    const db = this.store.db;
    return (
      db.prepare('SELECT 1 FROM devices WHERE platform = ? LIMIT 1').get(platform) !== undefined ||
      db.prepare('SELECT 1 FROM device_leases WHERE platform = ? LIMIT 1').get(platform) !== undefined
    );
  }

  private listBeforeLock(wanted: DeviceBackend | null): Listings {
    const listings: Listings = new Map();
    for (const backend of Object.values(this.backends)) {
      if (backend === wanted) {
        listings.set(backend.platform, backend.list());
        continue;
      }
      if (!this.hasDeviceRecords(backend.platform)) continue;
      try {
        listings.set(backend.platform, backend.list());
      } catch (error) {
        listings.set(backend.platform, asError(error));
      }
    }
    return listings;
  }

  /** The processes holding pool devices outside the lanes: creating one, or holding a lease on one, with its platform. */
  private deviceHolders(): Row[] {
    const db = this.store.db;
    return [
      ...db
        .prepare(
          `SELECT platform, creator_pid AS pid, creator_start AS start FROM devices
             WHERE device_id IS NULL AND name NOT IN (SELECT reservation FROM device_leases) AND name NOT IN (${TEMPLATE_PLACES})`,
        )
        .all(),
      ...db.prepare('SELECT platform, holder_pid AS pid, holder_start AS start FROM device_leases').all(),
    ];
  }

  private recoveryBeforeLock(verdicts?: Verdicts): Recovery | null {
    const holders = this.deviceHolders();
    if (holders.length === 0) return null;
    const snapshot = verdicts ?? this.snapshotBeforeLock();
    const platforms = new Set<Platform>();
    for (const row of holders) {
      if (isProven(judgeProcess({ pid: int(row, 'pid'), start: text(row, 'start') }, snapshot.table))) {
        platforms.add(text(row, 'platform') as Platform);
      }
    }
    if (platforms.size === 0) return null;
    const listings: Listings = new Map();
    for (const platform of platforms) {
      const backend = this.backends[platform];
      if (!backend) continue;
      try {
        listings.set(platform, backend.list());
      } catch (error) {
        listings.set(platform, asError(error));
      }
    }
    return { verdicts: snapshot, listings };
  }

  private verdictFor(row: Row, verdicts: Verdicts) {
    const judged = verdicts.lanes.get(text(row, 'id'));
    const owner = ownerFromRow(row).process;
    if (judged === undefined || !sameIdentity(judged, owner)) return 'alive';
    return judgeProcess(owner, verdicts.table);
  }

  private candidatePorts(services: readonly ServiceRequest[], platform: Platform | null): number[] {
    const ports = new Set<number>();
    if (platform === 'android') for (const p of emulatorPorts()) ports.add(p);
    for (const type of new Set(services.map(s => s.type))) {
      const block = this.config.blocks[type];
      if (!block) continue;
      for (let p = block.first; p <= block.last; p++) ports.add(p);
    }
    return [...ports];
  }

  private validate(request: LaneRequest): void {
    const names = new Set<string>();
    for (const s of request.services) {
      if (names.has(s.name)) throw new UsageError(`service '${s.name}' is listed twice`, 'list each service once');
      if (s.name === EMULATOR_SERVICE) {
        throw new UsageError(
          `the service name '${EMULATOR_SERVICE}' is taken by the Android emulator's console port`,
          'give the service another name',
        );
      }
      if (BROWSER_SERVICES.includes(s.name)) {
        throw new UsageError(
          `the service name '${s.name}' is taken by the lane's browser ports`,
          'give the service another name',
        );
      }
      names.add(s.name);
      if (!this.config.blocks[s.type]) {
        throw new UsageError(
          `there is no port block for service type '${s.type}'`,
          `use one of ${Object.keys(this.config.blocks).join(', ')}, or add "ports": {"${s.type}": [first, last]} to ${configPath(this.dir)}`,
        );
      }
    }
  }

  claim(request: LaneRequest): Promise<LaneOutcome> {
    return this.claimOnce(request);
  }

  /**
   * The lane's phone or browser called `request.name`, which it gets when it has none by that name, as a claim gets a
   * lane its first: from the pool or made, with ports of its own, and booted when `boot` says so or it is an emulator.
   * One that was put away gets a phone again, the one it had when that is free, and one that was put away by itself never
   * one of another type. What the lane's own row can hold goes there: a browser called `web`, and a phone called by its
   * platform while the lane has no other as its own. Everything else gets a row beside it. The lane's first phone waits
   * in line, whatever its name; a phone beside another never does: it is given now, or refused, naming what holds the
   * room. A refusal changes nothing. Refused too are a name the lane has for another platform or twice, and a `strict`
   * request for another type than the phone of that name. A second call for the same name waits until the first has its
   * phone ready, and any call waits while another gives that phone back, puts it away or brings it back, for up to
   * TURN_WAIT_MS each. Calls for different names run side by side, also in one process. Refused at once while the whole
   * lane is being ended.
   */
  async addScreen(ref: LaneRef, request: ScreenRequest): Promise<ScreenOutcome> {
    const platform: ProjectPlatform = request.device ? request.device.platform : 'web';
    const { name } = request;
    checkName(name, platform);
    const lane = this.laneRefOf(ref);
    const until = Date.now() + TURN_WAIT_MS;
    const say = sayOnce(this.onWait);
    for (;;) {
      try {
        const added = await this.inTurn(lane.id, name, () => this.addOnce(lane, request, platform), say);
        if (added) return added;
      } catch (error) {
        if (!(error instanceof PhoneBusy) || Date.now() >= until) throw error;
        say(error.wait);
        await new Promise(resolve => setTimeout(resolve, TURN_POLL_MS));
      }
    }
  }

  /** Null when the phone was put away while it was being asked for, to begin again with that. */
  private async addOnce(lane: LaneRef, request: ScreenRequest, platform: ProjectPlatform): Promise<ScreenOutcome | null> {
    const { name, app = null } = request;
    const own = this.requireLane(lane);
    const screens = screensOf(this.store.db, lane.id);
    const shared = sharedName(lane.id, screens, name);
    if (shared) throw shared;
    const had = screens.find(s => s.name === name);
    const parked = had?.platform === platform && (!had.own || had.park?.phone) ? had.park : null;
    const asked = request.device ?? null;
    const notes: string[] = [];
    const phone = had && asked ? this.phoneOf(had.row.id) : null;
    if (asked && phone?.platform === asked.platform) {
      this.sameKind(name, phone, asked, this.backend(asked.platform).resolveSpec(asked), notes);
    }
    const was = parked?.restarts.device ?? null;
    const saved = parked?.phone !== undefined || asked?.strict === true;
    const device =
      asked && was ? { ...asked, deviceType: was.deviceType, runtime: was.runtime, prefer: was.name, strict: saved } : asked;
    const dead = had?.park ? this.deadHolderOf(had.park) : null;
    const waking = had && parked ? this.wakeToAdd(parkRef(had.row, parked), parked, dead, name, lane.id) : null;
    try {
      const outcome = await this.claimOnce({
        owner: ownerFromRow(own),
        worktree: text(own, 'worktree'),
        projectRoot: text(own, 'project_root'),
        services: [],
        device,
        browser: request.browser ?? null,
        waitMs: request.waitMs ?? 0,
        ...(request.boot === undefined ? {} : { boot: request.boot }),
        action: request.action ?? `add ${name}`,
        place: { lane, name, app, platform, dead },
      });
      waking?.done();
      const now = loadLane(this.store.db, lane.id);
      const screen = this.screens(lane.id).find(s => s.row.id === outcome.lane.id && s.platform === platform);
      if (!now || !screen) throw this.laneGone(lane.id);
      const { replacedDriver, madeDevice } = outcome;
      const told = [...new Set([...notes, ...outcome.notes])];
      return { lane: now, screen, created: had === undefined, notes: told, replacedDriver, madeDevice };
    } catch (error) {
      waking?.failed(error);
      if (error instanceof PutAwayMeanwhile) return null;
      throw error;
    }
  }

  /** The lane `ref` names, also when it names a phone or browser beside its own. */
  private laneRefOf(ref: LaneRef): LaneRef {
    const row = this.requireLane(ref);
    const own = laneBeside(this.store.db, row) ?? row;
    return { id: text(own, 'id'), token: text(own, 'token') };
  }

  /**
   * Takes a phone or browser that was put away, so no other call brings it back meanwhile; null when this process has
   * taken it already, as `takeLane` does, and ends that itself.
   */
  private wakeToAdd(ref: ParkRef, park: LanePark, dead: ProcessIdentity | null, name: string, lane: string) {
    if (this.isHeldBy(park, this.self())) return null;
    const attempt = randomBytes(6).toString('hex');
    const start = this.beginWake(ref, attempt, dead);
    if (start.kind === 'awake') return null;
    if (start.kind === 'busy') throw this.rowBusy(name, lane, start.park, start.worktree);
    return {
      done: () => {
        this.finishWake(ref, attempt);
      },
      failed: (error: unknown) => {
        this.giveUp(ref, attempt, [notBrought(oneLine(error))]);
      },
    };
  }

  private deadHolderOf({ holder }: LanePark): ProcessIdentity | null {
    return holder && isProven(judgeProcess(holder, this.processes.startTimes([holder.pid]))) ? holder : null;
  }

  private rowBusy(name: string, lane: string, park: LanePark, worktree: string): PhoneBusy {
    const doing = park.state === 'waking' ? 'brought back' : 'put away';
    const pid = String(park.holder?.pid ?? 'unknown');
    return new PhoneBusy(
      `waiting for pid ${pid}: ${name} of lane ${lane} is being ${doing}`,
      'lane-busy',
      `${name} of lane ${lane} is being ${doing} by another call; nothing was changed`,
      [{ who: `pid ${pid}`, folder: worktree, since: formatTime(park.since) }],
      [`${CLI} status   (${name}, and the process at it; run the same command again once it is done)`],
    );
  }

  /**
   * Runs `work`, which adds or gives back `name` of lane `laneId`, once no other call is at the same name, in this process
   * or another: so two calls make one phone, and none gives back what another is still preparing. A process that ended
   * partway holds nobody up. A call made inside `work` at the same name has the turn already, and those made there at once
   * go one after the other. Refused after TURN_WAIT_MS, and at once while the whole lane is being ended, with nothing
   * changed. `say` takes what it waits for.
   */
  async inTurn<T>(laneId: string, name: string, work: () => Promise<T>, say = sayOnce(this.onWait)): Promise<T> {
    const me = this.self();
    const file = path.join(lanesRoot(this.dir), laneId, `adding-${name}.lock`);
    const key = turnKey(file, me);
    this.refuseEnding(laneId);
    const outer = turnsOfCall.getStore()?.get(key);
    if (outer?.open) {
      const mine = outer.last.then(() => withTurn(key, work));
      outer.last = mine.catch(() => undefined);
      return mine;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const until = Date.now() + TURN_WAIT_MS;
    while (turnsHere.has(key) || !tryLock(file, me, this.processes).acquired) {
      if (Date.now() >= until) throw this.stillAtIt(laneId, name, file);
      const pid = readHolder(file)?.pid;
      if (pid !== undefined) say(`waiting for pid ${String(pid)}, which is adding or giving back ${name} of lane ${laneId}`);
      await new Promise(resolve => setTimeout(resolve, TURN_POLL_MS));
      this.refuseEnding(laneId);
    }
    turnsHere.add(key);
    try {
      this.refuseEnding(laneId);
      return await withTurn(key, work);
    } finally {
      turnsHere.delete(key);
      unlock(file, me);
    }
  }

  /**
   * Refuses while a process ends the whole lane. That process notes it before it looks for calls that hold a turn, and a
   * call looks here once it holds one: so each either is waited for, or changes nothing.
   */
  private refuseEnding(laneId: string): void {
    const ending = endingBy(path.join(lanesRoot(this.dir), laneId), { running: pids => this.processes.startTimes(pids) });
    const row = ending ? this.store.db.prepare('SELECT worktree FROM claims WHERE id = ?').get(laneId) : undefined;
    if (!ending || !row) return;
    const worktree = text(row, 'worktree');
    throw new Refusal(
      'lane-busy',
      `lane ${laneId} is being ended by another call, with every phone and browser it has; nothing was changed`,
      [
        {
          who: `pid ${String(ending.by.pid)}`,
          folder: worktree,
          since: formatTime(ending.since),
          detail: 'it is ending the lane',
        },
      ],
      [`${commandIn(worktree)} up   (again once it has ended; it claims a new lane)`],
    );
  }

  private stillAtIt(laneId: string, name: string, file: string): Refusal {
    const pid = readHolder(file)?.pid;
    const since = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
    const lane = this.store.db.prepare('SELECT worktree FROM claims WHERE id = ?').get(laneId);
    return new Refusal(
      'lane-busy',
      `another call has been adding or giving back ${name} of lane ${laneId} for longer than the ${formatAge(TURN_WAIT_MS)} this one waited; nothing was changed`,
      [
        {
          who: `pid ${String(pid ?? 'unknown')}`,
          folder: lane ? text(lane, 'worktree') : '(unknown)',
          since: since === undefined ? '(unknown)' : formatTime(since),
        },
      ],
      [
        `${CLI} status   (${name}, once that call is done; then run the same command again)`,
        ...(pid === undefined ? [] : [`kill ${String(pid)}   (only if that process is hung)`]),
      ],
    );
  }

  /**
   * Every phone and browser of the lane by name, its own row's first, those that were put away included, and the phone of its
   * own that it came back without.
   */
  screens(laneId: string): LaneScreen[] {
    return countedScreens(this.store.db, this.dir, laneId);
  }

  /** The row `ref` names: a lane, or a phone or browser beside its own; null once it has ended. */
  rowOf(ref: LaneRef): Lane | null {
    const row = loadLane(this.store.db, ref.id);
    return row?.token === ref.token ? row : null;
  }

  /** Whether row `id` is a phone or browser beside the own one of lane `laneId`. */
  isBeside(id: string, laneId: string | undefined): boolean {
    return laneId !== undefined && tieOf(this.store.db, id)?.lane === laneId;
  }

  /** Row `id` in words: its lane, or its name and lane when it is beside the lane's own. */
  describeRow(id: string): string {
    return describeRow(id, tieOf(this.store.db, id) ?? notedTie(this.dir, id));
  }

  /** The phones and browsers of lanes an older agentlane ended without them, for the sweep to give back. */
  leftBehind(): { row: Lane; tie: ScreenTie; park: LanePark | null; reaper: ProcessIdentity | null }[] {
    const db = this.store.db;
    return leftRows(db).flatMap(found => {
      const id = text(found, 'id');
      const row = loadLane(db, id);
      const reaper = readCheck(db, id, text(found, 'owner_key'))?.gone?.reaper ?? null;
      return row ? [{ row, tie: tieFrom(found), park: readPark(db, id), reaper }] : [];
    });
  }

  /**
   * Takes a row `leftBehind` gave for this process alone to clean up and end, as attempt `attempt`. It is recorded as
   * being parked, which keeps an older agentlane's sweep off it too, and lets the next sweep take it once a process that
   * ended partway is among `dead`, those proven gone before this call. False while another process is at it.
   */
  beginLeft(ref: LaneRef, attempt: string, dead: readonly ProcessIdentity[]): boolean {
    const me = this.self();
    return this.store.write(() => {
      const db = this.store.db;
      const row = leftRows(db).find(r => text(r, 'id') === ref.id);
      if (!row) return false;
      const park = readPark(db, ref.id);
      const reaper = readCheck(db, ref.id, text(row, 'owner_key'))?.gone?.reaper ?? null;
      const at = [park?.holder ?? null, reaper].filter(p => p !== null);
      if (at.some(p => !dead.some(d => sameProcess(d, p)))) return false;
      writePark(db, ref.id, {
        state: 'parking',
        since: this.clock.now(),
        parkedAt: park?.parkedAt ?? null,
        holder: me,
        attempt,
        restarts: park?.restarts ?? NOTHING_TO_RESTART,
        problems: park?.problems ?? [],
      });
      return true;
    });
  }

  /**
   * Ends the row attempt `attempt` of this process took with `beginLeft`, as a release ends one: its phone goes back to the
   * pool once it is shut down. False when the attempt no longer holds it.
   */
  endLeft(ref: LaneRef, attempt: string, notes: string[] = []): boolean {
    const by = this.reaper();
    return (
      this.releasing(
        notes,
        () => undefined,
        (me, keeper) => {
          const row = leftRows(this.store.db).find(r => text(r, 'id') === ref.id);
          if (!row || readPark(this.store.db, ref.id)?.attempt !== attempt) return { ended: [], leases: [] };
          by.worktree = text(row, 'worktree');
          this.store.actor = { who: by.label, folder: by.worktree };
          return this.endAndLease([row], 'released', by, me, keeper);
        },
      ).length > 0
    );
  }

  private reaper(): Caller {
    const me = this.self();
    return { key: `reap:${String(me.pid)}:${me.start}`, label: `${TOOL} reap (pid ${String(me.pid)})`, worktree: '' };
  }

  private async claimOnce(request: ClaimRequest): Promise<LaneOutcome> {
    this.validate(request);
    const backend = request.device ? this.backend(request.device.platform) : null;
    const spec = backend && request.device ? backend.resolveSpec(request.device) : null;
    const caller = this.caller(request.owner, request.worktree);
    const me = this.self();
    const keeper = this.keeper();
    const started = this.clock.now();
    const deadline = started + request.waitMs;
    const { taken, end } = this.beginClaim(me);
    const progress: Progress = { taken, notes: [], found: false, replacedDriver: null, made: null };
    const settling: Settlement[] = this.unstash(me);
    const stopped = new Set<string>();
    let relisted = false;
    let waitingOn: string | null = null;
    try {
      for (;;) {
        const verdicts = this.snapshotBeforeLock();
        const listings = this.listBeforeLock(backend);
        const listening = await this.probe.listening(
          this.candidatePorts([...request.services, ...browserServices(request)], request.device?.platform ?? null),
        );
        this.step('claim:inspected');
        const result = this.store.write(() => {
          const attempted = this.attempt(
            request,
            caller,
            spec,
            backend,
            me,
            keeper,
            verdicts,
            listings,
            listening,
            settling,
            stopped,
            progress,
          );
          return keeper === null ? this.finishedInWrite(attempted, me, progress.notes) : attempted;
        });
        settling.length = 0;
        if (progress.found) {
          progress.found = false;
          this.sweepSoon?.();
        }
        if (result.kind === 'refused') throw result.refusal;
        if (result.kind === 'relist') {
          if (relisted && this.clock.now() >= deadline) throw this.poolChanging(request, verdicts.ended, started);
          relisted = true;
          continue;
        }
        if (result.kind === 'given-up') {
          this.clearGivenUp(result, progress.notes);
          continue;
        }
        if (result.kind === 'leased') {
          if (result.leases.length === 0) continue;
          for (const lease of result.leases) taken.names.add(lease.reservation);
          this.step('claim:lease-committed');
          settling.push(...this.workOn(result.leases, progress.notes, 'claim:stopped-device', true));
          continue;
        }
        if (result.kind === 'create') {
          if (result.retire) taken.names.add(result.retire.reservation);
          this.step('claim:reserve-committed');
          this.create(result, settling, progress.notes);
          progress.made = result.name;
          continue;
        }
        if (result.kind === 'done') {
          this.step('claim:committed');
          end();
          const device = result.lane.device;
          const held = device ? this.backends[device.platform] : undefined;
          if (request.device && held) {
            const boots = request.boot === true || held.platform === 'android';
            const work = held.platform === request.device.platform ? request.device : {};
            await this.ready(held, work, boots, result.lane, result.created, caller, me, keeper, progress);
            if (result.given && request.device.settlesData !== true) {
              this.settleData(result.lane, request.device, progress.made === device?.name);
            }
          }
          const { notes, found, replacedDriver } = progress;
          const madeDevice = progress.made !== null && progress.made === device?.name;
          const outcome = { lane: result.lane, created: result.created, notes, found, replacedDriver, madeDevice };
          return outcome;
        }
        this.step('claim:waiting');
        const left = deadline - this.clock.now();
        if (left <= 0) throw this.poolBusy(result, request);
        const waitingFor = [String(result.queuedAhead), ...result.holders.map(h => `${h.who}\0${h.folder}`)].join('\n');
        if (waitingFor !== waitingOn) {
          waitingOn = waitingFor;
          this.onWait({ platform: result.platform, queuedAhead: result.queuedAhead, holders: result.holders, pool: result.pool });
        }
        this.sweepSoon?.();
        await this.clock.sleep(Math.min(this.pollMs, left));
      }
    } catch (error) {
      end();
      this.abandon(me, keeper, settling);
      throw error;
    }
  }

  /** Counts the data on a device the claim got for `lane` as that phone's own, unless it may be another person's. */
  private settleData(lane: Lane, { platform, company = false }: DeviceRequest, made: boolean): void {
    if (this.dataOn(lane.id).of !== "another's") return;
    const id = tieOf(this.store.db, lane.id)?.lane ?? lane.id;
    const others = company || this.screens(id).some(s => s.platform === platform && s.row.id !== lane.id);
    if (made || !others) this.takeData(lane, null);
    else {
      this.store.write(() => {
        noteHolder(this.store.db, lane.id);
      });
    }
  }

  private create(plan: Creation, settling: Settlement[], notes: string[]): void {
    const { backend, retire, spec } = plan;
    const noun = NOUN[backend.platform];
    if (retire) {
      try {
        backend.delete(retire.id);
      } catch (error) {
        settling.push({ kind: 'lease', lease: retire, outcome: 'present' });
        throw error;
      }
      settling.push({ kind: 'lease', lease: retire, outcome: 'gone' });
      this.replaced(plan, retire, notes);
    }
    const id = backend.create(plan.name, spec);
    settling.push({ kind: 'created', name: plan.name, id });
    this.step('claim:created-device');
    notes.push(`created pool ${noun} ${plan.name} (${spec.deviceTypeName}, ${spec.runtimeName}, ${id})`);
    this.fill(backend, id, plan.name, spec, notes);
  }

  /** Gives a device just created what the template of its kind holds, when there is one; without it the device boots as new. */
  private fill(backend: DeviceBackend, id: string, name: string, spec: DeviceSpec, notes: string[]): void {
    const template = backend.templates ? readyTemplate(this.store.db, spec) : null;
    if (!backend.templates || !template) return;
    try {
      backend.templates.copy(template, id, () => readyTemplate(this.store.db, spec)?.id === template.id);
      notes.push(`copied ${template.name} into ${name}, so its first boot is a short one`);
      this.store.write(() => {
        wantTemplate(this.store.db, backend.platform, spec, false, this.clock.now());
      });
    } catch (error) {
      notes.push(`could not copy ${template.name} into ${name}, so its first boot is a long one: ${oneLine(error)}`);
      if (error instanceof TemplateUnfit) this.replaceTemplate(template);
    }
  }

  /** `spec`, read from a pool record, with the builds a template is matched by, which the record doesn't hold. */
  private withBuild(backend: DeviceBackend, spec: DeviceSpec): DeviceSpec {
    if (!this.templates().some(t => t.state === 'ready' && t.platform === backend.platform)) return spec;
    try {
      return backend.resolveSpec({ deviceType: spec.deviceType, runtime: spec.runtime });
    } catch {
      return spec;
    }
  }

  private replaceTemplate(template: DeviceTemplate): void {
    this.store.write(() => {
      replaceTemplate(this.store.db, template.name, this.clock.now());
    });
  }

  /** The pool's rows that hold a place for a template: see `TEMPLATE_PLACES`. */
  private templatePlaces(): Row[] {
    return this.store.db.prepare(`SELECT * FROM devices WHERE name IN (${TEMPLATE_PLACES})`).all();
  }

  /**
   * Ends the making of every template when `platform`'s pool, with `room` more places, or the memory budget, with
   * `spareMb` left, can't hold them beside the device a lane is getting; null when they fit. Each keeps its place until
   * its device is gone, so the lane plans again after `clearGivenUp`.
   */
  private makeWay(places: readonly Row[], platform: Platform, room: number, spareMb: number, now: number): GivenUp | null {
    const beside = places.filter(p => text(p, 'platform') === platform).length;
    const memoryMb = places.reduce((sum, p) => sum + platformMemory(p), 0);
    if (beside <= room && memoryMb <= spareMb) return null;
    const templates = this.templates().filter(
      t => t.name !== null && endMaking(this.store.db, t.name, 'a lane needed its place', TEMPLATE_PAUSE_MS, now),
    );
    return { kind: 'given-up', templates };
  }

  /** Deletes the devices of templates whose making this claim or borrow ended, which frees their places. */
  private clearGivenUp({ templates }: GivenUp, notes: string[]): void {
    for (const { name, platform } of templates) {
      const backend = this.backends[platform];
      if (name === null) continue;
      try {
        if (!backend) throw new Error(`this process has no ${NOUN[platform]} tool`);
        discardTemplate(backend, name);
        this.forgetLeftovers(name);
        notes.push(`gave up making template ${name}, since this lane needed its place`);
      } catch (error) {
        this.store.write(() => {
          clearSoon(this.store.db, name, this.clock.now());
        });
        notes.push(
          `gave up making template ${name}, since this lane needed its place, but could not delete its ${NOUN[platform]}, which keeps the place until the sweep has: ${oneLine(error)}`,
        );
      }
    }
  }

  private replaced(plan: Creation, retire: DeviceLease, notes: string[]): void {
    notes.push(
      `replaced unclaimed pool ${NOUN[retire.platform]} ${retire.name} (${retire.deviceTypeName}, ${retire.runtimeName}): the lane is strict and needs ${plan.spec.deviceTypeName}, ${plan.spec.runtimeName}`,
    );
    this.step('claim:retired-device');
  }

  private finishedInWrite(result: AttemptResult, me: ProcessIdentity, notes: string[]): AttemptResult {
    if (result.kind === 'leased') {
      this.inWrite({ own: [], others: result.leases }, me, null, notes, 'claim:stopped-device');
      return { kind: 'leased', leases: [] };
    }
    if (result.kind !== 'create' || !result.retire) return result;
    result.backend.delete(result.retire.id);
    this.settle([{ kind: 'lease', lease: result.retire, outcome: 'gone' }], me, null, notes);
    this.replaced(result, result.retire, notes);
    return { ...result, retire: null };
  }

  private workOn(leases: readonly DeviceLease[], notes: string[], step: Step, unclaimed: boolean): Settlement[] {
    return leases.map(lease => {
      const outcome = lease.work === 'delete' ? this.retire(lease, notes) : this.stop(lease, notes, unclaimed);
      this.step(step);
      return { kind: 'lease', lease, outcome };
    });
  }

  private stop(lease: DeviceLease, notes: string[], unclaimed: boolean): LeaseOutcome {
    const what = unclaimed ? `unclaimed pool ${NOUN[lease.platform]} ${lease.name}` : lease.name;
    try {
      this.backends[lease.platform]?.shutdown(lease.id);
      if (unclaimed) notes.push(`shut down ${what}`);
    } catch (error) {
      notes.push(`could not shut down ${what}: ${asError(error).message}`);
    }
    return 'present';
  }

  private retire(lease: DeviceLease, notes: string[]): LeaseOutcome {
    const noun = NOUN[lease.platform];
    const size = `${lease.platform === 'ios' ? 'poolSize' : 'emulatorPoolSize'} of ${String(poolCap(this.config, lease.platform))}`;
    const backend = this.backends[lease.platform];
    try {
      if (!backend) throw new Error(`this process has no ${noun} tool`);
      backend.delete(lease.id);
    } catch (error) {
      notes.push(
        `could not delete pool ${noun} ${lease.name}, which the pool has no room for (its ${size}): ${asError(error).message}; it stays in the pool, one past its size, until ${CLI} prune deletes it`,
      );
      return 'undeletable';
    }
    notes.push(`deleted pool ${noun} ${lease.name}: the pool holds its ${size} without it`);
    return 'gone';
  }

  private settleCreated(settling: readonly Settlement[], me: ProcessIdentity, notes: string[]): void {
    const db = this.store.db;
    for (const s of settling) {
      if (s.kind !== 'created') continue;
      const settled = db
        .prepare(
          'UPDATE devices SET device_id = ?, creator_pid = NULL, creator_start = NULL WHERE name = ? AND device_id IS NULL AND creator_pid = ? AND creator_start = ?',
        )
        .run(s.id, s.name, me.pid, me.start);
      if (settled.changes === 0 && !db.prepare('SELECT 1 FROM devices WHERE device_id = ?').get(s.id)) {
        notes.push(`created ${s.name} (${s.id}), but its reservation had been dropped, so no pool record holds it`);
      }
    }
  }

  private settleLeases(
    settling: readonly Settlement[],
    me: ProcessIdentity,
    keeper: ProcessIdentity | null,
    notes: string[],
  ): DeviceLease[] {
    const next: DeviceLease[] = [];
    for (const s of settling) {
      if (s.kind !== 'lease' || !heldBy(this.store.db, s.lease, me)) continue;
      const retiring = this.endOrRetire(s.lease, s.outcome, me, keeper, notes, null);
      if (retiring) next.push(retiring);
    }
    return next;
  }

  private settle(
    settling: readonly Settlement[],
    me: ProcessIdentity,
    keeper: ProcessIdentity | null,
    notes: string[],
  ): DeviceLease[] {
    this.settleCreated(settling, me, notes);
    return this.settleLeases(settling, me, keeper, notes);
  }

  private endOrRetire(
    lease: DeviceLease,
    outcome: LeaseOutcome,
    me: ProcessIdentity,
    keeper: ProcessIdentity | null,
    notes: string[],
    why: string | null,
  ): DeviceLease | null {
    const db = this.store.db;
    const noun = NOUN[lease.platform];
    const end = endLease(db, lease, outcome, poolCap(this.config, lease.platform));
    if (end === 'no-room') {
      return handOver(db, lease, {
        reservation: this.leaseName(lease.name, 'delete', []),
        work: 'delete',
        holder: me,
        keeper,
        consolePort: lease.consolePort,
        now: this.clock.now(),
      });
    }
    if (why !== null && end === 'restored') notes.push(`returned pool ${noun} ${lease.name} to the pool: ${why}`);
    if (why !== null && end === 'recorded-elsewhere') {
      notes.push(`forgot the lease on pool ${noun} ${lease.name}: the registry holds ${lease.id} under another record`);
    }
    return null;
  }

  private settleNow(
    settling: readonly Settlement[],
    me: ProcessIdentity,
    keeper: ProcessIdentity | null,
    notes: string[],
  ): DeviceLease[] {
    if (settling.length === 0) return [];
    try {
      return this.store.write(() => this.settle(settling, me, keeper, notes));
    } catch (error) {
      this.stash(me, settling);
      const names = settling.map(s => (s.kind === 'lease' ? s.lease.name : s.name)).join(', ');
      notes.push(
        `could not return ${names} to the pool yet: ${asError(error).message}; this process's next claim or release returns it, or any process's once this one exits`,
      );
      return [];
    }
  }

  private inWrite(work: Work, me: ProcessIdentity, keeper: ProcessIdentity | null, notes: string[], step: Step): Work {
    if (keeper !== null) return work;
    this.finish(work, notes, step, done => this.settle(done, me, null, notes));
    return { own: [], others: [] };
  }

  private afterWrite(work: Work, me: ProcessIdentity, keeper: ProcessIdentity | null, notes: string[], step: Step): void {
    this.finish(work, notes, step, done => this.settleNow(done, me, keeper, notes));
  }

  private finish(work: Work, notes: string[], step: Step, settle: (done: Settlement[]) => DeviceLease[]): void {
    if (work.own.length + work.others.length === 0) return;
    let next = settle([...this.workOn(work.own, notes, step, false), ...this.workOn(work.others, notes, step, true)]);
    while (next.length > 0) next = settle(this.workOn(next, notes, step, true));
  }

  /** What this process left taken in the pool, besides `covered` and what its claims under way are still at work on. */
  private ownRows(me: ProcessIdentity, covered: ReadonlySet<string>): { reservations: Row[]; leases: DeviceLease[] } {
    const db = this.store.db;
    const leased = leaseReservations(db);
    const places = new Set(this.templatePlaces().map(p => text(p, 'name')));
    const { names } = this.takenByOthers(me, null);
    const left = (name: string) => !covered.has(name) && !names.has(name);
    return {
      reservations: db
        .prepare('SELECT * FROM devices WHERE device_id IS NULL AND creator_pid = ? AND creator_start = ?')
        .all(me.pid, me.start)
        .filter(row => !leased.has(text(row, 'name')) && left(text(row, 'name')) && !places.has(text(row, 'name'))),
      leases: allLeases(db).filter(l => l.work !== 'borrow' && sameProcess(l.holder, me) && left(l.reservation)),
    };
  }

  private listOwn(me: ProcessIdentity, pending: readonly Settlement[], have?: Listings): Listings {
    const { reservations, leases } = this.ownRows(me, new Set(pending.map(settlementKey)));
    const listings: Listings = new Map(have);
    for (const platform of new Set([...reservations.map(r => text(r, 'platform') as Platform), ...leases.map(l => l.platform)])) {
      const backend = this.backends[platform];
      if (!backend || listings.has(platform)) continue;
      try {
        listings.set(platform, backend.list());
      } catch (error) {
        listings.set(platform, asError(error));
      }
    }
    return listings;
  }

  private landLeftovers(
    pending: readonly Settlement[],
    listings: Listings,
    me: ProcessIdentity,
    keeper: ProcessIdentity | null,
    notes: string[],
  ): DeviceLease[] {
    const { reservations, leases } = this.ownRows(me, new Set(pending.map(settlementKey)));
    this.settleCreated(pending, me, notes);
    for (const row of reservations) {
      const listed = listings.get(text(row, 'platform') as Platform);
      if (listed && !(listed instanceof Error)) notes.push(this.settleReservation(row, listed));
    }
    const next = this.settleLeases(pending, me, keeper, notes);
    for (const lease of leases) {
      const listed = listings.get(lease.platform);
      if (!listed || listed instanceof Error) continue;
      const outcome = listed.some(d => d.id === lease.id) ? 'present' : 'gone';
      const retire = this.endOrRetire(lease, outcome, me, keeper, notes, 'this process finished its work on it earlier');
      if (retire) next.push(retire);
    }
    return next;
  }

  /**
   * Prepares the lane's device and boots it when `boots`; when either fails, a lane this claim created is released, or
   * gives this device back alone when another call has joined it meanwhile. No template is made meanwhile, and one that is
   * due is asked for once the device has booted.
   */
  private async ready(
    backend: DeviceBackend,
    { prepare, measure, stock, settle }: Pick<DeviceRequest, 'prepare' | 'measure' | 'stock' | 'settle'>,
    boots: boolean,
    lane: Lane,
    created: boolean,
    caller: Caller,
    me: ProcessIdentity,
    keeper: ProcessIdentity | null,
    progress: Progress,
  ): Promise<void> {
    if (!lane.device) return;
    const { id } = lane.device;
    let start: number | null = null;
    try {
      if (boots) start = this.beginLaneStart();
      if (prepare) progress.notes.push(...(await prepare(lane)));
      if (!boots) return;
      const tell = (note: string) => {
        progress.notes.push(note);
      };
      await backend.boot(id, lane.ports.find(p => p.service === EMULATOR_SERVICE)?.port, tell, {
        slow: slowBoot => {
          this.onWait({ slowBoot });
        },
        held: () => this.holds(lane, id),
        stock: stock?.(lane) ?? false,
      });
      this.step('claim:booted');
      if (measure) this.countDevice(id, await measure(id));
      else if (backend.measure) this.countDevice(id, backend.measure(id));
      if (settle) progress.notes.push(...(await settle(lane)));
    } catch (error) {
      const lost = this.lostDevice(lane, lane.device);
      if (lost) throw lost;
      if (created) {
        const work = this.store.write(() => {
          const row = this.store.db.prepare('SELECT * FROM claims WHERE id = ? AND token = ?').get(lane.id, lane.token);
          const joined = this.hasMore(lane, s => s.own && (s.platform !== 'web' || lane.browser !== null));
          const { leases: own } = !row
            ? { leases: [] }
            : joined
              ? this.takeOwnPhone(lane.id, me, keeper, this.clock.now())
              : this.endAndLease([row], 'released', caller, me, keeper);
          return this.inWrite({ own, others: [] }, me, keeper, progress.notes, 'release:stopped-device');
        });
        this.afterWrite(work, me, keeper, progress.notes, 'release:stopped-device');
      }
      throw error;
    } finally {
      if (start !== null) this.endLaneStart(start);
    }
    if (this.templatesDue().length > 0) this.sweepSoon?.();
  }

  /** Whether the lane has more than the phone or browser that is `mine`: another one, data or a server, which is another call's. */
  hasMore(ref: LaneRef, mine: (screen: LaneScreen) => boolean): boolean {
    const lane = this.rowOf(ref);
    if (!lane) return false;
    return lane.resources.length > 0 || lane.processes.length > 0 || this.screens(ref.id).some(s => !mine(s));
  }

  private holds(lane: Lane, device: string): boolean {
    return this.store.db.prepare('SELECT 1 FROM devices WHERE device_id = ? AND claim_id = ?').get(device, lane.id) !== undefined;
  }

  /** Why a claim can't go on with the device it was preparing for `lane`: the lane ended, or lost it to a park or another claim. */
  private lostDevice(lane: Lane, device: NonNullable<Lane['device']>): Refusal | null {
    const row = this.store.db.prepare('SELECT * FROM claims WHERE id = ? AND token = ?').get(lane.id, lane.token);
    if (!row) return this.laneGone(lane.id);
    if (this.holds(lane, device.id)) return null;
    const park = readPark(this.store.db, lane.id);
    return new Refusal(
      'lane-busy',
      `${this.describeRow(lane.id)} lost ${device.name} while a claim was starting it${park ? ', because the lane was parked' : ''}`,
      [
        {
          who: describeOwner(lane.owner),
          folder: text(row, 'worktree'),
          since: formatTime(park?.since ?? int(row, 'last_used_at')),
          detail: `last used the lane for: ${text(row, 'last_action')}`,
        },
      ],
      [`${CLI} up   (gives the lane a device again)`, `${CLI} status   (the lane, and the device it holds)`],
    );
  }

  /** Gives up every claim of this process, which is about to exit, and lands what they left. */
  cancelPending(): Error | null {
    const me = this.self();
    claimsUnderWay.delete(this.processKey(me));
    return this.abandon(me, this.keeper(), []);
  }

  private abandon(me: ProcessIdentity, keeper: ProcessIdentity | null, settling: readonly Settlement[]): Error | null {
    this.stash(me, settling);
    const pending = this.unstash(me);
    let work: Work;
    try {
      const listings = this.listOwn(me, pending);
      work = this.store.write(() => {
        this.dropTicket(me, null);
        const others = this.landLeftovers(pending, listings, me, keeper, []);
        return this.inWrite({ own: [], others }, me, keeper, [], 'claim:stopped-device');
      });
    } catch (cleanupError) {
      this.stash(me, pending);
      return asError(cleanupError);
    }
    this.afterWrite(work, me, keeper, [], 'claim:stopped-device');
    return null;
  }

  private attempt(
    request: ClaimRequest,
    caller: Caller,
    spec: DeviceSpec | null,
    backend: DeviceBackend | null,
    me: ProcessIdentity,
    keeper: ProcessIdentity | null,
    verdicts: Verdicts,
    listings: Listings,
    listening: ReadonlySet<number>,
    settling: readonly Settlement[],
    stopped: Set<string>,
    progress: Progress,
  ): AttemptResult {
    this.step('claim:locked');
    const db = this.store.db;
    const now = this.clock.now();
    const retiring = this.landLeftovers(settling, listings, me, keeper, progress.notes);
    if (this.sweep(verdicts, now) || leftRows(db).length > 0) progress.found = true;
    const { listed, leases, returnedSinceSnapshot } = this.reconcileAll(
      verdicts,
      backend,
      listings,
      me,
      keeper,
      now,
      stopped,
      progress.notes,
    );
    this.step('claim:swept');
    if (retiring.length + leases.length > 0) return { kind: 'leased', leases: [...retiring, ...leases] };
    if (request.device !== null && (returnedSinceSnapshot || this.freedSinceListing(verdicts.ended, listings))) {
      return { kind: 'relist' };
    }

    const seat = request.place ? this.seatOf(request.place, request.device, spec, progress.notes) : null;
    const mine = seat
      ? seat.own
        ? seat.lane
        : seat.row
      : db.prepare('SELECT * FROM claims WHERE owner_key = ? AND worktree = ?').get(caller.key, caller.worktree);
    if (mine && !seat) this.recognise(mine, request.owner);
    const existing =
      mine ?? (seat ? undefined : this.returning(request.owner, caller, now, row => isProven(this.verdictFor(row, verdicts))));
    const existingId = existing ? text(existing, 'id') : null;
    if (existingId !== null && !seat) this.refuseTakenName(existingId, request.device);
    let needDevice = request.device !== null;
    let held: Row | undefined;
    if (existingId !== null) {
      held = db.prepare('SELECT * FROM devices WHERE claim_id = ?').get(existingId);
      const platform = held ? (text(held, 'platform') as Platform) : null;
      const vanished =
        held && verdicts.known.get(text(held, 'name')) === text(held, 'device_id') && !listed?.has(text(held, 'device_id'));
      if (held && platform === request.device?.platform && listed && vanished) {
        db.prepare('DELETE FROM devices WHERE name = ?').run(text(held, 'name'));
        progress.notes.push(`your ${NOUN[platform]} ${text(held, 'name')} no longer exists; claiming another`);
        held = undefined;
      } else if (held) {
        needDevice = false;
      }
    }

    const heldBrowser = existingId === null ? undefined : db.prepare('SELECT * FROM browsers WHERE claim_id = ?').get(existingId);
    const browserChange = request.browser
      ? existingId !== null && heldBrowser !== undefined && text(heldBrowser, 'driver') !== request.browser.driver
        ? `this lane's browser is driven by ${request.browser.driver} now, not ${text(heldBrowser, 'driver')}`
        : null
      : null;
    const wanted = [...request.services, ...browserServices(request)].filter(
      s => existingId === null || !db.prepare('SELECT 1 FROM ports WHERE claim_id = ? AND service = ?').get(existingId, s.name),
    );
    const refuse = (refusal: Refusal): AttemptResult => {
      this.dropTicket(me, progress.taken);
      this.dropReservation(me, progress.taken);
      return { kind: 'refused', refusal };
    };
    const portPlan = this.planPorts(wanted, listening, now);
    if (portPlan instanceof Refusal) return refuse(portPlan);
    const emulator = this.planEmulatorPort(request, existingId, held, needDevice, listed, listening, now);
    if (emulator instanceof Refusal) return refuse(emulator);

    let deviceName: string | null = null;
    if (needDevice && spec && backend && listed) {
      const strict = request.device?.strict === true;
      const saved = existingId === null ? null : readPhonePark(db, existingId);
      const plan = this.planDevice(
        spec,
        strict,
        request.device?.prefer ?? saved?.restarts.device?.name,
        this.takingFor(seat ? text(seat.lane, 'id') : existingId, existingId, request.device?.clears === true),
        backend,
        listed,
        verdicts.table,
        me,
        keeper,
        now,
        caller,
        progress,
        seat?.queues ?? true,
      );
      if (plan.kind === 'wait' && seat && !seat.queues) return refuse(this.noRoom(plan, seat, request.place?.name ?? ''));
      if (plan.kind !== 'assign') return plan;
      deviceName = plan.name;
    }

    const action = request.action ?? 'claim';
    let laneId: string;
    if (existingId !== null && seat) laneId = existingId;
    else if (existingId !== null) {
      laneId = existingId;
      db.prepare(
        'UPDATE claims SET last_used_at = ?, last_action = ?, owner_pid = ?, owner_start = ?, owner_session = ? WHERE id = ?',
      ).run(
        now,
        action,
        request.owner.process?.pid ?? null,
        request.owner.process?.start ?? null,
        request.owner.sessionId,
        laneId,
      );
    } else {
      do laneId = randomBytes(4).toString('hex');
      while (
        db.prepare('SELECT 1 FROM resources WHERE claim_id = ?').get(laneId) ||
        db.prepare('SELECT 1 FROM browsers WHERE claim_id = ?').get(laneId)
      );
      db.prepare(
        `INSERT INTO claims (id, token, owner_key, owner_kind, owner_pid, owner_start, owner_session, owner_thread,
           project_root, worktree, created_at, last_used_at, last_action)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        laneId,
        seat ? text(seat.lane, 'token') : randomBytes(24).toString('base64url'),
        seat ? untiedKey(text(seat.lane, 'owner_key'), request.place?.name ?? '', laneId) : caller.key,
        request.owner.kind,
        request.owner.process?.pid ?? null,
        request.owner.process?.start ?? null,
        seat ? null : request.owner.sessionId,
        seat ? null : request.owner.threadId,
        request.projectRoot,
        request.worktree,
        now,
        now,
        action,
      );
      if (seat && request.place) {
        const { name, app, platform } = request.place;
        const tie = { lane: text(seat.lane, 'id'), name, app, platform };
        insertTie(db, laneId, tie);
        noteTie(this.dir, laneId, tie);
      }
    }
    for (const pick of portPlan.picks) {
      db.prepare('INSERT INTO ports (port, type, service, claim_id) VALUES (?, ?, ?, ?)').run(
        pick.port,
        pick.type,
        pick.service,
        laneId,
      );
    }
    if (request.browser) {
      if (heldBrowser === undefined) {
        db.prepare('INSERT INTO browsers (claim_id, driver, session, worktree, created_at) VALUES (?, ?, ?, ?, ?)').run(
          laneId,
          request.browser.driver,
          browserSession(laneId),
          request.worktree,
          now,
        );
      } else if (browserChange !== null) {
        db.prepare('UPDATE browsers SET driver = ? WHERE claim_id = ?').run(request.browser.driver, laneId);
        progress.notes.push(browserChange);
        progress.replacedDriver = text(heldBrowser, 'driver') as BrowserDriverName;
      }
      if (!browserServices(request).some(s => s.name === BROWSER_STREAM_SERVICE)) {
        db.prepare('DELETE FROM ports WHERE claim_id = ? AND service = ?').run(laneId, BROWSER_STREAM_SERVICE);
      }
    }
    if (deviceName !== null) db.prepare('UPDATE devices SET claim_id = ? WHERE name = ?').run(laneId, deviceName);
    if (spec && backend?.templates) wantTemplate(db, backend.platform, spec, this.poolRoom(backend.platform) > 0, now);
    if (emulator.drop !== null) db.prepare('DELETE FROM ports WHERE port = ?').run(emulator.drop);
    if (emulator.add !== null && (deviceName !== null || !needDevice)) {
      db.prepare('INSERT INTO ports (port, type, service, claim_id) VALUES (?, ?, ?, ?)').run(
        emulator.add,
        EMULATOR_SERVICE,
        EMULATOR_SERVICE,
        laneId,
      );
    }
    this.dropTicket(me, progress.taken);
    if (seat) this.use(text(seat.lane, 'id'), action, now);
    this.step('claim:inserted');
    const lane = loadLane(db, laneId);
    if (!lane) throw new Error(`lane ${laneId} vanished inside its own transaction`);
    return { kind: 'done', lane, created: existingId === null, given: deviceName !== null };
  }

  /** Where the registry keeps what `place` asks for, once the lane is found up and nothing else has the name. */
  private seatOf(place: Place, device: DeviceRequest | null, spec: DeviceSpec | null, notes: string[]): Seat {
    const db = this.store.db;
    const lane = this.requireLane(place.lane);
    const id = text(lane, 'id');
    const gone = readCheck(db, id, text(lane, 'owner_key'))?.gone ?? null;
    if (gone?.reaper) throw this.beingEnded(lane, gone);
    const shared = sharedName(id, screensOf(db, id), place.name);
    if (shared) throw shared;
    const beside = besideRows(db, id);
    const row = beside.find(r => text(r, 'on_name') === place.name);
    const phone = this.phoneOf(id);
    const isFirstLost = countedScreens(db, this.dir, id).some(s => s.state === 'lost' && s.name !== place.name);
    const own =
      !row && place.name === place.platform && (place.platform === 'web' || !phone || phone.platform === place.platform);
    if (row && tieFrom(row).platform !== place.platform) throw this.nameTaken(place, tieFrom(row).platform, row);
    if (row) this.refuseAway(place, row);
    else if (own && place.platform !== 'web' && phone) this.refuseAway(place, lane);
    const held = row ? this.phoneOf(text(row, 'id')) : own ? phone : null;
    if (held && device && spec) this.sameKind(place.name, held, device, spec, notes);
    const first = beside.find(r => tieFrom(r).platform !== 'web');
    const another = screensOf(db, id).some(s => s.platform !== 'web' && s.name !== place.name && s.state === 'running');
    const returns = readPhonePark(db, text(row ?? lane, 'id')) !== null;
    const isFirst = phone ? own : first === row && !isFirstLost;
    return { lane, row, own, queues: isFirst && !(returns && another) };
  }

  /**
   * Keeps a phone or browser from being handed out as running once another call has begun to put it away or bring it back,
   * also when it began after this one looked. A lane parked with its own phone is for its caller to take first, but not
   * that phone when it was put away by itself.
   */
  private refuseAway(place: Place, row: Row): void {
    const id = text(row, 'id');
    const alone = readPhonePark(this.store.db, id);
    const park = alone ?? readPark(this.store.db, id);
    if (!park || this.isHeldBy(park, this.self()) || this.isHeldBy(park, place.dead)) return;
    if (park.state !== 'parked') throw this.rowBusy(place.name, place.lane.id, park, text(row, 'worktree'));
    if (alone || id !== place.lane.id) throw new PutAwayMeanwhile(`${place.name} was put away`);
  }

  /** The phone a row holds, or the one it gave back when it was put away. */
  private phoneOf(id: string): HeldPhone | null {
    const row = this.store.db.prepare('SELECT * FROM devices WHERE claim_id = ?').get(id);
    if (!row) {
      return readPhonePark(this.store.db, id)?.restarts.device ?? readPark(this.store.db, id)?.restarts.device ?? null;
    }
    return {
      platform: text(row, 'platform') as Platform,
      name: text(row, 'name'),
      deviceType: text(row, 'device_type'),
      deviceTypeName: text(row, 'device_type_name'),
      runtime: text(row, 'runtime'),
      runtimeName: text(row, 'runtime_name'),
    };
  }

  private nameTaken(place: Pick<Place, 'name' | 'platform' | 'lane'>, has: ProjectPlatform, row: Row): UsageError {
    const phone = this.phoneOf(text(row, 'id'));
    const is = has === 'web' || !phone ? 'a browser' : `${DEVICE_NOUN[has]}, ${phone.name}`;
    const asked = place.platform === 'web' ? 'a browser' : DEVICE_NOUN[place.platform];
    return new UsageError(
      `${place.name} of lane ${place.lane.id} is ${is}, not ${asked}; nothing was changed`,
      `pick another name, or run ${CLI} release --on ${place.name}   (it gives ${place.name} back and frees the name), then ask again`,
    );
  }

  /** Refuses a strict request for another type of phone than the one that has the name; says so of any other request. */
  private sameKind(name: string, held: HeldPhone, device: DeviceRequest, spec: DeviceSpec, notes: string[]): void {
    const other =
      (device.deviceType !== undefined && spec.deviceType !== held.deviceType) ||
      (device.runtime !== undefined && spec.runtime !== held.runtime);
    if (!other) return;
    const is = `${name} is ${held.name} (${held.deviceTypeName}, ${held.runtimeName})`;
    const asked = `${spec.deviceTypeName}, ${spec.runtimeName}`;
    const free = `${CLI} release --on ${name}`;
    if (device.strict === true) {
      throw new UsageError(
        `${is}, not the ${asked} asked for; nothing was changed`,
        `pick another name, or run ${free}   (it gives ${name} back and frees the name), then ask again`,
      );
    }
    const note = `${is}, though ${asked} was asked for; ${free} gives it back, so that asking again gets another`;
    if (!notes.includes(note)) notes.push(note);
  }

  /**
   * Refuses a claim for a phone that a row beside the lane's own already has under its platform's name, and one in a lane
   * whose own phone was put away by itself: a claim can't tell whether that phone is still as it was left, and what brings it
   * back does.
   */
  private refuseTakenName(laneId: string, device: DeviceRequest | null): void {
    if (!device) return;
    const db = this.store.db;
    const taken = besideRows(db, laneId).find(r => text(r, 'on_name') === device.platform);
    if (!taken && readPhonePark(db, laneId)) {
      const platform = this.phoneOf(laneId)?.platform ?? 'android';
      const back = `${CLI} look --on ${platform}   (brings ${platform} back, and says what was lost if anything was)`;
      const adds = `${CLI} up --platform ${device.platform}   (adds ${device.platform} beside it), or `;
      throw new UsageError(
        `lane ${laneId} has ${platform}, which was put away and is not back in full, and claim can't bring it back; nothing was changed`,
        `${device.platform === platform ? '' : adds}${back}`,
      );
    }
    if (!taken || db.prepare('SELECT 1 FROM devices WHERE claim_id = ?').get(laneId)) return;
    const phone = this.phoneOf(text(taken, 'id'));
    throw new UsageError(
      `lane ${laneId} already has ${phone ? phone.name : 'a phone'} as ${device.platform}; nothing was changed`,
      `use that one with --on ${device.platform}, or run ${CLI} release --on ${device.platform} first to get another`,
    );
  }

  /** Why a phone beside a lane's others can't be given now, which leaves the lane as it was. */
  private noRoom(wait: Wait, { lane }: Seat, name: string): Refusal {
    const id = text(lane, 'id');
    const noun = NOUN[wait.platform];
    const ahead =
      wait.queuedAhead > 0
        ? `, and ${String(wait.queuedAhead)} ${wait.queuedAhead === 1 ? 'lane' : 'lanes'} waiting for a first phone ${wait.queuedAhead === 1 ? 'goes' : 'go'} first`
        : '';
    const cap = wait.platform === 'ios' ? 'poolSize' : 'emulatorPoolSize';
    const spare = screensOf(this.store.db, id).filter(s => s.name !== name && s.platform !== 'web' && s.state === 'running');
    return new Refusal(
      'pool-busy',
      `no room for another ${noun}, asked for as ${name} in lane ${id} (${wait.pool})${ahead}; nothing was changed, and the lane keeps its phones, browsers, servers and data`,
      wait.holders.length > 0
        ? wait.holders
        : [{ who: 'no lane the registry can see', folder: this.dir, since: formatTime(this.clock.now()) }],
      [
        ...spare.map(
          s =>
            `${CLI} release --on ${s.name}   (gives this lane's ${s.row.device?.name ?? s.name} back; then ask for ${name} again)`,
        ),
        `${CLI} status   (what holds the room; ask for ${name} again once some is free, since it never waits in line)`,
        `set "${cap}": ${String(poolCap(this.config, wait.platform) + 1)} or "memoryBudgetGB": ${String(Math.ceil((this.config.memoryBudgetMb + DEVICE_MEMORY_MB[wait.platform]) / 1000))} in ${configPath(this.dir)}   (allow one more ${noun})`,
      ],
    );
  }

  /** Records a use of the whole lane, whichever phone or browser was called on: the rows beside its own follow. */
  private use(laneId: string, action: string, now: number): void {
    this.store.db.prepare('UPDATE claims SET last_used_at = ?, last_action = ? WHERE id = ?').run(now, action, laneId);
  }

  /** The place in the queue of the claim that took `mine`, or one an earlier claim of this process left there. */
  private ticketOf(me: ProcessIdentity, mine: Taken): number | null {
    const { tickets } = this.takenByOthers(me, mine);
    const row = this.store.db
      .prepare(
        `SELECT MIN(ticket) AS ticket FROM queue WHERE waiter_pid = ? AND waiter_start = ?
           AND ticket NOT IN (${tickets.map(() => '?').join(', ')})`,
      )
      .get(me.pid, me.start, ...tickets);
    return row ? optInt(row, 'ticket') : null;
  }

  /** Ends this process's places in the queue, but not those of its claims under way other than the one that took `mine`. */
  private dropTicket(me: ProcessIdentity, mine: Taken | null): void {
    const { tickets } = this.takenByOthers(me, mine);
    this.store.db
      .prepare(
        `DELETE FROM queue WHERE waiter_pid = ? AND waiter_start = ? AND ticket NOT IN (${tickets.map(() => '?').join(', ')})`,
      )
      .run(me.pid, me.start, ...tickets);
    if (mine) mine.ticket = null;
  }

  /** Ends this process's reservations of devices to create, but not those of its other claims, as `dropTicket` does. */
  private dropReservation(me: ProcessIdentity, mine: Taken): void {
    const others = [...this.takenByOthers(me, mine).names];
    this.store.db
      .prepare(
        `DELETE FROM devices WHERE device_id IS NULL AND creator_pid = ? AND creator_start = ?
           AND NOT EXISTS (SELECT 1 FROM device_leases l WHERE l.reservation = devices.name)
           AND name NOT IN (${others.map(() => '?').join(', ')})`,
      )
      .run(me.pid, me.start, ...others);
  }

  private sweep(verdicts: Verdicts, now: number): boolean {
    const db = this.store.db;
    let found = false;
    for (const row of db.prepare('SELECT * FROM claims WHERE id NOT IN (SELECT claim_id FROM lane_screens)').all()) {
      const state = ownerState(this.verdictFor(row, verdicts), worktreeState(text(row, 'worktree')));
      if (isProven(state) && this.foundGone(row, state, now)) found = true;
    }
    this.dropDeadTickets(verdicts);
    db.prepare('DELETE FROM history WHERE ended_at < ?').run(now - HISTORY_KEEP_MS);
    return found;
  }

  private dropDeadTickets(verdicts: Verdicts): void {
    const db = this.store.db;
    for (const row of db.prepare('SELECT * FROM queue').all()) {
      const ticket = int(row, 'ticket');
      if (!verdicts.tickets.has(ticket)) continue;
      const verdict = judgeProcess({ pid: int(row, 'waiter_pid'), start: text(row, 'waiter_start') }, verdicts.table);
      if (isProven(verdict)) db.prepare('DELETE FROM queue WHERE ticket = ?').run(ticket);
    }
  }

  /** Records the lane's owner as found gone, which ends its hold; the sweep parks the lane, and ends it once it stays gone. */
  private foundGone(row: Row, state: ProvenState, now: number): boolean {
    const db = this.store.db;
    const id = text(row, 'id');
    const key = text(row, 'owner_key');
    if (!noteGone(db, id, key, state, now)) return false;
    dropHold(db, id, key);
    return true;
  }

  private beingEnded(row: Row, gone: OwnerGone): Refusal {
    const pid = String(gone.reaper?.pid ?? 'unknown');
    return new Refusal(
      'lane-busy',
      `lane ${text(row, 'id')} is being ended: its owner was found ${describeState(gone.state)} at ${formatTime(gone.foundAt)} and did not come back within ${formatAge(RETURN_WINDOW_MS)}`,
      [
        {
          who: `the sweep ending it (pid ${pid})`,
          folder: text(row, 'worktree'),
          since: formatTime(gone.reapingSince ?? gone.foundAt),
        },
      ],
      [`${CLI} up   (again once it has ended; it claims a new lane)`, `${CLI} status   (the lane, and the process ending it)`],
    );
  }

  /**
   * Takes `owner`, which presents the lane's own owner key, as the process to judge the lane by: a Codex thread's
   * process that came back, or an owner a check took for gone. Either way the lane is its owner's again.
   */
  private recognise(row: Row, owner: Owner): void {
    const db = this.store.db;
    const id = text(row, 'id');
    const gone = readCheck(db, id, text(row, 'owner_key'))?.gone ?? null;
    if (gone?.reaper) throw this.beingEnded(row, gone);
    const moved = owner.process !== null && !sameIdentity(ownerFromRow(row).process, owner.process);
    if (!moved && gone === null) return;
    if (owner.process && moved) {
      db.prepare('UPDATE claims SET owner_pid = ?, owner_start = ? WHERE id = ?').run(owner.process.pid, owner.process.start, id);
    }
    dropCheck(db, id);
  }

  /**
   * The lane a gone process of the caller's own Claude Code session held in the caller's folder, taken over by the
   * caller with its ports, resources and record: when the lane's owner was found gone less than RETURN_WINDOW_MS ago
   * and nothing has begun to end the lane, or when `gone` judges that owner gone now.
   */
  private returning(owner: Owner, caller: Caller, now: number, gone: (row: Row) => boolean): Row | undefined {
    const db = this.store.db;
    const session = hostSession(owner);
    if (owner.kind !== 'claude' || session === null) return undefined;
    const rows = db
      .prepare(
        `SELECT * FROM claims WHERE worktree = ? AND owner_kind = 'claude' AND owner_session = ? AND owner_key != ?
           ORDER BY last_used_at DESC, id`,
      )
      .all(caller.worktree, session, caller.key);
    for (const row of rows) {
      const found = readCheck(db, text(row, 'id'), text(row, 'owner_key'))?.gone ?? null;
      const back = found ? found.reaper === null && now < found.foundAt + RETURN_WINDOW_MS : gone(row);
      if (!back) continue;
      const id = text(row, 'id');
      db.prepare(
        `UPDATE claims SET owner_key = ?, owner_kind = ?, owner_pid = ?, owner_start = ?, owner_session = ?, owner_thread = ?,
           last_used_at = ?, last_action = ? WHERE id = ?`,
      ).run(
        caller.key,
        owner.kind,
        owner.process?.pid ?? null,
        owner.process?.start ?? null,
        owner.sessionId,
        owner.threadId,
        now,
        'returned',
        id,
      );
      db.prepare('DELETE FROM holds WHERE claim_id = ?').run(id);
      dropCheck(db, id);
      return db.prepare('SELECT * FROM claims WHERE id = ?').get(id);
    }
    return undefined;
  }

  private reconcileAll(
    verdicts: Verdicts,
    wanted: DeviceBackend | null,
    listings: Listings,
    me: ProcessIdentity,
    keeper: ProcessIdentity | null,
    now: number,
    stopped: Set<string>,
    notes: string[],
  ): { listed: Map<string, BackendDevice> | null; leases: DeviceLease[]; returnedSinceSnapshot: boolean } {
    let listed: Map<string, BackendDevice> | null = null;
    const leases: DeviceLease[] = [];
    let returnedSinceSnapshot = false;
    for (const [platform, devices] of listings) {
      if (devices instanceof Error) {
        notes.push(`could not check the ${platform} pool: ${devices.message}`);
        continue;
      }
      const found = byId(devices);
      for (const lease of this.recoverDead(platform, devices, found, verdicts, me, keeper, now, notes)) {
        stopped.add(lease.name);
        leases.push(lease);
      }
      this.forgetMissing(platform, found, verdicts, notes);
      if (platform === wanted?.platform) listed = found;
      for (const row of this.store.db
        .prepare('SELECT * FROM devices WHERE platform = ? AND device_id IS NOT NULL AND claim_id IS NULL ORDER BY name')
        .all(platform)) {
        const name = text(row, 'name');
        const device = found.get(text(row, 'device_id'));
        if (stopped.has(name) || !device?.booted) continue;
        if (verdicts.free.get(name) !== text(row, 'device_id')) {
          returnedSinceSnapshot = true;
          continue;
        }
        const lease = leaseDevice(this.store.db, name, {
          reservation: this.leaseName(name, 'shutdown', devices),
          work: 'shutdown',
          holder: me,
          keeper,
          consolePort: consolePortOf(device.serial),
          now,
        });
        if (!lease) continue;
        stopped.add(name);
        leases.push(lease);
      }
    }
    return { listed, leases, returnedSinceSnapshot };
  }

  private recoverDead(
    platform: Platform,
    devices: readonly BackendDevice[],
    found: ReadonlyMap<string, BackendDevice>,
    verdicts: Verdicts,
    me: ProcessIdentity,
    keeper: ProcessIdentity | null,
    now: number,
    notes: string[],
  ): DeviceLease[] {
    const db = this.store.db;
    const leased = leaseReservations(db);
    const reserved = db.prepare(
      `SELECT * FROM devices WHERE platform = ? AND device_id IS NULL AND name NOT IN (${TEMPLATE_PLACES})`,
    );
    for (const row of reserved.all(platform)) {
      const name = text(row, 'name');
      const creator = { pid: int(row, 'creator_pid'), start: text(row, 'creator_start') };
      const seen = verdicts.reservations.get(name);
      if (leased.has(name) || !seen || !sameProcess(seen, creator)) continue;
      if (isProven(judgeProcess(creator, verdicts.table))) notes.push(this.settleReservation(row, devices));
    }
    const taken: DeviceLease[] = [];
    for (const lease of allLeases(db)) {
      const seen = verdicts.leases.get(lease.reservation);
      if (lease.platform !== platform || !seen || !sameProcess(seen, lease.holder)) continue;
      if (!isProven(judgeProcess(lease.holder, verdicts.table))) continue;
      const next = this.recoverLease(lease, found, me, keeper, now, notes);
      if (next) taken.push(next);
    }
    return taken;
  }

  private recoverLease(
    lease: DeviceLease,
    found: ReadonlyMap<string, BackendDevice>,
    me: ProcessIdentity,
    keeper: ProcessIdentity | null,
    now: number,
    notes: string[],
  ): DeviceLease | null {
    const db = this.store.db;
    const noun = NOUN[lease.platform];
    const doing: Record<DeviceWork, string> = { shutdown: 'shutting it down', delete: 'deleting it' };
    const borrower = `the run that borrowed it for lane ${lease.lane ?? 'unknown'} (pid ${String(lease.holder.pid)})`;
    const stopped =
      lease.work === 'borrow'
        ? `${borrower} ended without giving it back`
        : `the process ${doing[lease.work]} stopped before it finished`;
    const device = found.get(lease.id);
    if (!device) {
      endLease(db, lease, 'gone', poolCap(this.config, lease.platform));
      notes.push(
        `forgot pool ${noun} ${lease.name}: it no longer exists, and ${lease.work === 'borrow' ? `${borrower} has ended` : `the process ${doing[lease.work]} had stopped`}`,
      );
      return null;
    }
    if (!device.booted) return this.endOrRetire(lease, 'present', me, keeper, notes, stopped);
    notes.push(
      lease.work === 'borrow'
        ? `took back pool ${noun} ${lease.name} to shut it down: ${stopped}`
        : `took over shutting down pool ${noun} ${lease.name}: ${stopped}`,
    );
    return handOver(db, lease, {
      reservation: this.leaseName(lease.name, 'shutdown', [...found.values()]),
      work: 'shutdown',
      holder: me,
      keeper,
      consolePort: lease.consolePort ?? consolePortOf(device.serial),
      now,
    });
  }

  private forgetMissing(
    platform: Platform,
    found: ReadonlyMap<string, BackendDevice>,
    verdicts: Verdicts,
    notes: string[],
  ): void {
    const db = this.store.db;
    for (const row of db.prepare('SELECT * FROM devices WHERE platform = ? AND device_id IS NOT NULL').all(platform)) {
      const name = text(row, 'name');
      const id = text(row, 'device_id');
      if (found.has(id) || optText(row, 'claim_id') !== null || verdicts.known.get(name) !== id) continue;
      db.prepare('DELETE FROM devices WHERE name = ?').run(name);
      notes.push(`forgot pool ${NOUN[platform]} ${name}: it no longer exists`);
    }
  }

  private recover(
    recovery: Recovery | null,
    me: ProcessIdentity,
    keeper: ProcessIdentity | null,
    notes: string[],
  ): DeviceLease[] {
    if (!recovery) return [];
    const now = this.clock.now();
    const taken: DeviceLease[] = [];
    for (const [platform, devices] of recovery.listings) {
      if (devices instanceof Error) continue;
      taken.push(...this.recoverDead(platform, devices, byId(devices), recovery.verdicts, me, keeper, now, notes));
    }
    return taken;
  }

  private leaseName(name: string, work: DeviceLease['work'], listed: readonly BackendDevice[]): string {
    const db = this.store.db;
    const taken = new Set(listed.map(d => d.name));
    let reservation: string;
    do reservation = `${name}.${work}.${randomBytes(2).toString('hex')}`;
    while (
      taken.has(reservation) ||
      db.prepare('SELECT 1 FROM devices WHERE name = ?').get(reservation) ||
      db.prepare('SELECT 1 FROM device_leases WHERE reservation = ?').get(reservation)
    );
    return reservation;
  }

  private settleReservation(row: Row, listed: readonly BackendDevice[]): string {
    const db = this.store.db;
    const name = text(row, 'name');
    const noun = NOUN[text(row, 'platform') as Platform];
    const named = listed.filter(d => d.name === name);
    const only = named.length === 1 ? named[0] : undefined;
    if (only && !db.prepare('SELECT 1 FROM devices WHERE device_id = ?').get(only.id)) {
      db.prepare('UPDATE devices SET device_id = ?, creator_pid = NULL, creator_start = NULL WHERE name = ?').run(only.id, name);
      return `adopted pool ${noun} ${name} (${only.id}), left when creating it was interrupted`;
    }
    db.prepare('DELETE FROM devices WHERE name = ?').run(name);
    return `dropped the reservation for ${name}, left when creating it was interrupted`;
  }

  private planPorts(wanted: readonly ServiceRequest[], listening: ReadonlySet<number>, now: number): PortPlan | Refusal {
    const held = new Map<number, string>();
    for (const row of this.store.db.prepare('SELECT port, claim_id FROM ports').all())
      held.set(int(row, 'port'), text(row, 'claim_id'));
    const picks: ClaimedPort[] = [];
    for (const service of wanted) {
      const block = this.config.blocks[service.type];
      if (!block) continue;
      let port: number | undefined;
      for (let p = block.first; p <= block.last && port === undefined; p++) {
        if (!held.has(p) && !listening.has(p) && !picks.some(x => x.port === p)) port = p;
      }
      if (port === undefined) return this.portsExhausted(service.type, held, listening, now);
      picks.push({ service: service.name, type: service.type, port });
    }
    return { picks };
  }

  private planEmulatorPort(
    request: LaneRequest,
    laneId: string | null,
    held: Row | undefined,
    needDevice: boolean,
    listed: Map<string, BackendDevice> | null,
    listening: ReadonlySet<number>,
    now: number,
  ): EmulatorPortPlan | Refusal {
    const none = { add: null, drop: null };
    if (request.device?.platform !== 'android' || !listed) return none;
    if (!needDevice && (!held || text(held, 'platform') !== 'android')) return none;
    const row =
      laneId === null
        ? undefined
        : this.store.db.prepare('SELECT port FROM ports WHERE claim_id = ? AND service = ?').get(laneId, EMULATOR_SERVICE);
    const current = row ? int(row, 'port') : null;
    if (current !== null) {
      const running = held ? listed.get(text(held, 'device_id'))?.serial : undefined;
      const occupied = running !== emulatorSerial(current) && (listening.has(current) || listening.has(current + 1));
      if (!occupied) return none;
    }
    const [pick] = this.freeConsolePorts(listed, listening);
    if (pick === undefined) return this.emulatorPortsExhausted(listening, now);
    return { add: pick, drop: current };
  }

  /**
   * The console ports, highest first, of the emulator console and adb pairs that no lane, lease or listed emulator
   * holds and nothing was found listening on.
   */
  private freeConsolePorts(listed: ReadonlyMap<string, BackendDevice>, listening: ReadonlySet<number>): number[] {
    const taken = new Set([
      ...this.store.db
        .prepare('SELECT port FROM ports WHERE port BETWEEN ? AND ?')
        .all(EMULATOR_PORTS.first, EMULATOR_PORTS.last)
        .map(r => int(r, 'port')),
      ...leasedConsolePorts(this.store.db),
    ]);
    const running = new Set([...listed.values()].flatMap(d => (d.serial ? [d.serial] : [])));
    return emulatorConsolePorts().filter(
      p => !taken.has(p) && !taken.has(p + 1) && !listening.has(p) && !listening.has(p + 1) && !running.has(emulatorSerial(p)),
    );
  }

  private freedSinceListing(seq: number, listings: Listings): boolean {
    const db = this.store.db;
    for (const end of db.prepare('SELECT DISTINCT device FROM history WHERE seq > ? AND device IS NOT NULL').all(seq)) {
      const row = db
        .prepare('SELECT platform, device_id FROM devices WHERE name = ? AND claim_id IS NULL AND device_id IS NOT NULL')
        .get(text(end, 'device'));
      if (!row || !this.backends[text(row, 'platform') as Platform]) continue;
      const listed = listings.get(text(row, 'platform') as Platform);
      if (!listed || listed instanceof Error || !listed.some(d => d.id === text(row, 'device_id') && d.booted)) return true;
    }
    return false;
  }

  private emulatorPortsExhausted(listening: ReadonlySet<number>, now: number): Refusal {
    const db = this.store.db;
    const rows = db
      .prepare(
        'SELECT DISTINCT c.* FROM claims c JOIN ports p ON p.claim_id = c.id WHERE p.port BETWEEN ? AND ? ORDER BY c.last_used_at',
      )
      .all(EMULATOR_PORTS.first, EMULATOR_PORTS.last);
    const holders = rows.map(row => this.holderOf(row, now));
    const foreign = emulatorConsolePorts().filter(p => listening.has(p) || listening.has(p + 1));
    if (foreign.length > 0) {
      holders.push({
        who: `emulators or other processes the registry did not start, on console ports ${foreign.sort((a, b) => a - b).join(', ')}`,
        folder: '(unknown)',
        since: '(unknown)',
        detail: 'adb devices lists the emulators among them',
      });
    }
    const mostIdle = rows[0];
    return new Refusal(
      'ports-exhausted',
      `no free Android emulator console and adb port pair in ${EMULATOR_RANGE}, the only ports a running adb server scans`,
      holders.length > 0 ? holders : [{ who: 'no lane the registry can see', folder: this.dir, since: formatTime(now) }],
      [
        mostIdle ? this.releaseOf(mostIdle) : `${CLI} status`,
        `lsof -nP -iTCP:${EMULATOR_RANGE} -sTCP:LISTEN   (names the processes on those ports)`,
      ],
    );
  }

  private memoryInUse(pool: readonly Row[], running: Verdicts['table'], isMine: (row: Row) => boolean): number {
    const leased = leaseReservations(this.store.db);
    let used = 0;
    for (const row of pool) {
      const busy = optText(row, 'claim_id') !== null || optText(row, 'device_id') === null;
      const deleting = leased.get(text(row, 'name')) === 'delete';
      if (busy && !deleting && !isMine(row)) used += memoryOf(this.store.db, row, running);
    }
    return used;
  }

  /** The pool's rows, and apart from them those that hold a place for a template being made, which yields to any lane. */
  private poolRows(): { pool: Row[]; places: Row[] } {
    const making = new Set(
      this.templates().flatMap(t => (t.state === 'making' && t.name !== null ? [templatePlaceName(t.name)] : [])),
    );
    const rows = this.store.db.prepare('SELECT * FROM devices ORDER BY created_at, name').all();
    const yields = (row: Row) => making.has(text(row, 'name'));
    return { pool: rows.filter(r => !yields(r)), places: rows.filter(yields) };
  }

  private poolRoom(platform: Platform): number {
    const row = this.store.db.prepare('SELECT COUNT(*) AS n FROM devices WHERE platform = ?').get(platform);
    return poolCap(this.config, platform) - (row ? int(row, 'n') : 0);
  }

  private poolSummary(pool: readonly Row[], running: Verdicts['table']): string {
    const leased = leaseReservations(this.store.db);
    const counts = (platform: Platform) => {
      const rows = pool.filter(r => text(r, 'platform') === platform);
      const claimed = rows.filter(r => optText(r, 'claim_id') !== null).length;
      const borrowed = rows.filter(r => leased.get(text(r, 'name')) === 'borrow').length;
      return `${String(claimed)} of ${String(rows.length)} ${NOUN[platform]}s claimed${borrowed > 0 ? `, ${String(borrowed)} borrowed` : ''} (at most ${String(poolCap(this.config, platform))})`;
    };
    const used = this.memoryInUse(pool, running, () => false);
    return `${counts('ios')}, ${counts('android')}; ${gigabytes(used)} of the ${gigabytes(this.config.memoryBudgetMb)} memory budget in use`;
  }

  private planDevice(
    spec: DeviceSpec,
    strict: boolean,
    prefer: string | undefined,
    taking: (device: Row) => Taking,
    backend: DeviceBackend,
    listed: Map<string, BackendDevice>,
    running: Verdicts['table'],
    me: ProcessIdentity,
    keeper: ProcessIdentity | null,
    now: number,
    caller: Caller,
    progress: Progress,
    queues: boolean,
  ): DevicePlan {
    const db = this.store.db;
    const platform = backend.platform;
    const noun = NOUN[platform];
    const { taken } = progress;
    let ticket = queues ? this.ticketOf(me, taken) : Number.MAX_SAFE_INTEGER;
    if (ticket === null) {
      const inserted = db
        .prepare(
          'INSERT INTO queue (waiter_pid, waiter_start, owner_key, owner_label, worktree, enqueued_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(me.pid, me.start, caller.key, caller.label, caller.worktree, now);
      ticket = Number(inserted.lastInsertRowid);
      this.step('claim:ticketed');
    }
    if (queues) taken.ticket = ticket;
    const aheadRow = db
      .prepare(
        `SELECT COUNT(*) AS ahead FROM queue q WHERE q.ticket < ? AND NOT EXISTS (
           SELECT 1 FROM devices d WHERE d.device_id IS NULL AND d.creator_pid = q.waiter_pid AND d.creator_start = q.waiter_start
             AND NOT EXISTS (SELECT 1 FROM device_leases l WHERE l.reservation = d.name))`,
      )
      .get(ticket);
    const ahead = aheadRow ? int(aheadRow, 'ahead') : 0;
    const { pool, places } = this.poolRows();
    const leased = leaseReservations(db);
    const others = this.takenByOthers(me, taken).names;
    const isMine = (r: Row) =>
      optText(r, 'device_id') === null &&
      optInt(r, 'creator_pid') === me.pid &&
      optText(r, 'creator_start') === me.start &&
      !leased.has(text(r, 'name')) &&
      !others.has(text(r, 'name'));
    const rows = pool.filter(r => text(r, 'platform') === platform);
    const mine = rows.find(isMine);
    const free = this.savedLast(
      rows.filter(r => {
        const id = optText(r, 'device_id');
        return id !== null && optText(r, 'claim_id') === null && listed.has(id);
      }),
    );
    const room = Math.max(0, poolCap(this.config, platform) - (rows.length - (mine ? 1 : 0)));
    const spareMemory = this.config.memoryBudgetMb - this.memoryInUse(pool, running, isMine);
    const fits = Math.floor(spareMemory / DEVICE_MEMORY_MB[platform]);
    const wait = (queuedAhead: number): Wait => {
      this.dropReservation(me, taken);
      return { kind: 'wait', platform, queuedAhead, ...this.poolHolders(now, ticket), pool: this.poolSummary(pool, running) };
    };
    const makeWay = (left: number) => this.makeWay(places, platform, left, spareMemory - DEVICE_MEMORY_MB[platform], now);
    const obtainable = Math.min(free.length + room, fits);
    if (ahead > 0 && obtainable <= ahead) return wait(obtainable > 0 || !queues ? ahead : 0);
    const leaves = spareMemory - DEVICE_MEMORY_MB[platform];
    if (!queues && ahead > 0 && leaves < ahead * Math.max(...Object.values(DEVICE_MEMORY_MB))) return wait(ahead);
    if (fits > 0) {
      const matches = (r: Row) => text(r, 'device_type') === spec.deviceType && text(r, 'runtime') === spec.runtime;
      const freely = free.filter(r => taking(r) === 'freely');
      const match =
        freely.find(r => matches(r) && text(r, 'name') === prefer) ??
        freely.find(matches) ??
        (room === 0 && !(strict && freely.length > 0) ? free.find(r => matches(r) && taking(r) === 'last') : undefined);
      if (match) {
        const givenUp = makeWay(room);
        if (givenUp) return givenUp;
        this.dropReservation(me, taken);
        return { kind: 'assign', name: text(match, 'name') };
      }
      const score = (r: Row) =>
        (text(r, 'device_type') === spec.deviceType ? 2 : 0) + (text(r, 'runtime') === spec.runtime ? 1 : 0);
      const nearest = (rows: readonly Row[]) => [...rows].sort((a, b) => score(b) - score(a))[0];
      const spare = nearest(freely) ?? nearest(free.filter(r => taking(r) === 'never')) ?? nearest(free);
      if (spare && room === 0 && !strict && freely.includes(spare)) {
        const givenUp = makeWay(room);
        if (givenUp) return givenUp;
        this.dropReservation(me, taken);
        progress.notes.push(
          `took free pool ${noun} ${text(spare, 'name')} (${text(spare, 'device_type_name')}, ${text(spare, 'runtime_name')}) though ${spec.deviceTypeName}, ${spec.runtimeName} was asked for: the pool is full, and a device type is a preference unless the lane is strict`,
        );
        return { kind: 'assign', name: text(spare, 'name') };
      }
      const reserve = (retire: DeviceLease | null) => {
        const plan = this.reserve(spec, backend, listed, me, now, mine, retire);
        taken.names.add(plan.name);
        return plan;
      };
      if (room > 0) return makeWay(room - 1) ?? reserve(null);
      if (spare) {
        const givenUp = makeWay(room);
        if (givenUp) return givenUp;
        const retire = leaseDevice(db, text(spare, 'name'), {
          reservation: this.leaseName(text(spare, 'name'), 'delete', [...listed.values()]),
          work: 'delete',
          holder: me,
          keeper,
          consolePort: null,
          now,
        });
        if (retire) return reserve(retire);
      }
    }
    return wait(0);
  }

  /** Free phones in the order they are handed out: one that a lane put away, to go on with later, only when no other fits. */
  private savedLast(free: Row[]): Row[] {
    const saved = savedPhones(this.store.db);
    return free.sort((a, b) => Number(saved.has(text(a, 'name'))) - Number(saved.has(text(b, 'name'))));
  }

  /**
   * How a phone of lane `laneId`, on row `rowId` or null for one it hasn't got yet, takes a free pool device. What another
   * phone of the lane comes back to is left for that one, and so is what it left its data on, unless the caller `clears` it.
   */
  private takingFor(laneId: string | null, rowId: string | null, clears: boolean): (device: Row) => Taking {
    if (laneId === null) return () => 'freely';
    const db = this.store.db;
    const away = screensOf(db, laneId).filter(s => s.state === 'put away' && s.row.id !== rowId);
    const awaited = new Set(away.map(phoneName));
    return device => {
      if (awaited.has(text(device, 'name'))) return clears ? 'last' : 'awaited';
      const holder = clears ? null : dataHolder(db, text(device, 'device_id'));
      if (holder === null || holder.row === rowId) return 'freely';
      const lane = (tieOf(db, holder.row) ?? notedTie(this.dir, holder.row))?.lane ?? holder.row;
      return lane === laneId ? 'never' : 'freely';
    };
  }

  private reserve(
    spec: DeviceSpec,
    backend: DeviceBackend,
    listed: Map<string, BackendDevice>,
    me: ProcessIdentity,
    now: number,
    mine: Row | undefined,
    retire: DeviceLease | null,
  ): Creation {
    const db = this.store.db;
    if (mine) {
      const name = text(mine, 'name');
      db.prepare('UPDATE devices SET device_type = ?, device_type_name = ?, runtime = ?, runtime_name = ? WHERE name = ?').run(
        spec.deviceType,
        spec.deviceTypeName,
        spec.runtime,
        spec.runtimeName,
        name,
      );
      return { kind: 'create', backend, name, spec, retire };
    }
    const name = this.insertReservation(backend.platform, spec, listed, me, now);
    this.step('claim:reserved');
    return { kind: 'create', backend, name, spec, retire };
  }

  /** Records a pool device `me` is about to create, under a name no device or record has, and returns the name. */
  private insertReservation(
    platform: Platform,
    spec: DeviceSpec,
    listed: ReadonlyMap<string, BackendDevice>,
    me: ProcessIdentity,
    now: number,
  ): string {
    const db = this.store.db;
    const taken = new Set([...listed.values()].map(d => d.name));
    let name: string;
    do {
      name = `${diskNames(this.dir).pool[platform]}${randomBytes(3).toString('hex')}`;
    } while (taken.has(name) || db.prepare('SELECT 1 FROM devices WHERE name = ?').get(name));
    db.prepare(
      `INSERT INTO devices (name, platform, device_id, device_type, device_type_name, runtime, runtime_name,
         creator_pid, creator_start, claim_id, created_at)
       VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    ).run(name, platform, spec.deviceType, spec.deviceTypeName, spec.runtime, spec.runtimeName, me.pid, me.start, now);
    return name;
  }

  private end(row: Row, reason: EndReason, by: Caller, now: number): EndedLane {
    const db = this.store.db;
    const id = text(row, 'id');
    const device = db.prepare('SELECT name FROM devices WHERE claim_id = ?').get(id);
    const processes = processesOf(db, id);
    const needed = laneActive(readPark(db, id)) ? laneNeeds(db, id) : [];
    const ended: EndedLane = {
      id,
      owner: describeOwner(ownerFromRow(laneBeside(db, row) ?? row)),
      worktree: text(row, 'worktree'),
      device: device ? text(device, 'name') : null,
      reason,
      createdAt: int(row, 'created_at'),
      lastUsedAt: int(row, 'last_used_at'),
      lastAction: text(row, 'last_action'),
      endedAt: now,
      by: by.label,
      ...(processes.length > 0 ? { processes } : {}),
    };
    db.prepare(
      `INSERT INTO history (claim_id, owner_key, owner_label, worktree, device, reason, created_at, last_used_at, last_action,
         by_owner_key, by_label, by_worktree, ended_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      text(row, 'owner_key'),
      ended.owner,
      ended.worktree,
      ended.device,
      reason,
      ended.createdAt,
      ended.lastUsedAt,
      ended.lastAction,
      by.key,
      by.label,
      by.worktree,
      now,
    );
    db.prepare('DELETE FROM claims WHERE id = ?').run(id);
    markNeedsUnneeded(db, needed, now);
    return ended;
  }

  /** Writes a change to a lane's park, marking the shared services it needed as unneeded when it stops being active. */
  private changePark(laneId: string, change: () => void): void {
    const db = this.store.db;
    const needed = laneActive(readPark(db, laneId)) ? laneNeeds(db, laneId) : [];
    change();
    if (needed.length > 0 && !laneActive(readPark(db, laneId))) markNeedsUnneeded(db, needed, this.clock.now());
  }

  /** Ends `rows`, each lane's with every row beside its own, and leases their phones to this process to shut down. */
  private endAndLease(
    rows: readonly Row[],
    reason: EndReason,
    by: Caller,
    me: ProcessIdentity,
    keeper: ProcessIdentity | null,
  ): { ended: EndedLane[]; leases: DeviceLease[] } {
    const db = this.store.db;
    const now = this.clock.now();
    const leases: DeviceLease[] = [];
    const endRow = (row: Row): EndedLane => {
      const id = text(row, 'id');
      const device = db.prepare('SELECT * FROM devices WHERE claim_id = ?').get(id);
      const console = db.prepare('SELECT port FROM ports WHERE claim_id = ? AND service = ?').get(id, EMULATOR_SERVICE);
      const lane = this.end(row, reason, by, now);
      this.step('release:ended');
      if (device && this.backends[text(device, 'platform') as Platform]) {
        const lease = this.leaseToStop(text(device, 'name'), console ? int(console, 'port') : null, me, keeper, now);
        if (lease) leases.push(lease);
      }
      return lane;
    };
    const ended = rows.map(row => {
      for (const beside of besideRows(db, text(row, 'id'))) endRow(beside);
      return endRow(row);
    });
    return { ended, leases };
  }

  /** Leases a phone no row holds any more to this process, which shuts it down and gives it back to the pool. */
  private leaseToStop(
    name: string,
    consolePort: number | null,
    me: ProcessIdentity,
    keeper: ProcessIdentity | null,
    now: number,
  ): DeviceLease | null {
    return leaseDevice(this.store.db, name, {
      reservation: this.leaseName(name, 'shutdown', []),
      work: 'shutdown',
      holder: me,
      keeper,
      consolePort,
      now,
    });
  }

  private holderOf(row: Row, now: number): Holder {
    const lane = laneBeside(this.store.db, row) ?? row;
    return {
      who: describeOwner(ownerFromRow(lane)),
      folder: text(row, 'worktree'),
      since: formatTime(int(row, 'created_at')),
      detail: `${this.describeRow(text(row, 'id'))}, last used ${formatAge(now - int(row, 'last_used_at'))} ago (${text(row, 'last_action')})`,
    };
  }

  private poolHolders(now: number, ticket: number): { holders: Holder[]; onlyRuns: boolean } {
    const db = this.store.db;
    const holders: Holder[] = [];
    const claimed = db
      .prepare(
        'SELECT c.*, d.name AS device_name, d.platform AS device_platform FROM claims c JOIN devices d ON d.claim_id = c.id ORDER BY c.created_at',
      )
      .all();
    for (const row of claimed) {
      const holder = this.holderOf(row, now);
      holders.push({ ...holder, detail: `${text(row, 'device_name')}, ${holder.detail ?? ''}` });
    }
    const leases = new Map(allLeases(db).map(l => [l.reservation, l]));
    const runs = new Map<string, DeviceLease[]>();
    const others: Holder[] = [];
    const left = new Map(this.templates().flatMap(t => (t.name === null ? [] : [[templatePlaceName(t.name), t.name] as const])));
    for (const row of this.poolRows().pool.filter(r => optText(r, 'device_id') === null)) {
      const article = text(row, 'platform') === 'android' ? 'an emulator' : 'a simulator';
      const template = left.get(text(row, 'name'));
      if (template !== undefined) {
        others.push({
          who: `${TOOL} itself, still to delete ${templateSetupName(template)}, which it had begun a template on`,
          folder: `(freeing ${article})`,
          since: formatTime(int(row, 'created_at')),
        });
        continue;
      }
      const lease = leases.get(text(row, 'name'));
      if (lease?.work === 'borrow') {
        const run = `${String(lease.holder.pid)}\0${lease.holder.start}\0${lease.lane ?? ''}`;
        runs.set(run, [...(runs.get(run) ?? []), lease]);
        continue;
      }
      others.push(
        lease
          ? {
              who: `a process ${lease.work === 'shutdown' ? 'shutting down' : 'deleting'} ${lease.name} (pid ${String(lease.holder.pid)})`,
              folder: `(freeing ${article})`,
              since: formatTime(int(row, 'created_at')),
              detail: lease.reservation,
            }
          : {
              who: `a process claiming a lane (pid ${String(int(row, 'creator_pid'))})`,
              folder: `(creating ${article})`,
              since: formatTime(int(row, 'created_at')),
              detail: text(row, 'name'),
            },
      );
    }
    for (const lent of runs.values()) holders.push(this.borrowerOf(lent));
    holders.push(...others);
    for (const row of db.prepare('SELECT * FROM queue WHERE ticket < ? ORDER BY ticket').all(ticket)) {
      holders.push({
        who: `${text(row, 'owner_label')}, queued ahead of you`,
        folder: text(row, 'worktree'),
        since: formatTime(int(row, 'enqueued_at')),
      });
    }
    return { holders, onlyRuns: runs.size > 0 && holders.length === runs.size };
  }

  /** A run holding borrowed devices, named by its pid, the lane it borrowed them for and the devices. */
  private borrowerOf(lent: readonly DeviceLease[]): Holder {
    const [first] = lent;
    if (!first) throw new Error('a borrowing run with no borrowed device');
    const lane = this.describeRow(first.lane ?? 'unknown');
    const row = this.store.db.prepare('SELECT worktree FROM claims WHERE id = ?').get(first.lane ?? '');
    const noun = `${NOUN[first.platform]}${lent.length === 1 ? '' : 's'}`;
    return {
      who: `a run borrowing ${String(lent.length)} ${noun} for ${lane} (pid ${String(first.holder.pid)})`,
      folder: row ? text(row, 'worktree') : `(${lane} has ended)`,
      since: formatTime(Math.min(...lent.map(l => l.since))),
      detail: `${lent.map(l => l.name).join(', ')}; given back when its run ends`,
    };
  }

  /** The command that frees what `row` holds, and who is to run it. */
  private releaseOf(row: Row): string {
    const tie = tieOf(this.store.db, text(row, 'id'));
    const lane = tie?.lane ?? text(row, 'id');
    return `${CLI} release${tie ? ` --on ${tie.name}` : ''}   (run by the session holding lane ${lane}, in ${text(row, 'worktree')})`;
  }

  /** The command that asks for a device again and waits: for a phone that was put away, which no claim brings back, a call on it. */
  private waitAgain({ place }: ClaimRequest, waits: string): string {
    const away = place && this.screens(place.lane.id).some(s => s.name === place.name && s.park?.phone);
    return away
      ? `${CLI} look --on ${place.name}   (asks for ${place.name} again, and waits in line for it)`
      : `${CLI} claim --timeout 1800   (${waits})`;
  }

  private poolBusy(wait: Wait, request: ClaimRequest): Refusal {
    const waited = request.waitMs > 0 ? `waited ${formatAge(request.waitMs)} in the queue` : 'did not wait (--timeout 0)';
    const named =
      wait.holders.length > 0
        ? wait.holders
        : [{ who: 'no lane the registry can see', folder: this.dir, since: formatTime(this.clock.now()) }];
    const cap = wait.platform === 'ios' ? 'poolSize' : 'emulatorPoolSize';
    return new Refusal(
      'pool-busy',
      `no pool ${NOUN[wait.platform]} is free and none can be reclaimed (${wait.pool}); ${waited}`,
      named,
      [
        ...(wait.onlyRuns
          ? [
              this.waitAgain(
                request,
                `wait up to 30 minutes: each run gives its borrowed ${NOUN[wait.platform]}s back when it ends`,
              ),
            ]
          : [
              this.waitAgain(request, 'wait up to 30 minutes for a slot'),
              `${CLI} release   (run by a holder's session, in its folder)`,
            ]),
        `set "${cap}": ${String(poolCap(this.config, wait.platform) + 1)} or "memoryBudgetGB": ${String(Math.ceil((this.config.memoryBudgetMb + DEVICE_MEMORY_MB[wait.platform]) / 1000))} in ${configPath(this.dir)}   (allow one more ${NOUN[wait.platform]})`,
      ],
    );
  }

  private poolChanging(request: ClaimRequest, since: number, started: number): Refusal {
    const now = this.clock.now();
    const ends = this.store.db
      .prepare('SELECT * FROM history WHERE seq > ? AND device IS NOT NULL ORDER BY seq')
      .all(since)
      .map(row => ({
        who: `${text(row, 'owner_label')}, whose ${this.describeRow(text(row, 'claim_id'))} held ${text(row, 'device')}`,
        folder: text(row, 'worktree'),
        since: formatTime(int(row, 'created_at')),
        detail: `ended ${formatTime(int(row, 'ended_at'))} (${text(row, 'reason')}) by ${text(row, 'by_label')}`,
      }));
    const waited =
      request.waitMs > 0
        ? `its --timeout has passed, ${formatAge(now - started)} after it started`
        : 'it did not wait (--timeout 0)';
    return new Refusal(
      'pool-busy',
      `the device pool kept changing while this claim looked at it: during each of its last two listings a device went back to the pool, and that listing may show it in an old state; ${waited}`,
      ends.length > 0 ? ends : [{ who: 'no lane the registry can see', folder: this.dir, since: formatTime(now) }],
      [this.waitAgain(request, 'keep looking for up to 30 minutes'), `${CLI} status   (the lanes on this Mac and their devices)`],
    );
  }

  private portsExhausted(type: string, held: Map<number, string>, listening: ReadonlySet<number>, now: number): Refusal {
    const db = this.store.db;
    const block = this.config.blocks[type];
    const holders: Holder[] = [];
    const rows: Row[] = [];
    const foreign: number[] = [];
    for (let p = block?.first ?? 0; block && p <= block.last; p++) {
      const id = held.get(p);
      if (id === undefined) {
        if (listening.has(p)) foreign.push(p);
        continue;
      }
      if (rows.some(r => text(r, 'id') === id)) continue;
      const row = db.prepare('SELECT * FROM claims WHERE id = ?').get(id);
      if (row) rows.push(row);
    }
    rows.sort((a, b) => int(a, 'last_used_at') - int(b, 'last_used_at'));
    for (const row of rows) holders.push(this.holderOf(row, now));
    if (foreign.length > 0) {
      holders.push({
        who: `processes the registry did not start, listening on ${foreign.join(', ')}`,
        folder: '(unknown)',
        since: '(unknown)',
        detail: `lsof -nP -iTCP:${String(foreign[0])} -sTCP:LISTEN names them`,
      });
    }
    const range = block ? `${String(block.first)}-${String(block.last)}` : '';
    const mostIdle = rows[0];
    return new Refusal(
      'ports-exhausted',
      `no free ${type} port in ${range}`,
      holders.length > 0 ? holders : [{ who: 'no lane the registry can see', folder: this.dir, since: formatTime(now) }],
      [
        mostIdle ? this.releaseOf(mostIdle) : `${CLI} status`,
        `set "ports": {"${type}": [first, last]} in ${configPath(this.dir)}   (a wider block)`,
      ],
    );
  }

  private laneGone(id: string): Refusal {
    const row = this.store.db.prepare('SELECT * FROM history WHERE claim_id = ? ORDER BY seq DESC LIMIT 1').get(id);
    const recovery = [`${CLI} claim   (a new lane for this session and folder)`];
    if (!row) {
      return new Refusal(
        'lane-gone',
        `lane ${id} does not exist`,
        [{ who: 'nobody', folder: '(no record)', since: '(no record)', detail: `the registry has no record of lane ${id}` }],
        recovery,
      );
    }
    const reason = text(row, 'reason') as EndReason;
    const when = formatTime(int(row, 'ended_at'));
    let detail: string;
    if (reason === 'taken-over') detail = `took it over after it sat idle since ${formatTime(int(row, 'last_used_at'))}`;
    else if (reason === 'released' || reason === 'forced') detail = `${reason} it`;
    else detail = `freed it: ${describeState(reason)}`;
    return new Refusal(
      'lane-gone',
      `${this.describeRow(id)} has ended`,
      [{ who: text(row, 'by_label'), folder: text(row, 'by_worktree'), since: when, detail }],
      recovery,
    );
  }

  /** The row `ref` names; one beside a lane's own goes with its lane, though an older agentlane ended the lane alone. */
  private requireLane(ref: LaneRef): Row {
    const row = this.store.db.prepare('SELECT * FROM claims WHERE id = ?').get(ref.id);
    if (!row) throw this.laneGone(ref.id);
    if (isBeside(row) && !laneBeside(this.store.db, row)) throw this.laneGone(tieOf(this.store.db, ref.id)?.lane ?? ref.id);
    if (text(row, 'token') !== ref.token) {
      throw new Refusal(
        'token-mismatch',
        `the token given for lane ${ref.id} is not its token`,
        [this.holderOf(row, this.clock.now())],
        [`${CLI} claim   (run by the owning session in ${text(row, 'worktree')}; it prints the lane's token)`],
      );
    }
    return row;
  }

  find(owner: Owner, worktree: string): Lane | null {
    const row = this.store.db
      .prepare('SELECT id FROM claims WHERE owner_key = ? AND worktree = ?')
      .get(ownerKey(owner), worktree);
    return row ? loadLane(this.store.db, text(row, 'id')) : null;
  }

  /**
   * As `find`, for a call by `owner` itself: the lane is its owner's again if a check took the owner for gone, and a
   * gone process of the same Claude Code session gives `owner` its lane in this folder while the lane's window lasts.
   * Refused while the lane is being ended.
   */
  takeBack(owner: Owner, worktree: string): Lane | null {
    const db = this.store.db;
    const key = ownerKey(owner);
    const mine = db.prepare('SELECT * FROM claims WHERE owner_key = ? AND worktree = ?').get(key, worktree);
    const session = hostSession(owner);
    if (mine) {
      const gone = readCheck(db, text(mine, 'id'), key)?.gone ?? null;
      const moved = owner.process !== null && !sameIdentity(ownerFromRow(mine).process, owner.process);
      if (gone === null && !moved) return loadLane(db, text(mine, 'id'));
    } else if (owner.kind !== 'claude' || session === null) return null;
    const others = mine
      ? []
      : db
          .prepare(`SELECT * FROM claims WHERE worktree = ? AND owner_kind = 'claude' AND owner_session = ? AND owner_key != ?`)
          .all(worktree, session, key);
    const pids = others.flatMap(row => {
      const identity = ownerFromRow(row).process;
      return identity ? [identity.pid] : [];
    });
    if (!mine && others.length === 0) return null;
    const table = pids.length > 0 ? this.processes.startTimes(pids) : new Map<number, string>();
    return this.store.write(() => {
      const caller = this.caller(owner, worktree);
      const now = this.clock.now();
      const own = db.prepare('SELECT * FROM claims WHERE owner_key = ? AND worktree = ?').get(key, worktree);
      if (own) {
        this.recognise(own, owner);
        return loadLane(db, text(own, 'id'));
      }
      const back = this.returning(owner, caller, now, row => isProven(judgeProcess(ownerFromRow(row).process, table)));
      return back ? loadLane(db, text(back, 'id')) : null;
    });
  }

  /** The rows beside the lane's own, as the sweep reads them. */
  besideOf(laneId: string): BesideRow[] {
    const db = this.store.db;
    return besideRows(db, laneId).map(row => {
      const id = text(row, 'id');
      return {
        ref: { id, token: text(row, 'token') },
        name: text(row, 'on_name'),
        park: readPhonePark(db, id) ?? readPark(db, id),
        running: db.prepare('SELECT 1 FROM devices WHERE claim_id = ?').get(id) !== undefined,
      };
    });
  }

  /** The ids of every row the registry has: each lane, and each phone or browser beside one. */
  rowIds(): Set<string> {
    return new Set(
      this.store.db
        .prepare('SELECT id FROM claims')
        .all()
        .map(row => text(row, 'id')),
    );
  }

  /** Every lane, with what the sweep needs to judge it, in one read of the registry. */
  sweepList(): SweptLane[] {
    const db = this.store.db;
    const now = this.clock.now();
    return db
      .prepare('SELECT * FROM claims WHERE id NOT IN (SELECT claim_id FROM lane_screens) ORDER BY last_used_at, id')
      .all()
      .map(row => {
        const id = text(row, 'id');
        const key = text(row, 'owner_key');
        const check = readCheck(db, id, key);
        return {
          beside: this.besideOf(id),
          ref: { id, token: text(row, 'token') },
          owner: ownerFromRow(row),
          ownerKey: key,
          worktree: text(row, 'worktree'),
          lastUsedAt: int(row, 'last_used_at'),
          checkedAt: check?.checkedAt ?? null,
          gone: check?.gone ?? null,
          park: readPark(db, id),
          hold: readHold(db, id, key, now),
          running: db.prepare('SELECT 1 FROM processes WHERE claim_id = ? LIMIT 1').get(id) !== undefined,
        };
      });
  }

  /**
   * Records what a check of the lanes' owners found, in one write: `seen` alive or past telling, `gone` with what the
   * check found. Each counts only while the lane's owner is still the one the check judged. Returns the lanes whose
   * owner this check is the first to find gone; their holds end.
   */
  noteOwners(seen: readonly JudgedOwner[], gone: readonly (JudgedOwner & { state: ProvenState })[]): string[] {
    if (seen.length + gone.length === 0) return [];
    return this.store.write(() => {
      const db = this.store.db;
      const now = this.clock.now();
      const current = (judged: JudgedOwner): Row | undefined => {
        const row = db.prepare('SELECT * FROM claims WHERE id = ? AND owner_key = ?').get(judged.id, judged.ownerKey);
        return row && sameIdentity(ownerFromRow(row).process, judged.process) ? row : undefined;
      };
      for (const judged of seen) if (current(judged)) noteChecked(db, judged.id, judged.ownerKey, now);
      const found: string[] = [];
      for (const judged of gone) {
        const row = current(judged);
        if (row && this.foundGone(row, judged.state, now)) found.push(judged.id);
      }
      return found;
    });
  }

  /**
   * Takes the lane for ending as attempt `attempt` of this process, once its owner has stayed gone for RETURN_WINDOW_MS:
   * `dead` names processes proven gone before this call, whose end or park of the lane may be taken over. Left while a
   * service it records may still run, since its ports would go to another lane.
   */
  beginReap(ref: LaneRef, attempt: string, dead: readonly ProcessIdentity[]): ReapStart {
    const me = this.self();
    const stuck = this.stuckPhonePark(ref.id);
    return this.store.write(() => {
      const db = this.store.db;
      const row = db.prepare('SELECT * FROM claims WHERE id = ?').get(ref.id);
      if (!row || text(row, 'token') !== ref.token) return { kind: 'left', reason: 'it has ended' };
      this.store.actor = { who: `${TOOL} ending lane ${ref.id}`, folder: text(row, 'worktree') };
      const gone = readCheck(db, ref.id, text(row, 'owner_key'))?.gone ?? null;
      const now = this.clock.now();
      const isDead = (p: ProcessIdentity | null) => p !== null && dead.some(d => sameProcess(d, p));
      if (!gone) return { kind: 'left', reason: 'its owner came back' };
      if (now < gone.foundAt + RETURN_WINDOW_MS)
        return { kind: 'left', reason: `its owner may come back until ${formatTime(gone.foundAt + RETURN_WINDOW_MS)}` };
      if (gone.reaper && !isDead(gone.reaper)) return { kind: 'left', reason: `pid ${String(gone.reaper.pid)} is ending it` };
      for (const id of [ref.id, ...besideRows(db, ref.id).map(r => text(r, 'id'))]) {
        for (const park of [readPark(db, id), readPhonePark(db, id)]) {
          if (!park || park.state === 'parked' || isDead(park.holder) || this.isHeldBy(park, stuck)) continue;
          const doing = park.state === 'waking' ? 'waking' : 'parking';
          const what = id === ref.id ? (park.phone ? 'its phone' : 'it') : this.describeRow(id);
          return { kind: 'left', reason: `pid ${String(park.holder?.pid ?? 'unknown')} is ${doing} ${what}` };
        }
      }
      const running = processesOf(db, ref.id).map(p => p.service);
      if (running.length > 0)
        return { kind: 'left', reason: `it still records ${running.join(', ')}, which no stop proved down` };
      startReap(db, ref.id, me, attempt, now);
      const lane = loadLane(db, ref.id);
      if (!lane) throw new Error(`lane ${ref.id} vanished inside its own transaction`);
      return { kind: 'taken', lane, gone: { ...gone, reaper: me, reapingSince: now, attempt } };
    });
  }

  /** Gives up attempt `attempt` at ending the lane, so a later sweep tries again. */
  abortReap(ref: LaneRef, attempt: string): void {
    this.store.write(() => {
      stopReap(this.store.db, ref.id, attempt);
    });
  }

  /**
   * Ends the lane attempt `attempt` of this process took for ending, as a release does: its device goes back to the
   * pool once it is shut down, and the resources it made wait for their teardown. Null when the attempt no longer holds it.
   */
  endReaped(ref: LaneRef, attempt: string, notes: string[] = []): EndedLane | null {
    const by = this.reaper();
    const [ended] = this.releasing(
      notes,
      () => undefined,
      (mine, keeper) => {
        const db = this.store.db;
        const row = db.prepare('SELECT * FROM claims WHERE id = ? AND token = ?').get(ref.id, ref.token);
        const gone = row ? (readCheck(db, ref.id, text(row, 'owner_key'))?.gone ?? null) : null;
        if (!row || gone?.attempt !== attempt || !gone.reaper || !sameProcess(gone.reaper, mine))
          return { ended: [], leases: [] };
        by.worktree = text(row, 'worktree');
        this.store.actor = { who: by.label, folder: by.worktree };
        return this.endAndLease([row], gone.state, by, mine, keeper);
      },
    );
    return ended ?? null;
  }

  /** Whether this process holds device work it could not record as done in `dir`'s registry, for `settleOwn` to land. */
  static holdsLeftovers(dir: string): boolean {
    const prefix = `${dir}\0${String(process.pid)}\0`;
    return [...unsettled.keys()].some(key => key.startsWith(prefix));
  }

  /** Lands the device work this process could not record as done earlier, as every claim and release does first. */
  settleOwn(notes: string[] = []): void {
    const me = this.self();
    const keeper = this.keeper();
    const pending = this.unstash(me);
    let work: Work;
    try {
      const listings = this.listOwn(me, pending);
      work = this.store.write(() => {
        const others = this.landLeftovers(pending, listings, me, keeper, notes);
        return this.inWrite({ own: [], others }, me, keeper, notes, 'release:stopped-device');
      });
    } catch (error) {
      this.stash(me, pending);
      throw error;
    }
    this.afterWrite(work, me, keeper, notes, 'release:stopped-device');
  }

  /**
   * Takes back the pool devices of processes proven dead while holding them, as every claim and release does first: a
   * run's borrowed devices, and a device a process was creating, shutting down or deleting. Each is shut down if booted
   * and put back in the pool, or deleted when the pool already holds as many as its size allows, as after that size is
   * lowered; one that no longer exists is forgotten.
   */
  recoverDevices(notes: string[] = []): void {
    if (this.deviceHolders().length === 0) return;
    this.releasing(
      notes,
      () => undefined,
      () => ({ ended: [], leases: [] }),
    );
  }

  /**
   * When each device a process holds outside the lanes was taken: lent to a run, taken to shut down or delete, or being
   * made a template of. And, while a template waits to be made, when each lane start that puts it off began.
   */
  leasedSince(): number[] {
    const db = this.store.db;
    const starts = wantedTemplates(db, this.clock.now()).length > 0 ? laneStarts(db) : [];
    return [...allLeases(db), ...this.templates().filter(t => t.state === 'making'), ...starts].map(held => held.since);
  }

  private releasing<V extends Verdicts | undefined>(
    notes: string[],
    judge: () => V,
    end: (me: ProcessIdentity, keeper: ProcessIdentity | null, verdicts: V) => { ended: EndedLane[]; leases: DeviceLease[] },
  ): EndedLane[] {
    const me = this.self();
    const keeper = this.keeper();
    const pending = this.unstash(me);
    let released: { ended: EndedLane[]; work: Work };
    try {
      const verdicts = judge();
      const recovery = this.recoveryBeforeLock(verdicts);
      const listings = this.listOwn(me, pending, recovery?.listings);
      released = this.store.write(() => {
        this.step('release:locked');
        const others = [
          ...this.landLeftovers(pending, listings, me, keeper, notes),
          ...this.recover(recovery, me, keeper, notes),
        ];
        const { ended, leases } = end(me, keeper, verdicts);
        return { ended, work: this.inWrite({ own: leases, others }, me, keeper, notes, 'release:stopped-device') };
      });
    } catch (error) {
      this.stash(me, pending);
      throw error;
    }
    this.step('release:committed');
    this.afterWrite(released.work, me, keeper, notes, 'release:stopped-device');
    return released.ended;
  }

  release(ref: LaneRef, by: Owner, notes: string[] = []): EndedLane {
    const caller = this.caller(by, '');
    const [ended] = this.releasing(
      notes,
      () => undefined,
      (me, keeper) => {
        const row = this.requireLane(ref);
        caller.worktree = text(row, 'worktree');
        return this.endAndLease([row], 'released', caller, me, keeper);
      },
    );
    if (!ended) throw new Error(`releasing lane ${ref.id} ended nothing`);
    return ended;
  }

  /** Ends the owner's lane in `worktree`, or every lane it has when null. */
  releaseOwn(owner: Owner, worktree: string | null, notes: string[] = []): EndedLane[] {
    const caller = this.caller(owner, worktree ?? '');
    return this.releasing(
      notes,
      () => undefined,
      (me, keeper) => {
        const db = this.store.db;
        const rows =
          worktree === null
            ? db.prepare('SELECT * FROM claims WHERE owner_key = ? ORDER BY created_at').all(caller.key)
            : db.prepare('SELECT * FROM claims WHERE owner_key = ? AND worktree = ?').all(caller.key, worktree);
        return this.endAndLease(rows, 'released', caller, me, keeper);
      },
    );
  }

  releaseById(id: string, by: Owner, force: boolean, notes: string[] = []): EndedLane {
    const caller = this.caller(by, '');
    const [ended] = this.releasing(
      notes,
      () => this.snapshotBeforeLock(),
      (me, keeper, verdicts) => {
        const row = this.store.db.prepare('SELECT * FROM claims WHERE id = ?').get(id);
        if (!row) throw this.laneGone(id);
        const tie = tieOf(this.store.db, id);
        if (tie) throw this.notALane(id, tie, row);
        caller.worktree = text(row, 'worktree');
        if (text(row, 'owner_key') === caller.key) return this.endAndLease([row], 'released', caller, me, keeper);
        const state = ownerState(this.verdictFor(row, verdicts), worktreeState(text(row, 'worktree')));
        if (isProven(state)) return this.endAndLease([row], state, caller, me, keeper);
        if (force) return this.endAndLease([row], 'forced', caller, me, keeper);
        const now = this.clock.now();
        const forced = `${CLI} release --lane ${id} --force`;
        if (state === 'cant-tell') {
          throw new Refusal(
            'owner-unknown',
            `lane ${id} belongs to an owner the registry can't tell is alive or not, so it won't free it on its own`,
            [this.holderOf(row, now)],
            [`${forced}   (if you know that session is finished)`, `${CLI} status   (every lane with its owner)`],
          );
        }
        throw new Refusal(
          'held-by-live-owner',
          `lane ${id} belongs to a session that is still running`,
          [this.holderOf(row, now)],
          [
            `${CLI} release   (run by that session, in ${text(row, 'worktree')})`,
            `${forced}   (only if you know that session no longer needs it)`,
          ],
        );
      },
    );
    if (!ended) throw new Error(`releasing lane ${id} ended nothing`);
    return ended;
  }

  /** The refusal of a release by the id of a row beside a lane's own, which an older agentlane shows as a lane. */
  private notALane(id: string, { lane, name }: ScreenTie, row: Row): Refusal {
    return new Refusal(
      'held-by-live-owner',
      `${id} is not a lane: it is ${name} of lane ${lane}; nothing was released`,
      [this.holderOf(row, this.clock.now())],
      [
        `${CLI} release --on ${name}   (run by the session holding lane ${lane}, in ${text(row, 'worktree')}; it gives ${name} back alone)`,
        `${CLI} release --lane ${lane} --force   (ends the whole lane; only if you know its session no longer needs it)`,
      ],
    );
  }

  /** Refuses while a `park --on` puts the phone of row `row` away, for a call that has noted by then that it works on it. */
  refuseLeaving(lane: LaneRef, { name, row }: { name: string; row: LaneRef }): void {
    const park = readPhonePark(this.store.db, row.id);
    if (park?.state === 'parking') throw this.rowBusy(name, lane.id, park, text(this.requireLane(lane), 'worktree'));
  }

  /**
   * Refuses while another call puts `screen` of the lane away or brings it back, and while a running `exec --devices` has
   * its phone on loan beside the ones it borrowed; `dead` as for `releaseScreen`.
   */
  refuseBusy(
    lane: LaneRef,
    { name, platform, row }: Pick<LaneScreen, 'name' | 'platform'> & { row: LaneRef },
    dead: ProcessIdentity | null,
  ): void {
    const worktree = () => text(this.requireLane(lane), 'worktree');
    for (const park of [readPark(this.store.db, row.id), platform === 'web' ? null : readPhonePark(this.store.db, row.id)]) {
      if (park && park.state !== 'parked' && !this.isHeldBy(park, dead)) throw this.rowBusy(name, lane.id, park, worktree());
    }
    const run = platform === 'web' ? null : this.runWith(row.id);
    if (!run) return;
    const pid = String(run.holder.pid);
    throw new Refusal(
      'lane-busy',
      `${name} of lane ${lane.id} is in use by a running exec --devices (pid ${pid}), with the devices it borrowed; nothing was given back`,
      [{ who: `exec --devices, pid ${pid}`, folder: worktree(), since: formatTime(run.since) }],
      [`${CLI} release --on ${name}   (again, once that command has ended)`, `${CLI} status   (the devices it has borrowed)`],
    );
  }

  /** The process of a running `exec --devices` that has devices borrowed beside the phone of row `id`; null with none. */
  loanBeside(id: string): { pid: number; since: number } | null {
    const loan = this.runWith(id);
    return loan && { pid: loan.holder.pid, since: loan.since };
  }

  /** The loan of a run that still has devices borrowed beside the phone of row `id`; null when none does. */
  private runWith(id: string): DeviceLease | null {
    const lent = allLeases(this.store.db).filter(l => l.work === 'borrow' && l.lane === id);
    if (lent.length === 0) return null;
    const table = this.processes.startTimes(lent.map(l => l.holder.pid));
    return lent.find(l => !isProven(judgeProcess(l.holder, table))) ?? null;
  }

  /**
   * Gives back the phone or browser `screen` of the lane, as `screens` gave it, while the lane stays up, once `up`'s
   * traces on it are undone: its phone goes to the pool when it is shut down, and its name is free again. What the lane's
   * own row holds leaves the lane its ports, services, resources and record. One the lane came back without only stops
   * counting as the lane's. Refused as `refuseBusy` refuses; `dead` is the holder of a park or wake that was proven gone
   * before this one. Null, and nothing given back, when the lane no longer has that very phone or browser. `recording` runs
   * once it is taken from the lane and before that is committed, to note it in the lane's folder: a call interrupted in
   * between is made whole by the same call again.
   */
  releaseScreen(
    ref: LaneRef,
    screen: Pick<LaneScreen, 'name' | 'platform' | 'own' | 'row' | 'park'>,
    by: Owner,
    dead: ProcessIdentity | null,
    notes: string[] = [],
    recording: () => void = () => undefined,
  ): GivenBack | null {
    const caller = this.caller(by, '');
    const { name, platform } = screen;
    let given: GivenBack | null = null;
    this.releasing(
      notes,
      () => undefined,
      (me, keeper) => {
        const db = this.store.db;
        const lane = this.requireLane(ref);
        caller.worktree = text(lane, 'worktree');
        this.refuseBusy(ref, screen, dead);
        const row = db.prepare('SELECT * FROM claims WHERE id = ?').get(screen.row.id);
        const held = this.screens(ref.id).find(s => heldAs(s) === heldAs(screen));
        if (!row || !held) return { ended: [], leases: [] };
        const now = this.clock.now();
        this.use(ref.id, `release --on ${name}`, now);
        if (!screen.own) {
          const { ended, leases } = this.endAndLease([row], 'released', caller, me, keeper);
          given = { lane: ref.id, name, platform, device: ended[0]?.device ?? null };
          recording();
          return { ended, leases };
        }
        const { gave, leases } = platform === 'web' ? this.takeOwnBrowser(ref.id) : this.takeOwnPhone(ref.id, me, keeper, now);
        if (gave || held.state === 'lost') {
          given = { lane: ref.id, name, platform, device: leases[0]?.name ?? null };
          recording();
        }
        return { ended: [], leases };
      },
    );
    return given;
  }

  /** Takes the phone from the lane's own row, with its emulator port, also from what the lane's park would bring back. */
  private takeOwnPhone(
    id: string,
    me: ProcessIdentity,
    keeper: ProcessIdentity | null,
    now: number,
  ): { gave: boolean; leases: DeviceLease[] } {
    const db = this.store.db;
    const park = readPark(db, id);
    if (park) writePark(db, id, { ...park, restarts: { ...park.restarts, device: null, app: null } });
    const away = readPhonePark(db, id);
    dropPhonePark(db, id);
    leaveData(db, id);
    const console = db.prepare('SELECT port FROM ports WHERE claim_id = ? AND service = ?').get(id, EMULATOR_SERVICE);
    db.prepare('DELETE FROM ports WHERE claim_id = ? AND service = ?').run(id, EMULATOR_SERVICE);
    const device = db.prepare('SELECT * FROM devices WHERE claim_id = ?').get(id);
    if (!device) return { gave: (park?.restarts.device ?? away?.restarts.device ?? null) !== null, leases: [] };
    db.prepare('UPDATE devices SET claim_id = NULL WHERE claim_id = ?').run(id);
    if (!this.backends[text(device, 'platform') as Platform]) return { gave: true, leases: [] };
    const lease = this.leaseToStop(text(device, 'name'), console ? int(console, 'port') : null, me, keeper, now);
    return { gave: true, leases: lease ? [lease] : [] };
  }

  private takeOwnBrowser(id: string): { gave: boolean; leases: DeviceLease[] } {
    const db = this.store.db;
    const park = readPark(db, id);
    if (park) writePark(db, id, { ...park, restarts: { ...park.restarts, browser: null } });
    for (const service of BROWSER_SERVICES) {
      db.prepare('DELETE FROM ports WHERE claim_id = ? AND service = ?').run(id, service);
    }
    return { gave: Number(db.prepare('DELETE FROM browsers WHERE claim_id = ?').run(id).changes) > 0, leases: [] };
  }

  /**
   * Lends this process up to `count` more pool devices of the device type and runtime of lane `ref`'s own device, for
   * a run on that lane: free ones first, then new ones while the pool has room and the memory budget allows, as a
   * lane's claim would. It plans from the pool a claim plans from: it first takes back the devices of processes proven
   * dead while holding them, forgets free devices the listing proves gone, and shuts down free devices left booted.
   * One pass that never waits: fewer devices, or none, is a normal outcome, and `short` says why. It lends nothing
   * while a lane is queued for a device, and never takes a device of another type or deletes one to make room. Each
   * device stays this process's, whatever happens to the lane, until `returnBorrowed` gives it back or, once this
   * process is proven dead, the next claim, borrow or release on the Mac, or the sweep, takes it back as a released
   * lane's device is: shut down and put back in the pool, or deleted when the pool is over its size. Each emulator is
   * lent with a console and adb port pair of its own, held with it until it is back, from the pairs no lane, lease or
   * running emulator holds and `listening` leaves out: the ports of `emulatorPorts()` found listening just before, as
   * a claim probes them. Throws a Refusal when the lane has ended or `ref` has the wrong token, and a UsageError for a
   * count that is not a whole number.
   */
  borrow(ref: LaneRef, count: number, listening: ReadonlySet<number> = new Set()): Borrowing {
    if (!Number.isInteger(count) || count < 0) {
      throw new UsageError(`cannot borrow ${String(count)} devices`, 'ask for a whole number of devices, 0 or more');
    }
    if (count === 0) return { devices: [], short: null, notes: [] };
    this.nameActor(`lending pool devices to a run, on lane ${ref.id}`);
    const me = this.self();
    const keeper = this.keeper();
    const notes: string[] = [];
    const settling: Settlement[] = this.unstash(me);
    const stopped = new Set<string>();
    let plan: BorrowPlan;
    try {
      for (;;) {
        const verdicts = this.snapshotBeforeLock();
        const listings = this.listBeforeLock(null);
        const next = this.store.write(() =>
          this.planBorrow(ref, count, verdicts, listings, listening, settling, stopped, me, keeper, notes),
        );
        settling.length = 0;
        if (next.kind === 'plan') {
          plan = next;
          break;
        }
        if (next.kind === 'given-up') this.clearGivenUp(next, notes);
        else settling.push(...this.workOn(next.leases, notes, 'claim:stopped-device', true));
      }
    } catch (error) {
      this.stash(me, settling);
      throw error;
    }
    const lent = (leases: readonly DeviceLease[]): ClaimedDevice[] =>
      leases.map(l => ({
        platform: l.platform,
        id: l.id,
        name: l.name,
        deviceType: l.deviceType,
        deviceTypeName: l.deviceTypeName,
        runtime: l.runtime,
        runtimeName: l.runtimeName,
        serial: l.consolePort === null ? null : emulatorSerial(l.consolePort),
      }));
    const making = plan.making;
    if (!making) return { devices: lent(plan.lent), short: plan.short, notes };
    const { backend: maker } = making;
    const spec = this.withBuild(maker, making.spec);
    const noun = NOUN[maker.platform];
    const created: Settlement[] = [];
    let short = plan.short;
    for (const name of making.names) {
      try {
        const id = maker.create(name, spec);
        created.push({ kind: 'created', name, id });
        notes.push(`created pool ${noun} ${name} (${spec.deviceTypeName}, ${spec.runtimeName}) to lend`);
        this.fill(maker, id, name, spec, notes);
      } catch (error) {
        short = { limit: 'create-failed', reason: `could not create a ${noun}: ${oneLine(error)}` };
        break;
      }
    }
    try {
      const { made, unpaired } = this.store.write(() =>
        this.lendCreated(making.names, created, making.ports, ref.id, me, keeper, notes),
      );
      if (unpaired > 0 && short?.limit !== 'create-failed') {
        short = emulatorPortsShort(plan.lent.length + made.length === 0 ? 'free' : 'other');
      } else if (made.length < created.length) {
        short ??= {
          limit: 'create-failed',
          reason: `the pool record of a ${noun} it created was dropped while it was being created, so it was not lent`,
        };
      }
      return { devices: lent([...plan.lent, ...made]), short, notes };
    } catch (error) {
      this.stash(me, created);
      return {
        devices: lent(plan.lent),
        short: {
          limit: 'create-failed',
          reason: `could not record the ${noun}s it created: ${oneLine(error)}; they go back to the pool as free devices`,
        },
        notes,
      };
    }
  }

  private planBorrow(
    ref: LaneRef,
    count: number,
    verdicts: Verdicts,
    listings: Listings,
    listening: ReadonlySet<number>,
    settling: readonly Settlement[],
    stopped: Set<string>,
    me: ProcessIdentity,
    keeper: ProcessIdentity | null,
    notes: string[],
  ): BorrowStep {
    const db = this.store.db;
    this.requireLane(ref);
    const now = this.clock.now();
    const own = db.prepare('SELECT * FROM devices WHERE claim_id = ?').get(ref.id);
    const platform = own ? (text(own, 'platform') as Platform) : null;
    const backend = platform ? this.backends[platform] : undefined;
    const retiring = this.landLeftovers(settling, listings, me, keeper, notes);
    this.dropDeadTickets(verdicts);
    const reconciled = this.reconcileAll(verdicts, backend ?? null, listings, me, keeper, now, stopped, notes);
    const leases = [...retiring, ...reconciled.leases];
    if (leases.length > 0) {
      return {
        kind: 'leased',
        leases: this.inWrite({ own: [], others: leases }, me, keeper, notes, 'claim:stopped-device').others,
      };
    }
    const nothing = (limit: BorrowLimit, reason: string): BorrowPlan => ({
      kind: 'plan',
      lent: [],
      making: null,
      short: { limit, reason },
    });
    if (!own || !platform) {
      return nothing('no-device', `lane ${ref.id} holds no device, so there is no device type and runtime to lend`);
    }
    const noun = NOUN[platform];
    const spec: DeviceSpec = {
      deviceType: text(own, 'device_type'),
      deviceTypeName: text(own, 'device_type_name'),
      runtime: text(own, 'runtime'),
      runtimeName: text(own, 'runtime_name'),
    };
    if (!backend) {
      return nothing(
        'no-tool',
        platform === 'ios'
          ? 'iOS simulators are unavailable on this machine'
          : 'Android emulators are unavailable on this machine',
      );
    }
    const listing = listings.get(platform);
    if (listing instanceof Error) return nothing('unlisted', `could not list the ${noun}s: ${oneLine(listing)}`);
    const listed = reconciled.listed;
    if (!listed) return nothing('unlisted', `lane ${ref.id}'s device changed while the pool was being listed`);
    const queued = db.prepare('SELECT * FROM queue ORDER BY ticket').all();
    const [first] = queued;
    if (first) {
      const more = queued.length > 1 ? `, and ${String(queued.length - 1)} more` : '';
      return nothing(
        'queued',
        `a lane is queued for a device: ${text(first, 'owner_label')} in ${text(first, 'worktree')} (pid ${String(int(first, 'waiter_pid'))})${more}`,
      );
    }
    const { pool, places } = this.poolRows();
    const rows = pool.filter(r => text(r, 'platform') === platform);
    const free = this.savedLast(
      rows.filter(r => {
        const id = optText(r, 'device_id');
        return (
          id !== null &&
          optText(r, 'claim_id') === null &&
          listed.has(id) &&
          text(r, 'device_type') === spec.deviceType &&
          text(r, 'runtime') === spec.runtime
        );
      }),
    );
    const cap = poolCap(this.config, platform);
    const room = Math.max(0, cap - rows.length);
    const used = this.memoryInUse(pool, verdicts.table, () => false);
    const fits = Math.max(0, Math.floor((this.config.memoryBudgetMb - used) / DEVICE_MEMORY_MB[platform]));
    const sight: PortSight | null = platform === 'android' ? { listed, listening } : null;
    const consolePorts = sight ? this.freeConsolePorts(sight.listed, sight.listening) : null;
    const pairs = consolePorts?.length ?? Infinity;
    const lend = Math.min(count, free.length, fits, pairs);
    const make = Math.min(count - lend, room, fits - lend, pairs - lend);
    if (lend + make > 0) {
      const spareMb = this.config.memoryBudgetMb - used - (lend + make) * DEVICE_MEMORY_MB[platform];
      const givenUp = this.makeWay(places, platform, room - make, spareMb, now);
      if (givenUp) return givenUp;
    }
    const lent = free.slice(0, lend).flatMap((r, i) => {
      const name = text(r, 'name');
      const lease = leaseDevice(db, name, {
        reservation: this.leaseName(name, 'borrow', [...listed.values()]),
        work: 'borrow',
        holder: me,
        keeper,
        consolePort: consolePorts?.[i] ?? null,
        lane: ref.id,
        now,
      });
      return lease ? [lease] : [];
    });
    const names = Array.from({ length: make }, () => this.insertReservation(platform, spec, listed, me, now));
    const making = names.length > 0 ? { backend, spec, names, ports: sight } : null;
    if (lend + make >= count) return { kind: 'plan', lent, making, short: null };
    const short: BorrowShort =
      pairs < Math.min(free.length + room, fits)
        ? emulatorPortsShort(pairs === 0 ? 'free' : 'other')
        : fits < free.length + room
          ? {
              limit: 'memory-budget',
              reason: `the memory budget allows no more ${noun}s: ${gigabytes(used + (lend + make) * DEVICE_MEMORY_MB[platform])} of ${gigabytes(this.config.memoryBudgetMb)} in use`,
            }
          : {
              limit: 'pool-full',
              reason: `no other ${spec.deviceTypeName}, ${spec.runtimeName} ${noun} is free, and the pool has no room for another: ${String(rows.length + make)} of at most ${String(cap)} ${noun}s`,
            };
    return { kind: 'plan', lent, making, short };
  }

  /**
   * Lends this process the devices it created for a borrow, and drops the reservations of those it did not create. An
   * emulator is lent only with a free console port pair, picked from `ports`; one made when none is left stays in the
   * pool, free, and counts in `unpaired`.
   */
  private lendCreated(
    reserved: readonly string[],
    created: readonly Settlement[],
    ports: PortSight | null,
    lane: string,
    me: ProcessIdentity,
    keeper: ProcessIdentity | null,
    notes: string[],
  ): { made: DeviceLease[]; unpaired: number } {
    const db = this.store.db;
    this.settleCreated(created, me, notes);
    const made = new Set(created.map(settlementKey));
    for (const name of reserved) {
      if (made.has(name)) continue;
      db.prepare('DELETE FROM devices WHERE name = ? AND device_id IS NULL AND creator_pid = ? AND creator_start = ?').run(
        name,
        me.pid,
        me.start,
      );
    }
    const now = this.clock.now();
    const consolePorts = ports ? this.freeConsolePorts(ports.listed, ports.listening) : null;
    let unpaired = 0;
    const lent = [...made].flatMap((name, i) => {
      const consolePort = consolePorts ? consolePorts[i] : null;
      if (consolePort === undefined) {
        unpaired++;
        return [];
      }
      const lease = leaseDevice(db, name, {
        reservation: this.leaseName(name, 'borrow', []),
        work: 'borrow',
        holder: me,
        keeper,
        consolePort,
        lane,
        now,
      });
      return lease ? [lease] : [];
    });
    return { made: lent, unpaired };
  }

  /**
   * Gives back the devices this process borrowed, every one or those named: each is shut down and put back in the
   * pool, or deleted when the pool is over its size, as a released lane's device is. A device already given back, or never borrowed, is skipped, so calling it
   * again does nothing more. It also lands the device work this process could not record as done earlier. Returns the
   * names of the devices it gave back.
   */
  returnBorrowed(names?: readonly string[], notes: string[] = []): string[] {
    this.nameActor('giving back borrowed pool devices');
    const me = this.self();
    const keeper = this.keeper();
    const pending = this.unstash(me);
    let done: { returned: string[]; work: Work };
    try {
      const listings = this.listOwn(me, pending);
      done = this.store.write(() => {
        const db = this.store.db;
        const others = this.landLeftovers(pending, listings, me, keeper, notes);
        const now = this.clock.now();
        const own = borrowsOf(db, me)
          .filter(l => names === undefined || names.includes(l.name))
          .map(l =>
            handOver(db, l, {
              reservation: this.leaseName(l.name, 'shutdown', []),
              work: 'shutdown',
              holder: me,
              keeper,
              consolePort: l.consolePort,
              now,
            }),
          );
        return {
          returned: own.map(l => l.name),
          work: this.inWrite({ own, others }, me, keeper, notes, 'release:stopped-device'),
        };
      });
    } catch (error) {
      this.stash(me, pending);
      throw error;
    }
    this.afterWrite(done.work, me, keeper, notes, 'release:stopped-device');
    return done.returned;
  }

  /** Names this process in the lock holder record by what it does, unless a caller already named it. */
  private nameActor(doing: string): void {
    if (this.store.actor.who === UNIDENTIFIED) this.store.actor = { ...this.store.actor, who: `${TOOL} ${doing}` };
  }

  private laneOf(row: Row): string {
    return text(laneBeside(this.store.db, row) ?? row, 'id');
  }

  /** Records a call as the last use of the whole lane, whichever of its rows `ref` names, and returns that row. */
  touch(ref: LaneRef, action: string): Lane {
    this.nameActor(`${action}, on lane ${ref.id}`);
    return this.store.write(() => {
      this.step('touch:locked');
      const row = this.requireLane(ref);
      this.use(this.laneOf(row), action, this.clock.now());
      const lane = loadLane(this.store.db, ref.id);
      if (!lane) throw new Error(`lane ${ref.id} vanished inside its own transaction`);
      return lane;
    });
  }

  /** Records what a pool device counts for in the memory budget from now on; null for its platform's figure. */
  countDevice(id: string, memory: DeviceMemory | null): void {
    this.store.write(() => {
      recordMemory(this.store.db, id, memory);
    });
  }

  /** Whose app data is on `device`, or else on the one row `id` holds, whichever version of agentlane handed it out. */
  dataOn(id: string, device?: string): DataOn {
    return dataOn(this.store.db, id, device);
  }

  /** Whether row `id` is the last the pool gave `device` to, and no run borrowed it since. */
  hadLast(id: string, device: string): boolean {
    return hadLast(this.store.db, id, device);
  }

  /** Records that the data of `app` on the device of row `ref`, or of every app for null, is the row's own from now on. */
  takeData(ref: LaneRef, app: string | null): void {
    this.store.write(() => {
      this.requireLane(ref);
      takeData(this.store.db, ref.id, app);
    });
  }

  /** How the lane is parked, or being parked or woken, and what its next call restarts; null while it is awake. */
  parkOf(id: string): LanePark | null {
    return this.parkAt({ id });
  }

  /** The same for a row, or for its phone alone. */
  parkAt({ id, phone }: Pick<ParkRef, 'id' | 'phone'>): LanePark | null {
    return phone ? readPhonePark(this.store.db, id) : readPark(this.store.db, id);
  }

  private setPark(ref: ParkRef, park: ParkWrite): void {
    const db = this.store.db;
    if (ref.phone) {
      const held = db.prepare('SELECT name FROM devices WHERE claim_id = ?').get(ref.id);
      writePhonePark(db, ref.id, held ? text(held, 'name') : (park.restarts.device?.name ?? ''), park);
    } else
      this.changePark(ref.id, () => {
        writePark(db, ref.id, park);
      });
  }

  private dropParkAt(ref: ParkRef): void {
    const db = this.store.db;
    if (ref.phone) dropPhonePark(db, ref.id);
    else
      this.changePark(ref.id, () => {
        dropPark(db, ref.id);
      });
  }

  /** The process that was putting the phone of row `id` away by itself, or bringing it back, when it died; null otherwise. */
  private stuckPhonePark(id: string): ProcessIdentity | null {
    const park = readPhonePark(this.store.db, id);
    return park && this.deadHolderOf(park);
  }

  /**
   * The lanes the sweep looks at: last used, by the registry's record, at or before `idleSince`, and either awake, or
   * last parked or woken at or before `retrySince` and left holding a device or a service, or left mid-park or mid-wake.
   * A held lane is listed with its hold, so the sweep can judge its owner: a hold keeps only a live owner's lane up.
   */
  parkCandidates(idleSince: number, retrySince: number): ParkCandidate[] {
    const db = this.store.db;
    const now = this.clock.now();
    const alone = (c: string) => `EXISTS (SELECT 1 FROM put_away w WHERE w.claim_id = ${c}.id AND w.state = 'parked')
               AND NOT EXISTS (SELECT 1 FROM devices d WHERE d.claim_id = ${c}.id)`;
    const due = (c: string, p: string) => `(${p}.claim_id IS NULL OR (${p}.since <= ? AND (${p}.state != 'parked'
               OR EXISTS (SELECT 1 FROM devices d WHERE d.claim_id = ${c}.id)
               OR EXISTS (SELECT 1 FROM processes r WHERE r.claim_id = ${c}.id))))`;
    return db
      .prepare(
        `SELECT c.* FROM claims c LEFT JOIN parks p ON p.claim_id = c.id
           WHERE c.id NOT IN (SELECT claim_id FROM lane_screens)
             AND c.last_used_at <= ?
             AND (${due('c', 'p')} OR EXISTS (SELECT 1 FROM lane_screens s JOIN claims b ON b.id = s.claim_id
               LEFT JOIN parks q ON q.claim_id = b.id WHERE s.lane_id = c.id AND ${due('b', 'q')} AND NOT (${alone('b')})))
           ORDER BY c.last_used_at, c.id`,
      )
      .all(idleSince, retrySince, retrySince)
      .map(row => ({
        beside: this.besideOf(text(row, 'id')),
        ref: { id: text(row, 'id'), token: text(row, 'token') },
        lastUsedAt: int(row, 'last_used_at'),
        owner: ownerFromRow(row),
        ownerKey: text(row, 'owner_key'),
        worktree: text(row, 'worktree'),
        park: readPark(db, text(row, 'id')),
        hold: readHold(db, text(row, 'id'), text(row, 'owner_key'), now),
      }));
  }

  /**
   * Holds the lane up past the park window for `forMs`, with every phone and browser it has, in place of any hold before,
   * and counts as a call on it. A parked lane stays parked: its next call brings it back, and the hold keeps it up from
   * then.
   */
  keep(ref: LaneRef, reason: string, forMs: number): Kept {
    return this.store.write(() => {
      const db = this.store.db;
      const called = this.requireLane(ref);
      const row = laneBeside(db, called) ?? called;
      const id = text(row, 'id');
      const now = this.clock.now();
      const owner = text(row, 'owner_key');
      const replaced = readHold(db, id, owner, now);
      const hold = { reason, since: now, until: now + forMs };
      writeHold(db, id, owner, hold);
      this.use(id, 'keep', now);
      const lane = loadLane(db, id);
      if (!lane) throw new Error(`lane ${id} vanished inside its own transaction`);
      return { lane, hold, replaced, park: readPark(db, id) };
    });
  }

  /** Ends the hold the owner keyed `ownerKey` placed on the lane, as the sweep does once it finds that owner dead. */
  endHold(laneId: string, ownerKey: string): boolean {
    return this.store.write(() => dropHold(this.store.db, laneId, ownerKey));
  }

  private parkActor(row: Row, doing: string): void {
    this.store.actor = { who: `${TOOL} ${doing} ${this.describeRow(text(row, 'id'))}`, folder: text(row, 'worktree') };
  }

  private isHeldBy(park: LanePark, by: ProcessIdentity | null): boolean {
    return by !== null && park.holder !== null && sameProcess(by, park.holder);
  }

  /**
   * Starts parking the lane as attempt `attempt` of this process, if the registry's record still has it unused since
   * `idleSince`, no hold keeps it up, and nobody else is parking or waking it; `dead` is the holder of an earlier park
   * or wake that was proven gone before this call. With `owner-gone` instead of a time, the lane is parked while a check
   * has its owner as gone and nothing has begun to end it, however lately it was used. A row's phone alone is put away when
   * it is `asked` for, while the lane is awake. One that was put away by itself, and whose way back a process that ended
   * partway left open, stays so. Null when it is not to be parked now.
   */
  beginPark(
    ref: ParkRef,
    idleSince: number | 'owner-gone' | 'asked',
    attempt: string,
    dead: ProcessIdentity | null,
  ): Lane | null {
    const me = this.self();
    const stuck = ref.phone ? null : this.stuckPhonePark(ref.id);
    return this.store.write(() => {
      const row = this.requireLane(ref);
      this.parkActor(row, 'parking');
      const db = this.store.db;
      const lane = laneBeside(db, row) ?? row;
      const laneId = text(lane, 'id');
      if (idleSince === 'owner-gone') {
        const gone = readCheck(db, laneId, text(lane, 'owner_key'))?.gone;
        if (!gone || gone.reaper) return null;
      } else if (idleSince === 'asked') {
        const holds = db.prepare('SELECT 1 FROM devices WHERE claim_id = ?').get(ref.id) !== undefined;
        const busy = (id: string) => (readPark(db, id)?.state ?? 'parked') !== 'parked';
        if (!holds || busy(ref.id) || readPark(db, laneId)) return null;
      } else {
        if (int(lane, 'last_used_at') > idleSince) return null;
        if (readHold(db, laneId, text(lane, 'owner_key'), this.clock.now())) return null;
      }
      const park = this.parkAt(ref);
      if (park && park.state !== 'parked' && !this.isHeldBy(park, dead)) return null;
      const alone = ref.phone ? null : readPhonePark(db, ref.id);
      if (alone && alone.state !== 'parked') {
        if (!this.isHeldBy(alone, stuck)) return null;
        if (alone.restarts.device === null) dropPhonePark(db, ref.id);
        else {
          const problems = ['the process that was bringing it back ended partway'];
          this.setPark({ ...ref, phone: true }, { ...alone, state: 'parked', holder: null, attempt: null, problems });
        }
      }
      this.setPark(ref, {
        state: 'parking',
        since: this.clock.now(),
        parkedAt: park?.parkedAt ?? null,
        holder: me,
        attempt,
        restarts: park?.restarts ?? NOTHING_TO_RESTART,
        problems: park?.problems ?? [],
      });
      return loadLane(db, ref.id);
    });
  }

  /** Gives up attempt `attempt` at parking the lane, because it was used meanwhile; a lane parked before stays parked. */
  abortPark(ref: ParkRef, attempt: string): void {
    this.store.write(() => {
      const park = this.parkAt(ref);
      if (park?.state !== 'parking' || park.attempt !== attempt) return;
      if (park.parkedAt === null) this.dropParkAt(ref);
      else this.setPark(ref, { ...park, state: 'parked', since: this.clock.now(), holder: null, attempt: null });
    });
  }

  /**
   * Ends attempt `attempt` at parking the lane: frees its device, which goes back to the pool once it is shut down, and
   * records the lane as parked with what its next call restarts. False when the attempt no longer holds the lane.
   */
  finishPark(ref: ParkRef, attempt: string, restarts: ParkRestarts, problems: readonly string[], notes: string[]): boolean {
    const me = this.self();
    const keeper = this.keeper();
    const pending = this.unstash(me);
    let done: { parked: boolean; work: Work };
    try {
      const listings = this.listOwn(me, pending);
      done = this.store.write(() => {
        const db = this.store.db;
        const others = this.landLeftovers(pending, listings, me, keeper, notes);
        const row = this.requireLane(ref);
        this.parkActor(row, 'parking');
        const park = this.parkAt(ref);
        if (park?.state !== 'parking' || park.attempt !== attempt) {
          return { parked: false, work: this.inWrite({ own: [], others }, me, keeper, notes, 'park:stopped-device') };
        }
        const now = this.clock.now();
        const kept = [...problems];
        const own: DeviceLease[] = [];
        const device = db.prepare('SELECT * FROM devices WHERE claim_id = ?').get(ref.id);
        if (device) {
          const name = text(device, 'name');
          const platform = text(device, 'platform') as Platform;
          if (this.backends[platform]) {
            const console = db.prepare('SELECT port FROM ports WHERE claim_id = ? AND service = ?').get(ref.id, EMULATOR_SERVICE);
            db.prepare('UPDATE devices SET claim_id = NULL WHERE name = ?').run(name);
            const lease = this.leaseToStop(name, console ? int(console, 'port') : null, me, keeper, now);
            if (lease) own.push(lease);
          } else {
            kept.push(`kept ${NOUN[platform]} ${name}: this process has no ${NOUN[platform]} tool to shut it down`);
          }
        }
        if (ref.phone) dropPhonePark(db, ref.id);
        this.setPark(ref, {
          state: 'parked',
          since: now,
          parkedAt: now,
          holder: null,
          attempt: null,
          restarts,
          problems: kept,
        });
        return { parked: true, work: this.inWrite({ own, others }, me, keeper, notes, 'park:stopped-device') };
      });
    } catch (error) {
      this.stash(me, pending);
      throw error;
    }
    if (done.parked) this.step('park:committed');
    this.afterWrite(done.work, me, keeper, notes, 'park:stopped-device');
    return done.parked;
  }

  /** Adds problems to a parked lane's record, such as a device that would not shut down after the park was recorded. */
  noteParkProblems(ref: ParkRef, problems: readonly string[]): void {
    if (problems.length === 0) return;
    this.store.write(() => {
      const park = this.parkAt(ref);
      if (park?.state !== 'parked') return;
      this.setPark(ref, { ...park, problems: [...park.problems, ...problems] });
    });
  }

  /** Has the next call on a parked lane start `services` no more. */
  leaveParked(ref: LaneRef, services: readonly string[]): void {
    if (services.length === 0) return;
    this.store.write(() => {
      const park = this.parkAt(ref);
      if (park?.state !== 'parked') return;
      const { restarts } = park;
      const kept = restarts.services.filter(service => !services.includes(service));
      this.setPark(ref, { ...park, restarts: { ...restarts, services: kept } });
    });
  }

  /**
   * Takes a parked lane for waking as attempt `attempt` of this process: `taken` with the park it ends, `busy` while
   * another park or wake runs, `awake` when there is nothing to wake. `dead` is the holder of an earlier park or wake
   * that was proven gone before this call.
   */
  beginWake(ref: ParkRef, attempt: string, dead: ProcessIdentity | null): WakeStart {
    const me = this.self();
    return this.store.write(() => {
      const row = this.requireLane(ref);
      this.parkActor(row, 'waking');
      const park = this.parkAt(ref);
      if (!park) return { kind: 'awake' };
      if (park.state !== 'parked' && !this.isHeldBy(park, dead)) return { kind: 'busy', park, worktree: text(row, 'worktree') };
      this.setPark(ref, { ...park, state: 'waking', since: this.clock.now(), holder: me, attempt });
      return { kind: 'taken', park };
    });
  }

  /**
   * Records the lane as awake once attempt `attempt` has brought everything back. For a phone alone, a park of its row that
   * an older agentlane's sweep recorded meanwhile, with nothing to bring back, ends with it.
   */
  finishWake(ref: ParkRef, attempt: string): void {
    this.store.write(() => {
      const db = this.store.db;
      if (this.parkAt(ref)?.attempt !== attempt) return;
      this.dropParkAt(ref);
      if (ref.phone && tieOf(db, ref.id) && readPark(db, ref.id)?.state === 'parked') dropPark(db, ref.id);
    });
  }

  /**
   * Records the lane as parked, with `problems`, after attempt `attempt` at parking or waking it stopped partway, so the
   * next sweep or call finishes the job; whatever the attempt left running stays recorded with the lane.
   */
  giveUp(ref: ParkRef, attempt: string, problems: readonly string[]): void {
    this.store.write(() => {
      const park = this.parkAt(ref);
      if (park?.attempt !== attempt) return;
      const now = this.clock.now();
      this.setPark(ref, {
        ...park,
        state: 'parked',
        since: now,
        parkedAt: park.parkedAt ?? now,
        holder: null,
        attempt: null,
        problems,
      });
    });
  }

  touchOwn(owner: Owner, worktree: string, action: string): Lane {
    this.caller(owner, worktree);
    const lane = this.takeBack(owner, worktree);
    if (!lane) throw new NotClaimed(`${describeOwner(owner)} holds no lane in ${worktree}`, `${commandIn(worktree)} claim`);
    return this.touch({ id: lane.id, token: lane.token }, action);
  }

  recordProcess(ref: LaneRef, proc: ServiceProcess): void {
    this.store.write(() => {
      this.requireLane(ref);
      const db = this.store.db;
      db.prepare('INSERT OR REPLACE INTO processes (claim_id, service, pid, start, cwd) VALUES (?, ?, ?, ?, ?)').run(
        ref.id,
        proc.service,
        proc.pid,
        proc.start,
        proc.cwd,
      );
      db.prepare('DELETE FROM process_alive WHERE claim_id = ? AND service = ? AND NOT (pid = ? AND start = ?)').run(
        ref.id,
        proc.service,
        proc.pid,
        proc.start,
      );
    });
  }

  /**
   * Records that a check at `at` found the lane's recorded process for `proc.service` running with `proc`'s pid and
   * start time. Only a later moment replaces an earlier one, and nothing is written unless the lane still records that
   * very process; returns whether the stored moment changed.
   */
  recordLeaderAlive(laneId: string, proc: ServiceProcess, at: number): boolean {
    return this.recordLeadersAlive([{ lane: laneId, process: proc }], at).length > 0;
  }

  /** `recordLeaderAlive` for each of `seen`, in one write; returns those whose stored moment changed. */
  recordLeadersAlive(seen: readonly LaneProcess[], at: number): LaneProcess[] {
    if (seen.length === 0) return [];
    return this.store.write(() => {
      const insert = this.store.db.prepare(
        `INSERT INTO process_alive (claim_id, service, pid, start, alive_at)
         SELECT claim_id, service, pid, start, ? FROM processes WHERE claim_id = ? AND service = ? AND pid = ? AND start = ?
         ON CONFLICT (claim_id, service) DO UPDATE SET pid = excluded.pid, start = excluded.start, alive_at = excluded.alive_at
         WHERE NOT (pid = excluded.pid AND start = excluded.start AND alive_at >= excluded.alive_at)`,
      );
      return seen.filter(s => Number(insert.run(at, s.lane, s.process.service, s.process.pid, s.process.start).changes) > 0);
    });
  }

  /** Every service process a lane records, with the moment a check last found it running. */
  serviceProcesses(): LaneProcess[] {
    const db = this.store.db;
    return db
      .prepare('SELECT DISTINCT claim_id FROM processes ORDER BY claim_id')
      .all()
      .flatMap(row => {
        const lane = text(row, 'claim_id');
        return processesOf(db, lane).map(process => ({ lane, process }));
      });
  }

  /** Forgets the lane's record of `proc`; one of another process, which a later start of the service recorded, stays. */
  forgetProcess(ref: LaneRef, proc: ServiceProcess): void {
    this.store.write(() => {
      this.requireLane(ref);
      for (const table of ['processes', 'process_alive']) {
        this.store.db
          .prepare(`DELETE FROM ${table} WHERE claim_id = ? AND service = ? AND pid = ? AND start = ?`)
          .run(ref.id, proc.service, proc.pid, proc.start);
      }
    });
  }

  /**
   * Records on each of the lane's resources the shared services it needs now, besides those it recorded before, and the
   * lane's repository, for its teardown to start.
   */
  followResourceNeeds(ref: LaneRef, resources: readonly Pick<ResourceSpec, 'name' | 'needs'>[]): void {
    this.store.write(() => {
      const row = this.requireLane(ref);
      followResourceNeeds(this.store.db, { id: ref.id, repository: text(row, 'project_root') }, resources);
    });
  }

  /** Records what the resource's teardown needs before its create runs; `kept` when this lane already has it. */
  startResource(ref: LaneRef, spec: ResourceSpec): ResourceStart {
    const me = this.self();
    const holders = holdersBeforeLock(this.store.db, this.processes);
    return this.store.write(() => {
      const row = this.requireLane(ref);
      return startResource(
        this.store.db,
        { id: ref.id, worktree: text(row, 'worktree'), repository: text(row, 'project_root') },
        spec,
        me,
        holders,
        this.clock.now(),
      );
    });
  }

  finishResource(lane: string, name: string, exports: ResourceValues): void {
    const me = this.self();
    this.store.write(() => {
      finishResource(this.store.db, lane, name, exports, me, this.clock.now());
    });
  }

  failResource(lane: string, name: string, problem: string): void {
    const me = this.self();
    this.store.write(() => {
      failResource(this.store.db, lane, name, problem, me, this.clock.now());
    });
  }

  /** Leases the resources of ended lanes to this process for teardown, last created first. */
  takeTeardowns(choice: TeardownChoice = {}): ResourceTeardown[] {
    const me = this.self();
    const holders = holdersBeforeLock(this.store.db, this.processes);
    return this.store.write(() => takeTeardowns(this.store.db, me, holders, this.clock.now(), choice));
  }

  finishTeardown(lane: string, name: string): void {
    const me = this.self();
    this.store.write(() => {
      endTeardown(this.store.db, lane, name, me, this.clock.now());
    });
  }

  failTeardown(lane: string, name: string, problem: string): void {
    const me = this.self();
    this.store.write(() => {
      failTeardown(this.store.db, lane, name, problem, me, this.clock.now());
    });
  }

  /**
   * Records the shared services the lane needs, by name: exactly `names`, from its resources' and services' `needs`.
   * While the lane is active, one it no longer needs counts as unneeded from now if no other active lane needs it.
   */
  recordNeeds(ref: LaneRef, names: readonly string[]): void {
    this.store.write(() => {
      const row = this.requireLane(ref);
      recordLaneNeeds(this.store.db, ref.id, text(row, 'project_root'), names, this.clock.now());
    });
  }

  /** The shared services the lane's record says it needs, by name. */
  needsOf(laneId: string): string[] {
    return laneNeeds(this.store.db, laneId).map(n => n.name);
  }

  /**
   * Takes the start of shared service `name` for a lane, or for a teardown this process holds in `repository`, or says
   * who has it; see `beginStart`. A lane's start also records that the lane needs it.
   */
  beginSharedStart(
    need: { lane: LaneRef } | { repository: string },
    name: string,
    spec: SharedCommands | null,
    foundDown: boolean,
  ): SharedStartClaim {
    const me = this.self();
    const holders = sharedHoldersBeforeLock(this.store.db, this.processes);
    return this.store.write(() => {
      let whom: SharedNeed;
      if ('lane' in need) {
        const row = this.requireLane(need.lane);
        whom = { kind: 'lane', repository: text(row, 'project_root'), lane: need.lane.id };
      } else whom = { kind: 'teardown', repository: need.repository };
      return beginStart(this.store.db, whom, name, spec, foundDown, me, holders, this.clock.now());
    });
  }

  /** Records the start this process holds as done; false when it no longer holds it. */
  finishSharedStart(key: SharedKey): boolean {
    const me = this.self();
    return this.store.write(() => finishStart(this.store.db, key, me, this.clock.now()));
  }

  /** Records the start this process holds as failed; it stays recorded as running, with `problem`, for the sweep to stop. */
  failSharedStart(key: SharedKey, problem: string): void {
    const me = this.self();
    this.store.write(() => {
      failStart(this.store.db, key, problem, me, this.clock.now());
    });
  }

  /**
   * Records the shell of the start or stop command this process runs for a shared service it holds, so a process taking
   * over once this one has died waits for that command. Nothing is recorded when the shell has already exited. Throws
   * when `ps` can't be read, or when this process no longer holds the shared service.
   */
  noteSharedCommand(key: SharedKey, pid: number): void {
    const me = this.self();
    const table = this.processes.startTimes([pid]);
    if (!table) throw new Error(`could not read the start time of its shell, pid ${String(pid)}`);
    const start = table.get(pid);
    if (start === undefined) return;
    const noted = this.store.write(() => noteCommand(this.store.db, key, { pid, start }, me));
    if (!noted) throw new Error(`this process no longer holds shared service ${key.name}`);
  }

  /** Forgets the command this process recorded for a shared service, once it has ended. */
  endSharedCommand(key: SharedKey): void {
    const me = this.self();
    this.store.write(() => {
      endCommand(this.store.db, key, me);
    });
  }

  /**
   * The shared services a sweep looks at to stop or mark, by one read of the registry; no process starts. It includes
   * those another repository's record of the same server keeps up, so the sweep can say why it leaves them.
   */
  sharedStopCandidates(): SharedKey[] {
    const now = this.clock.now();
    return stopCandidates(this.store.db, now, { idleSince: now - SHARED_IDLE_MS, retrySince: now - SHARED_STOP_RETRY_MS });
  }

  /**
   * Writes as stopped each record of a shared service that runs with no active lane of its repository needing it, while
   * another repository's record of the same server runs for its lanes; see `stopIdleRecordsEverywhere`.
   */
  stopIdleSharedRecords(): StoppedRecord[] {
    return this.store.write(() => stopIdleRecordsEverywhere(this.store.db, this.clock.now()));
  }

  /**
   * Whether a sweep has a shared service to stop or mark, or a record to write as stopped, by one read of the registry;
   * no process starts.
   */
  sharedStopsDue(): boolean {
    const now = this.clock.now();
    return stopsDue(this.store.db, now, { idleSince: now - SHARED_IDLE_MS, retrySince: now - SHARED_STOP_RETRY_MS });
  }

  /** Takes the stop of a shared service nothing has needed for SHARED_IDLE_MS, or says why it is left; see `beginStop`. */
  beginSharedStop(key: SharedKey): SharedStopClaim {
    const me = this.self();
    const holders = sharedHoldersBeforeLock(this.store.db, this.processes);
    return this.store.write(() => {
      this.store.actor = { who: `${TOOL} stopping shared service ${key.name}`, folder: key.repository };
      const now = this.clock.now();
      return beginStop(this.store.db, key, me, holders, now, {
        idleSince: now - SHARED_IDLE_MS,
        retrySince: now - SHARED_STOP_RETRY_MS,
      });
    });
  }

  finishSharedStop(key: SharedKey): void {
    const me = this.self();
    this.store.write(() => {
      finishStop(this.store.db, key, me, this.clock.now());
    });
  }

  failSharedStop(key: SharedKey, problem: string): void {
    const me = this.self();
    this.store.write(() => {
      failStop(this.store.db, key, problem, me, this.clock.now());
    });
  }

  /** Every shared service, with the lanes that need it, when it stops if none does, and its last problem. */
  sharedServices(): SharedServiceStatus[] {
    return readShared(this.store.db, this.clock.now());
  }

  /** The browsers of lanes that have ended, however they ended: their processes may still run. */
  endedBrowsers(): EndedBrowser[] {
    return this.store.db
      .prepare('SELECT * FROM browsers b WHERE NOT EXISTS (SELECT 1 FROM claims c WHERE c.id = b.claim_id) ORDER BY created_at')
      .all()
      .map(row => ({
        lane: text(row, 'claim_id'),
        of: notedTie(this.dir, text(row, 'claim_id')),
        driver: text(row, 'driver') as EndedBrowser['driver'],
        session: text(row, 'session'),
        worktree: text(row, 'worktree'),
        createdAt: int(row, 'created_at'),
      }));
  }

  /** Forgets an ended lane's browser once nothing of it runs; a live lane's browser is never forgotten. */
  forgetBrowser(lane: string): void {
    this.store.write(() => {
      this.store.db
        .prepare('DELETE FROM browsers WHERE claim_id = ? AND NOT EXISTS (SELECT 1 FROM claims c WHERE c.id = ?)')
        .run(lane, lane);
    });
  }

  pendingTeardowns(): PendingTeardown[] {
    return pendingTeardowns(this.store.db);
  }

  /**
   * The lanes whose files are kept: every lane the registry records, each ended one whose browser or resources still
   * wait for their stop, and each that ended at or after `endedSince`.
   */
  keptLaneIds(endedSince: number): Set<string> {
    const db = this.store.db;
    const ids = (sql: string, ...args: number[]) =>
      db
        .prepare(sql)
        .all(...args)
        .map(row => text(row, 'id'));
    return new Set([
      ...ids('SELECT id FROM claims'),
      ...ids('SELECT claim_id AS id FROM browsers'),
      ...ids('SELECT DISTINCT claim_id AS id FROM resources'),
      ...ids('SELECT DISTINCT claim_id AS id FROM history WHERE ended_at >= ?', endedSince),
    ]);
  }

  /**
   * The templates the sweep may make now, one at a time: none while a lane starts or anything else boots devices, or
   * while the pool or the memory budget has no room for one more device, since making one boots one.
   */
  templatesDue(): TemplateRow[] {
    const db = this.store.db;
    const wanted = wantedTemplates(db, this.clock.now());
    if (wanted.length === 0 || deviceWorkUnderWay(db)) return [];
    const spare = this.config.memoryBudgetMb - this.memoryInUse(this.poolRows().pool, undefined, () => false);
    return wanted.filter(t => this.poolRoom(t.platform) > 0 && spare >= DEVICE_MEMORY_MB[t.platform]);
  }

  /** Every template, whatever its state. */
  templates(): TemplateRow[] {
    return allTemplates(this.store.db);
  }

  /** The templates to clean up after or to look at again: see `staleTemplates`. */
  staleTemplates(): TemplateRow[] {
    return staleTemplates(this.store.db, this.clock.now());
  }

  /** The templates being made whose maker is proven to have ended. */
  interruptedTemplates(): TemplateRow[] {
    const making = this.templates().filter(t => t.state === 'making');
    if (making.length === 0) return [];
    const table = this.processes.startTimes(making.flatMap(t => (t.maker ? [t.maker.pid] : [])));
    return making.filter(t => isProven(judgeProcess(t.maker, table)));
  }

  /** Records that what the ended process making the template `name` left is deleted, so another may be made. */
  endInterrupted(name: string): void {
    this.failTemplate(name, 'the process making it ended first', TEMPLATE_PAUSE_MS);
    this.forgetLeftovers(name);
  }

  /** Forgets the lane starts whose process has ended, which would put off every template for good. */
  forgetEndedStarts(): void {
    const starts = laneStarts(this.store.db);
    if (starts.length === 0) return;
    const table = this.processes.startTimes(starts.map(s => s.by.pid));
    const ended = starts.filter(s => isProven(judgeProcess(s.by, table)));
    if (ended.length === 0) return;
    this.store.write(() => {
      for (const s of ended) endLaneStart(this.store.db, s.seq);
    });
  }

  /** Records that this process is bringing a lane up, or booting its device. No template is made until `endLaneStart`. */
  beginLaneStart(): number {
    this.nameActor('starting a lane');
    const me = this.self();
    return this.store.write(() => beginLaneStart(this.store.db, me, this.clock.now()));
  }

  /** Never fails the caller, whose lane is up: a record it leaves only puts off templates until this process ends. */
  endLaneStart(start: number): void {
    try {
      this.store.write(() => {
        endLaneStart(this.store.db, start);
      });
    } catch {
      return;
    }
  }

  /**
   * Takes a template for this process to make as `spec`, with a place in the pool, and returns its name. Null when it is
   * no longer due, as when a lane has begun to start or another process makes one.
   */
  takeTemplate(due: TemplateRow, spec: DeviceSpec = due.spec): string | null {
    const me = this.self();
    return this.store.write(() => {
      if (!this.templatesDue().some(t => t.seq === due.seq)) return null;
      return takeTemplate(this.store.db, due, spec, me, this.clock.now());
    });
  }

  /** Whether the template `name` is still being made, as it is until a lane needs its place. */
  isMaking(name: string): boolean {
    return isMaking(this.store.db, name);
  }

  leavePlace(name: string): void {
    this.store.write(() => {
      leavePlace(this.store.db, name);
    });
  }

  finishTemplate(made: DeviceTemplate): boolean {
    return this.store.write(() => finishTemplate(this.store.db, made, this.clock.now()));
  }

  /** Records that the template `name` could not be made, unless a lane took its place first. */
  failTemplate(name: string, problem: string, retryMs = TEMPLATE_RETRY_MS): void {
    this.store.write(() => endMaking(this.store.db, name, problem, retryMs, this.clock.now()));
  }

  /** Puts off making or looking at a template that is as it was when read. */
  putOffTemplate(template: TemplateRow, ms: number, problem: string | null = null): void {
    this.store.write(() => {
      setDue(this.store.db, template, this.clock.now() + ms, problem);
    });
  }

  /** Puts off deleting the devices the template `name` left, which could not be deleted now. */
  putOffLeftovers(name: string): void {
    this.store.write(() => {
      putOffLeftovers(this.store.db, name, this.clock.now());
    });
  }

  /** Forgets that a template is wanted of a device type or runtime this Mac no longer has. */
  forgetWanted(template: TemplateRow): void {
    this.store.write(() => {
      forgetWanted(this.store.db, template);
    });
  }

  forgetLeftovers(name: string): void {
    this.store.write(() => {
      forgetLeftovers(this.store.db, name);
    });
  }

  forgetTemplate(name: string): boolean {
    return this.store.write(() => forgetTemplate(this.store.db, name));
  }

  /** Forgets a template that went unused, or unmade, for a week, unless it was used, made or taken since it was read. */
  forgetStale(stale: TemplateRow): boolean {
    return this.store.write(() => forgetStale(this.store.db, stale, this.clock.now()));
  }

  prunable(): PruneListing {
    return listPrunable(this.store, this.dir, this.backends, new Set(this.interruptedTemplates().map(t => t.name)));
  }

  pruneDevice(device: FreePoolDevice): PruneResult {
    return this.store.write(() => deletePoolDevice(this.store.db, this.backends[device.platform], device));
  }

  pruneTemplate(template: PrunableTemplate): PruneResult {
    const backend = this.backends[template.platform];
    if (template.leftBy === null) return deleteTemplate(backend, template, () => this.forgetTemplate(template.name));
    if (!this.interruptedTemplates().some(t => t.name === template.name)) return deleteHalfMade(backend, template, null);
    return deleteHalfMade(backend, template, () => {
      this.endInterrupted(template.name);
    });
  }

  status(): StatusReport {
    return readStatus(this.store, {
      dir: this.dir,
      config: this.config,
      processes: this.processes,
      devices: this.backends,
      clock: this.clock,
    });
  }
}

export function browserSession(laneId: string): string {
  return `${TOOL}-${laneId}`;
}

function browserServices(request: LaneRequest): ServiceRequest[] {
  if (!request.browser) return [];
  const debug = { name: BROWSER_DEBUG_SERVICE, type: BROWSER_PORT_TYPE };
  return request.browser.driver === 'agent-browser'
    ? [debug, { name: BROWSER_STREAM_SERVICE, type: BROWSER_PORT_TYPE }]
    : [debug];
}

/**
 * Lane `ref` as the registry has it, read without taking its write lock, so a writer holding the lock doesn't hold the
 * read back; null once the lane has ended, or when there is no registry of this format to read.
 */
export function readLane(dir: string, ref: { id: string; token?: string }, lockWaitMs = DEFAULT_LOCK_WAIT_MS): Lane | null {
  const store = Store.openToRead(dir, lockWaitMs);
  if (!store) return null;
  try {
    const lane = loadLane(store.db, ref.id);
    return ref.token === undefined || lane?.token === ref.token ? lane : null;
  } finally {
    store.close();
  }
}

/** Every phone and browser of lane `laneId` by name, read as `readLane` reads; none once the lane has ended. */
export function readScreens(dir: string, laneId: string, lockWaitMs = DEFAULT_LOCK_WAIT_MS): LaneScreen[] {
  const store = Store.openToRead(dir, lockWaitMs);
  if (!store) return [];
  try {
    const lacks = store.lacking().some(table => table === 'lane_screens' || table === 'parks');
    return lacks ? [] : countedScreens(store.db, dir, laneId);
  } finally {
    store.close();
  }
}

/** How lane `laneId` as a whole is parked, read as `readLane` reads; null while it is awake, and once it has ended. */
export function readLanePark(dir: string, laneId: string, lockWaitMs = DEFAULT_LOCK_WAIT_MS): LanePark | null {
  const store = Store.openToRead(dir, lockWaitMs);
  if (!store) return null;
  try {
    return store.lacking().includes('parks') ? null : readPark(store.db, laneId);
  } finally {
    store.close();
  }
}

/** The lane a row belongs to and its name there, read as `readLane` reads; null for a lane's own row. */
export function readTie(dir: string, id: string, lockWaitMs = DEFAULT_LOCK_WAIT_MS): { lane: string; name: string } | null {
  const store = Store.openToRead(dir, lockWaitMs);
  try {
    const tied = store && !store.lacking().includes('lane_screens') ? tieOf(store.db, id) : null;
    return tied ?? notedTie(dir, id);
  } finally {
    store?.close();
  }
}

/** Whose app data is on the device of each of the rows `ids`, read as `readLane` reads; none where nothing tells yet. */
export function readDataOn(dir: string, ids: readonly string[], lockWaitMs = DEFAULT_LOCK_WAIT_MS): Map<string, DataOn> {
  const store = Store.openToRead(dir, lockWaitMs);
  if (!store) return new Map();
  try {
    if (store.lacking().some(missing => missing.startsWith('device_hands'))) return new Map();
    return new Map(ids.map(id => [id, dataOn(store.db, id)]));
  } finally {
    store.close();
  }
}

/** The phones and browsers beside the own one of lane `laneId`, read as `readLane` reads; none once the lane has ended. */
export function readBeside(dir: string, laneId: string, lockWaitMs = DEFAULT_LOCK_WAIT_MS): LaneScreen[] {
  return readScreens(dir, laneId, lockWaitMs).filter(s => !s.own);
}

/** The id of `owner`'s lane in `worktree`, read as `readLane` reads; null when it holds none there. */
export function readLaneId(dir: string, owner: Owner, worktree: string, lockWaitMs = DEFAULT_LOCK_WAIT_MS): string | null {
  const store = Store.openToRead(dir, lockWaitMs);
  if (!store) return null;
  try {
    const row = store.db.prepare('SELECT id FROM claims WHERE owner_key = ? AND worktree = ?').get(ownerKey(owner), worktree);
    return row ? text(row, 'id') : null;
  } finally {
    store.close();
  }
}

/** The shared services lane `laneId` needs, by name, as its record says; read without upgrading the registry. */
export function readLaneNeeds(dir: string, laneId: string, lockWaitMs = DEFAULT_LOCK_WAIT_MS): string[] {
  const store = Store.openToRead(dir, lockWaitMs);
  if (!store) return [];
  try {
    return store.lacking().includes('shared_needs') ? [] : laneNeeds(store.db, laneId).map(n => n.name);
  } finally {
    store.close();
  }
}

export function readRegistryStatus(options: Omit<RegistryOptions, 'ports'>): StatusReport {
  const config = options.config ?? loadConfig(options.dir);
  const lockWaitMs = options.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS;
  let store = Store.openToRead(options.dir, lockWaitMs);
  if (store && !readsAsIs(store.lacking())) {
    store.close();
    store = Store.openExisting(options.dir, lockWaitMs);
  }
  try {
    return readStatus(store, {
      dir: options.dir,
      config,
      processes: options.processes,
      devices: options.devices ?? {},
      clock: options.clock ?? systemClock,
    });
  } finally {
    store?.close();
  }
}
