import { CLI } from '../name.ts';
import {
  forApp,
  forPlatform,
  NoSuchApp,
  upEach,
  viewFor,
  type PlatformConfig,
  type ProjectConfig,
  type ProjectPlatform,
} from '../project/config.ts';
import { PROJECT_PLATFORMS, WEB_PLATFORM } from '../project/schema.ts';
import { listed } from '../registry/format.ts';
import { UsageError } from '../registry/refusal.ts';
import { checkName, findScreen, type LaneScreen } from '../registry/screens.ts';
import type { LaneInfo } from '../registry/types.ts';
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
  /** What the lane has by that name; null when this `up` adds it. */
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

function whichOne(some: readonly LaneScreen[], what: string): UsageError {
  return new UsageError(
    `the lane has ${String(some.length)} for ${what}, ${names(some)}; nothing was changed`,
    `name one: ${CLI} up --on ${some[0]?.name ?? ''}`,
  );
}

/** The phone or browser an `up` without a name is for: the lane's own of the view's app and platform, else a new one. */
function unnamed(config: PlatformConfig, screens: readonly LaneScreen[]): Aim {
  const { appName, platform } = config;
  if (config.apps.length === 0 || appName === null) {
    const found = findScreen(screens, platform);
    if (found.kind === 'several') throw whichOne(found.screens, platform);
    if (found.kind === 'found') return { name: found.screen.name, config, screen: found.screen };
    return { name: platform, config, screen: null };
  }
  const there = screens.filter(s => s.platform === platform && appOn(config, s) === appName);
  const screen = there.find(s => s.name === appName) ?? there[0];
  if (screen && (screen.name === appName || there.length === 1)) return { name: screen.name, config, screen };
  if (screen) throw whichOne(there, `${appName} on ${platform}`);
  const taken = (name: string) => screens.some(s => s.name === name);
  const beside = `${appName}-${platform}`;
  const name = [appName, ...(config.apps.some(app => app.name === beside) ? [] : [beside])].find(n => !taken(n));
  if (name === undefined) {
    throw new UsageError(
      `the lane has something else called ${appName} and ${beside}; nothing was changed`,
      `give this one a name of its own: ${CLI} up --platform ${platform} --on <name>`,
    );
  }
  return { name, config, screen: null };
}

/** What to do about a phone or browser whose app the config has no more: it is given back, and the lane is up without it. */
export function goneFix(error: NoSuchApp, { name }: Pick<LaneScreen, 'name'>): string {
  return `run ${CLI} release --on ${name}, which gives ${name} back and keeps the lane; then ${error.fix}`;
}

/** The app of a phone or browser the lane has is not in the config's `apps` any more; its fix gives that one back first. */
export class GoneApp extends NoSuchApp {
  constructor(error: NoSuchApp, screen: Pick<LaneScreen, 'name'>) {
    super(error.problem, goneFix(error, screen), '; nothing was changed');
    this.name = 'GoneApp';
  }
}

/** The config for a phone or browser the lane has; refused, with what to do about it, once its app has left `apps`. */
function viewOn(located: ProjectConfig, screen: Known): PlatformConfig {
  try {
    return viewFor(located, screen);
  } catch (error) {
    if (!(error instanceof NoSuchApp) || located.apps.length === 0) throw error;
    throw new GoneApp(error, screen);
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

/**
 * The phone or browser an `up` is for, and the config as it goes by it. Without a name it is the project's usual one, or
 * that of the platform or app asked for, which goes by its platform's name or, with `apps`, by its app's. A name the lane
 * has is that one; another needs something that says what it is, since it may be a typo, and gives a new one that name.
 */
export function aimUp(located: PlatformConfig, asked: Asked, screens: readonly LaneScreen[]): Aim {
  const { on, platform, app } = asked;
  const view = () => {
    if (app !== undefined) return forApp(located, app, platform);
    return platform === undefined ? located : forPlatform(located, platform, on);
  };
  if (on === undefined) return unnamed(view(), screens);
  const found = findScreen(screens, on);
  if (found.kind === 'several') throw whichOne(found.screens, on);
  if (found.kind === 'found') {
    const { screen } = found;
    const other = platform !== undefined && platform !== screen.platform ? KIND[platform] : null;
    const otherApp = app !== undefined && app !== appOn(located, screen) ? app : null;
    if (other !== null || otherApp !== null) {
      const runs = other === null && screen.app !== null ? `runs ${screen.app}` : `is ${KIND[screen.platform]}`;
      throw new UsageError(
        `${screen.name} ${runs}, not ${other ?? otherApp ?? ''}; nothing was changed`,
        `pick another name, or run ${CLI} up --on ${screen.name} for the one that has it`,
      );
    }
    return { name: screen.name, config: viewOn(located, screen), screen };
  }
  const kind = PROJECT_PLATFORMS.find(p => p === on);
  if (kind) {
    if (platform !== undefined && platform !== kind) checkName(on, platform);
    return aimUp(located, { platform: kind, app }, screens);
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
export function upOptionsFor(located: PlatformConfig, screen: Known, screens: readonly LaneScreen[]): string {
  try {
    if (aimUp(located, {}, screens).name === screen.name) return '';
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

/** Whether an `up` for `name` is for what the lane's own row holds, or will: see `Registry.addScreen`. */
export function goesOnOwnRow({ name, config, screen }: Aim, screens: readonly LaneScreen[]): boolean {
  if (screen) return screen.own;
  if (name !== config.platform) return false;
  return name === WEB_PLATFORM || !screens.some(s => s.platform !== WEB_PLATFORM);
}
