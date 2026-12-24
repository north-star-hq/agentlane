import fs from 'node:fs';
import path from 'node:path';
import { needsNames } from '../driver/choose.ts';
import { CLI } from '../name.ts';
import { commandFrom, commandIn, folderOfNext } from '../printed.ts';
import { findProjectConfig, loadProjectConfig, type PlatformConfig } from '../project/config.ts';
import { PROJECT_PLATFORMS, WEB_PLATFORM } from '../project/schema.ts';
import { readScreens } from '../registry/registry.ts';
import { notedTie, type LaneScreen } from '../registry/screens.ts';
import type { LaneInfo } from '../registry/types.ts';
import { namingOptions, openedElsewhere, upOptionsFor, type Known } from './aim.ts';
import { configOf, laneDir, laneUpFor, readRowRecord, readUpRecord, wakeFolder } from './lane-files.ts';

/** The row that holds a phone or browser: a lane's own, or one beside it. */
type ScreenRow = Pick<LaneInfo, 'id' | 'worktree' | 'device'>;

/** Which of a row's two an `up` is for: a lane's own row can hold a phone and a browser. */
export type RowPart = 'phone' | 'browser';

function configFile(folder: string): string | null {
  return fs.existsSync(folder) ? findProjectConfig(folder) : null;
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
    const file = configFile(folder);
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

function sameFolder(a: string, b: string): boolean {
  return fs.realpathSync(a) === fs.realpathSync(b);
}

/**
 * The `up` that brings up again the phone or browser on `row`, for a message about it. It is a plain `up` only where that
 * one is what a plain `up` in this lane is for, and `plain` then follows it; in a lane whose calls need names it has the
 * name. It starts in the folder whose config the phone or browser was brought up with, when the call's own finds another.
 */
export function upForRow(stateDir: string, row: ScreenRow, part: RowPart, plain = ''): string {
  const one = heldBy(stateDir, row, part);
  const screens = readScreens(stateDir, laneIdOf(stateDir, row));
  const here = folderOfNext(row.worktree);
  const folder = wakeFolder(stateDir, row, one?.platform);
  const found = configFile(here);
  const record = readRowRecord(laneDir(stateDir, row.id));
  const recorded = record ? configOf(record, one?.platform) : undefined;
  const stays = recorded === undefined || !fs.existsSync(recorded) || (found !== null && sameFolder(path.dirname(found), folder));
  const start = stays ? CLI : commandIn(folder);
  return `${start} up${optionsForOne(stateDir, folder, one, screens) || plain}`;
}

/** The same for a message that is read later, in whatever folder. */
export function upForRowAnywhere(stateDir: string, row: ScreenRow, part: RowPart): string {
  const folder = wakeFolder(stateDir, row);
  const options = optionsForOne(stateDir, folder, heldBy(stateDir, row, part), readScreens(stateDir, laneIdOf(stateDir, row)));
  return `${commandFrom(folder)} up${options}`;
}

/**
 * The `up` that brings a parked row back: the phone or browser beside a lane's own that it holds, or for a lane's own row
 * the lane. What it is for is read at once, since the row can end before the command is asked for.
 */
export function upForParked(stateDir: string, row: ScreenRow): () => string {
  const laneId = laneIdOf(stateDir, row);
  const all = readScreens(stateDir, laneId);
  const onRow = all.filter(s => s.row.id === row.id);
  const wanted = onRow.length > 0 ? onRow : all;
  return () => {
    const folder = wakeFolder(stateDir, row);
    return `${commandIn(folder)} up${optionsFor(stateDir, folder, wanted, readScreens(stateDir, laneId))}`;
  };
}

/** The `up` that gives the lane the phone or browser called `name`, or brings that one up again, always by its name. */
export function upNamed(stateDir: string, lane: Pick<LaneInfo, 'id' | 'worktree'>, name: string): string {
  const screens = readScreens(stateDir, lane.id);
  const there = screens.find(s => s.name === name);
  const one = there ?? laneUpFor(readUpRecord(laneDir(stateDir, lane.id))).find(up => up.name === name);
  const platform = one?.platform ?? PROJECT_PLATFORMS.find(p => p === name);
  const folder = wakeFolder(stateDir, there?.row ?? lane, platform);
  const options = platform
    ? namingOptions(configIn(folder), { name, platform, app: one?.app ?? null }, screens)
    : ` --on ${name}`;
  return `${commandIn(folder)} up${options}`;
}
