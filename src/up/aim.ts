import fs from 'node:fs';
import path from 'node:path';
import { CLI } from '../name.ts';
import { commandFrom, folderOfCall, folderOfNext } from '../printed.ts';
import {
  findConfigFile,
  forApp,
  forPlatform,
  loadProjectConfig,
  NoSuchApp,
  runsOn,
  upEach,
  viewFor,
  viewOrNull,
  type PlatformConfig,
  type ProjectConfig,
  type ProjectPlatform,
} from '../project/config.ts';
import { PROJECT_PLATFORMS, WEB_PLATFORM } from '../project/schema.ts';
import { EMULATOR_SERVICE } from '../registry/config.ts';
import { listed } from '../registry/format.ts';
import { UsageError } from '../registry/refusal.ts';
import { checkName, findScreen, notedTie, type LaneScreen } from '../registry/screens.ts';
import type { LaneInfo } from '../registry/types.ts';
import {
  configOf,
  configsOf,
  laneDir,
  ownPlatforms,
  readRowRecord,
  readUpRecord,
  upPlatforms,
  type UpRecord,
} from './lane-files.ts';
import { NOT_SERVICES } from './lane-services.ts';

/** What a call to `up` or `doctor` names: a phone or browser, a platform, an app of the config's `apps`, or none of them. */
export interface Asked {
  on?: string | undefined;
  platform?: ProjectPlatform | undefined;
  app?: string | undefined;
}

/** The phone or browser an `up` is for, by the name `--on` takes, and the config as it goes by it. */
export interface Aim {
  name: string;
  config: PlatformConfig;
  /** What the lane has by that name; null when this `up` adds it, or gives the lane one it came back without. */
  screen: LaneScreen | null;
}

/** A phone or browser the lane has or had: its name, and what it is. */
export type Known = Pick<LaneScreen, 'name' | 'platform' | 'app'>;

const KIND: Readonly<Record<ProjectPlatform, string>> = { ios: 'an iOS phone', android: 'an Android phone', web: 'a browser' };

const names = (screens: readonly LaneScreen[]) => listed(screens.map(s => s.name));

/** The app of the config's `apps` that runs on `screen`: the one it was added for, else the only one that can. */
export function appOn(config: ProjectConfig, { platform, app }: LaneScreen): string | null {
  if (app !== null) return app;
  try {
    return forPlatform(config, platform).appName;
  } catch (error) {
    if (error instanceof NoSuchApp) return null;
    throw error;
  }
}

type Shown = Pick<LaneScreen, 'name' | 'platform' | 'app' | 'row' | 'own'>;

/**
 * The config of another project that a phone or browser of the lane was opened with; null for one of this project's, which
 * counts as `named` when the call gave its name.
 */
export type OpenedElsewhere = (screen: Shown, named?: boolean) => string | null;

function hasApps(file: string): boolean {
  try {
    return loadProjectConfig(file).apps.length > 0;
  } catch {
    return false;
  }
}

/** Whether `located` has the app that `up` recorded of a phone or browser, as after its config moved to another folder. */
function hasItsApp(
  located: ProjectConfig,
  { bundleId, openedOn }: Pick<UpRecord, 'bundleId' | 'openedOn'>,
  screen: Known,
): boolean {
  const view = viewOrNull(located, screen);
  if (!view) return false;
  if (view.platform !== WEB_PLATFORM) return bundleId === null || view.app?.bundleId === bundleId;
  return openedOn?.web == null || openedOn.web === view.web?.service;
}

/**
 * The config of the app that a phone or browser of the lane shows when `located` isn't that; null for one that `up` never
 * ran for. A config that is gone counts while `located` is another that the lane goes by.
 */
export function shownFrom(stateDir: string, located: ProjectConfig, screen: Shown): string | null {
  const { platform, row, own } = screen;
  const record = readRowRecord(laneDir(stateDir, row.id));
  if (!record || (own && !ownPlatforms(record).includes(platform))) return null;
  const file = configOf(record, platform);
  if (file === located.file) return null;
  if (fs.existsSync(file)) return file;
  const lane = readUpRecord(laneDir(stateDir, notedTie(stateDir, row.id)?.lane ?? row.id));
  return lane && configsOf(lane).includes(located.file) && !hasItsApp(located, record, screen) ? file : null;
}

/**
 * Tells the phones and browsers that `located` says nothing of, by the config `up` last read for each. Between two configs
 * with `app` and `web`, the phone or browser called by its platform's name is whichever's `up` came last, as it has always
 * been, unless the call gives that name: the name means the phone or browser with the app it shows.
 */
export function openedElsewhere(stateDir: string, located: ProjectConfig): OpenedElsewhere {
  return (screen, named = false) => {
    if (named) return shownFrom(stateDir, located, screen);
    const { name, platform, row, own } = screen;
    const record = readRowRecord(laneDir(stateDir, row.id));
    if (!record || (own && !upPlatforms(record).includes(platform))) return null;
    const file = configOf(record, platform);
    if (file === located.file || !fs.existsSync(file)) return null;
    return located.apps.length > 0 || name !== platform || hasApps(file) ? file : null;
  };
}

function whichOne(some: readonly LaneScreen[], what: string): UsageError {
  return new UsageError(
    `the lane has ${String(some.length)} for ${what}, ${names(some)}; nothing was changed`,
    `name one: ${CLI} up --on ${some[0]?.name ?? ''}`,
  );
}

/** What the lane has for an app of `apps` on a platform: the one by the app's name, else every one. */
function screensFor(
  config: ProjectConfig,
  app: string,
  platform: ProjectPlatform,
  screens: readonly LaneScreen[],
): readonly LaneScreen[] {
  const there = screens.filter(s => s.platform === platform && appOn(config, s) === app);
  const called = there.find(s => s.name === app);
  return called ? [called] : there;
}

/** What an `up` for `screen` finds there: nothing for a phone the lane came back without, whose name is still that phone's. */
function onThere(screen: LaneScreen): LaneScreen | null {
  return screen.state === 'lost' ? null : screen;
}

/**
 * The phone or browser an `up` without a name is for: the lane's own of the view's app and platform, else a new one. Those
 * `elsewhere` count only for the names they have.
 */
function unnamed(config: PlatformConfig, all: readonly LaneScreen[], elsewhere: OpenedElsewhere): Aim {
  const { appName, platform } = config;
  const screens = all.filter(s => elsewhere(s) === null);
  const taken = (name: string) => all.some(s => s.name === name);
  if (config.apps.length === 0 || appName === null) {
    const found = findScreen(screens, platform);
    if (found.kind === 'several') throw whichOne(found.screens, platform);
    if (found.kind === 'found') return { name: found.screen.name, config, screen: onThere(found.screen) };
    if (taken(platform)) {
      throw new UsageError(
        `the lane's ${platform} was opened with another project's config, not with ${config.file}; nothing was changed`,
        `give this one a name of its own: ${CLI} up --platform ${platform} --on <name>`,
      );
    }
    return { name: platform, config, screen: null };
  }
  const there = screensFor(config, appName, platform, screens);
  const [screen] = there;
  if (there.length > 1) throw whichOne(there, `${appName} on ${platform}`);
  if (screen) return { name: screen.name, config, screen: onThere(screen) };
  const beside = `${appName}-${platform}`;
  const name = [appName, ...(config.apps.some(app => app.name === beside) ? [] : [beside])].find(n => !taken(n));
  if (name === undefined) {
    throw new UsageError(
      `the lane has something else called ${appName} and ${beside}; nothing was changed`,
      `give this one a name of its own: ${CLI} up --platform ${platform} --on <name> --app ${appName}`,
    );
  }
  return { name, config, screen: null };
}

/**
 * What starts an `agentlane` command that goes by the config `file`: `stay` where the call's folder finds that one, or `file`
 * isn't there, else going to its folder first. With a `worktree`, a call from outside it counts as made at its top.
 */
export function startIn(worktree: string | null, file: string | undefined, stay = CLI): string {
  if (file === undefined || !fs.existsSync(file)) return stay;
  const here = worktree === null ? folderOfCall() : folderOfNext(worktree);
  if (here === null) return stay;
  const found = fs.existsSync(here) ? findConfigFile(here) : null;
  return found !== null && fs.realpathSync(found) === fs.realpathSync(file) ? stay : commandFrom(path.dirname(file));
}

/** The fix a refusal over the config `file` gives, with its `up`s for the folder of that config. */
export function fixThere(file: string, fix: string): string {
  return fix.replaceAll(`${CLI} up`, `${startIn(null, file)} up`);
}

/**
 * What to do about a phone or browser whose app its config, `file`, has no more: it is given back, and the lane is up
 * without it.
 */
export function goneFix(error: NoSuchApp, { name }: Pick<LaneScreen, 'name'>, file: string): string {
  return `run ${CLI} release --on ${name}, which gives ${name} back and keeps the lane; then ${fixThere(file, error.fix)}`;
}

/** The app of a phone or browser the lane has is not in the config's `apps` any more; its fix gives that one back first. */
export class GoneApp extends NoSuchApp {
  constructor(error: NoSuchApp, screen: Pick<LaneScreen, 'name'>, file: string) {
    super(error.problem, goneFix(error, screen, file), '; nothing was changed');
    this.name = 'GoneApp';
  }
}

/** The config for a phone or browser the lane has; refused, with what to do about it, once its app has left `apps`. */
function viewOn(located: ProjectConfig, screen: Known): PlatformConfig {
  try {
    return viewFor(located, screen);
  } catch (error) {
    if (!(error instanceof NoSuchApp) || located.apps.length === 0) throw error;
    throw new GoneApp(error, screen, located.file);
  }
}

/** Why `apps` has no app any more for a phone or browser the lane has, and what to do about it; null while it has one. */
export function goneFrom(config: ProjectConfig, screen: Known): GoneApp | null {
  try {
    viewOn(config, screen);
    return null;
  } catch (error) {
    if (error instanceof GoneApp) return error;
    if (error instanceof NoSuchApp) return null;
    throw error;
  }
}

function has(screens: readonly LaneScreen[]): string {
  return screens.length === 0 ? 'the lane has no phone or browser yet' : `the lane has ${names(screens)}`;
}

/** The refusal of a platform that several apps fit, with the commands that open each in the lane as it is. */
function whichApp(
  located: ProjectConfig,
  platform: ProjectPlatform,
  screens: readonly LaneScreen[],
  error: NoSuchApp,
): NoSuchApp {
  const ups = error.fit.flatMap(app => {
    const there = screensFor(located, app.name, platform, screens);
    return there.length > 1 ? there.map(s => `${CLI} up --on ${s.name}`) : [upEach([app], platform)];
  });
  return new NoSuchApp(error.problem, `run ${ups.join(', or ')}`, '; nothing was changed', error.fit);
}

/** The refusal of a name that is a phone or browser of another project's in the same lane: it is opened from there. */
function openThere(located: ProjectConfig, screen: LaneScreen, file: string): UsageError {
  const { name } = screen;
  if (!fs.existsSync(file)) {
    return new UsageError(
      `${name} was opened with ${file}, which is gone, and this folder's config is ${located.file}; nothing was changed`,
      `run ${CLI} release --on ${name}   (gives ${name} back; the lane keeps the rest)`,
    );
  }
  const there = `run ${commandFrom(path.dirname(file))} up${namedOption(screen)}`;
  const here = located.apps.some(app => app.name === name)
    ? `; for the ${name} of ${located.file}, pick another name: ${CLI} up --on <name> --app ${name}`
    : '';
  return new UsageError(
    `${name} was opened with ${file}, and this folder's config is ${located.file}; nothing was changed`,
    `${there}${here}`,
  );
}

/** Refuses an `up` that names a phone or browser which shows another project's app: its name means it as it is. */
function refuseOthers(located: ProjectConfig, screen: LaneScreen, elsewhere: OpenedElsewhere): void {
  const file = elsewhere(screen, true);
  if (file !== null) throw openThere(located, screen, file);
}

/**
 * The phone or browser an `up` is for, and the config as it goes by it. Without a name it is the project's usual one, or
 * that of the platform or app asked for, which goes by its platform's name or, with `apps`, by its app's. A name the lane
 * has is that one, and is refused when it was opened `elsewhere`; another needs something that says what it is, since it may
 * be a typo, and gives a new one that name.
 */
export function aimUp(
  located: PlatformConfig,
  asked: Asked,
  screens: readonly LaneScreen[],
  elsewhere: OpenedElsewhere = () => null,
): Aim {
  const { on, platform, app } = asked;
  const view = () => {
    if (app !== undefined) return forApp(located, app, platform);
    if (platform === undefined) return located;
    try {
      return forPlatform(located, platform, on);
    } catch (error) {
      if (on !== undefined || !(error instanceof NoSuchApp) || error.fit.length === 0) throw error;
      const own = screens.filter(s => elsewhere(s) === null);
      throw whichApp(located, platform, own, error);
    }
  };
  if (on === undefined) return unnamed(view(), screens, elsewhere);
  const found = findScreen(
    screens.filter(s => s.name === on || elsewhere(s) === null),
    on,
  );
  if (found.kind === 'several') throw whichOne(found.screens, on);
  if (found.kind === 'found') {
    const { screen } = found;
    refuseOthers(located, screen, elsewhere);
    const other = platform !== undefined && platform !== screen.platform ? KIND[platform] : null;
    const otherApp = app !== undefined && app !== appOn(located, screen) ? app : null;
    if (other !== null || otherApp !== null) {
      const runs = other === null && screen.app !== null ? `runs ${screen.app}` : `is ${KIND[screen.platform]}`;
      const asApp = platform === undefined ? undefined : located.apps.find(a => a.name === (app ?? on) && runsOn(a, platform));
      const another = asApp ? `for ${asApp.name} on ${platform ?? ''}, run ${upEach([asApp], platform)}` : 'pick another name';
      throw new UsageError(
        `${screen.name} ${runs}, not ${other ?? otherApp ?? ''}; nothing was changed`,
        `${another}, or run ${CLI} up${namedOption(screen)} for the one that has it`,
      );
    }
    return { name: screen.name, config: viewOn(located, screen), screen: onThere(screen) };
  }
  const kind = PROJECT_PLATFORMS.find(p => p === on);
  if (kind) {
    if (platform !== undefined && platform !== kind) checkName(on, platform);
    return aimUp(located, { platform: kind, app }, screens, elsewhere);
  }
  const listedApp = located.apps.some(a => a.name === on);
  if (listedApp && app !== undefined && app !== on) {
    throw new UsageError(
      `${on} is the name of an app in ${located.file}, so ${app} can't go by it; nothing was changed`,
      'pick another name',
    );
  }
  if (!listedApp && app === undefined && platform === undefined) {
    checkName(on, located.platform);
    throw new UsageError(
      `nothing in this lane is called '${on}': ${has(screens)}; nothing was changed`,
      located.apps.length > 1
        ? `to add a phone or browser by that name, say which app it is for: run ${upEach(located.apps, undefined, on)}`
        : `to add a phone or browser by that name, say what it is: ${CLI} up --platform ${located.platform} --on ${on}`,
    );
  }
  const config = listedApp ? forApp(located, on, platform) : view();
  checkName(on, config.platform);
  return { name: on, config, screen: null };
}

/** The options of the `up` that brings `screen` up again, as short as they can be: none for the project's usual one. */
export function upOptionsFor(
  located: PlatformConfig,
  screen: Known,
  screens: readonly LaneScreen[],
  elsewhere: OpenedElsewhere,
): string {
  try {
    if (aimUp(located, {}, screens, elsewhere).name === screen.name) return '';
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
  }
  return namingOptions(located, screen, screens);
}

/** The options of the `up` that brings `screen` up again by its name, with what it is when the lane has none by that name. */
export function namingOptions(located: PlatformConfig | null, screen: Known, screens: readonly LaneScreen[]): string {
  const { name, platform, app } = screen;
  if (name === platform || screens.some(s => s.name === name)) return namedOption(screen);
  const its = located?.apps.find(a => a.name === (app ?? name));
  const says = its && (its.baseApp?.platform ?? WEB_PLATFORM) === platform;
  return `${says ? '' : ` --platform ${platform}`}${namedOption(screen)}${its && its.name !== name ? ` --app ${its.name}` : ''}`;
}

/** What says which app of `apps` a new phone or browser called `name` is for, where neither its name nor its platform does. */
export function appOption({ apps, appName }: Pick<PlatformConfig, 'apps' | 'appName'>, name: string): string {
  return apps.length > 1 && appName !== null && appName !== name ? ` --app ${appName}` : '';
}

/** The option that names a phone or browser the lane has. */
export function namedOption({ name, platform }: Pick<LaneScreen, 'name' | 'platform'>): string {
  return name === platform ? ` --platform ${platform}` : ` --on ${name}`;
}

/**
 * The lane as one of its phones or browsers sees it: the lane's id, servers and data, and that phone or browser alone. As
 * its own row sees it, the lane is as it is, with its own phone and its own browser.
 */
export function seenFrom<L extends LaneInfo>(
  lane: L,
  { own, row }: { own: boolean; row: Pick<LaneInfo, 'device' | 'browser' | 'ports'> },
): L {
  if (own) return lane;
  const servers = lane.ports.filter(p => !NOT_SERVICES.includes(p.service));
  return { ...lane, device: row.device, browser: row.browser, ports: [...servers, ...row.ports] };
}

/** A lane, or a row of it, without its phone, as it is while that was put away. */
export function withoutItsPhone<L extends LaneInfo>(row: L): L {
  return { ...row, device: null, ports: row.ports.filter(({ service }) => service !== EMULATOR_SERVICE) };
}

/** Whether an `up` for `name` is for what the lane's own row holds, or will: see `Registry.addScreen`. */
export function goesOnOwnRow({ name, config, screen }: Aim, screens: readonly LaneScreen[]): boolean {
  if (screen) return screen.own;
  if (name !== config.platform) return false;
  return name === WEB_PLATFORM || !screens.some(s => s.platform !== WEB_PLATFORM);
}
