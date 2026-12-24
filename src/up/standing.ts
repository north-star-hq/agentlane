import fs from 'node:fs';
import { needsNames } from '../driver/choose.ts';
import type { ProcessTable } from '../processes.ts';
import { loadProjectConfig, NoSuchApp, viewFor } from '../project/config.ts';
import { WEB_PLATFORM } from '../project/schema.ts';
import { couldNotCome } from '../registry/parks.ts';
import type { LaneScreen } from '../registry/screens.ts';
import { goneFix } from './aim.ts';
import type { At, LaneAt } from './coming-back.ts';
import { recordOf } from './apart.ts';
import { configOf, endOfLastUp, stillRuns } from './lane-files.ts';
import { deadHolder } from './park.ts';

/** Where a lane's records are, and what tells which processes still run. */
export interface Site {
  stateDir: string;
  processes: ProcessTable;
}

/** Why the config of a phone or browser that `up` brought up has no app for it any more; null while it has one. */
export function goneApp(stateDir: string, screen: LaneScreen): { problem: string; fix: string } | null {
  const record = recordOf(stateDir, screen);
  const file = record && configOf(record, screen.platform);
  if (file === null || !fs.existsSync(file)) return null;
  try {
    viewFor(loadProjectConfig(file), screen);
    return null;
  } catch (error) {
    return error instanceof NoSuchApp ? { problem: error.problem, fix: goneFix(error, screen, file) } : null;
  }
}

/** The `up` at work on a phone or browser the lane has, in a process that still runs; null with none. */
export function upAtWork({ stateDir, processes }: Site, screen: LaneScreen): { pid: number; run: string | undefined } | null {
  const { by, run } = recordOf(stateDir, screen)?.unready?.find(u => u.platform === screen.platform) ?? {};
  return by && stillRuns({ running: pids => processes.startTimes(pids) }, by) ? { pid: by.pid, run } : null;
}

/** What one is at whose own wake failed, was cut short, or was never tried, in a lane that is up without it. */
function leftBehind({ platform, row, park }: LaneScreen): At {
  const tried = park?.state === 'waking' || couldNotCome(park);
  if (platform === WEB_PLATFORM || row.device) return tried ? 'failed' : 'parked';
  return tried && park?.state === 'parked' ? 'roomless' : 'parked';
}

function standsAt(site: Site, screen: LaneScreen, { parked, several }: Pick<LaneAt, 'parked' | 'several'>): At {
  const { own, platform, state, park } = screen;
  const { stateDir, processes } = site;
  const record = recordOf(stateDir, screen);
  if (state === 'lost') return parked && record ? 'parked' : 'roomless';
  const underWay = park !== null && park.state !== 'parked' && deadHolder(park, processes) === null;
  const isBusy = underWay && (!own || park.phone !== undefined);
  if (isBusy) return park.state === 'waking' ? 'coming' : 'leaving';
  if (park?.phone) return 'away';
  if (!parked && !several && park === null) return 'run';
  if (!record && own) return 'claimed';
  if (goneApp(stateDir, screen)) return 'no app';
  if (parked) return own || park ? 'parked' : 'run';
  if (!own && park) return leftBehind(screen);
  if (upAtWork(site, screen)) return 'coming';
  const failed = record && endOfLastUp(record, platform, { running: pids => processes.startTimes(pids) }) === 'failed';
  return failed ? 'failed' : 'run';
}

/**
 * The lane as a call finds it, by its `screens` and what `up` and the registry keep of each: whether it is `parked`, so that
 * the call brings it back or is doing so. While a lane with one phone and one browser is up, an `up` that failed or is at
 * work on either holds nobody up, as before a lane could have more.
 */
export function laneAt(site: Site, { parked, screens }: { parked: boolean; screens: readonly LaneScreen[] }): LaneAt {
  const several = needsNames(screens);
  return {
    parked,
    several,
    screens: screens.map(screen => {
      const { name, platform, own, state, row } = screen;
      const there = state === 'running' && (platform === WEB_PLATFORM || row.device !== null);
      return { name, platform, own, there, at: standsAt(site, screen, { parked, several }) };
    }),
  };
}
