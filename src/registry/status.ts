import type { Clock } from '../clock.ts';
import type { BackendDevice, DeviceBackend, Platform } from '../devices/backend.ts';
import type { ProcessTable } from '../processes.ts';
import type { RegistryConfig } from './config.ts';
import { emulatorSerial } from './config.ts';
import { readHold } from './holds.ts';
import { allLeases } from './leases.ts';
import { hostSession, isProven, judgeProcess, ownerState, worktreeState, type ProcessVerdict } from './owner.ts';
import { readCheck, RETURN_WINDOW_MS } from './owner-checks.ts';
import { readPark } from './parks.ts';
import { pendingTeardowns } from './resources.ts';
import { memoryOf, memoryPids, platformMemory } from './memory.ts';
import { endedFromHistory, loadLaneInfo } from './rows.ts';
import { readShared } from './shared.ts';
import type { Row, Store } from './store.ts';
import { int, optText, text } from './store.ts';
import { allTemplates } from './templates.ts';
import { templatePlaceName, templateSetupName } from './paths.ts';
import type {
  LaneGone,
  LaneInfo,
  LaneStatus,
  DeviceState,
  ParkStatus,
  ProcessState,
  PoolDeviceStatus,
  QueueEntry,
  StatusReport,
} from './types.ts';

export interface StatusSources {
  dir: string;
  config: RegistryConfig;
  processes: ProcessTable;
  devices: Partial<Record<Platform, DeviceBackend>>;
  clock: Clock;
}

const RECENT_MS = 24 * 3_600_000;

/** What a 0.5.x registry lacks of the shared services' records; status reads such a registry as having none. */
const SHARED_ADDITIONS = ['shared_services', 'shared_needs', 'resources.repository', 'resources.needs'];

/** What a registry only 0.6.4 or earlier has opened lacks of borrowed devices' records; status reads such a registry as having none. */
const BORROW_ADDITIONS = ['device_leases.lane'];

/** What a registry only 0.7.2 or earlier has opened lacks of each device's memory; status counts such a device by its platform. */
const MEMORY_ADDITIONS = ['running_memory'];

/** What a registry only 0.7.2 or earlier has opened lacks of the templates' records; status reads such a registry as having none. */
const TEMPLATE_ADDITIONS = ['device_templates', 'lane_starts'];

const READ_WITHOUT = [...SHARED_ADDITIONS, ...BORROW_ADDITIONS, ...MEMORY_ADDITIONS, ...TEMPLATE_ADDITIONS];

/** Whether status can read a registry that lacks `lacking` without upgrading it first. */
export function readsAsIs(lacking: readonly string[]): boolean {
  return lacking.every(a => READ_WITHOUT.includes(a));
}

function processState(verdict: ProcessVerdict): ProcessState {
  if (verdict === 'alive') return 'running';
  if (verdict === 'cant-tell') return 'unknown';
  return 'gone';
}

export function readStatus(store: Store | null, sources: StatusSources): StatusReport {
  const now = sources.clock.now();
  const report: StatusReport = {
    stateDir: sources.dir,
    now,
    config: sources.config,
    lanes: [],
    pool: [],
    queue: [],
    recent: [],
    teardowns: [],
    shared: [],
    templates: [],
  };
  if (!store) return report;
  const db = store.db;
  const lanes = db
    .prepare('SELECT id FROM claims ORDER BY created_at')
    .all()
    .map(row => loadLaneInfo(db, text(row, 'id')))
    .filter((c): c is LaneInfo => c !== null);
  const lacking = store.lacking();
  const borrows = new Map(
    (lacking.some(a => BORROW_ADDITIONS.includes(a)) ? [] : allLeases(db))
      .filter(l => l.work === 'borrow')
      .map(l => [l.reservation, l]),
  );
  const measured = !lacking.some(a => MEMORY_ADDITIONS.includes(a));
  const templates = lacking.some(a => TEMPLATE_ADDITIONS.includes(a)) ? [] : allTemplates(db);
  const places = new Map(templates.flatMap(t => (t.name === null ? [] : [[templatePlaceName(t.name), t.name] as const])));
  const table = sources.processes.startTimes([
    ...lanes.flatMap(c => [...(c.owner.process ? [c.owner.process.pid] : []), ...c.processes.map(p => p.pid)]),
    ...[...borrows.values()].map(l => l.holder.pid),
    ...templates.flatMap(t => (t.maker ? [t.maker.pid] : [])),
    ...(measured ? memoryPids(db) : []),
  ]);
  const listed = new Map<Platform, Map<string, BackendDevice> | null>();
  for (const backend of Object.values(sources.devices)) {
    if (db.prepare('SELECT 1 FROM devices WHERE platform = ? LIMIT 1').get(backend.platform) === undefined) continue;
    try {
      listed.set(backend.platform, new Map(backend.list().map(d => [d.id, d])));
    } catch {
      listed.set(backend.platform, null);
    }
  }
  const stateOf = (platform: Platform, id: string): DeviceState => {
    const devices = listed.get(platform);
    if (!devices) return 'unknown';
    const device = devices.get(id);
    if (!device) return 'missing';
    return device.booted ? 'booted' : 'shutdown';
  };
  const parkStatus = (id: string): ParkStatus | null => {
    const park = readPark(db, id);
    if (!park) return null;
    return {
      state: park.state,
      since: park.since,
      parkedAt: park.parkedAt,
      by: park.holder?.pid ?? null,
      restarts: park.restarts,
      problems: park.problems,
    };
  };
  const goneOf = (lane: LaneInfo): LaneGone | null => {
    const gone = readCheck(db, lane.id, lane.ownerKey)?.gone ?? null;
    if (!gone) return null;
    return {
      state: gone.state,
      foundAt: gone.foundAt,
      endsAt: gone.foundAt + RETURN_WINDOW_MS,
      session: hostSession(lane.owner),
      by: gone.reaper?.pid ?? null,
    };
  };
  report.lanes = lanes.map((lane): LaneStatus => {
    const owner = ownerState(judgeProcess(lane.owner.process, table), worktreeState(lane.worktree));
    const ownerGone = goneOf(lane);
    return {
      ...lane,
      processes: lane.processes.map(p => ({ ...p, state: processState(judgeProcess(p, table)) })),
      ownerState: owner,
      idleMs: now - lane.lastUsedAt,
      deviceState: lane.device ? stateOf(lane.device.platform, lane.device.id) : null,
      park: parkStatus(lane.id),
      hold: isProven(owner) || ownerGone ? null : readHold(db, lane.id, lane.ownerKey, now),
      ownerGone,
    };
  });
  const countOf = (row: Row): number => (measured ? memoryOf(db, row, table) : platformMemory(row));
  report.pool = db
    .prepare('SELECT * FROM devices ORDER BY created_at, name')
    .all()
    .map((row): PoolDeviceStatus => {
      const platform = text(row, 'platform') as Platform;
      const lent = borrows.get(text(row, 'name'));
      if (lent) {
        return {
          name: lent.name,
          platform,
          id: lent.id,
          deviceTypeName: lent.deviceTypeName,
          runtimeName: lent.runtimeName,
          laneId: null,
          state: stateOf(platform, lent.id),
          template: null,
          borrow: {
            lane: lent.lane ?? '',
            pid: lent.holder.pid,
            since: lent.since,
            holder: processState(judgeProcess(lent.holder, table)),
            serial: lent.consolePort === null ? null : emulatorSerial(lent.consolePort),
          },
          memoryMb: countOf(row),
        };
      }
      const template = places.get(text(row, 'name')) ?? null;
      const id = optText(row, 'device_id');
      const device = {
        platform,
        deviceTypeName: text(row, 'device_type_name'),
        runtimeName: text(row, 'runtime_name'),
        laneId: optText(row, 'claim_id'),
        template,
        borrow: null,
        memoryMb: countOf(row),
      };
      if (template === null) {
        return { ...device, name: text(row, 'name'), id, state: id === null ? 'creating' : stateOf(platform, id) };
      }
      const name = templateSetupName(template);
      const devices = listed.get(platform);
      const setup = [...(devices?.values() ?? [])].find(d => d.name === name);
      const running = setup && setup.stopped !== true;
      const state = !devices ? 'unknown' : !setup ? 'creating' : running ? 'booted' : 'shutdown';
      return { ...device, name, id: setup?.id ?? null, state };
    });
  report.queue = db
    .prepare('SELECT * FROM queue ORDER BY ticket')
    .all()
    .map((row): QueueEntry => ({
      ticket: int(row, 'ticket'),
      owner: text(row, 'owner_label'),
      worktree: text(row, 'worktree'),
      enqueuedAt: int(row, 'enqueued_at'),
      waiterPid: int(row, 'waiter_pid'),
    }));
  report.recent = db
    .prepare('SELECT * FROM history WHERE ended_at >= ? ORDER BY seq DESC LIMIT 20')
    .all(now - RECENT_MS)
    .map(endedFromHistory);
  report.teardowns = pendingTeardowns(db);
  if (!lacking.some(a => SHARED_ADDITIONS.includes(a))) report.shared = readShared(db, now);
  report.templates = templates.map(({ platform, spec, state, since, dueAt, name, id, maker, problem }) => ({
    platform,
    deviceTypeName: spec.deviceTypeName,
    runtimeName: spec.runtimeName,
    state,
    since,
    name,
    id,
    by: maker?.pid ?? null,
    maker: maker && processState(judgeProcess(maker, table)),
    problem,
    retryAt: state === 'wanted' ? dueAt : null,
  }));
  return report;
}
