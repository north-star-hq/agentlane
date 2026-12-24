import { CLI } from '../name.ts';
import { NoSuchApp, viewFor, type PlatformConfig, type ProjectConfig } from '../project/config.ts';
import { WEB_PLATFORM } from '../project/schema.ts';
import type { LaneScreen } from '../registry/screens.ts';
import type { LaneInfo } from '../registry/types.ts';
import { seenFrom, upOptionsFor } from './aim.ts';
import type { Checked } from './doctor.ts';
import { laneDir, laneUpFor, ownPlatforms, readRowRecord, type UpFor, type UpRecord } from './lane-files.ts';

/** What `doctor` looks at in a lane: the config, the lane, its phones and browsers, and what `up` recorded of it. */
export interface LaneView {
  stateDir: string;
  located: PlatformConfig;
  lane: LaneInfo;
  screens: readonly LaneScreen[];
}

/** One phone or browser of the lane, as `doctor` checks it; `config` is what it goes by when that is known already. */
export function checkedOf(
  { stateDir, located, lane, screens }: LaneView,
  screen: Pick<LaneScreen, 'name' | 'platform' | 'app' | 'own' | 'row' | 'state'>,
  config?: ProjectConfig,
): Checked {
  const { name, platform, row } = screen;
  const again = `${CLI} up${upOptionsFor(located, screen, screens)}`;
  let view: Checked['config'];
  try {
    view = config ?? viewFor(located, screen);
  } catch (error) {
    if (!(error instanceof NoSuchApp)) throw error;
    view = { problem: error.problem, fix: goneFix(error, screen) };
  }
  return {
    name,
    platform,
    config: view,
    lane: seenFrom(lane, screen),
    row: row.id,
    installed: readRowRecord(laneDir(stateDir, row.id))?.installed,
    ...(screen.state === 'put away' ? { away: true } : {}),
    up: again,
  };
}

/** What to do about a phone or browser whose app the config has no more: beside the lane's own, it is given back first. */
export function goneFix(error: NoSuchApp, { name, own }: Pick<LaneScreen, 'name' | 'own'>): string {
  return own ? error.fix : `run ${CLI} release --on ${name}, which gives ${name} back and keeps the lane; then ${error.fix}`;
}

/**
 * Every phone and browser `up` brought the lane up for and it still has, or should: its own first. One the lane's own row
 * should hold and doesn't is among them, but not a phone that agentlane 0.8.0 or earlier replaced there with one of the
 * other platform, which it left in the record.
 */
export function laneChecked(view: LaneView, record: UpRecord | null): Checked[] {
  const row = view.screens.find(s => s.own)?.row;
  const alone = view.screens.find(s => s.own && s.park?.phone);
  const recorded = ownPlatforms(record);
  const held = recorded.find(platform => platform === view.lane.device?.platform);
  const kept = recorded.filter(platform => platform === WEB_PLATFORM || held === undefined || platform === held);
  const own = kept.map(platform => ({
    name: platform,
    platform,
    app: null,
    own: true,
    row: row ?? { ...view.lane, token: '' },
    state: platform === alone?.platform ? alone.state : ('running' as const),
  }));
  return [...own, ...view.screens.filter(s => !s.own)].map(screen => checkedOf(view, screen));
}

/** What the lane was brought up for and has no phone or browser for any more, with the command that brings each up again. */
export function givenBackOf({ located, screens }: LaneView, record: UpRecord | null): { name: string; up: string }[] {
  const own = ownPlatforms(record);
  const gone = (up: UpFor) => !screens.some(s => s.name === up.name) && !own.some(platform => platform === up.name);
  return laneUpFor(record)
    .filter(gone)
    .map(up => ({ name: up.name, up: `${CLI} up${upOptionsFor(located, up, screens)}` }));
}
