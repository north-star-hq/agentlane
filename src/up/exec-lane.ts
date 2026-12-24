import { CLI } from '../name.ts';
import type { ProjectPlatform } from '../project/config.ts';
import { PROJECT_PLATFORMS, WEB_PLATFORM } from '../project/schema.ts';
import { EMULATOR_SERVICE } from '../registry/config.ts';
import { listed } from '../registry/format.ts';
import { NotClaimed, UsageError } from '../registry/refusal.ts';
import { readScreens } from '../registry/registry.ts';
import { findScreen, type LaneScreen } from '../registry/screens.ts';
import type { Lane } from '../registry/types.ts';
import { configOf, configPlatform, laneDir, readRowRecord, type UpRecord } from './lane-files.ts';
import { NOT_SERVICES } from './lane-services.ts';
import { upNamed } from './up-command.ts';

/** A lane as a command under `exec` sees it: with the one phone and the one browser of it that the command gets. */
export interface CommandLane {
  lane: Lane;
  /** The same by the row that holds the phone, whose folder has its record, its evidence and its `maestro`. */
  onPhone: Lane;
  phoneDir: string;
  /** The same by the row that holds the browser. */
  onBrowser: Lane;
  /** The folder of the row the command's evidence goes to. */
  evidenceOf: string;
  /** What the config is read for: a platform and its app of the config's `apps`. */
  platform: ProjectPlatform | null | undefined;
  app: string | null;
  /** The config that was brought up with; undefined for a lane that `up` never ran in. */
  config: string | undefined;
  phoneApp: string | null;
  /** The browser, when it isn't on the lane's own row. */
  site: LaneScreen | null;
}

/** The one of `some` a command gets that names none: the lane's own, or the only one; null when it can't be told. */
function usual(some: readonly LaneScreen[]): LaneScreen | null {
  return some.find(s => s.own) ?? (some.length === 1 ? (some[0] ?? null) : null);
}

/**
 * The lane for a command under `exec`: with the phone or browser `asked` for by its platform, or by its name in what `up`
 * runs for it. A lane whose phone and browser are on its own row is seen as it is. Refuses a platform the lane has nothing
 * running of rather than give the command another phone.
 */
export function laneForCommand(stateDir: string, lane: Lane, record: UpRecord | null, asked: string | undefined): CommandLane {
  const screens = readScreens(stateDir, lane.id).filter(s => s.state === 'running');
  const named = asked === undefined ? null : findScreen(screens, asked);
  if (named?.kind === 'several') {
    const names = listed(named.screens.map(s => s.name));
    throw new UsageError(
      `lane ${lane.id} has several for ${asked ?? ''}, ${names}, and exec can't tell which one the command is for`,
      `${CLI} exec -- <command>   (with no --platform it runs, and gets none of them)`,
    );
  }
  const chosen = named?.kind === 'found' ? named.screen : null;
  const of = (web: boolean) => {
    const some = screens.filter(s => (s.platform === WEB_PLATFORM) === web);
    return chosen && some.includes(chosen) ? chosen : usual(some);
  };
  const phone = of(false);
  const site = of(true);
  const platform = PROJECT_PLATFORMS.find(p => p === asked);
  if (platform && !chosen && (platform === WEB_PLATFORM ? site : phone)) {
    throw new NotClaimed(
      `lane ${lane.id} has no ${platform} running, only ${listed(screens.map(s => s.name))}, and the command did not run`,
      `${upNamed(stateDir, lane, platform)}   (it brings ${platform} up in this lane, on the same servers and data)`,
    );
  }
  const dir = (row: Lane) => laneDir(stateDir, row.id);
  const beside = [phone, site].filter((s): s is LaneScreen => s !== null && !s.own);
  const first = chosen ?? (record?.platform ? null : (phone ?? site));
  const seen: Lane =
    beside.length === 0
      ? lane
      : {
          ...lane,
          device: phone ? phone.row.device : lane.device,
          browser: site ? site.row.browser : lane.browser,
          ports: [
            ...lane.ports.filter(
              ({ service }) => !NOT_SERVICES.includes(service) || (service === EMULATOR_SERVICE ? phone?.own : site?.own),
            ),
            ...beside.flatMap(s => s.row.ports),
          ],
        };
  const by = (screen: LaneScreen | null): Lane =>
    screen === null || screen.own ? seen : { ...seen, id: screen.row.id, token: screen.row.token };
  const goesBy = first ? readRowRecord(laneDir(stateDir, first.row.id)) : record;
  return {
    lane: seen,
    onPhone: by(phone),
    phoneDir: dir(by(phone)),
    onBrowser: by(site),
    evidenceOf: dir(by(first)),
    platform: first?.platform ?? platform ?? configPlatform(record, lane),
    app: first?.app ?? null,
    config: goesBy ? configOf(goesBy, first?.platform) : record?.config,
    phoneApp: phone?.app ?? null,
    site: site && !site.own ? site : null,
  };
}
