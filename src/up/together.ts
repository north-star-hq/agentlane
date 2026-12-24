import fs from 'node:fs';
import { findProjectConfig, type ProjectPlatform } from '../project/config.ts';
import { TOOL } from '../name.ts';
import { oneUp } from '../printed.ts';
import { WEB_PLATFORM } from '../project/schema.ts';
import { resolveOwner, type Owner } from '../registry/owner.ts';
import { databasePath, stateDir } from '../registry/paths.ts';
import { Refusal } from '../registry/refusal.ts';
import { Registry } from '../registry/registry.ts';
import type { LaneScreen } from '../registry/screens.ts';
import { recordCall } from '../registry/touch.ts';
import { resolveFolder } from '../registry-cli.ts';
import { aimUp, openedElsewhere } from './aim.ts';
import { showSameApp } from './apart.ts';
import { onceEach } from './app-data.ts';
import type { EnvDeps } from './deps.ts';
import { insideBringUp } from './exec-up.ts';
import { refuseTypeForSeveral, withType } from './phone-type.ts';
import { anew, setupTurns, sideBySide } from './turns.ts';
import { failedOn, locateConfig, releaseLeft, up, type UpOptions, type UpResult } from './up.ts';
import { enterLane, notBack, type WakeCall } from './wake.ts';
import { NeverRan, upWaker } from './waker.ts';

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
  /** Why no `up` runs for one of those the call names, by its name: each that the lane could not come back with. */
  failures: ReadonlyMap<string, Error>;
  /** What the call was told of those that came back. */
  heard: ReadonlySet<string>;
}

const NOT_PARKED: Omit<Found, 'held'> = { failures: new Map(), heard: new Set() };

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
 * Brings the caller's lane back when it is parked, with all it had, once `check` has passed what it has and said who the
 * `up`s are for.
 */
async function wakeLane(
  deps: EnvDeps,
  start: string,
  check: (screens: readonly LaneScreen[]) => Pick<WakeCall, 'paired'> & { names: readonly string[] },
): Promise<Found> {
  const found = await onRegistry(deps, start, async (registry, owner, worktree) => {
    const lane = registry.takeBack(owner, worktree);
    const screens = lane ? registry.screens(lane.id) : [];
    const call = check(screens);
    if (!lane) return { held: false, ...NOT_PARKED };
    const { processes, clock } = deps;
    recordCall(registry.dir, lane, clock.now());
    const inside = insideBringUp(deps, { state: registry.dir, owner, worktree });
    const entry = { stateDir: registry.dir, processes, clock, inside };
    const failed = new Map<string, unknown>();
    const log = (line: string) => {
      deps.log(`${TOOL} up: ${line}`);
    };
    const heard = new Set<string>();
    /** What `why` stopped the wake with, as the answer for `name`, which says so where the lane has others. */
    const failureOf = (name: string, why: unknown): Error => {
      const answer = why instanceof NeverRan ? notBack(registry.dir, lane, name, why, 'back') : asError(why);
      const failure = answer === why && call.names.length > 1 ? anew(answer) : answer;
      if (screens.length > 1 && screens.some(s => s.name === name)) failedOn(failure, name);
      return failure;
    };
    try {
      await enterLane(entry, lane, registry.parkOf(lane.id), upWaker(deps), log, onceEach(heard, log), {
        ...call,
        inside,
        failed,
      });
    } catch (error) {
      return { held: true, failures: new Map(call.names.map(name => [name, failureOf(name, error)])), heard };
    }
    const isParked = registry.parkOf(lane.id) !== null;
    /** One whose build failed in a lane that is up runs again as its `up`, which has the setup hook run first. */
    const isFinal = (why: unknown) => isParked || why instanceof Refusal || why instanceof NeverRan;
    const final = [...failed].filter(([, why]) => isFinal(why));
    return { held: true, failures: new Map(final.map(([name, why]) => [name, failureOf(name, why)])), heard };
  });
  if (!found) check([]);
  return found ?? { held: false, ...NOT_PARKED };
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
  let found: Found = { held: true, ...NOT_PARKED };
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
      return { names, paired: names.filter((_, at) => paired[at]) };
    });
  }
  const { held, failures, heard } = found;
  const turns = setupTurns(targets.length);
  const ends = await sideBySide(
    targets.map((target, at) => (next: () => void) => {
      const name = names.indexOf(names[at] ?? '') === at ? names[at] : undefined;
      const begun = known ? { placed: next, waits: next } : {};
      const cause = failures.get(names[at] ?? '');
      const run = async () => {
        if (cause) {
          turns[at]?.over();
          throw cause;
        }
        const beside = paired[at] ? had : undefined;
        const result = await up(deps, { ...options, ...target, ...begun, among: turns[at], pairedBeside: beside });
        return withoutHeard(result, heard);
      };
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

/** What an `up` answers, without the loss of data that the call `heard` of as the lane came back. */
function withoutHeard({ signedOut, ...result }: UpResult, heard: ReadonlySet<string>): UpResult {
  const loss = (said: string) => said.split('\n')[0];
  const isNews = signedOut !== undefined && ![...heard].some(said => loss(said) === loss(signedOut));
  return isNews ? { ...result, signedOut } : result;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
