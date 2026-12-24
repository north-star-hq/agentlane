import path from 'node:path';
import { messageOf } from '../driver/errors.ts';
import { CLI } from '../name.ts';
import { loadProjectConfig, viewOrNull, type ProjectConfig } from '../project/config.ts';
import { identityOf, type ProcessTable } from '../processes.ts';
import { listed } from '../registry/format.ts';
import { readScreens, type Registry } from '../registry/registry.ts';
import type { Lane, LaneInfo, LaneRef } from '../registry/types.ts';
import type { EnvDeps } from './deps.ts';
import { configsOf, laneDir, laneUps, readUpRecord, type LaneUp } from './lane-files.ts';
import { appBundlers, laneServices, stopClaimedService } from './lane-services.ts';
import type { Teardown } from './release.ts';
import { inTurn } from './turns.ts';

function configAt(file: string): ProjectConfig | null {
  try {
    return loadProjectConfig(file);
  } catch {
    return null;
  }
}

/** A bundler that no phone or browser of the lane needs by the config it goes by now. */
export interface SpareBundler {
  service: string;
  /** The apps of the config that load from it. */
  users: string[];
  /** The phone or browser whose app was opened on it, or may have been when nothing says what that one was opened on. */
  keptBy: { name: string; opened: boolean } | null;
}

/** Whether nothing says what an app was opened on, or its `up` is at work and its config says nothing of it any more. */
function isUntold(up: LaneUp): boolean {
  if (up.opened === undefined) return true;
  return up.standing === 'under way' && viewOrNull(configAt(up.config), up) === null;
}

/**
 * The bundlers of `apps` among the services the lane is `running` that it has no more use for by its configs: one that none
 * of its phones and browsers was opened on either is idle, and any other stays for the one it is kept by.
 */
export function spareBundlers(files: readonly string[], ups: readonly LaneUp[], running: readonly string[]): SpareBundler[] {
  const held = ups.filter(up => up.standing !== 'gone');
  const spare = new Map<string, SpareBundler>();
  for (const config of files.flatMap(file => configAt(file) ?? [])) {
    const needed = laneServices(config, held).map(s => s.name);
    for (const service of appBundlers(config)) {
      if (!running.includes(service) || needed.includes(service)) continue;
      const users = config.apps.filter(app => (app.baseApp?.bundler ?? app.web?.service) === service).map(app => app.name);
      const by = held.find(up => up.opened === service) ?? held.find(isUntold);
      const keptBy = by ? { name: by.name, opened: by.opened === service } : null;
      spare.set(service, { service, users: [...new Set([...(spare.get(service)?.users ?? []), ...users])], keptBy });
    }
  }
  return [...spare.values()];
}

type Deps = Pick<EnvDeps, 'system' | 'clock'>;

/** The spare bundlers of a lane among those it runs, or among `running`. */
export function spareOf(
  stateDir: string,
  lane: Pick<LaneInfo, 'id' | 'processes'>,
  system: Deps['system'],
  running: readonly string[] = lane.processes.map(p => p.service),
): SpareBundler[] {
  const record = readUpRecord(laneDir(stateDir, lane.id));
  if (!record || running.length === 0) return [];
  return spareBundlers(configsOf(record), laneUps(stateDir, record, readScreens(stateDir, lane.id), system), running);
}

function whoLoads({ users }: SpareBundler): string {
  return `which only ${listed(users)} ${users.length === 1 ? 'loads' : 'load'} from`;
}

const isIdle = ({ keptBy }: SpareBundler) => keptBy === null;

/** Stops the lane's idle bundlers, and says which. Runs in the turn for the lane's servers. */
async function stopIdleBundlers(deps: Deps, registry: Registry, ref: LaneRef): Promise<Teardown> {
  const said: Teardown = { lane: ref.id, notes: [], problems: [] };
  const lane = registry.rowOf(ref);
  if (!lane) return said;
  for (const spare of spareOf(registry.dir, lane, deps.system).filter(isIdle)) {
    const recorded = lane.processes.find(p => p.service === spare.service);
    if (!recorded) continue;
    try {
      const dir = laneDir(registry.dir, ref.id);
      const stopped = await stopClaimedService({ deps, registry, ref, lane, dir, env: {} }, recorded);
      said.notes.push(`${stopped}, ${whoLoads(spare)}`);
    } catch (error) {
      said.problems.push(messageOf(error));
    }
  }
  return said;
}

/** The file whose turn is that for the lane's servers and data. */
export function serversTurnFile(stateDir: string, lane: string): string {
  return path.join(laneDir(stateDir, lane), 'servers.lock');
}

/** How long a call waits for another at work on the lane's servers, as long as it takes to stop a few of them. */
const LEFT_WAIT_MS = 5000;

/**
 * Stops the bundlers that nothing in the lane was opened on, after an `up` or once a phone was given back, and has a parked
 * lane start them no more. One left running, since another call is at work on the servers for longer, is said to be, and
 * is stopped by the next `up` that ends, that call's own included.
 */
export async function stopLeftBundlers(
  deps: Deps & { processes: ProcessTable },
  registry: Registry,
  { id, token }: Pick<Lane, 'id' | 'token'>,
): Promise<Teardown> {
  const ref = { id, token };
  let holder: number | undefined;
  const tooLong = new Error('another call is at work on the servers');
  const turn = { ...deps, me: identityOf(deps.processes, process.pid) };
  const idle = () => {
    const lane = registry.rowOf(ref);
    return lane ? spareOf(registry.dir, lane, deps.system).filter(isIdle) : [];
  };
  try {
    const parked = registry.parkOf(id)?.restarts.services ?? [];
    const lane = registry.rowOf(ref);
    if (lane && parked.length > 0) {
      const spare = spareOf(registry.dir, lane, deps.system, parked).filter(isIdle);
      registry.leaveParked(
        ref,
        spare.map(s => s.service),
      );
    }
    if (idle().length === 0) return { lane: id, notes: [], problems: [] };
    return await inTurn(
      turn,
      serversTurnFile(registry.dir, id),
      () => stopIdleBundlers(deps, registry, ref),
      (pid, waited) => {
        holder = pid;
        if (waited >= LEFT_WAIT_MS) throw tooLong;
      },
    );
  } catch (error) {
    if (error !== tooLong) return { lane: id, notes: [], problems: [messageOf(error)] };
    const by = `pid ${String(holder ?? 'unknown')}`;
    const notes = idle().map(
      spare =>
        `${spare.service}, ${whoLoads(spare)}, still runs, since another call (${by}) is at work on the lane's servers; the next ${CLI} up stops it`,
    );
    return { lane: id, notes, problems: [] };
  }
}
