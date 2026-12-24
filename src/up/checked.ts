import fs from 'node:fs';
import { CLI } from '../name.ts';
import {
  loadProjectConfig,
  NoSuchApp,
  ProjectConfigError,
  viewFor,
  type PlatformConfig,
  type ProjectConfig,
} from '../project/config.ts';
import { WEB_PLATFORM } from '../project/schema.ts';
import type { LaneScreen } from '../registry/screens.ts';
import type { LaneInfo } from '../registry/types.ts';
import { seenFrom, upOptionsFor } from './aim.ts';
import type { Checked } from './doctor.ts';
import { configOf, laneDir, laneUpFor, ownPlatforms, readRowRecord, type UpFor, type UpRecord } from './lane-files.ts';
import { upForRow, upNamed } from './up-command.ts';

/** What `doctor` looks at in a lane: the config, the lane, its phones and browsers, and what `up` recorded of it. */
export interface LaneView {
  stateDir: string;
  located: PlatformConfig;
  lane: LaneInfo;
  screens: readonly LaneScreen[];
}

type Screen = Pick<LaneScreen, 'name' | 'platform' | 'app' | 'own' | 'row' | 'state'>;

/** The config a phone or browser of the lane was brought up with: `located`, the one at hand, or its own. */
export function configAt({ stateDir, located }: LaneView, { row, platform }: Pick<Screen, 'row' | 'platform'>): PlatformConfig {
  const record = readRowRecord(laneDir(stateDir, row.id));
  const file = record ? configOf(record, platform) : located.file;
  return file === located.file || !fs.existsSync(file) ? located : loadProjectConfig(file);
}

/** One phone or browser of the lane, as `doctor` checks it; `config` is what it goes by when that is known already. */
export function checkedOf(view: LaneView, screen: Screen, config?: ProjectConfig): Checked {
  const { stateDir, located, lane, screens } = view;
  const { name, platform, row } = screen;
  let goesBy: Checked['config'];
  try {
    goesBy = config ?? viewFor(configAt(view, screen), screen);
  } catch (error) {
    const there = screens.some(s => s.name === name);
    if (error instanceof NoSuchApp) goesBy = { problem: error.problem, fix: there ? goneFix(error, screen) : error.fix };
    else if (error instanceof ProjectConfigError) goesBy = { problem: error.message, fix: `fix ${error.file} by hand` };
    else throw error;
  }
  const elsewhere = 'file' in goesBy && goesBy.file !== located.file;
  const part = platform === WEB_PLATFORM ? 'browser' : 'phone';
  return {
    name,
    platform,
    config: goesBy,
    lane: seenFrom(lane, screen),
    row: row.id,
    installed: readRowRecord(laneDir(stateDir, row.id))?.installed,
    ...(screen.state === 'put away' ? { away: true } : {}),
    up: elsewhere ? upForRow(stateDir, row, part) : `${CLI} up${upOptionsFor(located, screen, screens)}`,
  };
}

/** What to do about a phone or browser whose app the config has no more: it is given back, and the lane is up without it. */
export function goneFix(error: NoSuchApp, { name }: Pick<LaneScreen, 'name'>): string {
  return `run ${CLI} release --on ${name}, which gives ${name} back and keeps the lane; then ${error.fix}`;
}

/**
 * Every phone and browser the lane has, or should have since `up` brought it up for them: its own first. One the lane's own
 * row should hold and doesn't is among them, but not a phone that agentlane 0.8.0 or earlier replaced there with one of the
 * other platform, which it left in the record. In a lane with nothing beside its own row, one that is missing counts only
 * when the last `up` was for it.
 */
export function laneChecked(view: LaneView, record: UpRecord | null): Checked[] {
  const row = view.screens.find(s => s.own)?.row;
  const alone = view.screens.find(s => s.own && s.park?.phone);
  const recorded = ownPlatforms(record);
  const held = recorded.find(platform => platform === view.lane.device?.platform);
  const hasBeside = view.screens.some(s => !s.own);
  const isDue = (platform: UpFor['platform']) =>
    hasBeside || platform === record?.platform || view.screens.some(s => s.platform === platform);
  const kept = recorded.filter(
    platform => (platform === WEB_PLATFORM || held === undefined || platform === held) && isDue(platform),
  );
  const own = kept.map(platform => ({
    name: platform,
    platform,
    app: null,
    own: true,
    row: row ?? { ...view.lane, token: '' },
    state: platform === alone?.platform ? alone.state : ('running' as const),
  }));
  const claimed = view.screens.filter(s => s.own && s.platform !== WEB_PLATFORM && !recorded.includes(s.platform));
  return [
    ...own.map(screen => checkedOf(view, screen)),
    ...claimed.map(screen => ({ ...checkedOf(view, screen), onlyClaimed: true })),
    ...view.screens.filter(s => !s.own).map(screen => checkedOf(view, screen)),
  ];
}

/** What the lane was brought up for and has no phone or browser for any more, with the command that brings each up again. */
export function givenBackOf(
  { stateDir, located, lane, screens }: LaneView,
  record: UpRecord | null,
): { name: string; up: string }[] {
  const own = ownPlatforms(record);
  const gone = (up: UpFor) => !screens.some(s => s.name === up.name) && !own.some(platform => platform === up.name);
  return laneUpFor(record)
    .filter(gone)
    .map(up => {
      const elsewhere = up.config !== located.file && fs.existsSync(up.config);
      return {
        name: up.name,
        up: elsewhere ? upNamed(stateDir, lane, up.name) : `${CLI} up${upOptionsFor(located, up, screens)}`,
      };
    });
}
