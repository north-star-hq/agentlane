import fs from 'node:fs';
import { findProjectConfig, type ProjectPlatform } from '../project/config.ts';
import { TOOL } from '../name.ts';
import { oneUp } from '../printed.ts';
import { resolveOwner } from '../registry/owner.ts';
import { databasePath, stateDir } from '../registry/paths.ts';
import { Registry } from '../registry/registry.ts';
import type { LaneScreen } from '../registry/screens.ts';
import { recordCall } from '../registry/touch.ts';
import { resolveFolder } from '../registry-cli.ts';
import { aimUp } from './aim.ts';
import type { EnvDeps } from './deps.ts';
import { setupTurns, sideBySide } from './turns.ts';
import { locateConfig, up, type UpOptions, type UpResult } from './up.ts';
import { enterLane } from './wake.ts';
import { upWaker } from './waker.ts';

/** One of the phones and browsers an `up` for several brings up. */
export interface UpTarget {
  platform?: ProjectPlatform | undefined;
  on?: string | undefined;
}

function optionsOf({ platform, on }: UpTarget): string[] {
  return [...(platform === undefined ? [] : ['--platform', platform]), ...(on === undefined ? [] : ['--on', on])];
}

/** Brings the caller's lane back for `asked` when it is parked, with all it had, once `check` has passed what it has. */
async function wakeLane(
  deps: EnvDeps,
  start: string,
  asked: readonly string[],
  check: (screens: readonly LaneScreen[]) => void,
): Promise<void> {
  const state = stateDir(deps.env);
  if (!fs.existsSync(databasePath(state))) {
    check([]);
    return;
  }
  const owner = resolveOwner(deps.env, deps.processes, deps.selfPid);
  const { processes, clock } = deps;
  const registry = Registry.open({ dir: state, processes, ports: deps.ports, devices: {}, clock });
  try {
    const lane = registry.takeBack(owner, resolveFolder(start).worktree);
    check(lane ? registry.screens(lane.id) : []);
    if (!lane) return;
    recordCall(state, lane, clock.now());
    const tell = (line: string) => {
      deps.log(`${TOOL} up: ${line}`);
    };
    await enterLane({ stateDir: state, processes, clock }, lane, registry.parkOf(lane.id), upWaker(deps), tell, tell, asked);
  } finally {
    registry.close();
  }
}

/**
 * Brings up several phones and browsers of one lane side by side, and gives what `end` makes of how each `up` ended, in the
 * order named. They get their places in that order, and the first to get so far runs the setup hook for all. One that
 * fails leaves the others to go on. What the project's config can't bring up is refused before anything starts, and in a
 * project without a config the first `up` ends before the others begin, since it works the config out for them.
 */
export async function upTogether<T>(
  deps: EnvDeps,
  options: Omit<UpOptions, 'platform' | 'on' | 'app'>,
  targets: readonly UpTarget[],
  end: (target: UpTarget, run: () => Promise<UpResult>) => Promise<T>,
): Promise<T[]> {
  const start = options.worktree ?? deps.cwd;
  const known = findProjectConfig(start) !== null;
  if (known) {
    const located = locateConfig(start);
    const asked = targets.flatMap(({ on, platform }) => on ?? platform ?? []);
    await wakeLane(deps, start, asked, screens => {
      for (const target of targets) aimUp(located, target, screens);
    });
  }
  const turns = setupTurns(targets.length);
  const ends = await sideBySide(
    targets.map((target, at) => (next: () => void) => {
      const begun = known ? { placed: next, waits: next } : {};
      return oneUp(optionsOf(target), () => end(target, () => up(deps, { ...options, ...target, ...begun, among: turns[at] })));
    }),
  );
  return ends.map(ended => {
    if (ended.status === 'rejected') throw ended.reason;
    return ended.value;
  });
}
