import path from 'node:path';
import { isPhone, needsNames } from '../driver/choose.ts';
import type { ProjectPlatform } from '../project/config.ts';
import { EMULATOR_SERVICE } from '../registry/config.ts';
import { AIMED_BINS } from '../registry/paths.ts';
import type { LaneScreen } from '../registry/screens.ts';
import type { Lane } from '../registry/types.ts';
import { configOf, configPlatform, laneDir, readRowRecord, type UpRecord } from './lane-files.ts';
import { NOT_SERVICES } from './lane-services.ts';
import { withLostAndroid } from './no-phone.ts';

/** A phone of the lane, as `exec` looks after it around a command. */
export interface CommandPhone {
  /** The lane with this phone alone, by the row that holds it. */
  row: Lane;
  /** The folder of that row, with what `up` recorded of the phone. */
  dir: string;
  /** Its app of the config's `apps`; null for the project's one app. */
  app: string | null;
  /** The name `--on` takes; null for a lane seen as its own row alone. */
  name: string | null;
  /** The config `up` brought it up with; undefined where `up` never ran for it. */
  config: string | undefined;
}

/** A lane as a command under `exec` sees it: with the one phone and the one browser of it that the command gets. */
export interface CommandLane {
  lane: Lane;
  /** What the command gets of the lane's phones; null when the lane has none, or the command left open which one. */
  phone: CommandPhone | null;
  /** Every phone the command could have meant, those that were put away included; empty once it has one. */
  openPhones: readonly LaneScreen[];
  /** The phones whose network and location `exec` keeps right: the command's, or all it can reach by their ids. */
  kept: readonly CommandPhone[];
  /** The browser the command gets, or of those left open the first, whose saved sign-in the project's own tests get. */
  browser: Lane | null;
  openBrowsers: readonly LaneScreen[];
  /**
   * The folder with the command's `maestro`, `adb` and browser driver, in a lane that has or had more than its own phone
   * and browser, or whose own Android phone is away. Each choice of a phone and a browser has one, which commands that named
   * only one of the two, or neither, share when the lane has no other.
   */
  bin: string | null;
  /** Every phone and browser of the lane. */
  screens: readonly LaneScreen[];
  /** Whether the lane's calls need names, so that each answer starts with one. */
  names: boolean;
  /** What the config is read for: a platform and its app of the config's `apps`. */
  platform: ProjectPlatform | null | undefined;
  app: string | null;
  /** The config that was brought up with; undefined for a lane that `up` never ran in. */
  config: string | undefined;
  /** The browser, when it isn't on the lane's own row. */
  site: LaneScreen | null;
}

/** Of a lane's phones, or of its browsers, the one a command gets: the one it named, or the only one, if that runs. */
function given(some: readonly LaneScreen[], named: LaneScreen | null): { one: LaneScreen | null; open: LaneScreen[] } {
  if (named && some.includes(named)) return { one: named, open: [] };
  const [only, ...others] = some;
  return only?.state === 'running' && others.length === 0 ? { one: only, open: [] } : { one: null, open: [...some] };
}

/**
 * The lane for a command under `exec` that `named` one of its phones and browsers, or none. Without a name the command
 * gets the only phone and the only browser there are; of several it gets none, so that it reaches none by guesswork. A
 * lane that never had more than its own phone and browser is seen as it is, but for one whose Android phone is not there: a
 * tool told of none would take the emulator of another lane.
 */
export function laneForCommand(
  stateDir: string,
  lane: Lane,
  record: UpRecord | null,
  has: readonly LaneScreen[],
  { named, platform }: { named: LaneScreen | null; platform: ProjectPlatform | undefined },
): CommandLane {
  const names = needsNames(has);
  const screens = withLostAndroid(stateDir, lane, has);
  const isAndroidOut = screens.some(s => s.platform === 'android' && s.state !== 'running');
  const phone = given(screens.filter(isPhone), named);
  const site = given(
    screens.filter(s => !isPhone(s)),
    named,
  );
  const first = named ?? (record?.platform ? null : (phone.one ?? site.one ?? screens[0] ?? null));
  const configFor = ({ row, platform: its }: LaneScreen) => {
    const goesBy = readRowRecord(laneDir(stateDir, row.id));
    return goesBy ? configOf(goesBy, its) : undefined;
  };
  const seenAs = {
    screens,
    names,
    platform: first?.platform ?? platform ?? configPlatform(record, lane),
    app: first?.app ?? null,
    config: (first && configFor(first)) ?? record?.config,
  };
  if (!names && !isAndroidOut && screens.every(s => s.own)) {
    const own = { row: lane, dir: laneDir(stateDir, lane.id), app: null, name: null, config: record?.config };
    const all = { lane, phone: own, openPhones: [], kept: [own], browser: lane, openBrowsers: [], bin: null, site: null };
    return { ...all, ...seenAs };
  }
  const services = lane.ports.filter(({ service }) => !NOT_SERVICES.includes(service));
  const portsOf = (screen: LaneScreen | null) =>
    (screen?.row.ports ?? []).filter(
      ({ service }) => NOT_SERVICES.includes(service) && (service === EMULATOR_SERVICE) === (screen !== null && isPhone(screen)),
    );
  const phoneOf = (screen: LaneScreen): CommandPhone => ({
    row: {
      ...lane,
      id: screen.row.id,
      token: screen.row.token,
      device: screen.row.device,
      ports: [...services, ...portsOf(screen)],
    },
    dir: laneDir(stateDir, screen.row.id),
    app: screen.app,
    name: screen.name,
    config: configFor(screen),
  });
  const browser = site.one ?? site.open.find(s => s.own) ?? site.open[0] ?? null;
  const seen: Lane = {
    ...lane,
    device: phone.one?.row.device ?? null,
    browser: browser?.row.browser ?? null,
    ports: [...services, ...portsOf(phone.one), ...portsOf(site.one)],
  };
  const choice = [phone, site].map(({ one, open }) => one?.row.id ?? (open.length > 0 ? 'open' : 'none'));
  return {
    lane: seen,
    phone: phone.one ? phoneOf(phone.one) : null,
    openPhones: phone.open,
    kept: (phone.one ? [phone.one] : phone.open.filter(s => s.state === 'running')).map(phoneOf),
    browser: browser ? { ...seen, id: browser.row.id, token: browser.row.token } : null,
    openBrowsers: site.open,
    bin: path.join(laneDir(stateDir, lane.id), AIMED_BINS, choice.join('-')),
    site: browser && !browser.own ? browser : null,
    ...seenAs,
  };
}
