import fs from 'node:fs';
import path from 'node:path';
import { needsNames } from '../driver/choose.ts';
import { CLI } from '../name.ts';
import { commandFrom, commandIn, folderOfNext } from '../printed.ts';
import {
  declaredPlatforms,
  findConfigFile,
  findProjectConfig,
  loadProjectConfig,
  type PlatformConfig,
  type ProjectPlatform,
} from '../project/config.ts';
import { PROJECT_PLATFORMS, WEB_PLATFORM } from '../project/schema.ts';
import { readScreens } from '../registry/registry.ts';
import { notedTie, type LaneScreen } from '../registry/screens.ts';
import type { LaneInfo } from '../registry/types.ts';
import { appOption, namingOptions, openedElsewhere, shownFrom, upOptionsFor, type Known } from './aim.ts';
import {
  configOf,
  configsOf,
  laneConfigFile,
  laneConfigs,
  laneDir,
  laneUpFor,
  readRowRecord,
  readUpRecord,
  wakeFolder,
} from './lane-files.ts';

/** The row that holds a phone or browser: a lane's own, or one beside it. */
type ScreenRow = Pick<LaneInfo, 'id' | 'worktree' | 'device'>;

/** Which of a row's two an `up` is for: a lane's own row can hold a phone and a browser. */
export type RowPart = 'phone' | 'browser';

function configFile(folder: string): string | null {
  return fs.existsSync(folder) ? findConfigFile(folder) : null;
}

function laneIdOf(stateDir: string, { id }: Pick<ScreenRow, 'id'>): string {
  return notedTie(stateDir, id)?.lane ?? id;
}

function isPart({ platform }: Pick<LaneScreen, 'platform'>, part: RowPart): boolean {
  return (platform === WEB_PLATFORM) === (part === 'browser');
}

/** The phone or browser the row holds, or held when the lane has it no more. */
function heldBy(stateDir: string, row: ScreenRow, part: RowPart): Known | undefined {
  const now = readScreens(stateDir, laneIdOf(stateDir, row)).find(s => s.row.id === row.id && isPart(s, part));
  if (now) return now;
  const tie = notedTie(stateDir, row.id);
  if (tie) return laneUpFor(readUpRecord(laneDir(stateDir, tie.lane))).find(up => up.name === tie.name);
  const platform = part === 'browser' ? WEB_PLATFORM : row.device?.platform;
  return platform && { name: platform, platform, app: null };
}

function configIn(folder: string): PlatformConfig | null {
  try {
    const file = fs.existsSync(folder) ? findProjectConfig(folder) : null;
    return file === null ? null : loadProjectConfig(file);
  } catch {
    return null;
  }
}

/**
 * What follows `up`, run in `folder`, to bring one of `wanted` up again in the lane, and no other: nothing where a plain
 * `up` does. Without a config that can be read, `up` works one out, which can be for an iPhone.
 */
function optionsFor(stateDir: string, folder: string, wanted: readonly Known[], screens: readonly LaneScreen[]): string {
  const config = configIn(folder);
  const options = wanted.map(one => {
    if (config) return upOptionsFor(config, one, screens, openedElsewhere(stateDir, config));
    return one.name === 'ios' && screens.every(s => s.name === one.name) ? '' : namingOptions(null, one, screens);
  });
  return options.includes('') ? '' : (options[0] ?? '');
}

/** The same for one a message is about, by its name in a lane whose calls need names. */
function optionsForOne(stateDir: string, folder: string, one: Known | undefined, screens: readonly LaneScreen[]): string {
  if (one === undefined) return '';
  return needsNames(screens) ? namingOptions(configIn(folder), one, screens) : optionsFor(stateDir, folder, [one], screens);
}

/** The config that a row's phone or browser of `platform` was brought up with; undefined for one `up` never ran for. */
function configFileOf(stateDir: string, row: Pick<ScreenRow, 'id'>, platform: ProjectPlatform | undefined): string | undefined {
  const record = readRowRecord(laneDir(stateDir, row.id));
  return record ? configOf(record, platform) : undefined;
}

/**
 * What starts an `agentlane` command for the lane in `worktree` that goes by the config `file`: `stay` where the call's
 * folder finds that one, or `file` isn't there, else going to its folder first.
 */
export function startIn(worktree: string, file: string | undefined, stay = CLI): string {
  if (file === undefined || !fs.existsSync(file)) return stay;
  const here = configFile(folderOfNext(worktree));
  return here !== null && fs.realpathSync(here) === fs.realpathSync(file) ? stay : commandFrom(path.dirname(file));
}

/**
 * The config a phone or browser the lane has was brought up with, when that is gone and an `up` in this call's folder would
 * open another app there, or none: no `up` brings that one up with its own app. Null for every other.
 */
export function goneConfig(stateDir: string, worktree: string, screen: LaneScreen): string | null {
  const file = configFileOf(stateDir, screen.row, screen.platform);
  if (file === undefined || fs.existsSync(file)) return null;
  const located = configIn(folderOfNext(worktree));
  if (located) return shownFrom(stateDir, located, screen);
  const lane = readUpRecord(laneDir(stateDir, laneIdOf(stateDir, screen.row)));
  return lane && configsOf(lane).some(other => fs.existsSync(other)) ? file : null;
}

/** What gives a phone or browser back, in place of the `up` that no folder has for it any more; null while one has. */
function giveBack(stateDir: string, worktree: string, screen: LaneScreen | undefined): string | null {
  return screen && goneConfig(stateDir, worktree, screen) !== null ? `${CLI} release --on ${screen.name}` : null;
}

/** Whether the project in `file` has an app for `platform`, or without one an app called `name`. */
function hasAppFor(file: string, platform: ProjectPlatform | undefined, name: string | undefined): boolean {
  try {
    const config = loadProjectConfig(file);
    return platform ? declaredPlatforms(config).includes(platform) : config.apps.some(app => app.name === name);
  } catch {
    return false;
  }
}

/**
 * The config to go by for a phone or browser of `platform`, or called `name`, that the lane never had, or for the lane as it
 * is: that of the call's folder or else one the lane goes by, when it has an app for that.
 */
export function configForNew(
  stateDir: string,
  lane: Pick<LaneInfo, 'id' | 'worktree'>,
  platform?: ProjectPlatform,
  name?: string,
): string | undefined {
  const record = readUpRecord(laneDir(stateDir, lane.id));
  const screens = readScreens(stateDir, lane.id);
  const files = [configFile(folderOfNext(lane.worktree)), ...laneConfigs(stateDir, record, screens)];
  const fit = files.find(file => file !== null && hasAppFor(file, platform, name));
  return fit ?? laneConfigFile(stateDir, record, screens) ?? undefined;
}

function onRow(stateDir: string, row: ScreenRow, part: RowPart, screens: readonly LaneScreen[]): LaneScreen | undefined {
  return screens.find(s => s.row.id === row.id && isPart(s, part));
}

/**
 * The `up` that brings up again the phone or browser on `row`, for a message about it. It is a plain `up` only where that
 * one is what a plain `up` in this lane is for, and `plain` then follows it; in a lane whose calls need names it has the
 * name. It starts in the folder whose config the phone or browser was brought up with, when the call's own finds another.
 */
export function upForRow(stateDir: string, row: ScreenRow, part: RowPart, plain = ''): string {
  const one = heldBy(stateDir, row, part);
  const screens = readScreens(stateDir, laneIdOf(stateDir, row));
  const instead = giveBack(stateDir, row.worktree, onRow(stateDir, row, part, screens));
  if (instead !== null) return instead;
  const platform = one?.platform ?? (part === 'browser' ? WEB_PLATFORM : undefined);
  const file = one ? configFileOf(stateDir, row, platform) : configForNew(stateDir, row, platform);
  const phone = one || part === 'browser' ? undefined : screens.find(s => configFileOf(stateDir, s.row, s.platform) === file);
  if (phone && file !== configFileOf(stateDir, row, undefined)) {
    return upForRow(stateDir, phone.row, phone.platform === WEB_PLATFORM ? 'browser' : 'phone', plain);
  }
  const folder = wakeFolder(stateDir, row, one?.platform);
  return `${startIn(row.worktree, file)} up${optionsForOne(stateDir, folder, one, screens) || plain}`;
}

/** The same for a message that is read later, in whatever folder. */
export function upForRowAnywhere(stateDir: string, row: ScreenRow, part: RowPart): string {
  const one = heldBy(stateDir, row, part);
  const folder = wakeFolder(stateDir, row, one?.platform);
  const options = optionsForOne(stateDir, folder, one, readScreens(stateDir, laneIdOf(stateDir, row)));
  return `${commandFrom(folder)} up${options}`;
}

/**
 * The `up` that brings a parked row back: the phone or browser beside a lane's own that it holds, or for a lane's own row
 * the lane, by one of those it still has, and of those the call `names` first. What it is for is read at once, since the row
 * can end before the command is asked for.
 */
export function upForParked(stateDir: string, row: ScreenRow, names: readonly string[] = []): () => string {
  const laneId = laneIdOf(stateDir, row);
  const all = readScreens(stateDir, laneId);
  const mine = all.filter(s => s.row.id === row.id);
  const some = mine.length > 0 ? mine : all;
  const fileOf = (s: LaneScreen) => configFileOf(stateDir, s.row, s.platform);
  const live = some.find(s => goneConfig(stateDir, row.worktree, s) === null) ?? some[0];
  const named = all.find(s => names.includes(s.name));
  const other = named && live && fileOf(named) !== fileOf(live) ? named : undefined;
  const lead = other ?? live;
  const file = lead ? fileOf(lead) : configFileOf(stateDir, row, undefined);
  const wanted = other ? [other] : some.filter(s => fileOf(s) === file);
  return () => {
    const folder = lead ? wakeFolder(stateDir, lead.row, lead.platform) : wakeFolder(stateDir, row);
    const start = startIn(row.worktree, file, commandIn(folder));
    return `${start} up${optionsFor(stateDir, folder, wanted, readScreens(stateDir, laneId))}`;
  };
}

/** The `up` that gives the lane the phone or browser called `name`, or brings that one up again, always by its name. */
export function upNamed(stateDir: string, lane: Pick<LaneInfo, 'id' | 'worktree'>, name: string): string {
  const screens = readScreens(stateDir, lane.id);
  const there = screens.find(s => s.name === name);
  const had = there ? undefined : laneUpFor(readUpRecord(laneDir(stateDir, lane.id))).find(up => up.name === name);
  const one = there ?? had;
  const platform = one?.platform ?? PROJECT_PLATFORMS.find(p => p === name);
  const instead = giveBack(stateDir, lane.worktree, there);
  if (instead !== null) return instead;
  const file = there
    ? configFileOf(stateDir, there.row, platform)
    : (had?.config ?? configForNew(stateDir, lane, platform, name));
  const folder = file !== undefined && fs.existsSync(path.dirname(file)) ? path.dirname(file) : lane.worktree;
  const options = platform
    ? namingOptions(configIn(folder), { name, platform, app: one?.app ?? null }, screens)
    : ` --on ${name}`;
  return `${startIn(lane.worktree, file, commandIn(folder))} up${options}`;
}

/** The `up` that adds a phone or browser of `platform`, which the lane has none of, or gives it the one of that name it had. */
export function upToAdd(stateDir: string, lane: Pick<LaneInfo, 'id' | 'worktree'>, platform: ProjectPlatform): string {
  const had = laneUpFor(readUpRecord(laneDir(stateDir, lane.id))).find(up => up.name === platform);
  return `${startIn(lane.worktree, had?.config ?? configForNew(stateDir, lane, platform))} up --platform ${platform}`;
}

/** The `up` that gives the lane one of the same name and app again, once this phone or browser was given back. */
export function upAnew(stateDir: string, worktree: string, { row, name, platform, app }: LaneScreen): string {
  const file = configFileOf(stateDir, row, platform);
  const apps = (file === undefined ? null : configIn(path.dirname(file)))?.apps ?? [];
  const on = name === platform ? '' : ` --on ${name}${appOption({ apps, appName: app }, name)}`;
  return `${startIn(worktree, file)} up --platform ${platform}${on}`;
}

/** The `goneConfig` of the phone or browser called `name`, if the lane has one. */
export function goneOf(stateDir: string, lane: Pick<LaneInfo, 'id' | 'worktree'>, name: string): string | null {
  const there = readScreens(stateDir, lane.id).find(s => s.name === name);
  return there ? goneConfig(stateDir, lane.worktree, there) : null;
}

/** What to do about a phone or browser that is not up, in a message's own line: its `up`, which does what `then` says. */
export function fixFor(stateDir: string, lane: Pick<LaneInfo, 'id' | 'worktree'>, name: string, then: string): string {
  const gone = goneOf(stateDir, lane, name);
  const up = upNamed(stateDir, lane, name);
  return gone === null
    ? `${up}   (${then})`
    : `${up}   (gives ${name} back, since ${gone}, which it was brought up with, is gone; the lane keeps the rest)`;
}
