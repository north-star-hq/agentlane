import fs from 'node:fs';
import { hookEnvironment, resourceVariables } from '../hooks/env.ts';
import { CLI, CONFIG_FILE, TOOL } from '../name.ts';
import { aimOn, commandWith, oneCall } from '../printed.ts';
import type { PlatformConfig, ProjectPlatform, ServiceConfig } from '../project/config.ts';
import { findProjectConfig, forPlatform, loadProjectConfig, withoutApp } from '../project/config.ts';
import { identityOf } from '../processes.ts';
import { WEB_PLATFORM } from '../project/schema.ts';
import { listed } from '../registry/format.ts';
import { describeOwner, resolveOwner } from '../registry/owner.ts';
import { stateDir } from '../registry/paths.ts';
import { NotClaimed, UsageError } from '../registry/refusal.ts';
import { Registry } from '../registry/registry.ts';
import { recordCall } from '../registry/touch.ts';
import type { ServiceProcess } from '../registry/types.ts';
import { resolveFolder } from '../registry-cli.ts';
import { ServiceFailed } from '../services/services.ts';
import {
  configPlatform,
  laneConfigFile,
  laneDir,
  laneUps,
  readUpRecord,
  unwrittenConfig,
  type LaneUp,
  type UpFor,
} from './lane-files.ts';
import type { LaneServices } from './lane-services.ts';
import {
  claimedPort,
  forServer,
  laneConfig,
  laneHas,
  laneNeeds,
  laneServices,
  recordedProcess,
  serverEnvironment,
  startClaimedService,
  stopClaimedService,
} from './lane-services.ts';
import type { EnvDeps } from './deps.ts';
import { checkVariables, insideBringUp } from './exec-up.ts';
import { withLostAndroid } from './no-phone.ts';
import { startSharedForLane } from './shared.ts';
import { startIn } from './aim.ts';
import { upForRow, upNamed } from './up-command.ts';
import { enterLane } from './wake.ts';
import { upWaker } from './waker.ts';

export interface RestartedService {
  service: string;
  port: number;
  stopped: string;
  started: string;
  ms: number;
}

export interface RestartResult {
  lane: string;
  services: RestartedService[];
}

interface Target {
  service: ServiceConfig;
  port: number;
  recorded: ServiceProcess;
}

/** What a lane `up` never ran for counts as up for: its device's platform, else the project's usual one. */
function unrecordedUp(located: PlatformConfig, platform: ProjectPlatform | null | undefined): UpFor[] {
  if (platform === null) return [];
  const { appName: app, platform: on } = platform === undefined ? located : forPlatform(located, platform);
  return [{ name: app ?? on, platform: on, app }];
}

export async function restart(deps: EnvDeps, names: readonly string[], worktree?: string): Promise<RestartResult> {
  if (names.length === 0) {
    throw new UsageError(
      'restart needs the name of a service',
      `${CLI} restart <service>, e.g. ${commandWith('KEY=value')} restart api`,
    );
  }
  const folder = resolveFolder(worktree ?? deps.cwd);
  const owner = resolveOwner(deps.env, deps.processes, deps.selfPid);
  const state = stateDir(deps.env);
  const registry = Registry.open({
    dir: state,
    processes: deps.processes,
    ports: deps.ports,
    devices: deps.devices,
    clock: deps.clock,
    ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
  });
  try {
    const found = registry.takeBack(owner, folder.worktree);
    if (!found) {
      throw new NotClaimed(
        `${describeOwner(owner)} holds no lane in ${folder.worktree}, so there is no service to restart`,
        `${CLI} up   (it claims a lane, starts every service and launches the app)`,
      );
    }
    const unwritten = unwrittenConfig(readUpRecord(laneDir(state, found.id)), deps.system);
    if (unwritten) throw new NotClaimed(`${unwritten.found}, and restart has no service to go by`, unwritten.fix);
    recordCall(state, { id: found.id, token: found.token }, deps.clock.now());
    const inside = insideBringUp(deps, { state, owner, worktree: folder.worktree });
    const lane = await enterLane(
      { stateDir: state, processes: deps.processes, clock: deps.clock, inside },
      found,
      registry.parkOf(found.id),
      upWaker(deps),
      line => {
        deps.log(`${TOOL} restart: ${line}`);
      },
    );
    const dir = laneDir(state, lane.id);
    const record = readUpRecord(dir);
    const screens = registry.screens(lane.id);
    const file = laneConfigFile(state, record, screens) ?? findProjectConfig(folder.worktree);
    if (!file || !fs.existsSync(file)) {
      throw new UsageError(
        `no ${CONFIG_FILE} in ${folder.worktree} or above it, so its services are unknown`,
        `write one at the project's root; '${CLI} schema' prints its JSON Schema`,
      );
    }
    const located = loadProjectConfig(file);
    const ups = laneUps(state, record, screens, deps.system);
    const upFor: UpFor[] = record ? ups : unrecordedUp(located, configPlatform(null, lane));
    const config = record
      ? laneConfig(located, record)
      : upFor[0]
        ? forPlatform(located, upFor[0].platform)
        : withoutApp(located);
    const platforms = [...new Set(upFor.map(up => up.platform))];
    if (upFor.length === 0) {
      throw new UsageError(
        `lane ${lane.id} has the project's data only, so it runs no service to restart`,
        `${CLI} up   (it brings the app and its services up in this lane, and keeps its resources)`,
      );
    }
    const own = laneServices(located, upFor);
    /** The `up` that starts the service: that of the phone or browser that needs it, a plain one where that does. */
    const upWith = ({ name }: ServiceConfig) => {
      const needs = (up: LaneUp) => laneServices(located, [up]).some(s => s.name === name);
      const user = screens.find(s => ups.some(up => up.name === s.name && needs(up)));
      if (user) return upForRow(state, user.row, user.platform === WEB_PLATFORM ? 'browser' : 'phone');
      const had = ups.find(up => up.config !== located.file && needs(up));
      return had ? upNamed(state, lane, had.name) : `${startIn(lane.worktree, located.file)} up`;
    };
    const restartOwn =
      own.length > 0
        ? `${CLI} restart ${own.map(s => s.name).join(' | ')}`
        : `nothing to restart: lane ${lane.id} runs no service`;

    const targets: Target[] = [...new Set(names)].map(name => {
      const service = own.find(s => s.name === name);
      if (!service) {
        const other = config.allServices.find(s => s.name === name);
        const users = config.apps.flatMap(app => (app.baseApp?.bundler === name ? [app.name] : []));
        const runsHere = other?.platforms?.some(p => platforms.includes(p)) ?? true;
        if (other && runsHere) {
          throw new UsageError(
            `'${name}' is the bundler of ${listed(users)}, and lane ${lane.id} has no phone up for ${users.length === 1 ? 'it' : 'them'}`,
            `${restartOwn}; or ${startIn(lane.worktree, located.file)} up --on ${users[0] ?? ''}   (opens ${users[0] ?? ''}, and starts ${name})`,
          );
        }
        throw new UsageError(
          other
            ? `'${name}' runs only for ${other.platforms?.join(', ') ?? ''}, and lane ${lane.id} was brought up for ${platforms.join(', ')}`
            : `'${name}' is not a service in ${config.file}`,
          restartOwn,
        );
      }
      const port = claimedPort(lane, name);
      if (port === undefined) {
        throw new UsageError(
          `lane ${lane.id} has no port for ${name}: ${config.file} named it after this lane was made`,
          `${upWith(service)}   (it claims a port for ${name}, starts it, and keeps the lane's data)`,
        );
      }
      const recorded = recordedProcess(lane, name);
      if (!recorded) {
        throw new ServiceFailed(
          name,
          `is not running under lane ${lane.id}: up never started it, or its start failed\nto fix: ${upWith(service)}   (it starts ${name} on ${String(port)} and keeps the healthy services, the device and the app)`,
          null,
        );
      }
      return { service, port, recorded };
    });

    const ref = { id: lane.id, token: lane.token };
    const { shared: needed, resources } = laneNeeds(located, upFor, laneHas(lane, registry.needsOf(lane.id), null));
    if (needed.length > 0) registry.touch(ref, 'restart: shared');
    registry.followResourceNeeds(ref, resources);
    await startSharedForLane(
      {
        env: hookEnvironment(deps.env, {}, resourceVariables(config)),
        clock: deps.clock,
        log: line => {
          deps.log(`${TOOL} restart: shared: ${line}`);
        },
        readyEnv: checkVariables({ state, owner, worktree: folder.worktree }, identityOf(deps.processes, process.pid)),
      },
      registry,
      ref,
      needed,
    );
    const done: RestartedService[] = [];
    for (const { service, port, recorded } of targets) {
      const started = deps.clock.now();
      registry.touch(ref, `restart: ${service.name}`);
      const seen = forServer({ lane, config, ups, screens }, service);
      const env = serverEnvironment(deps.env, { ...seen, screens: withLostAndroid(state, lane, screens) }, dir);
      const services: LaneServices = { deps, registry, ref, lane, dir, env };
      const stopped = await stopClaimedService(services, recorded);
      try {
        const detail = await oneCall(() => {
          aimOn(null, () => upWith(service));
          return startClaimedService(services, service, port);
        });
        done.push({ service: service.name, port, stopped, started: detail, ms: deps.clock.now() - started });
      } catch (error) {
        deps.log(
          `${TOOL} restart: ${service.name} is not running under lane ${lane.id}, which keeps port ${String(port)}, the device, the app and every other service. Fix the cause above, then run ${CLI} restart ${service.name} again (or ${upWith(service)})`,
        );
        throw error;
      }
    }
    return { lane: lane.id, services: done };
  } finally {
    registry.close();
  }
}
