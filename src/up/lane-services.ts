import { BROWSER_DEBUG_SERVICE, BROWSER_STREAM_SERVICE } from '../browser/kinds.ts';
import { CLI } from '../name.ts';
import type { ProjectConfig, ProjectPlatform, ServiceConfig, SharedServiceConfig } from '../project/config.ts';
import { PROJECT_PLATFORMS } from '../project/schema.ts';
import { EMULATOR_SERVICE } from '../registry/config.ts';
import type { Registry } from '../registry/registry.ts';
import type { LaneInfo, LaneRef, ServiceProcess } from '../registry/types.ts';
import {
  describeListeners,
  describeStop,
  listenersAfterExit,
  listenersOn,
  runInForeground,
  ServiceFailed,
  startService,
  stillListening,
  stopService,
  waitForService,
} from '../services/services.ts';
import { laneDir, readUpRecord, serviceLog } from './lane-files.ts';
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

/**
 * Names what still listens on the ports of the services of a lane `up` ran in, once the lane's own processes are
 * stopped. A lane that was only claimed runs no start command, so a server on its ports is its owner's.
 */
export async function leftServers(deps: LaneServices['deps'], stateDir: string, lane: LaneInfo): Promise<string[]> {
  if (readUpRecord(laneDir(stateDir, lane.id)) === null) return [];
  const left: string[] = [];
  for (const { service, port } of lane.ports) {
    if (NOT_SERVICES.includes(service)) continue;
    const line = await stillListening(deps.system, service, port, deps.clock);
    if (line !== null) left.push(line);
  }
  return left;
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
    throw new ServiceFailed(
      service.name,
      `can't start: ${String(port)} is held by a process the toolkit did not start: ${describeListeners(foreign)}. Stop it, or run ${CLI} release and ${CLI} up for a fresh port. If an earlier start of ${service.name} left it there, ${runInForeground(service.name)}`,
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
    const left = await stillListening(deps.system, service.name, port, deps.clock);
    const cause = error instanceof Error ? error.message : String(error);
    if (outcome.kind === 'stopped' || outcome.kind === 'already-gone') {
      c.registry.forgetProcess(c.ref, service.name);
      if (left !== null) throw new ServiceFailed(service.name, `failed to start, and ${left}\n${cause}`, null);
      if (listened.length === 0) throw error;
      throw new ServiceFailed(
        service.name,
        `has a start command that exits and leaves its server in the background: ${describeListeners(listened)}, which is stopped now; ${runInForeground(service.name)}\n${cause}`,
        null,
      );
    }
    throw new ServiceFailed(
      service.name,
      `failed to start, and could not be stopped after, so the lane keeps its record of it: ${describeStop(proc, outcome)}${left === null ? '' : `; ${left}`}\n${cause}`,
      null,
    );
  }
}
