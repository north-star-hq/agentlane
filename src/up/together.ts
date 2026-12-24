import fs from 'node:fs';
import { findProjectConfig, type ProjectPlatform } from '../project/config.ts';
import { TOOL } from '../name.ts';
import { oneUp } from '../printed.ts';
import { WEB_PLATFORM } from '../project/schema.ts';
import { resolveOwner, type Owner } from '../registry/owner.ts';
import { databasePath, stateDir } from '../registry/paths.ts';
import { Registry } from '../registry/registry.ts';
import type { LaneScreen } from '../registry/screens.ts';
import { recordCall } from '../registry/touch.ts';
import { resolveFolder } from '../registry-cli.ts';
import { aimUp, openedElsewhere } from './aim.ts';
import { showSameApp } from './apart.ts';
import type { EnvDeps } from './deps.ts';
import { refuseTypeForSeveral, withType } from './phone-type.ts';
import { setupTurns, sideBySide } from './turns.ts';
import { failedOn, locateConfig, releaseLeft, up, type UpOptions, type UpResult } from './up.ts';
import { enterLane, type LaneWaker } from './wake.ts';
import { bringBackBeside, bringBackOwn, failWith } from './waker.ts';

/** One of the phones and browsers an `up` for several brings up. */
export interface UpTarget {
  platform?: ProjectPlatform | undefined;
  on?: string | undefined;
  /** Which of the config's `apps` it is for; absent where its name or platform says so. */
  app?: string | undefined;
}

function optionsOf({ platform, on, app }: UpTarget): string[] {
  const given = { '--platform': platform, '--on': on, '--app': app };
  return Object.entries(given).flatMap(([option, value]) => (value === undefined ? [] : [option, value]));
}

/** The caller's lane as an `up` for several finds it. */
interface Found {
  /** Whether there was one. */
  held: boolean;
  /** Why it could not be brought back, which leaves it parked with all it has; null once it is awake. */
  failure: Error | null;
}

/** What `work` does with the registry of the caller's lane, by whose lane in which folder it is; null with no registry yet. */
async function onRegistry<T>(
  deps: EnvDeps,
  start: string,
  work: (registry: Registry, owner: Owner, worktree: string) => T | Promise<T>,
): Promise<T | null> {
  const dir = stateDir(deps.env);
  if (!fs.existsSync(databasePath(dir))) return null;
  const { processes, ports, clock } = deps;
  const registry = Registry.open({ dir, processes, ports, devices: {}, clock });
  try {
    return await work(registry, resolveOwner(deps.env, processes, deps.selfPid), resolveFolder(start).worktree);
  } finally {
    registry.close();
  }
}

/**
 * Wakes a lane for the `up`s of `names`. What can't come back leaves the rest to go on, as in a lane that is awake: the
 * `up` for it says why, and of one that none is for the caller hears here. Only a lane that can't have its own phone back
 * at all, when one of them is for it, stays parked, since it would lose that phone awake.
 */
function wakerFor(deps: EnvDeps, names: readonly string[]): LaneWaker {
  return async (lane, park, say) => {
    let stays = false;
    const own = async (placed: () => void) => {
      try {
        await bringBackOwn(deps, lane, park, say, { asked: names, placed });
      } catch (error) {
        stays = true;
        throw error;
      }
    };
    const beside = async () => {
      if (!stays) await bringBackBeside(deps, lane, say, { asked: names });
    };
    failWith(await sideBySide([own, beside]));
  };
}

/**
 * Brings the caller's lane back when it is parked, with all it had, once `check` has passed what it has and said which of
 * it, by name, the `up`s are for.
 */
async function wakeLane(
  deps: EnvDeps,
  start: string,
  check: (screens: readonly LaneScreen[]) => readonly string[],
): Promise<Found> {
  const found = await onRegistry(deps, start, async (registry, owner, worktree) => {
    const lane = registry.takeBack(owner, worktree);
    const screens = lane ? registry.screens(lane.id) : [];
    const names = check(screens);
    if (!lane) return { held: false, failure: null };
    const { processes, clock } = deps;
    recordCall(registry.dir, lane, clock.now());
    const entry = { stateDir: registry.dir, processes, clock };
    try {
      await enterLane(entry, lane, registry.parkOf(lane.id), wakerFor(deps, names), line => {
        deps.log(`${TOOL} up: ${line}`);
      });
      return { held: true, failure: null };
    } catch (error) {
      const failure = asError(error);
      const own = screens.find(s => s.own);
      if (own && screens.length > 1) failedOn(failure, own.name);
      return { held: true, failure };
    }
  });
  if (!found) check([]);
  return found ?? { held: false, failure: null };
}

/**
 * Brings up several phones and browsers of one lane side by side, and gives what `end` makes of how each `up` ended, in the
 * order named. They get their places in that order, and the first to get so far runs the setup hook for all. One that
 * fails leaves the others to go on. What the project's config can't bring up is refused before anything starts, and in a
 * project without a config the first `up` ends before the others begin, since it works the config out for them. A lane
 * they made ends with them when none of them left anything in it.
 */
export async function upTogether<T>(
  deps: EnvDeps,
  options: Omit<UpOptions, 'platform' | 'on' | 'app'>,
  targets: readonly UpTarget[],
  end: (target: UpTarget & { name?: string | undefined }, run: () => Promise<UpResult>) => Promise<T>,
): Promise<T[]> {
  const start = options.worktree ?? deps.cwd;
  const known = findProjectConfig(start) !== null;
  let found: Found = { held: true, failure: null };
  /** The names they go by, as the lane is now. */
  let names: string[] = [];
  let had: string[] = [];
  /** For each target, whether another is for the same app: without a config, the first `up` works out one app for all. */
  let paired = targets.map(({ platform }, at) => targets.some((other, i) => i !== at && other.platform === platform));
  const { deviceType: asked } = options;
  const refuseType = (platformOf: (target: UpTarget) => ProjectPlatform | undefined) => {
    if (asked === undefined) return;
    const named = targets.map(target => ({ platform: platformOf(target), options: optionsOf(target) }));
    refuseTypeForSeveral(asked, named, deps.devices);
  };
  refuseType(({ platform }) => platform);
  if (known) {
    const located = locateConfig(start);
    const elsewhere = openedElsewhere(stateDir(deps.env), located);
    found = await wakeLane(deps, start, screens => {
      const aims = new Map(targets.map(target => [target, aimUp(located, target, screens, elsewhere)]));
      refuseType(target => aims.get(target)?.config.platform);
      had = screens.map(({ name }) => name);
      const configs = [...aims.values()].map(aim => aim.config);
      paired = configs.map((config, at) => configs.some((other, i) => i !== at && showSameApp(config, other)));
      for (const aim of asked === undefined ? [] : aims.values()) {
        const { platform } = aim.config;
        withType(aim, platform === WEB_PLATFORM ? undefined : deps.devices[platform], { asked });
      }
      names = [...aims.values()].map(aim => aim.name);
      return names;
    });
  }
  const { held, failure } = found;
  const turns = setupTurns(targets.length);
  const ends = await sideBySide(
    targets.map((target, at) => (next: () => void) => {
      const name = names.indexOf(names[at] ?? '') === at ? names[at] : undefined;
      const begun = known ? { placed: next, waits: next } : {};
      const run = () =>
        failure
          ? Promise.reject(failure)
          : up(deps, { ...options, ...target, ...begun, among: turns[at], pairedBeside: paired[at] ? had : undefined });
      return oneUp(optionsOf(target), () => end({ ...target, name }, run));
    }),
  );
  if (!held) {
    const ended = await onRegistry(deps, start, releaseLeft);
    if (ended !== null) deps.log(`${TOOL} up: released lane ${ended}, which this run made, so the refusal leaves nothing behind`);
  }
  return ends.map(ended => {
    if (ended.status === 'rejected') throw ended.reason;
    return ended.value;
  });
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
