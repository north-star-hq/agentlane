import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { tryLock, unlock } from '../driver/lock.ts';
import { CLI, CONFIG_FILE, TOOL } from '../name.ts';
import { findProjectConfig } from '../project/config.ts';
import type { ProjectPlatform } from '../project/config.ts';
import { identityOf, type ProcessIdentity } from '../processes.ts';
import { formatAge, formatTime } from '../registry/format.ts';
import { describeOwner, ownerKey, type Owner } from '../registry/owner.ts';
import { NotClaimed, Refusal } from '../registry/refusal.ts';
import { Registry } from '../registry/registry.ts';
import type { EnvDeps } from './deps.ts';
import { up, UP_WAIT_MS, type UpResult } from './up.ts';
import { LANE_WAIT_MS } from './wake.ts';

/** Whose lane, in which folder, under which state folder. */
export interface LaneSeat {
  state: string;
  owner: Owner;
  worktree: string;
}

export interface ExecUpOptions {
  platform: ProjectPlatform | undefined;
  app: boolean;
}

const TURN_POLL_MS = 250;

const bringing = new Map<string, Promise<unknown>>();

function seatKey(seat: LaneSeat): string {
  return `${ownerKey(seat.owner)}\0${seat.worktree}`;
}

function turnFile(seat: LaneSeat): string {
  const hash = createHash('sha256').update(seatKey(seat)).digest('hex').slice(0, 32);
  return path.join(seat.state, 'exec-up', `${hash}.lock`);
}

function oneAtATime<T>(key: string, work: () => Promise<T>): Promise<T> {
  const before = bringing.get(key) ?? Promise.resolve();
  const next = before.then(work, work);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  bringing.set(key, settled);
  void settled.then(() => {
    if (bringing.get(key) === settled) bringing.delete(key);
  });
  return next;
}

function holdsLane(deps: EnvDeps, seat: LaneSeat): boolean {
  const registry = Registry.open({
    dir: seat.state,
    processes: deps.processes,
    ports: deps.ports,
    devices: deps.devices,
    clock: deps.clock,
  });
  try {
    return registry.takeBack(seat.owner, seat.worktree) !== null;
  } finally {
    registry.close();
  }
}

function stillBringingUp(seat: LaneSeat, holder: ProcessIdentity | undefined, since: number, waitedMs: number): Refusal {
  const pid = holder?.pid;
  return new Refusal(
    'lane-busy',
    `another ${TOOL} exec has been bringing up this folder's lane for ${formatAge(waitedMs)}`,
    [
      {
        who: `a process bringing the lane up (pid ${String(pid ?? 'unknown')})`,
        folder: seat.worktree,
        since: formatTime(since),
      },
    ],
    [
      `retry the same ${TOOL} command once it finishes`,
      `${CLI} status   (the lane, and its last action)`,
      ...(pid === undefined
        ? []
        : [`kill ${String(pid)}   (only if that process is hung; the next exec then brings the lane up)`]),
    ],
  );
}

/** Takes this seat's turn to bring up its lane, waiting while another live process has it. */
async function takeTurn(deps: EnvDeps, seat: LaneSeat): Promise<() => void> {
  const file = turnFile(seat);
  const me = identityOf(deps.processes, process.pid);
  if (!me) throw new Error(`ps could not read this process's start time (pid ${String(process.pid)})`);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const started = deps.clock.now();
  let announced = false;
  for (;;) {
    const attempt = tryLock(file, me, deps.processes);
    if (attempt.acquired) {
      return () => {
        unlock(file, me);
      };
    }
    const waited = deps.clock.now() - started;
    if (waited >= LANE_WAIT_MS) throw stillBringingUp(seat, attempt.holder, started, waited);
    if (!announced) {
      const by = attempt.holder ? ` (pid ${String(attempt.holder.pid)})` : '';
      deps.log(`${TOOL} exec: another ${TOOL} exec${by} is bringing up this folder's lane; waiting for it`);
      announced = true;
    }
    await deps.clock.sleep(deps.pollMs ?? TURN_POLL_MS);
  }
}

/**
 * For a call that found its lane: waits while another exec is still bringing that lane up, so no command runs in a
 * lane before its `up` ends. True when it waited.
 */
export async function waitForBringUp(deps: EnvDeps, seat: LaneSeat): Promise<boolean> {
  const key = seatKey(seat);
  if (!bringing.has(key) && !fs.existsSync(turnFile(seat))) return false;
  await oneAtATime(key, async () => {
    (await takeTurn(deps, seat))();
  });
  return true;
}

/**
 * For `exec` by a caller that holds no lane in its folder: brings the lane up as `up` would, with up's defaults, and
 * returns what `up` returned. Calls by one owner in one folder take turns, so two at once bring up one lane: null when
 * the lane is there by the time this call's turn comes. With no config to bring a lane up from, refuses as exec always
 * has without a lane.
 */
export async function upForExec(deps: EnvDeps, seat: LaneSeat, options: ExecUpOptions): Promise<UpResult | null> {
  if (findProjectConfig(deps.cwd) === null) {
    throw new NotClaimed(
      `${describeOwner(seat.owner)} holds no lane in ${seat.worktree}, and there is no ${CONFIG_FILE} in ${deps.cwd} or the folders above it to bring one up from`,
      `${CLI} claim   (a lane with no config), or write ${CONFIG_FILE} ('${CLI} schema' prints its JSON Schema) and run exec again`,
    );
  }
  return oneAtATime(seatKey(seat), async () => {
    const done = await takeTurn(deps, seat);
    try {
      if (holdsLane(deps, seat)) return null;
      return await up(deps, {
        platform: options.platform,
        app: options.app,
        setup: true,
        cacheMode: 'use',
        waitMs: UP_WAIT_MS,
      });
    } finally {
      done();
    }
  });
}
