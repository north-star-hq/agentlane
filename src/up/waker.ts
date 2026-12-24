import fs from 'node:fs';
import path from 'node:path';
import { adbTools, markIn, type AdbTools } from '../devices/adb.ts';
import { CLI, CONFIG_FILE, TOOL } from '../name.ts';
import { isPhone, needsNames } from '../driver/choose.ts';
import { loadProjectConfig, NoSuchApp, type ProjectPlatform } from '../project/config.ts';
import { identityOf } from '../processes.ts';
import { WEB_PLATFORM } from '../project/schema.ts';
import { listed } from '../registry/format.ts';
import { parkRef, type LanePark } from '../registry/parks.ts';
import { stateDir } from '../registry/paths.ts';
import { Refusal, UsageError } from '../registry/refusal.ts';
import { describeWait, readBeside, readLane, readScreens, readTie, Registry } from '../registry/registry.ts';
import { notedTie, type LaneScreen } from '../registry/screens.ts';
import type { ClaimedDevice, Lane } from '../registry/types.ts';
import { fixThere, GoneApp, goneFix } from './aim.ts';
import { changeDataNote } from './app-data.ts';
import { hasCompany } from './apart.ts';
import { comeBack, hasFailed, staysParked, type End, type LaneAt, type Verdict } from './coming-back.ts';
import type { EnvDeps } from './deps.ts';
import { returningEmulator, slimEmulator } from './emulator.ts';
import {
  changeUpRecord,
  configOf,
  configsOf,
  endOfLastUp,
  laneConfigs,
  laneDir,
  noteComing,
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
import { attemptId, bootedNow } from './park.ts';
import { slimDevice } from './simulator.ts';
import { goneApp, laneAt, upAtWork } from './standing.ts';
import { inOrder, type InTurn, type Turn } from './turns.ts';
import { configOfPhone, reconnectPhone, startServersFor, up, UP_WAIT_MS, type UpOptions, type UpResult } from './up.ts';
import { markOn, untilStarted, watchReturned } from './returned.ts';
import { fixFor, upForRow, upNamed } from './up-command.ts';
import {
  EachFailed,
  laneOf,
  notBack,
  phoneCalled,
  settleWake,
  takeLane,
  whyNot,
  type LaneEntry,
  type LaneWaker,
  type WakeCall,
  type WakeHandle,
} from './wake.ts';

type Say = (line: string) => void;

function openRegistry(deps: EnvDeps, waits?: () => void): Registry {
  return Registry.open({
    dir: stateDir(deps.env),
    processes: deps.processes,
    ports: deps.ports,
    devices: deps.devices,
    clock: deps.clock,
    ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
    onWait: wait => {
      deps.log(`${TOOL}: ${describeWait(wait)}`);
      waits?.();
    },
  });
}

/** A phone of a lane, by the row that holds it and the name `--on` takes: its platform's on the lane's own row. */
interface PhoneOnRow {
  row: Lane;
  name: string;
  own: boolean;
}

/**
 * Gives a waking lane the device a phone of it had when it parked, booted if it was: it waits `inLine` for one, or is refused
 * at once. In a lane that has another phone of the platform it says so when what was on it is gone, and what is there instead
 * stays another's until an `up` clears it; `app` says whether the config has one that `up` can bring up there.
 */
async function claimDevice(
  deps: EnvDeps,
  { id: laneId }: Pick<Lane, 'id'>,
  { row, name, own }: PhoneOnRow,
  device: LanePark['restarts']['device'],
  say: Say,
  { app = true, inLine }: { app?: boolean; inLine: InLine | null },
): Promise<void> {
  if (!device) return;
  const registry = openRegistry(deps, inLine?.waits);
  try {
    const { platform } = device;
    const dir = laneDir(registry.dir, row.id);
    const company = hasCompany(readUpRecord(laneDir(registry.dir, laneId)), registry.screens(laneId), platform, name);
    const kept = registry.hadLast(row.id, device.id);
    const asked = {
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
    };
    const how = { device: asked, waitMs: inLine ? UP_WAIT_MS : 0, boot: device.booted, action: 'wake' };
    const claim = async () => {
      const { owner, worktree, projectRoot } = row;
      const { lane, notes } = await registry.claim({ ...how, owner, worktree, projectRoot, services: [] });
      return { back: lane, notes };
    };
    const add = async () => {
      const { screen, notes } = await registry.addScreen(row, { ...how, name });
      return { back: screen.row, notes };
    };
    const { back, notes } = await (own ? claim() : add());
    for (const note of notes) deps.log(`${TOOL}: ${note}`);
    if (!company) return;
    if (!(kept && back.device?.id === device.id)) {
      const lost = `${name} came back without what was on it, any sign-in included, since another lane has used its device or it got another one`;
      const next =
        registry.dataOn(row.id).of !== "another's"
          ? '; install its app again and sign in there'
          : `. Somebody else may be signed in on the one it has now: ${app ? `${upForRow(registry.dir, back, 'phone')} starts its app with no data, and then sign in there` : 'look at who that is before you go on'}`;
      changeDataNote(dir, () => ({ say: lost + next, ...(back.device ? { told: back.device.id } : {}) }));
    }
    const untold = readRowRecord(dir)?.appData?.say;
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
      `lane ${lane.id} came back with ${kept} and without ${listed(lost)}, since an older agentlane gave the lane's ${listed(lost)} phone back when it was brought up for ${kept}\nto fix: ${upNamed(stateDir(deps.env), lane, lost[0] ?? '')}   (adds ${lost[0] ?? ''} beside ${kept}, on the same servers and data)`,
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

/** How one waits in line for room that others have; `waits` is called when it has to. */
interface InLine {
  waits?: (() => void) | undefined;
}

/** An `up` that a wake runs: it waits `inLine`, or is refused at once. */
const ofWake = (folder: string, inLine: InLine | null) =>
  ({
    setup: false,
    cacheMode: 'use',
    waitMs: inLine ? UP_WAIT_MS : 0,
    worktree: folder,
    waking: true,
    waits: inLine?.waits,
  }) satisfies UpOptions;

/** A parked lane as a wake for one call brings it back. */
interface Waking {
  call: WakeCall;
  lane: LaneAt;
  screens: readonly LaneScreen[];
  plan: readonly Verdict[];
  /** The names of those whose turn has come, and how each of them ended. */
  begun: Set<string>;
  ended: Map<string, End>;
  errors: Map<string, unknown>;
}

function wakingFor(deps: EnvDeps, lane: Lane, call: WakeCall): Waking {
  const screens = screensNow(deps, lane);
  const at = laneAt({ stateDir: stateDir(deps.env), processes: deps.processes }, { parked: true, screens });
  return { call, lane: at, screens, plan: comeBack(at, call), begun: new Set(), ended: new Map(), errors: new Map() };
}

/** Whether the wake waits in line for this one. One that only its record still lists is the call's when that names nothing. */
function isWaitedFor(waking: Waking, name: string): boolean {
  return waking.plan.find(verdict => verdict.name === name)?.waits ?? waking.call.names === null;
}

/** Whether the lane was up without this phone before it was parked, so that another of its phones came first since. */
function wasLost({ screens }: Waking, name: string): boolean {
  return screens.some(s => s.name === name && s.state === 'lost') && screens.some(s => isPhone(s) && s.name !== name);
}

const inLineFor = (waking: Waking, name: string, waits: () => void): InLine | null =>
  isWaitedFor(waking, name) && !wasLost(waking, name) ? { waits } : null;

const hasEndedBadly = (waking: Waking) => hasFailed(waking.lane, waking.call, waking.ended);

/**
 * Notes that `name` didn't come back, and tells whoever has to know: the call that names it, which answers for it, or by
 * `line` the caller of any other, unless the whole wake fails with that.
 */
function without(waking: Waking, name: string, end: End, error: unknown, line: (() => string) | null, say: Say): void {
  const { call, lane, ended, errors } = waking;
  ended.set(name, end);
  errors.set(name, error);
  if (call.names?.includes(name)) call.failed?.set(name, error);
  else if (line && (lane.several || !hasEndedBadly(waking))) say(line());
}

/** Brings back one of the lane's own two as its `up` would. Returns why there is no app for it when its config has none any more. */
async function bringBackOwnApp(
  deps: EnvDeps,
  lane: Lane,
  platform: ProjectPlatform,
  { say, waking, placed, waits, stampOfWake }: Turn & { say: Say; waking: Waking; stampOfWake: UpOptions['stampOfWake'] },
): Promise<NoSuchApp | null> {
  const state = stateDir(deps.env);
  const folder = wakeFolder(state, lane, platform);
  waking.begun.add(platform);
  try {
    const options = {
      ...ofWake(folder, inLineFor(waking, platform, waits)),
      on: platform,
      stampOfWake,
      ...(waking.call.paired?.includes(platform) ? { pairedBeside: [platform] } : {}),
      placed,
    };
    tellSignedOut(await up({ ...deps, cwd: folder }, options), say);
    waking.ended.set(platform, 'came');
    return null;
  } catch (error) {
    if (error instanceof NoSuchApp) return error;
    const isLost = error instanceof Refusal || (platform !== WEB_PLATFORM && !readLane(state, lane)?.device);
    without(waking, platform, isLost ? 'no room' : 'failed', error, () => leftOwn(state, lane, platform, error), say);
    return null;
  }
}

/** Gives the lane its own phone back as it was, booted if it was, where `up` has nothing to open there: `gone` says why, or it was only claimed. */
async function bringBackOwnDevice(
  deps: EnvDeps,
  lane: Lane,
  device: NonNullable<LanePark['restarts']['device']>,
  { say, waking, waits, gone }: { say: Say; waking: Waking; waits: () => void; gone: boolean },
): Promise<void> {
  const { platform } = device;
  waking.begun.add(platform);
  try {
    const mine = { row: lane, name: platform, own: true };
    await claimDevice(deps, lane, mine, device, say, { app: !gone, inLine: inLineFor(waking, platform, waits) });
    if (gone && waking.screens.some(s => !s.own)) await startServersFor(deps, lane, { name: platform });
    waking.ended.set(platform, 'came');
  } catch (error) {
    const line = gone ? null : () => leftClaimed(lane, device, error);
    without(waking, platform, error instanceof Refusal ? 'no room' : 'failed', error, line, say);
  }
}

/** Says of one of the lane's own two that its app has left its config, unless the call names it, whose answer then says so. */
function sayOwnGone(deps: EnvDeps, lane: Lane, platform: ProjectPlatform, gone: NoSuchApp, say: Say, waking: Waking): void {
  const { several } = waking.lane;
  if (several && waking.call.names?.includes(platform)) return;
  say(withoutApp(lane, platform, gone, readUpRecord(laneDir(stateDir(deps.env), lane.id)), several));
}

/**
 * Brings back what the own row of a parked lane with one phone and one browser had, one after the other: its phone and
 * browser with their apps, its services and shared services, through the steps `up` takes minus setup and resource creation.
 * A lane with the project's data only gets the shared services its resources need, and a phone `up` never ran for comes back
 * as it was, booted if it was. A platform the config has no app for any more is left out, and said to be: its device and
 * services come back without an app. `placed` is called once the lane has its phone again, or its browser where it had no
 * phone.
 */
async function bringBackOwn(
  deps: EnvDeps,
  lane: Lane,
  park: LanePark,
  say: Say,
  waking: Waking,
  { placed, waits }: Turn,
): Promise<void> {
  const state = stateDir(deps.env);
  const dir = laneDir(state, lane.id);
  const { device } = park.restarts;
  const isRecorded = readUpRecord(dir) !== null;
  const platforms = isRecorded ? await ownToBringBack(deps, lane, park, say) : [];
  const gone = new Map<ProjectPlatform, NoSuchApp>();
  const hadPhone = device !== null || platforms.some(p => p !== WEB_PLATFORM);
  const hasPlace = () => {
    if (!hadPhone || readLane(state, lane)?.device) placed();
  };
  let stampOfWake: AppStamp | undefined;
  for (const platform of platforms) {
    const noApp = await bringBackOwnApp(deps, lane, platform, { say, waking, placed: hasPlace, waits, stampOfWake });
    if (hasEndedBadly(waking)) return;
    if (noApp) gone.set(platform, noApp);
    stampOfWake = readUpRecord(dir)?.appStamp;
  }
  if (isRecorded && (gone.size > 0 || platforms.length === 0)) {
    await bringBackShared(deps, lane, park, say, waking, config => {
      const folder = path.dirname(config);
      return up({ ...deps, cwd: folder }, { ...ofWake(folder, {}), app: false, stampOfWake });
    });
  }
  if (device && (gone.has(device.platform) || !platforms.includes(device.platform))) {
    await bringBackOwnDevice(deps, lane, device, { say, waking, waits, gone: gone.has(device.platform) });
    if (hasEndedBadly(waking)) return;
  }
  for (const [platform, error] of gone) sayOwnGone(deps, lane, platform, error, say, waking);
  noteLostClaim(deps, lane, park);
}

/** One of those that a wake brings back, by its name; none for what it waits for or brings back beside them. */
interface Coming {
  name: string;
  isPhone: boolean;
  work: (turn: Turn) => Promise<void>;
}

/**
 * The same for a lane with several phones or browsers, whose own two come back each by itself, without those called one of
 * `but`. The lane's servers come back apart from both.
 */
async function ownComing(
  deps: EnvDeps,
  lane: Lane,
  park: LanePark,
  { say, waking, but }: { say: Say; waking: Waking; but: readonly string[] },
): Promise<Coming[]> {
  const isRecorded = readUpRecord(laneDir(stateDir(deps.env), lane.id)) !== null;
  const platforms = (isRecorded ? await ownToBringBack(deps, lane, park, say) : []).filter(p => !but.includes(p));
  const { device } = park.restarts;
  const claimed = device && !but.includes(device.platform) && !platforms.includes(device.platform) ? [device.platform] : [];
  const back = async (platform: ProjectPlatform, { placed, waits }: Turn) => {
    const isClaimed = claimed.some(p => p === platform);
    const stampOfWake = platform === WEB_PLATFORM ? 'any' : undefined;
    const gone = isClaimed ? null : await bringBackOwnApp(deps, lane, platform, { say, waking, placed, waits, stampOfWake });
    if (device?.platform === platform && (gone || isClaimed)) {
      await bringBackOwnDevice(deps, lane, device, { say, waking, waits, gone: gone !== null });
      noteLostClaim(deps, lane, park);
    }
    if (gone) sayOwnGone(deps, lane, platform, gone, say, waking);
  };
  return [...platforms, ...claimed].map(platform => ({
    name: platform,
    isPhone: platform !== WEB_PLATFORM,
    work: turn => back(platform, turn),
  }));
}

/**
 * Brings back what a parked lane has beside its phones and browsers, its servers and what its data needs, as `start` does by
 * the config of one it still has: that of any the call names first, and the next one when that fails.
 */
async function bringBackShared(
  deps: EnvDeps,
  lane: Lane,
  park: LanePark,
  say: Say,
  { screens, call }: Waking,
  start: (config: string) => Promise<unknown>,
): Promise<void> {
  const state = stateDir(deps.env);
  const record = readUpRecord(laneDir(state, lane.id));
  const named = screens.filter(s => !s.own && call.names?.includes(s.name));
  const first = named.flatMap(({ row }) => readOnRecord(laneDir(state, row.id))?.config ?? []);
  const its = laneConfigs(state, record, screens);
  const files = [...first, ...its].filter((file, at, all) => {
    const folder = path.dirname(file);
    return fs.existsSync(folder) && all.findIndex(other => path.dirname(other) === folder) === at;
  });
  const errors: unknown[] = [];
  for (const file of files.length > 0 ? files : [path.join(lane.worktree, CONFIG_FILE)]) {
    try {
      await start(file);
      const has = record && (ownPlatforms(record).length > 0 || screens.some(s => !s.own)) ? its : [];
      const lost = record && unreadServers(lane, park, record, has);
      if (lost) say(lost);
      return;
    } catch (error) {
      errors.push(error);
    }
  }
  throw errors[0];
}

/**
 * What a call hears of servers a parked lane had by a config that can't be read any more, for an app it gave back; null when
 * each can. Of one of the configs `has`, which phones and browsers it still has go by, the `up` of those tells.
 */
function unreadServers({ id }: Lane, { restarts }: LanePark, record: UpRecord, has: readonly string[]): string | null {
  const known = new Set<string>();
  const problems: string[] = [];
  for (const file of configsOf(record)) {
    try {
      for (const { name } of loadProjectConfig(file).allServices) known.add(name);
    } catch (error) {
      if (has.includes(file)) return null;
      problems.push(fs.existsSync(file) ? firstLine(error).replace(/:$/, '') : `${file} is gone`);
    }
  }
  const lost = restarts.services.filter(name => !known.has(name));
  return problems.length === 0 || lost.length === 0
    ? null
    : `lane ${id} came back without its ${lost.length === 1 ? 'service' : 'services'} ${listed(lost)}, for an app it gave back: ${problems.join('; ')}`;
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
      tellSignedOut(await up({ ...deps, cwd: folder }, { ...ofWake(folder, null), on: platform, stampOfWake, placed }), say);
    } catch (error) {
      const several = needsNames(screensNow(deps, lane));
      const record = readUpRecord(laneDir(state, lane.id));
      say(
        error instanceof NoSuchApp ? withoutApp(lane, platform, error, record, several) : leftOwn(state, lane, platform, error),
      );
    }
  }
  noteLostClaim(deps, lane, park);
}

const TRIES_AGAIN = 'tries again; the rest of the lane is up';

/** What a call hears of the lane's own phone or browser that didn't come back, which leaves the rest of the lane up. */
function leftOwn(state: string, lane: Lane, platform: ProjectPlatform, error: unknown): string {
  return `lane ${lane.id} came back without ${platform}: ${whyNot(error)}\nto fix: ${fixFor(state, lane, platform, TRIES_AGAIN)}`;
}

/** The same of a phone that no `up` ran for, which a claim gives back. */
function leftClaimed(lane: Lane, { platform, booted }: NonNullable<LanePark['restarts']['device']>, error: unknown): string {
  return `lane ${lane.id} came back without ${platform}: ${whyNot(error)}\nto fix: ${CLI} claim --platform ${platform}${booted ? ' --boot' : ''}   (tries again; the rest of the lane is up)`;
}

/** Tells the caller of a phone that came back without the sign-in it had. */
function tellSignedOut({ signedOut }: UpResult, say: Say): void {
  if (signedOut !== undefined) say(signedOut);
}

/**
 * What a call hears of the lane's own phone or browser whose app has left its config. In a lane with `several`, where that
 * one still makes calls need a name, it is told how to give it back.
 */
function withoutApp(lane: Lane, platform: ProjectPlatform, error: NoSuchApp, record: UpRecord | null, several: boolean): string {
  const without = platform === WEB_PLATFORM ? 'its browser' : `its app on ${platform}`;
  const withFolder = record ? fixThere(configOf(record, platform), error.fix) : error.fix;
  const fix = several && record ? goneFix(error, { name: platform }, configOf(record, platform)) : withFolder;
  return `lane ${lane.id} came back without ${without}: ${error.problem}\nto fix: ${fix}`;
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

/**
 * What a caller hears of a phone that came back without what was on it, and that no `up` opens an app on: one that only a
 * claim gave the lane, or whose app has left the config.
 */
function asOthersLeftIt(name: string, why: string, isClaimed: boolean): string {
  const since = isClaimed ? 'No up has run for it' : 'Its config has no app for it any more';
  return `${name} is back, but not on the screen it was put away with, since ${why}. ${since}, so nothing was opened or cleared on it: it shows what was last done on that emulator, which another lane may have left. Look at the screen before you go on`;
}

/** What `up` recorded of the Android phone on row `id`; null when it never ran for it. */
function recordOfPhone(state: string, id: string): UpRecord | OnRecord | null {
  const record = readRowRecord(laneDir(state, id));
  return record && ('name' in record || ownPlatforms(record).includes('android')) ? record : null;
}

/**
 * Brings back a phone that was put away by itself, on the lane's servers, those only it needs included. When its emulator is
 * still as it was left, it goes on from the screen it had, once its app can reach the servers again: adb drops that way with
 * the link. In every other case `up` brings the phone up as it would any, and the caller hears what was lost. A phone `up`
 * never ran for, and one whose app its config has no more, is left as its emulator has it then, and the caller hears that.
 */
async function bringBackPhone(
  deps: EnvDeps,
  row: Lane,
  park: LanePark,
  say: Say,
  { waits, asItIs }: { waits?: () => void; asItIs?: boolean | undefined } = {},
): Promise<void> {
  const state = stateDir(deps.env);
  const name = phoneCalled(state, row.id, park);
  const record = recordOfPhone(state, row.id);
  const config = record && configOfPhone(record);
  const { deviceType, runtime } = park.restarts.device ?? {};
  const registry = openRegistry(deps, waits);
  let back: Lane;
  let after: LanePark;
  let ran: boolean;
  let several: boolean;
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
    several = needsNames(registry.screens(notedTie(state, row.id)?.lane ?? row.id));
    after = registry.parkAt({ id: row.id, phone: true }) ?? park;
  } finally {
    registry.close();
  }
  let why = changedSince(after, back.device) ?? (await startedAnew(deps, back, park, ran));
  if (why === null && config && several && !asItIs && endOfLastUp(record, 'android', deps.system) === 'failed') {
    why = 'the last up of it failed, so it was brought up again';
  }
  const unclaimed = record && (why === null || !config) ? await startServersFor(deps, back, { name }) : [];
  if (why === null && config && unclaimed.length > 0) {
    why = `its config names ${listed(unclaimed)} since, and the lane has no port for ${unclaimed.length === 1 ? 'that' : 'those'} yet`;
  }
  if (why === null) {
    const bundled = record?.reversed && record.reversed.length > 0 ? await reconnectPhone(deps, back, record) : false;
    if (ran) return;
    if (park.restarts.device === null || (await showsAgain(deps, adbTools(deps, back.device?.serial ?? ''), park.restarts))) {
      watchReturned(state, back, markOf(park) ?? '', deps.clock);
      if (bundled && config) say(withOldCode(name, upNamed(state, laneOf(state, row), name)));
      else if (record && !config) say(backAsItWas(name));
      return;
    }
    why = 'its app ended as it came back, or something else is in front of it';
  }
  if (config) await bringBackNamed(deps, laneOf(state, row), { id: row.id, name, platform: 'android' }, { inLine: {}, say });
  say(config ? notAsItWas(name, why) : asOthersLeftIt(name, why, record === null));
}

/**
 * Brings back one phone or browser on the lane's servers: one beside the lane's own, which has the row `id`, or with a
 * `platform` the lane's own of that.
 */
async function bringBackNamed(
  deps: EnvDeps,
  lane: Pick<Lane, 'id' | 'worktree'>,
  { id, name, platform }: { id: string; name: string; platform?: ProjectPlatform },
  { inLine, say, placed }: { inLine: InLine | null; say: Say; placed?: () => void },
): Promise<void> {
  const state = stateDir(deps.env);
  const folder = wakeFolder(state, readOnRecord(laneDir(state, id)) ? { ...lane, id } : lane, platform);
  tellSignedOut(await up({ ...deps, cwd: folder }, { ...ofWake(folder, inLine), on: name, placed }), say);
}

/** What a call hears of a phone or browser of its lane that didn't come back, which leaves the rest of the lane up. */
function leftAway(state: string, lane: Lane, screen: LaneScreen, error: unknown, end: End): string {
  const { name, platform, row } = screen;
  if (error instanceof NoSuchApp) {
    const record = readRowRecord(laneDir(state, row.id));
    const fix = error instanceof GoneApp || !record ? error.fix : goneFix(error, screen, configOf(record, platform));
    return `lane ${lane.id} came back without ${name}: ${error.problem}\nto fix: ${fix}`;
  }
  const fix = error instanceof UsageError ? `${error.fix}; then ` : '';
  return `lane ${lane.id} came back without ${name}${end === 'no room' ? ', which stays put away' : ''}: ${whyNot(error)}\nto fix: ${fix}${fixFor(state, lane, name, TRIES_AGAIN)}`;
}

function screensNow(deps: EnvDeps, lane: Pick<Lane, 'id'>): LaneScreen[] {
  const registry = openRegistry(deps);
  try {
    return registry.screens(lane.id);
  } finally {
    registry.close();
  }
}

const entryOf = (deps: EnvDeps): LaneEntry => ({
  stateDir: stateDir(deps.env),
  processes: deps.processes,
  clock: deps.clock,
});

/**
 * Brings back a phone or browser beside the lane's own whose app its config has no more: on the lane's servers, and as it
 * was, since `up` has nothing to open there.
 */
async function bringBackBare(
  deps: EnvDeps,
  lane: Pick<Lane, 'id'>,
  screen: LaneScreen,
  { restarts }: LanePark,
  { inLine, say }: { inLine: InLine | null; say: Say },
): Promise<void> {
  await claimDevice(deps, lane, screen, restarts.device, say, { app: false, inLine });
  await startServersFor(deps, screen.row, { name: screen.name });
}

/** Brings back one that has a park of its own: a phone or browser beside the lane's own, or a phone put away by itself. */
async function bringBackOne(
  deps: EnvDeps,
  lane: Lane,
  screen: LaneScreen,
  say: Say,
  waking: Waking,
  { placed, waits }: Turn,
): Promise<void> {
  const { name, row, park } = screen;
  const entry = entryOf(deps);
  waking.begun.add(name);
  let handle: WakeHandle | null = null;
  const tell = (line: string) => {
    handle?.said.push(line);
    say(line);
  };
  try {
    handle = await takeLane(entry, parkRef(row, park), say);
    if (!handle) {
      waking.ended.set(name, 'came');
      return;
    }
    const inLine = inLineFor(waking, name, waits);
    if (handle.park.phone) await bringBackPhone(deps, row, handle.park, tell, { waits, asItIs: waking.call.asItIs });
    else if (goneApp(entry.stateDir, screen)) await bringBackBare(deps, lane, screen, handle.park, { inLine, say: tell });
    else await bringBackNamed(deps, lane, { id: row.id, name }, { inLine, say: tell, placed });
  } catch (error) {
    if (handle) settleWake(entry, handle, error);
    const end = error instanceof Refusal ? 'no room' : 'failed';
    without(waking, name, end, error, () => leftAway(entry.stateDir, lane, screen, error, end), say);
    return;
  }
  settleWake(entry, handle, null);
  waking.ended.set(name, 'came');
}

/** The place an `up` asks for its phone or browser, for what comes back after it. */
export interface AwaitedPlace {
  /** Ends once the `up` waits in line for its place, if it does. */
  waiting: Promise<unknown>;
  /** Ends once the `up` has its place, with true, or has ended without one. */
  end: Promise<boolean>;
}

/** What of a parked lane comes back for an `up`, which brings up one of its phones and browsers by itself. */
export interface Rest {
  /** The names of the one the `up` is for, and of those it leaves out. */
  but: readonly string[];
  /** What comes back of the lane's own row: the `whole` of it, its `other` one beside the one the `up` is for, or nothing. */
  own: 'whole' | 'other' | null;
  /** The place the `up` asks for first; absent for what comes back before it. */
  after?: AwaitedPlace;
}

/** A parked lane on its way back. */
export interface LaneWake {
  /** The names of those that came, once all have ended. */
  ended: Promise<string[]>;
  /** Has the lane up for other calls now, as the wake itself does when it can. */
  release: () => void;
}

/** What one that a call names is answered when another kept it from its turn. */
export class NeverRan extends Error {
  constructor(other: string) {
    super(`it never got to run, since it waited for ${other}, which did not come back`);
    this.name = 'NeverRan';
  }
}

/**
 * Brings back a parked lane with everything that `comeBack` says comes with it, side by side: those the call waits for look
 * for their places first, in the order it names them, then the browsers, which take no room from a phone that waits in line,
 * and then the other phones in the lane's order. A call that names one that can't come answers for it, and any other says so,
 * with the command that brings it.
 *
 * In a lane with several phones or browsers the wake fails, and the lane stays parked with everything, when nothing of it
 * came back. `awake` is called once its servers run, since other calls then wait for those alone that they name: whichever of
 * its own two is still to come is noted as on its way. In a lane with one of each the wake fails when what the call can't do
 * without doesn't come, and `awake` is called once all that the call waits for has come.
 */
function bringBackLane(
  deps: EnvDeps,
  lane: Lane,
  park: LanePark,
  say: Say,
  call: WakeCall,
  { awake, rest }: { awake?: (() => void) | undefined; rest?: Rest } = {},
): LaneWake {
  const state = stateDir(deps.env);
  const waking = wakingFor(deps, lane, call);
  const { screens, plan, begun, ended, errors } = waking;
  const { several } = waking.lane;
  const isLeftOut = (name: string) => rest?.but.includes(name) === true;
  const comes = plan.filter(({ name, step }) => step === 'bring back' && !isLeftOut(name)).map(({ name }) => name);
  const isOnOwnRow = ({ own, park: its }: LaneScreen) => own && !its?.phone;
  const onOwnRow = screens.filter(isOnOwnRow);
  const servers = { began: false, run: false };
  /** Takes back the note that one is on its way, by its name. */
  const notComing = new Map<string, () => void>();
  let isOwnBack = false;
  let isReleased = false;
  const release = () => {
    if (isReleased) return;
    isReleased = true;
    const me = several ? identityOf(deps.processes, process.pid) : undefined;
    const coming = onOwnRow.filter(({ name }) => comes.includes(name) && !ended.has(name));
    for (const screen of me ? coming : []) {
      if (upAtWork(entryOf(deps), screen)) continue;
      noteLostClaim(deps, lane, park);
      if (me) notComing.set(screen.name, noteComing(laneDir(state, lane.id), screen.platform, me, attemptId()));
    }
    awake?.();
  };
  const staysSo = () => !isReleased && staysParked(waking.lane, call, { ended, servers: servers.run });
  const isReady = () =>
    isOwnBack &&
    plan.every(({ name, waits }) => !waits || !comes.includes(name) || ended.has(name)) &&
    (rest !== undefined || !staysSo());
  /** Whether it is no use to begin with more of the lane: the call can't go on, and nothing is up or on its way. */
  const isOver = () =>
    hasEndedBadly(waking) && (!several || (!servers.began && [...begun].every(name => ended.get(name) === 'no room')));

  const ownRow = async (turn: Turn) => {
    const [target] = call.names ?? [];
    const done = onOwnRow.find(({ name }) => name === target)?.platform ?? WEB_PLATFORM;
    if (!rest || rest.own === 'whole') await bringBackOwn(deps, lane, park, say, waking, turn);
    else if (rest.own === 'other') await bringBackRest(deps, lane, park, say, done, turn.placed);
    isOwnBack = true;
  };
  const theirs = async (): Promise<Coming[]> => {
    const beside = screens
      .filter(screen => !isOnOwnRow(screen) && comes.includes(screen.name))
      .map((screen): Coming => {
        const work = (turn: Turn) => bringBackOne(deps, lane, screen, say, waking, turn);
        return { name: screen.name, isPhone: isPhone(screen), work };
      });
    if (several) {
      const own = rest?.own === null ? [] : await ownComing(deps, lane, park, { say, waking, but: rest?.but ?? [] });
      return [...own, ...beside];
    }
    const first = onOwnRow.find(isPhone) ?? onOwnRow[0];
    return [{ name: first?.name ?? '', isPhone: first !== undefined && isPhone(first), work: ownRow }, ...beside];
  };
  const placeOf = ({ name, isPhone }: Coming): number => {
    const at = screens.findIndex(screen => screen.name === name);
    if (isWaitedFor(waking, name)) return call.names?.indexOf(name) ?? at;
    return at < 0 ? at : screens.length * (isPhone ? 2 : 1) + at;
  };
  /** What the `up` that this is the rest for does first, as far as others wait for it. */
  const upOf = async (name: string, { waiting, end }: AwaitedPlace, { waits }: Turn) => {
    begun.add(name);
    void waiting.then(waits);
    if (!(await end)) ended.set(name, 'no room');
  };
  const serve = async () => {
    servers.began = true;
    try {
      if (readUpRecord(laneDir(state, lane.id))) {
        await bringBackShared(deps, lane, park, say, waking, config => startServersFor(deps, lane, { config }));
      }
      servers.run = true;
      release();
    } catch (error) {
      if (comes.length === 0 && !rest) throw error;
      errors.set('', error);
    }
  };
  const inTurns = async (): Promise<PromiseSettledResult<void>[]> => {
    for (const { name, says, step } of plan) {
      const screen = says === 'its app is gone' && step === 'go on' && !isLeftOut(name) && screens.find(s => s.name === name);
      const gone = screen && !screen.own && screen.state !== 'running' ? goneApp(state, screen) : null;
      if (gone) say(`lane ${lane.id} came back without ${name}: ${gone.problem}\nto fix: ${gone.fix}`);
    }
    const coming = (await theirs())
      .toSorted((a, b) => placeOf(a) - placeOf(b))
      .map((one): InTurn<void> => {
        const work = async (turn: Turn) => {
          if (isOver()) return;
          await one.work(turn).finally(() => notComing.get(one.name)?.());
          if (!several && isReady()) release();
        };
        return { work, passes: !one.isPhone || isWaitedFor(waking, one.name) };
      });
    const { after } = rest ?? {};
    const [name = ''] = call.names ?? [];
    const firstOf = after ? [{ passes: true, work: (turn: Turn) => upOf(name, after, turn) }] : [];
    const served = { passes: true, work: () => (isOver() ? Promise.resolve() : serve()) };
    const passing = coming.filter(({ passes }) => passes);
    const others = coming.filter(({ passes }) => !passes);
    return inOrder([...firstOf, ...passing, ...(several ? [served] : []), ...others]);
  };
  const bringBack = async (): Promise<string[]> => {
    try {
      failWith(await inTurns());
      const came = [...ended].flatMap(([name, end]) => (end === 'came' ? [name] : []));
      const isParked = staysSo();
      if (!isParked) release();
      if (!rest) endFor(isParked);
      return came;
    } finally {
      for (const undo of notComing.values()) undo();
    }
  };
  /** Ends the wake for the call it is for, which it throws the failure of where the call can't go on. */
  const endFor = (isParked: boolean) => {
    const { names, failed } = call;
    const [other, error] = [...errors].find(([name]) => name !== '') ?? [...errors][0] ?? [];
    for (const name of names ?? []) {
      if (other !== undefined && comes.includes(name) && !begun.has(name)) failed?.set(name, new NeverRan(other));
    }
    const isAnswered = failed !== undefined && names !== null && names.length > (several ? 0 : 1);
    if (isParked) throw isAnswered ? new EachFailed(error) : error;
    if (!names && other !== undefined && hasEndedBadly(waking)) throw notBack(state, lane, other, error, 'back');
  };
  return { ended: bringBack(), release };
}

/** Throws what the first of `ends` that failed threw, once all have ended. */
function failWith(ends: readonly PromiseSettledResult<unknown>[]): void {
  const failed = ends.find(end => end.status === 'rejected');
  if (failed) throw failed.reason;
}

/**
 * With an `up` for the phone or browser called `name`, brings back the `rest` of its parked lane. `awake` is called once other
 * calls can go on in the lane, and `own` ends once the lane's own row has all it gets; null where it gets nothing here.
 */
export function bringBackOthers(
  deps: EnvDeps,
  lane: Lane,
  park: LanePark,
  say: Say,
  { name, rest, awake }: { name: string; rest: Rest; awake?: () => void },
): LaneWake & { own: Promise<unknown> | null } {
  const ready = Promise.withResolvers<undefined>();
  const isAwake = () => {
    ready.resolve(undefined);
    awake?.();
  };
  const wake = bringBackLane(deps, lane, park, say, { names: [name] }, { rest, awake: isAwake });
  const own = rest.own === null ? null : Promise.race([ready.promise, wake.ended]);
  for (const end of [wake.ended, own]) end?.catch(() => undefined);
  return { ...wake, own };
}

/** Does again what the last `up` for the phone or browser called `name` failed at, or what brought it back. */
async function bringUpAgain(deps: EnvDeps, row: Lane, name: string, say: Say): Promise<void> {
  const state = stateDir(deps.env);
  const folder = wakeFolder(state, row, screensNow(deps, laneOf(state, row)).find(s => s.name === name)?.platform);
  const options: UpOptions = { setup: true, cacheMode: 'use', waitMs: UP_WAIT_MS, worktree: folder, on: name };
  tellSignedOut(await up({ ...deps, cwd: folder }, options), say);
}

/** Brings back what is parked, through the steps `up` takes. */
export function upWaker(deps: EnvDeps): LaneWaker {
  return async (row, park, say, call = { names: null }, awake) => {
    if (!park) {
      await bringUpAgain(deps, row, call.names?.[0] ?? '', say);
      return;
    }
    if (park.phone) {
      await bringBackPhone(deps, row, park, say, { asItIs: call.asItIs });
      return;
    }
    const beside = readTie(stateDir(deps.env), row.id);
    if (!beside) {
      await bringBackLane(deps, row, park, say, call, { awake }).ended;
      return;
    }
    const at = { id: beside.lane, worktree: row.worktree };
    const screen = screensNow(deps, at).find(s => s.row.id === row.id);
    if (screen && goneApp(stateDir(deps.env), screen)) await bringBackBare(deps, at, screen, park, { inLine: {}, say });
    else await bringBackNamed(deps, at, { id: row.id, name: beside.name }, { inLine: {}, say });
  };
}
