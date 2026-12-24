import path from 'node:path';
import { BROWSER_SESSION_ENV } from '../browser/env.ts';
import { addCommand, isAppFor } from '../driver/add-command.ts';
import {
  chooseScreens,
  isPhone,
  needsNames,
  unchosen,
  UNTOUCHED,
  type CallInWords,
  type Choice,
  type ScreenKind,
} from '../driver/choose.ts';
import { DEVICE_ENV, DEVICES_ENV, ON_ENV, PLATFORM_ENV } from '../hooks/env.ts';
import { CLI, envName } from '../name.ts';
import type { ProjectPlatform } from '../project/config.ts';
import { PROJECT_PLATFORMS, WEB_PLATFORM } from '../project/schema.ts';
import { ALL_ON_NAME, namesIn } from '../on-names.ts';
import { listed, shellQuote } from '../registry/format.ts';
import { NotClaimed, UsageError } from '../registry/refusal.ts';
import { findScreen, type LaneScreen } from '../registry/screens.ts';
import type { Lane } from '../registry/types.ts';
import { namesNoPhone } from './no-phone.ts';
import { withoutSecrets } from './runs.ts';

/** What a command under `exec` asks for by name. */
export interface Named {
  /** What `--on` gave. */
  on: readonly string[];
  platform: ProjectPlatform | undefined;
  /** What `--devices` gave, which only a phone can do. */
  devices: number | undefined;
}

/** The names `--on` gave, separated by commas or each with an `--on` of its own. */
export function parseOn(given: readonly string[] | undefined): string[] {
  return (given ?? []).flatMap(namesIn);
}

/** An `exec` as it is said to run again: what comes before its `--on`, and its command, where no word of it may be secret. */
export interface ExecCall {
  start: string;
  command: string;
}

export function execCall(argv: readonly string[], devices: number | undefined, env: NodeJS.ProcessEnv, cwd: string): ExecCall {
  const shown = withoutSecrets(argv, env, cwd);
  const program = path.basename(argv[0] ?? '');
  return {
    start: `${CLI} exec${devices === undefined ? '' : ` --devices ${String(devices)}`}`,
    command: argv.every((word, i) => word === shown[i])
      ? argv.map(shellQuote).join(' ')
      : `${/^[\w.@+-]+$/.test(program) ? program : '<command>'} ...`,
  };
}

function inWords({ start, command }: ExecCall): CallInWords {
  const say = (on: string) => `${start} --on ${on} -- ${command}`;
  return {
    what: 'exec',
    again: names =>
      names.length === 1 ? names.map(say).join('') : `say which one:\n${names.map(on => `  ${say(on)}`).join('\n')}`,
  };
}

/** The phones and browsers a command is for, in the order named, and whether it was aimed at them by name. */
export interface Aims {
  screens: LaneScreen[];
  /** Whether AGENTLANE_ON tells the command: it was named, or the lane has several. */
  told: boolean;
}

/** The phone or browser of the `exec`, or of the hook of `up`, that this call runs under. */
interface Outer {
  /** The name AGENTLANE_ON gave it; null for the one a lane had when that command started, which needed no name. */
  name: string | null;
  platform: ProjectPlatform | undefined;
  /** What the lane has of it now: none once it was given back, and two where an older agentlane made two of one name. */
  now: LaneScreen[];
}

/** The lane a call is for, with its phones and browsers. */
export interface AimedLane {
  stateDir: string;
  lane: Lane;
  screens: readonly LaneScreen[];
  /** Whether `up` runs this call, in a hook or a resource of the lane. */
  inside: boolean;
  /** Whether a command of an `exec` that still runs on the lane made it. */
  underExec?: boolean;
}

/**
 * What the command this call runs under is for, told by the name and the phone or browser session that command got, and
 * never by a platform's name: the lane may have another of the platform by now. Null when nothing says. A phone that was
 * put away counts as still there.
 */
function outerOf({ lane, screens, underExec = false }: AimedLane, env: NodeJS.ProcessEnv): Outer | null {
  if (env[envName('LANE')] !== lane.id) return null;
  const name = env[ON_ENV] ?? null;
  if (name === null && !underExec) return null;
  const given = env[DEVICES_ENV]?.split(',')[0] ?? env[DEVICE_ENV];
  const phone = given === undefined || namesNoPhone(given) ? null : given;
  const session = env[BROWSER_SESSION_ENV] ?? null;
  const has = (id: string | null, held: readonly (string | null | undefined)[]) => id === null || held.includes(id);
  const same = (screen: LaneScreen) => {
    const { row, state } = screen;
    if (!isPhone(screen)) return has(session, [row.browser?.session]);
    return state === 'put away' || has(phone, [row.device?.id, row.device?.serial]);
  };
  const platform = PROJECT_PLATFORMS.find(p => p === env[PLATFORM_ENV]);
  if (name !== null) return { name, platform, now: screens.filter(s => s.name === name && same(s)) };
  if (phone === null && (given !== undefined || session === null)) return null;
  const kind = screens.filter(s => isPhone(s) === (phone !== null));
  if (kind.some(s => s.state === 'put away')) return null;
  const now = kind.filter(same);
  return { name, platform: now[0]?.platform ?? platform, now };
}

/** Whether a call that names nothing, or a platform alone, is for what the command it runs under is for. */
function isForOuter({ on, platform }: Named, outer: Outer | null): outer is Outer {
  return outer !== null && on.length === 0 && (platform === undefined || platform === (outer.now[0]?.platform ?? outer.platform));
}

function outerGone({ stateDir, lane, screens }: AimedLane, outer: Outer, need: ScreenKind, call: ExecCall): NotClaimed {
  const name = outer.name ?? `the ${outer.platform === 'web' ? 'browser' : 'phone'}`;
  const others = screens.filter(s => need === 'either' || isPhone(s)).map(s => s.name);
  const again = others.length > 0 ? inWords(call).again([...new Set(others)]) : addCommand(stateDir, lane, outer.name);
  return new NotClaimed(
    `this exec runs inside a command for ${name} of lane ${lane.id}, which the lane has given back since; ${UNTOUCHED}`,
    others.length > 0 ? `run that command again, or ${again}` : again,
  );
}

/**
 * Refuses, before anything is brought up or woken, a call that is for what the command it runs under is for, once the lane
 * has given that back. Whether the call is for that, so that a platform it names brings up no other phone.
 */
export function settledByOuter(at: AimedLane, named: Named, env: NodeJS.ProcessEnv, call: ExecCall): boolean {
  const outer = outerOf(at, env);
  if (!isForOuter(named, outer) || outer.name === ALL_ON_NAME) return false;
  if (outer.now.length === 0) throw outerGone(at, outer, named.devices === undefined ? 'either' : 'device', call);
  return outer.name !== null || needsNames(at.screens);
}

/**
 * What a command is for: what `--on` names, or what the `exec` or the hook of `up` it runs under is for, unless
 * `--platform` names another platform, whose only phone or browser it then is. None when nothing says. Refuses a name the
 * lane doesn't have, and one that leaves it open. `inside` what `up` runs, a platform the lane has none of is no mistake.
 */
export function aimsOf(at: AimedLane, named: Named, env: NodeJS.ProcessEnv, call: ExecCall): Aims {
  const { stateDir, lane, screens, inside } = at;
  const { on, platform, devices } = named;
  const need: ScreenKind = devices === undefined ? 'either' : 'device';
  const refuse = (choice: Exclude<Choice, { kind: 'chosen' | 'none' }>) =>
    unchosen(
      choice,
      { id: lane.id, screens, need, takesAll: false },
      inWords(call),
      name => addCommand(stateDir, lane, name),
      name => isAppFor(stateDir, lane, need, name),
    );
  const outer = outerOf(at, env);
  const forOuter = isForOuter(named, outer);
  if (on.includes(ALL_ON_NAME) || (forOuter && outer.name === ALL_ON_NAME)) {
    const names = screens.map(s => s.name).join(',');
    throw new UsageError(
      `exec acts on each phone and browser it is for, so it takes their names and not '${ALL_ON_NAME}'; ${UNTOUCHED}`,
      names === '' ? `${CLI} up` : `${call.start} --on ${names} -- ${call.command}`,
    );
  }
  const several = needsNames(screens);
  if (forOuter) {
    const [screen, ...others] = outer.now;
    if (!screen) throw outerGone(at, outer, need, call);
    if (others.length > 0) throw refuse({ kind: 'several', name: screen.name, fit: outer.now });
    if (devices !== undefined && !isPhone(screen)) throw refuse({ kind: 'unfit', screen });
    const alone = screens.filter(s => isPhone(s) === isPhone(screen)).length === 1;
    if (outer.name === null && alone && platform === undefined) return { screens: [], told: false };
    return { screens: [screen], told: several || (outer.name !== null && !inside) };
  }
  if (on.length === 0 && platform !== undefined) {
    const found = findScreen(screens, platform);
    if (found.kind === 'several') throw refuse({ kind: 'several', name: platform, fit: found.screens });
    const others = screens.filter(s => (s.platform === WEB_PLATFORM) === (platform === WEB_PLATFORM));
    if (found.kind === 'none' && !inside && others.length > 0) {
      throw new NotClaimed(
        `lane ${lane.id} has no ${platform}, only ${listed(others.map(s => s.name))}, and the command did not run`,
        addCommand(stateDir, lane, platform),
      );
    }
    const lost = found.kind === 'found' && found.screen.state === 'lost';
    if (lost && !inside) throw refuse({ kind: 'lost', screen: found.screen });
    return { screens: found.kind === 'found' && !lost ? [found.screen] : [], told: several };
  }
  if (on.length === 0 && devices === undefined) return { screens: [], told: false };
  const choice = chooseScreens(screens, { on, need });
  if (choice.kind === 'none') return { screens: [], told: false };
  if (choice.kind !== 'chosen') throw refuse(choice);
  if (on.length === 0 && choice.screens[0].state === 'running') return { screens: [], told: false };
  if (devices !== undefined && choice.screens.length > 1) {
    const chosen = choice.screens.map(s => s.name);
    throw new UsageError(`exec --devices is for one phone, not ${listed(chosen)}; ${UNTOUCHED}`, inWords(call).again(chosen));
  }
  return { screens: choice.screens, told: on.length > 0 || several };
}
