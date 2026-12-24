import { adbTools, markIn, type AdbTools } from '../devices/adb.ts';
import { CLI, TOOL } from '../name.ts';
import { NoSuchApp, type ProjectPlatform } from '../project/config.ts';
import { identityOf } from '../processes.ts';
import { PROJECT_PLATFORMS, WEB_PLATFORM } from '../project/schema.ts';
import { listed } from '../registry/format.ts';
import type { LanePark } from '../registry/parks.ts';
import { stateDir } from '../registry/paths.ts';
import { Refusal, UsageError } from '../registry/refusal.ts';
import { describeWait, readBeside, readLane, readScreens, readTie, Registry } from '../registry/registry.ts';
import type { LaneScreen } from '../registry/screens.ts';
import type { ClaimedDevice, Lane } from '../registry/types.ts';
import { GoneApp, goneFix, namedOption } from './aim.ts';
import { changeDataNote } from './app-data.ts';
import { hasCompany } from './apart.ts';
import type { EnvDeps } from './deps.ts';
import { returningEmulator, slimEmulator } from './emulator.ts';
import {
  changeUpRecord,
  configOf,
  laneDir,
  ownPlatforms,
  readOnRecord,
  readRowRecord,
  readUpRecord,
  wakeFolder,
  withoutPhone,
  type AppStamp,
  type OnRecord,
  type UpRecord,
} from './lane-files.ts';
import { firstLine } from './exec-devices.ts';
import { bootedNow, deadHolder } from './park.ts';
import { slimDevice } from './simulator.ts';
import { sideBySide } from './turns.ts';
import { configOfPhone, reconnectPhone, up, UP_WAIT_MS, type UpOptions, type UpResult } from './up.ts';
import { markOn, untilStarted, watchReturned } from './returned.ts';
import { upForRow, upNamed } from './up-command.ts';
import { laneOf, phoneCalled, settleWake, takeLane, type LaneEntry, type LaneWaker } from './wake.ts';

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
 * Gives a waking lane the device it had when it parked, booted if it was: it `waits` for one in the queue, or is refused at
 * once. In a lane that has another phone of the platform it says so when what was on it is gone, and what is there instead
 * stays another's until an `up` clears it; `app` says whether the config has one that `up` can bring up there.
 */
async function claimDevice(
  deps: EnvDeps,
  lane: Lane,
  device: LanePark['restarts']['device'],
  say: Say,
  { app = true, waits }: { app?: boolean; waits: boolean },
): Promise<void> {
  if (!device) return;
  const registry = openRegistry(deps);
  try {
    const { platform } = device;
    const dir = laneDir(registry.dir, lane.id);
    const company = hasCompany(readUpRecord(dir), registry.screens(lane.id), platform, platform);
    const kept = registry.hadLast(lane.id, device.id);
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
        company,
        ...(device.platform === 'ios' && deps.sim ? slimDevice(deps.sim, { state: registry.dir, boots: device.booted }) : {}),
        ...(device.platform === 'android'
          ? slimEmulator(deps.devices.android, serial => adbTools(deps, serial), { state: registry.dir })
          : {}),
      },
      waitMs: waits ? UP_WAIT_MS : 0,
      boot: device.booted,
      action: 'wake',
    });
    for (const note of notes) deps.log(`${TOOL}: ${note}`);
    if (!company) return;
    if (!(kept && back.device?.id === device.id)) {
      const lost = `${platform} came back without what was on it, any sign-in included, since another lane has used its device or it got another one`;
      const next =
        registry.dataOn(lane.id).of !== "another's"
          ? '; install its app again and sign in there'
          : `. Somebody else may be signed in on the one it has now: ${app ? `${upForRow(registry.dir, back, 'phone')} starts its app with no data, and then sign in there` : 'look at who that is before you go on'}`;
      changeDataNote(dir, () => ({ say: lost + next, ...(back.device ? { told: back.device.id } : {}) }));
    }
    const untold = readUpRecord(dir)?.appData?.say;
    if (untold !== undefined) say(untold);
  } finally {
    registry.close();
  }
}

/**
 * The own platforms a parked lane comes back with, without a phone that was put away by itself, which stays so. agentlane
 * 0.8.0 and earlier gave a parked iPhone lane that was asked for Android an emulator in the simulator's place, kept both in
 * its record, and could wake it no more: such a lane comes back with the phone it parked with, and what it lost is said and
 * noted as given back.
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
  const away = readScreens(stateDir(deps.env), lane.id).find(s => s.own && s.park?.phone);
  return own.filter(p => p !== away?.platform && (p === WEB_PLATFORM || p === kept));
}

/** An `up` that a wake runs: `waits` for room that others have, or is refused at once. */
const ofWake = (folder: string, waits: boolean) =>
  ({ setup: false, cacheMode: 'use', waitMs: waits ? UP_WAIT_MS : 0, worktree: folder, waking: true }) satisfies UpOptions;

/** What a wake is for, as `LaneWaker` has it. */
export interface WakeFor {
  /** The names of the phones and browsers the call is for; absent when it names none. */
  asked?: readonly string[] | undefined;
}

/** Which of a lane's phones and browsers came back, and why each other didn't. */
export interface Back {
  came: string[];
  failed: Map<string, unknown>;
}

/**
 * Brings back what a parked lane's own row had: its phone and browser with their apps, its services and shared services,
 * through the steps `up` takes minus setup and resource creation. A lane with the project's data only gets the shared
 * services its resources need, and a phone `up` never ran for comes back as it was, booted if it was. A platform the
 * config has no app for any more is left out, and said to be: its device and services come back without an app.
 *
 * One of the two that can't come back fails the wake when the call is for it alone, or for none in particular. Otherwise it
 * is left out and said to be, and only waited for when the call is for it among others. It is also left out, once it has
 * its place, by a call for none in a lane that has others beside its own. The caller says so of one it asked for. A phone
 * the call is for that can't be had at all fails the wake in any case, since the lane would lose that phone awake. All of
 * this holds for a phone that was only claimed too. `placed` is called once the lane has its phone again, or its browser
 * where it had no phone.
 */
export async function bringBackOwn(
  deps: EnvDeps,
  lane: Lane,
  park: LanePark,
  say: Say,
  { asked, others = false, placed }: WakeFor & { others?: boolean; placed?: () => void } = {},
): Promise<Back> {
  const state = stateDir(deps.env);
  const dir = laneDir(state, lane.id);
  const { device } = park.restarts;
  if (!readUpRecord(dir)) {
    await claimDevice(deps, lane, device, say, { waits: true });
    return { came: device ? [device.platform] : [], failed: new Map() };
  }
  const platforms = await ownToBringBack(deps, lane, park, say);
  const gone = new Map<ProjectPlatform, NoSuchApp>();
  const back: Back = { came: [], failed: new Map() };
  const hadPhone = device !== null || platforms.some(p => p !== WEB_PLATFORM);
  const lacksPhone = () => hadPhone && !readLane(state, lane)?.device;
  const isAsked = (platform: ProjectPlatform) => asked === undefined || asked.includes(platform);
  let stampOfWake: AppStamp | undefined;
  for (const platform of platforms) {
    const folder = wakeFolder(state, lane, platform);
    try {
      const options = {
        ...ofWake(folder, isAsked(platform)),
        on: platform,
        stampOfWake,
        placed: () => {
          if (!lacksPhone()) placed?.();
        },
      };
      tellSignedOut(await up({ ...deps, cwd: folder }, options), say);
      back.came.push(platform);
    } catch (error) {
      if (error instanceof NoSuchApp) {
        gone.set(platform, error);
        continue;
      }
      const isLost = error instanceof Refusal || (platform !== WEB_PLATFORM && lacksPhone());
      const fails = asked === undefined ? !others || isLost : asked.includes(platform) && (asked.length === 1 || isLost);
      if (fails) throw error;
      back.failed.set(platform, error);
      if (asked?.includes(platform) !== true) say(leftOwn(lane, platform, error));
    }
    stampOfWake = readUpRecord(dir)?.appStamp;
  }
  if (gone.size > 0 || platforms.length === 0) {
    const folder = wakeFolder(state, lane);
    await up({ ...deps, cwd: folder }, { ...ofWake(folder, true), app: false, stampOfWake });
  }
  if (device && (gone.has(device.platform) || !platforms.includes(device.platform))) {
    try {
      await claimDevice(deps, lane, device, say, { app: !gone.has(device.platform), waits: isAsked(device.platform) });
      back.came.push(device.platform);
    } catch (error) {
      if (!(error instanceof Refusal) || isAsked(device.platform)) throw error;
      back.failed.set(device.platform, error);
      say(leftClaimed(lane, device, error));
    }
  }
  for (const [platform, error] of gone) say(withoutApp(lane, platform, error));
  noteLostClaim(deps, lane, park);
  return back;
}

/** Notes a phone that only a claim gave the lane and that it came back without, in a lane that has another phone. */
function noteLostClaim(deps: EnvDeps, lane: Lane, { restarts: { device } }: LanePark): void {
  const state = stateDir(deps.env);
  const dir = laneDir(state, lane.id);
  const record = readUpRecord(dir);
  if (!device || !record || ownPlatforms(record).includes(device.platform) || readLane(state, lane)?.device) return;
  if (!readBeside(state, lane.id).some(s => s.platform !== WEB_PLATFORM)) return;
  changeUpRecord(dir, now => ({ ...(now ?? record), lostClaim: device.platform, updatedAt: deps.clock.now() }));
}

/**
 * With an `up` for one of the two on a parked lane's own row, its phone and its browser, brings back the other too, if
 * there is room for it now. When that can't come back, the caller hears why and what to run, and keeps what its `up`
 * brought up. `placed` is called once it has its place, or can't have one.
 */
export async function bringBackRest(
  deps: EnvDeps,
  lane: Lane,
  park: LanePark,
  say: Say,
  done: ProjectPlatform,
  placed?: () => void,
): Promise<void> {
  const state = stateDir(deps.env);
  const stampOfWake = readUpRecord(laneDir(state, lane.id))?.appStamp;
  for (const platform of await ownToBringBack(deps, lane, park, say)) {
    if (platform === done) continue;
    const folder = wakeFolder(state, lane, platform);
    try {
      tellSignedOut(await up({ ...deps, cwd: folder }, { ...ofWake(folder, false), on: platform, stampOfWake, placed }), say);
    } catch (error) {
      say(error instanceof NoSuchApp ? withoutApp(lane, platform, error) : leftOwn(lane, platform, error));
    }
  }
  noteLostClaim(deps, lane, park);
}

/** What a call hears of the lane's own phone or browser that didn't come back, which leaves the rest of the lane up. */
export function leftOwn(lane: Lane, platform: ProjectPlatform, error: unknown): string {
  return `lane ${lane.id} came back without ${platform}: ${whyNot(error)}\nto fix: ${CLI} up --platform ${platform}   (tries again; the rest of the lane is up)`;
}

/** The same of a phone that no `up` ran for, which a claim gives back. */
function leftClaimed(lane: Lane, { platform, booted }: NonNullable<LanePark['restarts']['device']>, error: unknown): string {
  return `lane ${lane.id} came back without ${platform}: ${whyNot(error)}\nto fix: ${CLI} claim --platform ${platform}${booted ? ' --boot' : ''}   (tries again; the rest of the lane is up)`;
}

/** Tells the caller of a phone that came back without the sign-in it had. */
function tellSignedOut({ signedOut }: UpResult, say: Say): void {
  if (signedOut !== undefined) say(signedOut);
}

function withoutApp(lane: Lane, platform: ProjectPlatform, { problem, fix }: NoSuchApp): string {
  const without = platform === WEB_PLATFORM ? 'its browser' : `its app on ${platform}`;
  return `lane ${lane.id} came back without ${without}: ${problem}\nto fix: ${fix}`;
}

const SCREEN_WAIT_MS = 5000;
const SCREEN_POLL_MS = 250;

/** Whether the emulator shows what it showed as it was put away: the app may have ended since, or another be in front. */
async function showsAgain({ clock }: EnvDeps, adb: AdbTools, { app, screen }: LanePark['restarts']): Promise<boolean> {
  const until = clock.now() + SCREEN_WAIT_MS;
  for (;;) {
    if ((await adb.screen(app).catch(() => null)) === screen) return true;
    if (clock.now() >= until) return false;
    await clock.sleep(SCREEN_POLL_MS);
  }
}

/**
 * Whether the phone of `row` has run all along, since the call that put it away ended before it had saved it. Nobody can say
 * once a call has tried to bring it back, which starts an emulator that didn't run.
 */
export function stillRan({ devices }: EnvDeps, row: Lane | null, { restarts, state }: LanePark): boolean {
  return (
    state === 'parking' &&
    restarts.device === null &&
    row?.device != null &&
    bootedNow(devices[row.device.platform], row.device.id) === true
  );
}

/** The mark a phone got as it was put away; null when nobody can say. */
function markOf({ restarts, attempt }: LanePark): string | null {
  if (restarts.device === null) return attempt;
  return restarts.screen === undefined ? null : markIn(restarts.screen);
}

/**
 * Why the emulator `row` has back did not start from what it saved as it was put away, by the mark in its memory; null when
 * it did, or `ran` all along. Android has started by then.
 */
export async function startedAnew(deps: EnvDeps, row: Lane, park: LanePark, ran: boolean): Promise<string | null> {
  const { device } = row;
  if (ran || !device) return null;
  const adb = adbTools(deps, device.serial ?? '');
  const mark = markOf(park);
  if (mark !== null && (await markOn(adb, deps.clock)) === mark) return null;
  await untilStarted(adb, deps.clock);
  if (park.restarts.device === null) return `putting it away was cut short before ${device.name} had saved it`;
  return mark === null
    ? 'what was on it could not be read as it was put away'
    : `${device.name} did not start from what it had saved, or Android restarted right after`;
}

/**
 * Why a phone that was put away by itself is not as it was left, now that the lane has the phone `now`; null when nobody
 * else was given it since.
 */
export function changedSince(park: LanePark, now: ClaimedDevice | null): string | null {
  const was = park.restarts.device;
  if (was && now?.id !== was.id)
    return `${was.name}, the emulator it was on, was not free any more, so it is on ${now?.name ?? 'another'}`;
  return park.phone?.used ? `another lane or run used ${was?.name ?? 'its emulator'} meanwhile` : null;
}

/** What a caller hears of a phone that came back without the screen it had. */
export function notAsItWas(name: string, why: string): string {
  return `${name} is back as up leaves it, not on the screen it was put away with, since ${why}. What was done on it by hand is lost, such as a sign-in: look at the screen before you go on`;
}

function backAsItWas(name: string): string {
  return `${name} is back on the screen it had, running the code it had then.`;
}

/**
 * What a caller hears of an app that came back on its screen and loads its code from a bundler. React Native ends hot
 * reload for good when the link to the bundler drops, shows nothing of it, and takes it up again only as the app reloads.
 */
function withOldCode(name: string, up: string): string {
  return `${backAsItWas(name)} Hot reload doesn't reach it any more, so an edit made since, or from now on, doesn't show: ${up} opens the app with the code as it is now, at its start`;
}

/** What a caller hears of a phone that only a claim gave the lane, when it came back without what was on it. */
function asOthersLeftIt(name: string, why: string): string {
  return `${name} is back, but not on the screen it was put away with, since ${why}. No up has run for it, so nothing was opened or cleared on it: it shows what was last done on that emulator, which another lane may have left. Look at the screen before you go on`;
}

/** What `up` recorded of the Android phone on row `id`; null when it never ran for it. */
function recordOfPhone(state: string, id: string): UpRecord | OnRecord | null {
  const record = readRowRecord(laneDir(state, id));
  return record && ('name' in record || ownPlatforms(record).includes('android')) ? record : null;
}

/**
 * Brings back a phone that was put away by itself, on the lane's servers, which run already. When its emulator is still as
 * it was left, it goes on from the screen it had, once its app can reach the servers again: adb drops that way with the
 * link. In every other case `up` brings the phone up as it would any, and the caller hears what was lost. A phone `up`
 * never ran for is left as its emulator has it then, and the caller hears that.
 */
async function bringBackPhone(deps: EnvDeps, row: Lane, park: LanePark, say: Say): Promise<void> {
  const state = stateDir(deps.env);
  const name = phoneCalled(state, row.id, park);
  const record = recordOfPhone(state, row.id);
  const config = record && configOfPhone(record);
  const { deviceType, runtime } = park.restarts.device ?? {};
  const registry = openRegistry(deps);
  let back: Lane;
  let after: LanePark;
  let ran: boolean;
  try {
    ran = stillRan(deps, registry.rowOf(row), park);
    const emulator = returningEmulator(deps.devices.android, serial => adbTools(deps, serial), { state, config, say });
    const { screen, notes } = await registry.addScreen(row, {
      name,
      device: { platform: 'android', deviceType, runtime, ...emulator, settlesData: true },
      waitMs: UP_WAIT_MS,
      action: 'bring back',
    });
    for (const note of notes) deps.log(`${TOOL}: ${note}`);
    back = screen.row;
    after = registry.parkAt({ id: row.id, phone: true }) ?? park;
  } finally {
    registry.close();
  }
  let why = changedSince(after, back.device) ?? (await startedAnew(deps, back, park, ran));
  if (why === null && record && !config && record.openedOn?.android === undefined)
    why = `${configOf(record, 'android')} has no app for it any more`;
  if (why === null) {
    const bundled = record?.reversed && record.reversed.length > 0 ? await reconnectPhone(deps, back, record) : false;
    if (ran) return;
    if (park.restarts.device === null || (await showsAgain(deps, adbTools(deps, back.device?.serial ?? ''), park.restarts))) {
      watchReturned(state, back, markOf(park) ?? '', deps.clock);
      if (record && !config) {
        say(`${backAsItWas(name)} ${configOf(record, 'android')} has that app no more: ${CLI} doctor says how to go on`);
      } else if (bundled) say(withOldCode(name, upNamed(state, laneOf(state, row), name)));
      return;
    }
    why = 'its app ended as it came back, or something else is in front of it';
  }
  if (record) await bringBackNamed(deps, laneOf(state, row), { id: row.id, name, platform: 'android' }, { waits: true, say });
  say(record ? notAsItWas(name, why) : asOthersLeftIt(name, why));
}

/**
 * Brings back one phone or browser on the lane's servers: one beside the lane's own, which has the row `id`, or with a
 * `platform` the lane's own of that.
 */
async function bringBackNamed(
  deps: EnvDeps,
  lane: Pick<Lane, 'id' | 'worktree'>,
  { id, name, platform }: { id: string; name: string; platform?: ProjectPlatform },
  { waits, say, placed }: { waits: boolean; say: Say; placed?: () => void },
): Promise<void> {
  const state = stateDir(deps.env);
  const folder = wakeFolder(state, readOnRecord(laneDir(state, id)) ? { ...lane, id } : lane, platform);
  tellSignedOut(await up({ ...deps, cwd: folder }, { ...ofWake(folder, waits), on: name, placed }), say);
}

function whyNot(error: unknown): string {
  return error instanceof Refusal ? error.summary : firstLine(error);
}

/** What a call hears of a phone or browser of its lane that didn't come back, which leaves the rest of the lane up. */
function leftAway(state: string, lane: Lane, screen: LaneScreen, error: unknown): string {
  const { name, platform, row } = screen;
  if (error instanceof NoSuchApp) {
    const record = readRowRecord(laneDir(state, row.id));
    const fix = error instanceof GoneApp || !record ? error.fix : goneFix(error, screen, configOf(record, platform));
    return `lane ${lane.id} came back without ${name}: ${error.problem}\nto fix: ${fix}`;
  }
  const fix = error instanceof UsageError ? `${error.fix}; then ` : '';
  return `lane ${lane.id} came back without ${name}, which stays put away: ${whyNot(error)}\nto fix: ${fix}${CLI} up${namedOption(screen)}   (tries again; the rest of the lane is up)`;
}

/** The lane's first phone and first browser, the ones a call goes to that names none: its own, or without one the oldest beside. */
function firstOfEach(screens: readonly LaneScreen[]): LaneScreen[] {
  const first = (web: boolean) => screens.find(s => (s.platform === WEB_PLATFORM) === web);
  return [first(false), first(true)].filter(s => s !== undefined);
}

function screensNow(deps: EnvDeps, lane: Lane): LaneScreen[] {
  const registry = openRegistry(deps);
  try {
    return registry.screens(lane.id);
  } finally {
    registry.close();
  }
}

/**
 * Brings back the phones and browsers beside the lane's own that were put away with the lane, all but `except`, or `only` one,
 * side by side: the lane's first phone gets its place first, then those the call is for, then the others as the lane lists them.
 * One that can't come back stays put away and is said to: the lane goes on without it. One the call is for is left to the
 * call where it finds no room, which the call waits for, or its app has left the config, which the call says. None is
 * waited for here but, with `whole`, for a wake of the lane by a call for none in particular, its first phone and its first
 * browser: without room for one of those two, that wake fails.
 */
export async function bringBackBeside(
  deps: EnvDeps,
  lane: Lane,
  say: Say,
  { except = [], only, whole = false, asked = [] }: WakeFor & { except?: readonly string[]; only?: string; whole?: boolean } = {},
): Promise<Back> {
  const entry: LaneEntry = { stateDir: stateDir(deps.env), processes: deps.processes, clock: deps.clock };
  const screens = screensNow(deps, lane);
  const needed = whole && asked.length === 0 ? firstOfEach(screens) : [];
  const usual = screens.find(s => s.platform !== WEB_PLATFORM);
  const rank = (screen: LaneScreen) => (screen === usual ? 0 : asked.includes(screen.name) ? 1 : 2);
  const back: Back = { came: [], failed: new Map() };
  const away = screens.filter(({ own, name, park }) => {
    if (own || except.includes(name) || (only !== undefined && name !== only) || park === null || park.phone) return false;
    return park.state === 'parked' || deadHolder(park, deps.processes) !== null;
  });
  const ends = await sideBySide(
    away
      .toSorted((a, b) => rank(a) - rank(b))
      .map(screen => async placed => {
        const { name, row } = screen;
        const handle = await takeLane(entry, row);
        if (!handle) return;
        try {
          await bringBackNamed(deps, lane, { id: row.id, name }, { waits: needed.includes(screen), say, placed });
        } catch (error) {
          settleWake(entry, handle, error);
          if (error instanceof Refusal && needed.includes(screen)) throw error;
          if ((error instanceof Refusal || error instanceof GoneApp) && asked.includes(name)) return;
          if (!(error instanceof NoSuchApp)) back.failed.set(name, error);
          say(leftAway(entry.stateDir, lane, screen, error));
          return;
        }
        back.came.push(name);
        settleWake(entry, handle, null);
      }),
  );
  failWith(ends);
  return back;
}

/** Throws what the first of `ends` that failed threw, once all have ended. */
export function failWith(ends: readonly PromiseSettledResult<unknown>[]): void {
  const failed = ends.find(end => end.status === 'rejected');
  if (failed) throw failed.reason;
}

/**
 * Wakes a lane with everything it had, but a phone that was put away by itself. Given the row of a phone or browser beside
 * its own, or a phone that was put away by itself, it wakes that one alone. What stands beside a lane's own comes back
 * alongside, once its own phone has its place: with room for one phone, the lane's own gets it. The wake fails when none of
 * them is up then.
 */
export function upWaker(deps: EnvDeps): LaneWaker {
  return async (lane, park, say, asked) => {
    if (park.phone) {
      await bringBackPhone(deps, lane, park, say);
      return;
    }
    const beside = readTie(stateDir(deps.env), lane.id);
    if (beside) {
      const at = { id: beside.lane, worktree: lane.worktree };
      await bringBackNamed(deps, at, { id: lane.id, name: beside.name }, { waits: true, say });
      return;
    }
    const others = screensNow(deps, lane).some(s => !s.own);
    let failed = false;
    const own = async (placed: () => void): Promise<Back | null> => {
      try {
        const back = await bringBackOwn(deps, lane, park, say, { asked, others, placed });
        for (const platform of PROJECT_PLATFORMS) {
          const error = back.failed.get(platform);
          if (error !== undefined && asked?.includes(platform)) say(leftOwn(lane, platform, error));
        }
        return back;
      } catch (error) {
        failed = true;
        throw error;
      }
    };
    const rest = () => (failed ? Promise.resolve(null) : bringBackBeside(deps, lane, say, { whole: true, asked }));
    const ends = await sideBySide([own, rest]);
    failWith(ends);
    const backs = ends.flatMap(end => (end.status === 'fulfilled' && end.value ? [end.value] : []));
    const away = new Map(backs.flatMap(back => [...back.failed]));
    if (away.size === 0 || backs.some(back => back.came.length > 0)) return;
    if (!screensNow(deps, lane).some(s => !s.own && s.state === 'running')) throw [...away.values()][0];
  };
}
