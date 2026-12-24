import path from 'node:path';
import { addCommand } from '../driver/add-command.ts';
import {
  chooseScreens,
  needsNames,
  unchosen,
  UNTOUCHED,
  type CallInWords,
  type Choice,
  type ScreenKind,
} from '../driver/choose.ts';
import { ON_ENV } from '../hooks/env.ts';
import { CLI, envName } from '../name.ts';
import type { ProjectPlatform } from '../project/config.ts';
import { WEB_PLATFORM } from '../project/schema.ts';
import { ALL_ON_NAME, namesIn } from '../on-names.ts';
import { listed, shellQuote } from '../registry/format.ts';
import { NotClaimed, UsageError } from '../registry/refusal.ts';
import { findScreen, type LaneScreen } from '../registry/screens.ts';
import type { Lane } from '../registry/types.ts';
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

/**
 * What a command is for: what `--on` names, the only phone or browser of `--platform`, or what the `exec` or the hook of
 * `up` it runs under is for. None when nothing says. Refuses a name the lane doesn't have, and one that leaves it open.
 * `inside` what `up` runs, a phone that isn't there yet is no mistake.
 */
export function aimsOf(
  { stateDir, lane, screens, inside }: { stateDir: string; lane: Lane; screens: readonly LaneScreen[]; inside: boolean },
  { on, platform, devices }: Named,
  env: NodeJS.ProcessEnv,
  call: ExecCall,
): Aims {
  const need: ScreenKind = devices === undefined ? 'either' : 'device';
  const refuse = (choice: Exclude<Choice, { kind: 'chosen' | 'none' }>) =>
    unchosen(choice, { id: lane.id, screens, need, takesAll: false }, inWords(call), name => addCommand(stateDir, lane, name));
  if (on.includes(ALL_ON_NAME)) {
    const names = screens.map(s => s.name).join(',');
    throw new UsageError(
      `exec acts on each phone and browser it is for, so it takes their names and not '${ALL_ON_NAME}'; ${UNTOUCHED}`,
      names === '' ? `${CLI} up` : `${call.start} --on ${names} -- ${call.command}`,
    );
  }
  const several = needsNames(screens);
  const outer = env[envName('LANE')] === lane.id ? env[ON_ENV] : undefined;
  if (on.length === 0 && (platform !== undefined || (inside && outer !== undefined))) {
    const name = platform ?? outer ?? '';
    const found = findScreen(screens, name);
    if (found.kind === 'several') throw refuse({ kind: 'several', name, fit: found.screens });
    const others = screens.filter(s => (s.platform === WEB_PLATFORM) === (platform === WEB_PLATFORM));
    if (found.kind === 'none' && !inside && platform !== undefined && others.length > 0) {
      throw new NotClaimed(
        `lane ${lane.id} has no ${platform}, only ${listed(others.map(s => s.name))}, and the command did not run`,
        addCommand(stateDir, lane, platform),
      );
    }
    return { screens: found.kind === 'found' ? [found.screen] : [], told: several };
  }
  const names = on.length === 0 && outer !== undefined ? [outer] : on;
  if (names.length === 0 && devices === undefined) return { screens: [], told: false };
  const choice = chooseScreens(screens, { on: names, need });
  if (choice.kind === 'none') return { screens: [], told: false };
  if (choice.kind !== 'chosen') throw refuse(choice);
  if (names.length === 0 && choice.screens[0].state === 'running') return { screens: [], told: false };
  if (devices !== undefined && choice.screens.length > 1) {
    const chosen = choice.screens.map(s => s.name);
    throw new UsageError(`exec --devices is for one phone, not ${listed(chosen)}; ${UNTOUCHED}`, inWords(call).again(chosen));
  }
  return { screens: choice.screens, told: names.length > 0 || several };
}
