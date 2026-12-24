import { adbTools } from '../devices/adb.ts';
import { CLI, TOOL } from '../name.ts';
import { NoSuchApp, type ProjectPlatform } from '../project/config.ts';
import { identityOf } from '../processes.ts';
import { WEB_PLATFORM } from '../project/schema.ts';
import { listed } from '../registry/format.ts';
import type { LanePark } from '../registry/parks.ts';
import { stateDir } from '../registry/paths.ts';
import { Refusal, UsageError } from '../registry/refusal.ts';
import { describeWait, readTie, Registry } from '../registry/registry.ts';
import type { LaneScreen } from '../registry/screens.ts';
import type { Lane } from '../registry/types.ts';
import { namedOption } from './aim.ts';
import { hasCompany } from './apart.ts';
import { goneFix } from './checked.ts';
import type { EnvDeps } from './deps.ts';
import { changeUpRecord, laneDir, ownPlatforms, readUpRecord, wakeFolder, withoutPhone, type AppStamp } from './lane-files.ts';
import { slimEmulator } from './emulator.ts';
import { firstLine } from './exec-devices.ts';
import { deadHolder } from './park.ts';
import { slimDevice } from './simulator.ts';
import { sideBySide } from './turns.ts';
import { up, UP_WAIT_MS, type UpOptions, type UpResult } from './up.ts';
import { settleWake, takeLane, type LaneEntry, type LaneWaker } from './wake.ts';

type Say = (line: string) => void;

function openRegistry(deps: EnvDeps): Registry {
  return Registry.open({
    dir: stateDir(deps.env),
    processes: deps.processes,
    ports: deps.ports,
    devices: deps.devices,
    clock: deps.clock,
    ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
    onWait: wait => {
      deps.log(`${TOOL}: ${describeWait(wait)}`);
    },
  });
}

/**
 * Gives a waking lane the device it had when it parked, booted if it was. In a lane that has another phone of the platform
 * it says so when what was on it is gone.
 */
async function claimDevice(deps: EnvDeps, lane: Lane, device: LanePark['restarts']['device'], say: Say): Promise<void> {
  if (!device) return;
  const registry = openRegistry(deps);
  try {
    const { platform } = device;
    const company = hasCompany(readUpRecord(laneDir(registry.dir, lane.id)), registry.screens(lane.id), platform, platform);
    const kept = registry.dataOn(lane.id, device.id).of !== "another's";
    const { lane: back, notes } = await registry.claim({
      owner: lane.owner,
      worktree: lane.worktree,
      projectRoot: lane.projectRoot,
      services: [],
      device: {
        platform: device.platform,
        deviceType: device.deviceType,
        runtime: device.runtime,
        prefer: device.name,
        strict: company,
        ...(device.platform === 'ios' && deps.sim ? slimDevice(deps.sim, { state: registry.dir, boots: device.booted }) : {}),
        ...(device.platform === 'android'
          ? slimEmulator(deps.devices.android, serial => adbTools(deps, serial), { state: registry.dir })
          : {}),
      },
      waitMs: UP_WAIT_MS,
      boot: device.booted,
      action: 'wake',
    });
    for (const note of notes) deps.log(`${TOOL}: ${note}`);
    if (company && !(kept && back.device?.id === device.id))
      say(
        `${platform} came back without what was on it, any sign-in included, since another lane has used its device or it got another one; install its app again and sign in there`,
      );
  } finally {
    registry.close();
  }
}

/**
 * The own platforms a parked lane comes back with. agentlane 0.8.0 and earlier gave a parked iPhone lane that was asked
 * for Android an emulator in the simulator's place, kept both in its record, and could wake it no more: such a lane comes
 * back with the phone it parked with, and what it lost is said and noted as given back.
 */
async function ownToBringBack(deps: EnvDeps, lane: Lane, { restarts }: LanePark, say: Say): Promise<ProjectPlatform[]> {
  const dir = laneDir(stateDir(deps.env), lane.id);
  const record = readUpRecord(dir);
  const own = ownPlatforms(record);
  const phones = own.filter(p => p !== WEB_PLATFORM);
  const parkedWith = restarts.device?.platform ?? lane.device?.platform;
  const kept = phones.find(p => p === parkedWith) ?? phones.at(-1);
  if (record && kept !== undefined && phones.length > 1) {
    const lost = phones.filter(p => p !== kept);
    changeUpRecord(dir, now => {
      const known = withoutPhone(now ?? record);
      return { ...known, released: [...new Set([...(known.released ?? []), ...lost])], updatedAt: deps.clock.now() };
    });
    say(
      `lane ${lane.id} came back with ${kept} and without ${listed(lost)}, since an older agentlane gave the lane's ${listed(lost)} phone back when it was brought up for ${kept}\nto fix: ${CLI} up --platform ${lost[0] ?? ''}   (adds ${lost[0] ?? ''} beside ${kept}, on the same servers and data)`,
    );
  }
  const held = lane.device;
  if (held && kept !== undefined && held.platform !== kept) {
    const registry = openRegistry(deps);
    try {
      const screen = registry.screens(lane.id).find(s => s.own && s.platform === held.platform);
      const wakesIt = identityOf(deps.processes, process.pid) ?? null;
      if (screen) {
        const giveBack = () => Promise.resolve(registry.releaseScreen(lane, screen, lane.owner, wakesIt));
        await registry.inTurn(lane.id, screen.name, giveBack);
      }
    } finally {
      registry.close();
    }
  }
  return own.filter(p => p === WEB_PLATFORM || p === kept);
}

const ofWake = (folder: string) =>
  ({ setup: false, cacheMode: 'use', waitMs: UP_WAIT_MS, worktree: folder, waking: true }) satisfies UpOptions;

/**
 * Brings back what a parked lane's own row had: its phone and browser with their apps, its services and shared services,
 * through the steps `up` takes minus setup and resource creation. A lane with the project's data only gets the shared
 * services its resources need, and a phone `up` never ran for comes back as it was, booted if it was. A platform the
 * config has no app for any more is left out, and said to be: its device and services come back without an app. `placed`
 * is called once it has its phone or browser.
 */
export async function bringBackOwn(
  deps: EnvDeps,
  lane: Lane,
  park: LanePark,
  say: Say,
  placed: () => void = () => undefined,
): Promise<void> {
  const state = stateDir(deps.env);
  const dir = laneDir(state, lane.id);
  const { device } = park.restarts;
  if (!readUpRecord(dir)) {
    await claimDevice(deps, lane, device, say);
    return;
  }
  const folder = wakeFolder(state, lane);
  const platforms = await ownToBringBack(deps, lane, park, say);
  const gone = new Map<ProjectPlatform, NoSuchApp>();
  let stampOfWake: AppStamp | undefined;
  for (const platform of platforms) {
    try {
      tellSignedOut(await up({ ...deps, cwd: folder }, { ...ofWake(folder), on: platform, stampOfWake, placed }), say);
    } catch (error) {
      if (!(error instanceof NoSuchApp)) throw error;
      gone.set(platform, error);
      continue;
    }
    stampOfWake = readUpRecord(dir)?.appStamp;
  }
  if (gone.size > 0 || platforms.length === 0) {
    await up({ ...deps, cwd: folder }, { ...ofWake(folder), app: false, stampOfWake });
  }
  if (device && (gone.has(device.platform) || !platforms.includes(device.platform))) await claimDevice(deps, lane, device, say);
  for (const [platform, error] of gone) say(withoutApp(lane, platform, error));
}

/**
 * After an `up` for one of the two on a parked lane's own row, its phone and its browser, brings back the other too. When
 * that can't come back, the caller hears why and what to run, and keeps what its `up` brought up.
 */
export async function bringBackRest(deps: EnvDeps, lane: Lane, park: LanePark, say: Say, done: ProjectPlatform): Promise<void> {
  const state = stateDir(deps.env);
  const folder = wakeFolder(state, lane);
  const stampOfWake = readUpRecord(laneDir(state, lane.id))?.appStamp;
  for (const platform of await ownToBringBack(deps, lane, park, say)) {
    if (platform === done) continue;
    try {
      tellSignedOut(await up({ ...deps, cwd: folder }, { ...ofWake(folder), on: platform, stampOfWake }), say);
    } catch (error) {
      if (error instanceof NoSuchApp) say(withoutApp(lane, platform, error));
      else say(leftOwn(lane, platform, error));
    }
  }
}

/** What a call hears of the lane's own phone or browser that didn't come back, which leaves the rest of the lane up. */
export function leftOwn(lane: Lane, platform: ProjectPlatform, error: unknown): string {
  return `lane ${lane.id} came back without ${platform}: ${whyNot(error)}\nto fix: ${CLI} up --platform ${platform}   (tries again; the rest of the lane is up)`;
}

/** Tells the caller of a phone that came back without the sign-in it had. */
function tellSignedOut({ signedOut }: UpResult, say: Say): void {
  if (signedOut !== undefined) say(signedOut);
}

function withoutApp(lane: Lane, platform: ProjectPlatform, { problem, fix }: NoSuchApp): string {
  const without = platform === WEB_PLATFORM ? 'its browser' : `its app on ${platform}`;
  return `lane ${lane.id} came back without ${without}: ${problem}\nto fix: ${fix}`;
}

/** Brings back one phone or browser beside a lane's own, on the lane's servers, which run already. */
async function bringBackNamed(
  deps: EnvDeps,
  lane: Pick<Lane, 'id' | 'worktree'>,
  name: string,
  say: Say,
  placed?: () => void,
): Promise<void> {
  const folder = wakeFolder(stateDir(deps.env), lane);
  tellSignedOut(await up({ ...deps, cwd: folder }, { ...ofWake(folder), on: name, placed }), say);
}

function whyNot(error: unknown): string {
  return error instanceof Refusal ? error.summary : firstLine(error);
}

/** What a call hears of a phone or browser of its lane that didn't come back, which leaves the rest of the lane up. */
function leftAway(lane: Lane, screen: LaneScreen, error: unknown): string {
  const { name } = screen;
  if (error instanceof NoSuchApp) {
    return `lane ${lane.id} came back without ${name}: ${error.problem}\nto fix: ${goneFix(error, screen)}`;
  }
  const fix = error instanceof UsageError ? `${error.fix}; then ` : '';
  return `lane ${lane.id} came back without ${name}, which stays put away: ${whyNot(error)}\nto fix: ${fix}${CLI} up${namedOption(screen)}   (tries again; the rest of the lane is up)`;
}

/** The lane's first phone and first browser, the ones a call goes to that names none: its own, or without one the oldest beside. */
function firstOfEach(screens: readonly LaneScreen[]): LaneScreen[] {
  const first = (web: boolean) => screens.find(s => (s.platform === WEB_PLATFORM) === web);
  return [first(false), first(true)].filter(s => s !== undefined);
}

/**
 * Brings back the phones and browsers beside the lane's own that were put away, all but `except`, side by side: each gets
 * its place in the order the lane lists them. One that can't come back stays put away and is said to: the lane goes on
 * without it. With `whole`, for a wake of the lane, its first phone and its first browser come back or the wake fails, as
 * those on its own row do, unless the config has no app for them.
 */
export async function bringBackBeside(
  deps: EnvDeps,
  lane: Lane,
  say: Say,
  { except, whole = false }: { except?: string; whole?: boolean } = {},
): Promise<void> {
  const state = stateDir(deps.env);
  const entry: LaneEntry = { stateDir: state, processes: deps.processes, clock: deps.clock };
  const registry = openRegistry(deps);
  let screens: LaneScreen[];
  try {
    screens = registry.screens(lane.id);
  } finally {
    registry.close();
  }
  const needed = whole ? firstOfEach(screens) : [];
  const away = screens.filter(({ own, name, park }) => {
    if (own || name === except || park === null) return false;
    return park.state === 'parked' || deadHolder(park, deps.processes) !== null;
  });
  const ends = await sideBySide(
    away.map(screen => async placed => {
      const handle = await takeLane(entry, screen.row);
      if (!handle) return;
      try {
        await bringBackNamed(deps, lane, screen.name, say, placed);
      } catch (error) {
        settleWake(entry, handle, error);
        if (needed.includes(screen) && !(error instanceof NoSuchApp)) throw error;
        say(leftAway(lane, screen, error));
        return;
      }
      settleWake(entry, handle, null);
    }),
  );
  failWith(ends);
}

/** Throws what the first of `ends` that failed threw, once all have ended. */
export function failWith(ends: readonly PromiseSettledResult<unknown>[]): void {
  const failed = ends.find(end => end.status === 'rejected');
  if (failed) throw failed.reason;
}

/**
 * Wakes a lane with everything it had, or, given the row of a phone or browser beside its own, that one alone. What stands
 * beside its own comes back alongside, once its own phone has its place: with room for one phone, the lane's own gets it.
 */
export function upWaker(deps: EnvDeps): LaneWaker {
  return async (lane, park, say) => {
    const beside = readTie(stateDir(deps.env), lane.id);
    if (beside) {
      await bringBackNamed(deps, { id: beside.lane, worktree: lane.worktree }, beside.name, say);
      return;
    }
    let failed = false;
    const own = async (placed: () => void) => {
      try {
        await bringBackOwn(deps, lane, park, say, placed);
      } catch (error) {
        failed = true;
        throw error;
      }
    };
    const rest = () => (failed ? Promise.resolve() : bringBackBeside(deps, lane, say, { whole: true }));
    failWith(await sideBySide([own, rest]));
  };
}
