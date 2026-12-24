import { parseArgs } from 'node:util';
import { systemClock } from './clock.ts';
import { laneOfCaller, screensFor, type Caller } from './driver/caller.ts';
import { needsNames } from './driver/choose.ts';
import { CLI, TOOL } from './name.ts';
import { namesIn } from './on-names.ts';
import { sameCallOn } from './printed.ts';
import { formatTime, listed, shellQuote } from './registry/format.ts';
import { NotClaimed, UsageError } from './registry/refusal.ts';
import { describeWait, Registry } from './registry/registry.ts';
import { sameScreen, screenOnRow, type LaneScreen } from './registry/screens.ts';
import type { CliDeps } from './registry-cli.ts';
import { realServiceSystem } from './services/system.ts';
import { canPutAway } from './up/phone-use.ts';
import { putAway, type PutAway } from './up/put-away.ts';

/** `park --on <name>`: puts one phone of the caller's lane away while the lane stays up. */
export async function runPark(args: string[], deps: CliDeps): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: {
      on: { type: 'string', multiple: true },
      worktree: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });
  if (positionals.length > 0) {
    throw new UsageError(`park takes no ${positionals.join(' ')}`, `${CLI} park --on ${shellQuote(positionals[0] ?? '')}`);
  }
  const on = (values.on ?? []).flatMap(namesIn);
  const caller: Caller = {
    env: deps.env,
    cwd: deps.cwd,
    worktree: values.worktree,
    processes: deps.processes,
    need: on.length === 0 ? 'device' : 'either',
    counts: true,
    on,
    ...(deps.clock ? { clock: deps.clock } : {}),
    ...(deps.selfPid === undefined ? {} : { selfPid: deps.selfPid }),
  };
  const found = laneOfCaller(caller);
  const { lane, screens } = found;
  const phones = screens.filter(canPutAway).map(s => s.name);
  const words = {
    what: 'park',
    again: (names: readonly string[]) => {
      const some = names.flatMap(namesIn).filter(name => phones.includes(name));
      if (some.length > 0) return sameCallOn('park', args, some);
      return `${CLI} status   (what the lane has; only an Android phone can be put away, and it has ${phones.length === 0 ? 'none' : listed(phones)})`;
    },
  };
  const [chosen, ...others] = screensFor(found, { ...caller, words });
  if (others.length > 0) {
    const names = [chosen, ...others].map(s => s.name);
    throw new UsageError(`park is for one phone at a time, not ${listed(names)}; nothing was put away`, words.again(names));
  }
  const say = (line: string) => {
    deps.stderr(`${TOOL}: ${line}\n`);
  };
  const clock = deps.clock ?? systemClock;
  const registry = Registry.open({
    dir: found.stateDir,
    processes: deps.processes,
    ports: deps.ports,
    devices: deps.devices,
    clock,
    onWait: wait => {
      say(describeWait(wait));
    },
  });
  try {
    const done = await registry.inTurn(lane.id, chosen.name, () => {
      const now = screenOnRow(registry.screens(lane.id), chosen);
      const held = registry.rowOf(lane);
      if (!held || !now || !sameScreen(now, chosen)) {
        throw new NotClaimed(
          `${chosen.name} of lane ${lane.id} was given back or changed while this call waited for its turn; nothing was put away`,
          `${CLI} status   (what the lane has now)`,
        );
      }
      return putAway({ ...deps, clock, system: deps.system ?? realServiceSystem }, registry, held, now);
    });
    const name = needsNames(screens) ? chosen.name : null;
    if (values.json) deps.stdout(`${JSON.stringify({ lane: lane.id, on: chosen.name, ...done }, null, 2)}\n`);
    else for (const line of said(done, chosen, lane.id, name, registry.screens(lane.id))) say(line);
    return done.kind === 'put-away' && done.problems.length > 0 ? 1 : 0;
  } finally {
    registry.close();
  }
}

function said(done: PutAway, { name }: LaneScreen, lane: string, on: string | null, screens: readonly LaneScreen[]): string[] {
  const back = `${CLI} look${on === null ? '' : ` --on ${on}`}`;
  if (done.kind === 'away') {
    const since = `since ${formatTime(done.since)}`;
    if (done.with === 'lane')
      return [
        `lane ${lane} is parked ${since}, ${name} with it, so its memory is free already; the lane's next call brings both back`,
      ];
    const alone = done.parked ? `, and lane ${lane} is parked too. The lane comes back without ${name}` : '';
    return [`${name} is put away already, ${since}${alone}; ${back} brings it back`];
  }
  const others = screens.filter(s => s.name !== name && s.state === 'running').map(s => s.name);
  const keeps = `Lane ${lane} keeps ${listed([...others, 'its servers', 'its data'])}`;
  const took = `${(done.ms / 1000).toFixed(1)} s`;
  const went =
    done.stopped === true
      ? `put ${name} away in ${took}: ${done.device} shut down`
      : `${name} is noted as put away after ${took}, but ${done.stopped === null ? `whether ${done.device} shut down could not be read` : `${done.device} did not shut down`}`;
  const isAlone = screens.length === 1;
  const unnamed = isAlone
    ? 'that needs a phone, and any command under exec,'
    : `that needs a phone, and one under exec --on ${name},`;
  const calls = on === null ? unnamed : `with --on ${on}`;
  const how = done.known
    ? 'on the screen it had, unless its emulator could not save that or another lane used it meanwhile. The answer says so then'
    : 'without the screen it had, which could not be read to know it again';
  return [
    ...done.notes,
    `${went}. ${keeps}`,
    `the next call ${calls} brings it back, such as ${back}: ${how}`,
    ...done.problems.map(p => `PROBLEM: ${p}`),
  ];
}
