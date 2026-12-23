import { BROWSER_DEBUG_SERVICE, BROWSER_STREAM_SERVICE } from '../browser/kinds.ts';
import { CLI, TOOL } from '../name.ts';
import type { ProjectConfig, ProjectPlatform, ServiceConfig, SharedServiceConfig } from '../project/config.ts';
import { loadProjectConfig } from '../project/config.ts';
import { PROJECT_PLATFORMS } from '../project/schema.ts';
import { EMULATOR_SERVICE } from '../registry/config.ts';
import { readLane, type Registry } from '../registry/registry.ts';
import type { LaneInfo, LaneRef, ServiceProcess } from '../registry/types.ts';
import {
  describeListeners,
  describeStop,
  insteadOfLeaving,
  listenersAfterExit,
  listenersOn,
  runsInWorktree,
  ServiceFailed,
  startService,
  stillListening,
  stopService,
  waitForService,
  type Listener,
} from '../services/services.ts';
import { laneDir, readUpRecord, serviceLog, type UpRecord } from './lane-files.ts';
import type { EnvDeps } from './deps.ts';

export interface LaneServices {
  deps: Pick<EnvDeps, 'system' | 'clock'>;
  registry: Registry;
  ref: LaneRef;
  lane: LaneInfo;
  dir: string;
  env: NodeJS.ProcessEnv;
}

/** The services a lane brought up for `platforms` runs: none for a lane brought up for no platform (`up --no-app`). */
export function servicesOfPlatforms(config: ProjectConfig, platforms: readonly ProjectPlatform[]): ServiceConfig[] {
  return config.allServices.filter(s => (s.platforms ?? PROJECT_PLATFORMS).some(p => platforms.includes(p)));
}

/** The shared services a lane brought up for `platforms` needs: those its resources and those services name. */
export function sharedNeedsOfPlatforms(config: ProjectConfig, platforms: readonly ProjectPlatform[]): SharedServiceConfig[] {
  const named = new Set([...config.resources, ...servicesOfPlatforms(config, platforms)].flatMap(user => user.needs));
  return config.shared.filter(s => named.has(s.name));
}

export function claimedPort(lane: LaneInfo, service: string): number | undefined {
  return lane.ports.find(p => p.service === service)?.port;
}

export function recordedProcess(lane: LaneInfo, service: string): ServiceProcess | null {
  return lane.processes.find(p => p.service === service) ?? null;
}

const NOT_SERVICES: readonly string[] = [BROWSER_DEBUG_SERVICE, BROWSER_STREAM_SERVICE, EMULATOR_SERVICE];

interface Left {
  notes: string[];
  problems: string[];
}

/**
 * Names what still listens on a service's port once the lane's own processes are stopped; the toolkit signals none of
 * it. A problem, with how to stop it, when a start command could have left it there: the service has one, and the
 * listener runs in the lane's worktree, on a port the lane still holds. A note otherwise. The hold is read after the
 * listeners, so a server of another lane given the port since can't be taken for this one's.
 */
async function leftOn(
  deps: LaneServices['deps'],
  stateDir: string,
  lane: LaneInfo,
  { service, port }: { service: string; port: number },
  hasStart: boolean,
): Promise<Left> {
  const listeners = await stillListening(deps.system, port, deps.clock);
  if (listeners === null) return { notes: [], problems: [] };
  const inWorktree = hasStart ? listeners.filter(l => runsInWorktree(deps.system, l, lane.worktree)) : [];
  const own = readLane(stateDir, { id: lane.id })?.ports.some(p => p.port === port) ? inWorktree : [];
  const others = listeners.filter(l => !own.includes(l));
  const describe = (some: readonly Listener[], rest: string) => {
    const folders = [...new Set(some.flatMap(l => deps.system.processes.cwd(l.pid) ?? []))];
    const who = some.length > 0 ? describeListeners(some) : "a process this user can't see";
    const where = folders.length > 0 ? `, running in ${folders.join(' and ')},` : '';
    const remedy = hasStart ? `. If ${service}'s start command left it there, ${insteadOfLeaving(service, some)}` : '';
    return `${who}${where} still listens on ${String(port)}, the port of ${service}, and ${TOOL} did not stop it${rest}${remedy}`;
  };
  const kill = `. Once you know nothing else needs it, stop it with the tool that started it, or with kill ${own.map(l => String(l.pid)).join(' ')}`;
  return {
    problems: own.length > 0 ? [describe(own, kill)] : [],
    notes: own.length === 0 || others.length > 0 ? [describe(others, ", since nothing shows that it is this lane's")] : [],
  };
}

function servicesWithStart(record: UpRecord, lane: LaneInfo): string[] {
  const started = lane.processes.map(p => p.service);
  try {
    return [...started, ...loadProjectConfig(record.config).allServices.map(s => s.name)];
  } catch {
    return started;
  }
}

/**
 * Adds what still listens on the ports of the services of a lane `up` ran in, once the lane's own processes are
 * stopped. A lane that was only claimed runs no start command, so a server on its ports is its owner's.
 */
export async function leftServers(deps: LaneServices['deps'], stateDir: string, lane: LaneInfo, into: Left): Promise<void> {
  const record = readUpRecord(laneDir(stateDir, lane.id));
  if (record === null) return;
  const withStart = servicesWithStart(record, lane);
  for (const claimed of lane.ports) {
    if (NOT_SERVICES.includes(claimed.service)) continue;
    const left = await leftOn(deps, stateDir, lane, claimed, withStart.includes(claimed.service));
    into.problems.push(...left.problems);
    into.notes.push(...left.notes);
  }
}

export async function stopClaimedService(c: LaneServices, recorded: ServiceProcess): Promise<string> {
  const outcome = await stopService(c.deps.system, recorded, c.deps.clock);
  const stopped = describeStop(recorded, outcome);
  if (outcome.kind !== 'stopped' && outcome.kind !== 'already-gone') {
    throw new ServiceFailed(recorded.service, `can't be restarted: ${stopped}`, null);
  }
  c.registry.forgetProcess(c.ref, recorded.service);
  return stopped;
}

export async function startClaimedService(c: LaneServices, service: ServiceConfig, port: number): Promise<string> {
  const { deps } = c;
  const log = serviceLog(c.dir, service.name);
  const foreign = listenersOn(deps.system, port, null);
  if (foreign && foreign.length > 0) {
    const own = foreign.every(l => runsInWorktree(deps.system, l, c.lane.worktree));
    throw new ServiceFailed(
      service.name,
      `can't start: ${String(port)} is held by a process the toolkit did not start: ${describeListeners(foreign)}. ${own ? 'Stop it, or run' : 'Run'} ${CLI} release and ${CLI} up for a fresh port. If an earlier start of ${service.name} left it there, ${insteadOfLeaving(service.name, foreign)}`,
      null,
    );
  }
  const proc = startService(deps.system, service, c.env, log);
  c.registry.recordProcess(c.ref, proc);
  try {
    const ready = await waitForService(deps.system, service, port, proc, deps.clock, log);
    c.registry.recordProcess(c.ref, ready);
    if (ready.aliveAt !== undefined) c.registry.recordLeaderAlive(c.ref.id, ready, ready.aliveAt);
    return `started on ${String(port)} (pid ${String(proc.pid)}, log ${log})`;
  } catch (error) {
    const listened = await listenersAfterExit(deps.system, port, proc, deps.clock);
    const outcome = await stopService(deps.system, proc, deps.clock);
    const cause = error instanceof Error ? error.message : String(error);
    const { problems, notes } = await leftOn(deps, c.registry.dir, c.lane, { service: service.name, port }, true);
    const left = [...problems, ...notes].join('; ');
    if (outcome.kind === 'stopped' || outcome.kind === 'already-gone') {
      c.registry.forgetProcess(c.ref, service.name);
      if (left !== '') throw new ServiceFailed(service.name, `failed to start, and ${left}\n${cause}`, null);
      if (listened.length === 0) throw error;
      throw new ServiceFailed(
        service.name,
        `has a start command that exits and leaves its server in the background: ${describeListeners(listened)}, which is stopped now; ${insteadOfLeaving(service.name, listened)}\n${cause}`,
        null,
      );
    }
    throw new ServiceFailed(
      service.name,
      `failed to start, and could not be stopped after, so the lane keeps its record of it: ${describeStop(proc, outcome)}${left === '' ? '' : `; ${left}`}\n${cause}`,
      null,
    );
  }
}
