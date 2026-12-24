import path from 'node:path';
import { messageOf } from '../driver/errors.ts';
import { loadProjectConfig, type ProjectConfig } from '../project/config.ts';
import { identityOf, type ProcessTable } from '../processes.ts';
import { listed } from '../registry/format.ts';
import type { Registry } from '../registry/registry.ts';
import type { Lane, LaneRef } from '../registry/types.ts';
import { goneFrom } from './aim.ts';
import type { EnvDeps } from './deps.ts';
import { configsOf, laneDir, laneUps, readUpRecord, type LaneUp } from './lane-files.ts';
import { appBundlers, laneServices, stopClaimedService } from './lane-services.ts';
import type { Teardown } from './release.ts';
import { inTurn } from './turns.ts';

function configAt(file: string): ProjectConfig[] {
  try {
    return [loadProjectConfig(file)];
  } catch {
    return [];
  }
}

/**
 * The bundlers of `apps` that the lane runs and none of its phones loads from any more, each with the apps that would. None
 * while an app of the lane has left its config, since nothing says which bundler that one loads from.
 */
function idleBundlers(files: readonly string[], ups: readonly LaneUp[], running: readonly string[]): Map<string, string[]> {
  const idle = new Map<string, string[]>();
  const held = ups.filter(up => up.standing !== 'gone');
  for (const config of files.flatMap(configAt)) {
    if (config.apps.length === 0) continue;
    if (held.some(up => up.config === config.file && goneFrom(config, up) !== null)) return new Map();
    const needed = laneServices(config, held).map(s => s.name);
    for (const name of appBundlers(config)) {
      const users = config.apps.filter(app => (app.baseApp?.bundler ?? app.web?.service) === name).map(app => app.name);
      if (running.includes(name) && !needed.includes(name)) idle.set(name, users);
    }
  }
  return idle;
}

type Deps = Pick<EnvDeps, 'system' | 'clock'>;

/** Stops the bundlers that only apps the lane has no more loaded from, and says which. Runs in the turn for the lane's servers. */
export async function stopIdleBundlers(deps: Deps, registry: Registry, ref: LaneRef): Promise<Teardown> {
  const said: Teardown = { lane: ref.id, notes: [], problems: [] };
  const dir = laneDir(registry.dir, ref.id);
  const lane = registry.rowOf(ref);
  const record = readUpRecord(dir);
  if (!lane || !record || lane.processes.length === 0) return said;
  const ups = laneUps(registry.dir, record, registry.screens(ref.id), deps.system);
  const idle = idleBundlers(
    configsOf(record),
    ups,
    lane.processes.map(p => p.service),
  );
  for (const recorded of lane.processes) {
    const users = idle.get(recorded.service);
    if (!users) continue;
    try {
      const stopped = await stopClaimedService({ deps, registry, ref, lane, dir, env: {} }, recorded);
      said.notes.push(`${stopped}, which only ${listed(users)} ${users.length === 1 ? 'loads' : 'load'} from`);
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

/**
 * The same after a phone was given back. While an `up` of the lane works on its servers this leaves them alone, and that
 * `up` does it.
 */
export async function stopLeftBundlers(
  deps: Deps & { processes: ProcessTable },
  registry: Registry,
  { id, token }: Pick<Lane, 'id' | 'token'>,
): Promise<Teardown> {
  const busy = new Error('an up works on the servers');
  const turn = { ...deps, me: identityOf(deps.processes, process.pid) };
  const giveUp = () => {
    throw busy;
  };
  try {
    return await inTurn(turn, serversTurnFile(registry.dir, id), () => stopIdleBundlers(deps, registry, { id, token }), giveUp);
  } catch (error) {
    return { lane: id, notes: [], problems: error === busy ? [] : [messageOf(error)] };
  }
}
