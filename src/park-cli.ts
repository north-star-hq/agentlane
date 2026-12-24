import { parseArgs } from 'node:util';
import { systemClock } from './clock.ts';
import { laneOfCaller, screensFor, type Caller } from './driver/caller.ts';
import { needsNames } from './driver/choose.ts';
import { CLI, TOOL } from './name.ts';
import { namesIn } from './on-names.ts';
import { sameCallOn } from './printed.ts';
import { formatTime, listed, shellQuote } from './registry/format.ts';
import { UsageError } from './registry/refusal.ts';
import { describeWait, Registry } from './registry/registry.ts';
import type { LaneScreen } from './registry/screens.ts';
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
  const caller: Caller = {
    env: deps.env,
    cwd: deps.cwd,
    worktree: values.worktree,
    processes: deps.processes,
    need: 'device',
    counts: true,
    on: (values.on ?? []).flatMap(namesIn),
    ...(deps.clock ? { clock: deps.clock } : {}),
    ...(deps.selfPid === undefined ? {} : { selfPid: deps.selfPid }),
  };
  const found = laneOfCaller(caller);
  const { lane, screens } = found;
  const phones = screens.filter(canPutAway).map(s => s.name);
  const words = {
    what: 'park',
    again: (names: readonly string[]) => {
      const some = names.filter(name => phones.includes(name));
      return sameCallOn('park', args, some.length > 0 ? some : names);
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
      const now = registry.screens(lane.id).find(s => s.row.id === chosen.row.id && s.name === chosen.name);
      const tools = { ...deps, clock, system: deps.system ?? realServiceSystem };
      return putAway(tools, registry, registry.rowOf(lane) ?? lane, now ?? chosen);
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
    return done.with === 'lane'
      ? [`lane ${lane} is parked ${since}, ${name} with it, so its memory is free already; the lane's next call brings both back`]
      : [`${name} is put away already, ${since}; ${back} brings it back`];
  }
  const others = screens.filter(s => s.name !== name && s.state === 'running').map(s => s.name);
  const keeps = [...others, 'its servers', 'its data'];
  const how = done.saved
    ? 'on the same screen, unless another lane uses that emulator first'
    : "as up leaves it, since it didn't answer adb and its screen can't be known again";
  return [
    ...done.notes,
    `put ${name} away in ${(done.ms / 1000).toFixed(1)} s: ${done.device} ${done.saved ? 'saved its screen and ' : ''}shut down. Lane ${lane} keeps ${listed(keeps)}`,
    `the next call ${on === null ? 'that needs a phone' : `with --on ${on}`} brings it back, such as ${back}: ${how}`,
    ...done.problems.map(p => `PROBLEM: ${p}`),
  ];
}
