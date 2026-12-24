import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { BROWSER_DEBUG_SERVICE, BROWSER_STREAM_SERVICE } from '../browser/kinds.ts';
import { laneEnvironment } from '../hooks/env.ts';
import { CONFIG_FILE, TOOL } from '../name.ts';
import { upIt } from '../printed.ts';
import type { PlatformConfig, ProjectConfig, ResourceConfig, ServiceConfig, SharedServiceConfig } from '../project/config.ts';
import { loadProjectConfig, servicesFor, viewOrNull, withoutApp } from '../project/config.ts';
import { WEB_PLATFORM } from '../project/schema.ts';
import { EMULATOR_SERVICE } from '../registry/config.ts';
import { listed } from '../registry/format.ts';
import type { LanePark } from '../registry/parks.ts';
import { UsageError } from '../registry/refusal.ts';
import { readLane, type Registry } from '../registry/registry.ts';
import type { LaneScreen } from '../registry/screens.ts';
import type { LaneInfo, LaneRef, ServiceProcess } from '../registry/types.ts';
import {
  describeListeners,
  describeStop,
  freshPort,
  insteadOfLeaving,
  listenersAfterExit,
  listenersOn,
  runsInWorktree,
  PortTaken,
  ServiceFailed,
  startService,
  stillListening,
  stopService,
  waitForService,
  type Listener,
} from '../services/services.ts';
import {
  configsOf,
  laneDir,
  laneUpFor,
  readUpRecord,
  serviceLog,
  type LaneUp,
  type UpFor,
  type UpRecord,
  type UpStanding,
} from './lane-files.ts';
import { forNoOther } from './no-phone.ts';
import type { EnvDeps } from './deps.ts';

export interface LaneServices {
  deps: Pick<EnvDeps, 'system' | 'clock'>;
  registry: Registry;
  ref: LaneRef;
  lane: LaneInfo;
  dir: string;
  env: NodeJS.ProcessEnv;
}

/** What a lane has now. It is all of its needs that a phone or browser counts for whose `up` hasn't ended ready. */
export interface LaneHas {
  /** The services it runs. */
  running: readonly string[];
  /** The same with those it ran when it was parked. */
  services: readonly string[];
  shared: readonly string[];
  resources: readonly string[];
  /** The phone or browser an `up` or a `doctor` is for, which counts for all its needs, however its `up` went. */
  about?: string | undefined;
}

/** What the lane has now, given the shared services its record says it needs. */
export function laneHas(lane: LaneInfo, shared: readonly string[], park: LanePark | null, about?: string): LaneHas {
  const running = lane.processes.map(p => p.service);
  return {
    running,
    services: [...running, ...(park?.restarts.services ?? [])],
    shared: [...shared, ...(park?.restarts.shared ?? [])],
    resources: lane.resources.map(r => r.name),
    about,
  };
}

/** What a lane is up for, with how far its `up` got where that matters. */
type Counted = UpFor & { standing?: UpStanding };

/** What the lane's phones and browsers need of it, each by its own config. */
export interface LaneNeeds {
  services: ServiceConfig[];
  shared: SharedServiceConfig[];
  resources: ResourceConfig[];
}

/** Whether `up` goes by `config`, the one at hand: it was brought up with it, or with one that is gone since. */
function goesBy(config: ProjectConfig, up: UpFor): boolean {
  return up.config === undefined || up.config === config.file || !fs.existsSync(up.config);
}

/** The config `up` was brought up with, which can be `config`, the one at hand. Null when its own can't be read. */
function configFor(config: ProjectConfig, up: UpFor): ProjectConfig | null {
  if (up.config === undefined || goesBy(config, up)) return config;
  try {
    return loadProjectConfig(up.config);
  } catch {
    return null;
  }
}

/** The services an app needs, and in place of an app the config has no more, those that belong to no app and run on its platform. */
function servicesOf(config: ProjectConfig, up: UpFor): ServiceConfig[] {
  return viewOrNull(config, up)?.services ?? servicesFor(withoutApp(config), [up.platform]);
}

/** The services that phone apps of the config's `apps` load from. */
export function appBundlers({ apps }: ProjectConfig): string[] {
  return [...new Set(apps.flatMap(app => app.baseApp?.bundler ?? []))];
}

/**
 * What a lane up for `ups` runs and has: what each of them needs, by the config it was brought up with, and the resources
 * of `config`, the one at hand. Given what the lane `has`, one that isn't up counts only for what is there already, so a
 * phone whose `up` failed or still runs leaves the lane and the others as they are. One that was given back no longer
 * counts for the bundler of its app. A service that two configs name is one.
 */
export function laneNeeds(config: ProjectConfig, ups: readonly Counted[], has?: LaneHas): LaneNeeds {
  const configs = new Map([[config.file, config]]);
  const services = new Map<string, ServiceConfig>();
  const resources = new Map(config.resources.map(r => [r.name, r]));
  const shared = new Map<string, SharedServiceConfig>();
  const share = (from: ProjectConfig, users: readonly { needs: readonly string[] }[], there?: readonly string[]) => {
    for (const name of users.flatMap(user => user.needs)) {
      const spec = from.shared.find(s => s.name === name);
      if (spec && !shared.has(name) && (!there || there.includes(name))) shared.set(name, spec);
    }
  };
  share(config, config.resources);
  const own = ups.filter(up => goesBy(config, up));
  for (const up of [...own, ...ups.filter(other => !own.includes(other))]) {
    const from = own.includes(up) ? config : (configs.get(up.config ?? '') ?? configFor(config, up));
    if (!from) continue;
    configs.set(from.file, from);
    const whole = !has || up.name === has.about || (up.standing ?? 'ready') === 'ready';
    const left = up.standing === 'gone' ? appBundlers(from) : [];
    const all = servicesOf(from, up).filter(s => !left.includes(s.name));
    const there = up.standing === 'put away' ? has?.running : has?.services;
    const counted = whole ? all : all.filter(s => there?.includes(s.name));
    for (const service of counted) if (!services.has(service.name)) services.set(service.name, service);
    for (const resource of from.resources) {
      if (!resources.has(resource.name) && (whole || has.resources.includes(resource.name)))
        resources.set(resource.name, resource);
    }
    share(from, counted);
    share(from, [...from.resources, ...all], whole ? undefined : has.shared);
  }
  const read = [...configs.values()];
  return {
    services: read.flatMap(c => c.allServices).filter(s => services.get(s.name) === s),
    shared: read.flatMap(c => c.shared).filter(s => shared.get(s.name) === s),
    resources: [...resources.values()],
  };
}

export function laneServices(config: ProjectConfig, ups: readonly Counted[], has?: LaneHas): ServiceConfig[] {
  return laneNeeds(config, ups, has).services;
}

/**
 * What a lane needs, apart from what is `left` there by phones and browsers it gave back whose apps have a config of their
 * own: servers that no app the lane still has names, and that it goes on without when they don't start.
 */
export function neededAndLeft(
  config: ProjectConfig,
  ups: readonly LaneUp[],
  has: LaneHas,
): { needed: LaneNeeds; left: Pick<LaneNeeds, 'services' | 'shared'> } {
  const needed = laneNeeds(
    config,
    ups.filter(up => up.standing !== 'gone' || goesBy(config, up)),
    has,
  );
  const all = laneNeeds(config, ups, has);
  const isLeft = (some: readonly { name: string }[]) => (one: { name: string }) => !some.some(s => s.name === one.name);
  return {
    needed,
    left: { services: all.services.filter(isLeft(needed.services)), shared: all.shared.filter(isLeft(needed.shared)) },
  };
}

/**
 * What a lane with `ups` starts as it comes back, before its phones and browsers have: what it ran as it was parked, and the
 * shared services it needed then or its resources need now. What one phone alone needs that isn't there yet is left to the
 * `up` of that phone, which its server is told of.
 */
export function wholeLaneNeeds(
  config: ProjectConfig,
  { ups, screens, has }: { ups: readonly LaneUp[]; screens: readonly LaneScreen[]; has: LaneHas },
): Pick<LaneNeeds, 'services' | 'shared'> {
  const { services, shared, resources } = laneNeeds(config, ups);
  const isForOneToCome = (service: ServiceConfig) => {
    const users = ups.filter(up => {
      const from = up.standing === 'gone' ? null : configFor(config, up);
      return from !== null && servicesOf(from, up).some(s => isDeepStrictEqual(s, service));
    });
    const one = only(users);
    return one !== null && one.platform !== WEB_PLATFORM && !screens.find(s => s.name === one.name)?.row.device;
  };
  return {
    services: services.filter(service => has.services.includes(service.name) && !isForOneToCome(service)),
    shared: shared.filter(({ name }) => has.shared.includes(name) || resources.some(({ needs }) => needs.includes(name))),
  };
}

function only<T>(some: readonly T[]): T | null {
  return some.length === 1 ? (some[0] ?? null) : null;
}

/** The view of the config that up `one` was brought up with, for it; null for none, or when the config has no such app. */
function viewAt(config: ProjectConfig, one: UpFor | null): PlatformConfig | null {
  const from = one && configFor(config, one);
  return one && from ? viewOrNull(from, one) : null;
}

/**
 * The config as the lane's servers and data see it, which belong to all its phones and browsers: for the platform `up` ran
 * for last on the lane's own phone or browser, and with none of its own, with the only phone app and the only website it
 * is up for. With several, none of them says what all the others share, and one that goes by another config doesn't count.
 */
export function laneConfig(config: ProjectConfig, record: UpRecord | null): ProjectConfig {
  const known = laneUpFor(record);
  const ups = known.filter(up => goesBy(config, up));
  const platform = record?.platform ?? null;
  const last = known.find(up => up.name === platform) ?? (platform && { name: platform, platform, app: null });
  const own = last && goesBy(config, last) ? viewOrNull(config, last) : null;
  if (own) return own;
  const site = viewAt(config, only(ups.filter(up => up.platform === WEB_PLATFORM)));
  return {
    ...(viewAt(config, only(ups.filter(up => up.platform !== WEB_PLATFORM))) ?? withoutApp(config)),
    web: site?.web ?? null,
  };
}

/**
 * The lane and the config as one of its servers has them in its environment, or its data for a `service` of null. Of the
 * lane's phones it is told of the one that needs it, or of the lane's only one, and of none when several need it, since it
 * serves them all. A lane that has everything on its own row is as it is, and the config is `config`, the one at hand,
 * unless the server is of another's. It names none of `apps`, whichever of them the lane has now.
 */
export function forServer<L extends LaneInfo>(
  { lane, config, ups, screens }: { lane: L; config: ProjectConfig; ups: readonly LaneUp[]; screens: readonly LaneScreen[] },
  service: ServiceConfig | null,
): { lane: L; config: ProjectConfig } {
  const there = ups.filter(up => up.standing !== 'gone');
  const needs = (up: LaneUp) => {
    const from = configFor(config, up);
    return service === null
      ? from?.file === config.file
      : from !== null && servicesOf(from, up).some(s => isDeepStrictEqual(s, service));
  };
  if (screens.every(s => s.own)) {
    const known = service === null || config.allServices.some(s => isDeepStrictEqual(s, service));
    const goesBy = known ? config : (viewAt(config, ups.find(needs) ?? null) ?? config);
    return { lane, config: { ...goesBy, appName: null } };
  }
  const usual = (web: boolean) => {
    const some = there.filter(up => (up.platform === WEB_PLATFORM) === web);
    const using = some.filter(needs);
    return only(using.length > 0 ? using : some);
  };
  const phone = usual(false);
  const site = usual(true);
  const lead = site && needs(site) && !(phone && needs(phone)) ? site : (phone ?? site);
  const held = screens.find(s => s.name === phone?.name);
  const servers = lane.ports.filter(p => !NOT_SERVICES.includes(p.service));
  const seen = held?.own ? lane : { ...lane, device: held?.row.device ?? null, ports: [...servers, ...(held?.row.ports ?? [])] };
  return {
    lane: seen,
    config: { ...(viewAt(config, lead) ?? withoutApp(config)), appName: null, web: viewAt(config, site)?.web ?? null },
  };
}

/**
 * The environment of one of the lane's servers: `lane` and `config` as it has them, and never a phone that the caller named.
 * What would name a phone of the lane it isn't for, by the lane's `screens`, says that it is for none.
 */
export function serverEnvironment(
  base: NodeJS.ProcessEnv,
  { lane, config, screens }: { lane: LaneInfo; config: ProjectConfig; screens: readonly LaneScreen[] },
  dir: string,
): NodeJS.ProcessEnv {
  return laneEnvironment({ ...base, ANDROID_SERIAL: undefined }, lane, config, dir, forNoOther(screens, lane));
}

/** What an `up` finds in its lane as it asks whose services it would share. */
export interface FoundInLane {
  /** The name of the phone or browser it is for. */
  name: string;
  ups: readonly LaneUp[];
  /** The services the lane runs. */
  running: readonly string[];
}

/** A service of one config that the lane has by the same name from another, which starts it its own way. */
interface SameName {
  service: string;
  /** The other config, and the phone or browser that was brought up with it. */
  file: string;
  up: string;
}

/**
 * The services of `config`'s app that another config of the lane names too and starts another way: the lane runs one by each
 * name. The other counts with a phone or browser the lane has, and with one it gave back or that this `up` takes over as
 * long as its server still runs, or its own `up` is under way.
 */
function sameNames(config: PlatformConfig, { name, ups, running }: FoundInLane): SameName[] {
  return config.services.flatMap(mine => {
    const uses = (up: LaneUp) => configFor(config, up) === config && servicesOf(config, up).some(s => s.name === mine.name);
    const isLeft = running.includes(mine.name) && !ups.some(up => up.standing !== 'gone' && uses(up));
    for (const up of ups) {
      const counts = up.name === name ? up.standing === 'under way' : up.standing !== 'gone';
      const from = counts || isLeft ? configFor(config, up) : null;
      const theirs = from && from !== config ? servicesOf(from, up).find(s => s.name === mine.name) : undefined;
      if (!from || !theirs || (theirs.start === mine.start && theirs.cwd === mine.cwd)) continue;
      return [{ service: mine.name, file: from.file, up: up.name }];
    }
    return [];
  });
}

/** The service an app loads from: its bundler, or its website. */
function serverOf(config: PlatformConfig): string | null {
  return (config.platform === WEB_PLATFORM ? config.web?.service : config.app?.bundler) ?? null;
}

/**
 * Refuses to bring up `config`'s phone or browser in a lane that has a server by the name of the one its app loads from by
 * another config: it would open the other's app.
 */
export function refuseSameServer(config: PlatformConfig, found: FoundInLane): void {
  const same = sameNames(config, found).find(({ service }) => service === serverOf(config));
  if (!same) return;
  throw new UsageError(
    `${config.file} and ${same.file}, which the lane's ${same.up} was brought up with, each start a server of their own called ${same.service}, and a lane runs one by each name; nothing was changed`,
    `give one of the two services another name in its ${CONFIG_FILE}, or bring this app up in a worktree of its own`,
  );
}

/**
 * What an `up` says as its config joins the lane, of the other services it shares with another config by their name alone;
 * null with none, and once a phone or browser of that name goes by this config.
 */
export function sharedByName(config: PlatformConfig, found: FoundInLane): string | null {
  if (found.ups.some(up => up.name === found.name && up.standing !== 'gone' && up.config === config.file)) return null;
  const same = sameNames(config, found).filter(({ service }) => service !== serverOf(config));
  const [first] = same;
  if (!first) return null;
  const names = same.map(({ service }) => service);
  const files = [...new Set(same.map(({ file }) => file))];
  const several = names.length > 1;
  return `${listed([config.file, ...files])} each start ${several ? 'services' : 'a service'} called ${listed(names)} their own way, and a lane runs one by each name: the app here uses the ${several ? 'ones' : 'one'} that started first. Give ${several ? 'them other names' : 'it another name'} in one ${CONFIG_FILE} if each app needs its own`;
}

export function claimedPort(lane: LaneInfo, service: string): number | undefined {
  return lane.ports.find(p => p.service === service)?.port;
}

export function recordedProcess(lane: LaneInfo, service: string): ServiceProcess | null {
  return lane.processes.find(p => p.service === service) ?? null;
}

/** What a lane has a port for that is no service of its project: its browser and its emulator. */
export const NOT_SERVICES: readonly string[] = [BROWSER_DEBUG_SERVICE, BROWSER_STREAM_SERVICE, EMULATOR_SERVICE];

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
  const configured = configsOf(record).flatMap(file => {
    try {
      return loadProjectConfig(file).allServices.map(s => s.name);
    } catch {
      return [];
    }
  });
  return [...lane.processes.map(p => p.service), ...configured];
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
  c.registry.forgetProcess(c.ref, recorded);
  return stopped;
}

export async function startClaimedService(c: LaneServices, service: ServiceConfig, port: number): Promise<string> {
  const { deps } = c;
  const log = serviceLog(c.dir, service.name);
  const foreign = listenersOn(deps.system, port, null);
  if (foreign && foreign.length > 0) {
    const own = foreign.every(l => runsInWorktree(deps.system, l, c.lane.worktree));
    throw new PortTaken(
      service.name,
      `can't start: ${String(port)} is held by a process the toolkit did not start: ${describeListeners(foreign)}. ${own ? `Stop it, and run ${upIt()} again` : `If it may be stopped, stop it and run ${upIt()} again; ${freshPort()}`}. If an earlier start of ${service.name} left it there, ${insteadOfLeaving(service.name, foreign)}`,
    );
  }
  const proc = startService(deps.system, service, c.env, log);
  try {
    c.registry.recordProcess(c.ref, proc);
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
      c.registry.forgetProcess(c.ref, proc);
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
