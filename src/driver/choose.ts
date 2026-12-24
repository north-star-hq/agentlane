import { CLI } from '../name.ts';
import { ALL_ON_NAME } from '../on-names.ts';
import { PROJECT_PLATFORMS } from '../project/schema.ts';
import { listed } from '../registry/format.ts';
import { UsageError } from '../registry/refusal.ts';
import { findScreen, sharedName, type LaneScreen, type ScreenState } from '../registry/screens.ts';

/** What a call can act on: a phone, a browser, or either. */
export type ScreenKind = 'device' | 'browser' | 'either';

export interface Asked {
  /** What `--on` gave: names, `all`, or nothing. */
  on: readonly string[];
  need: ScreenKind;
}

export type Choice =
  /** What the call is for, each once. */
  | { kind: 'chosen'; screens: [LaneScreen, ...LaneScreen[]] }
  /** The call names nothing, and more than one fits. */
  | { kind: 'unnamed'; fit: LaneScreen[] }
  /** The lane has nothing of the kind the call needs. */
  | { kind: 'none' }
  | { kind: 'unknown'; name: string }
  /** A name that more than one answers to. */
  | { kind: 'several'; name: string; fit: LaneScreen[] }
  /** A phone where the call needs a browser, or a browser where it needs a phone. */
  | { kind: 'unfit'; screen: LaneScreen }
  /** The phone the lane came back without. */
  | { kind: 'lost'; screen: LaneScreen };

export function isPhone({ platform }: Pick<LaneScreen, 'platform'>): boolean {
  return platform !== 'web';
}

/**
 * Whether the lane has more than one phone or more than one browser. Its calls then need a name wherever more than one
 * fits, and each answer starts with the name it came from. Any other lane's calls need none, one phone beside one
 * browser included. One that was put away counts, and one the lane came back without. One that was given back is no longer
 * in `screens`.
 */
export function needsNames(screens: readonly LaneScreen[]): boolean {
  const phones = screens.filter(isPhone).length;
  return phones > 1 || screens.length - phones > 1;
}

export function fits(screen: Pick<LaneScreen, 'platform'>, need: ScreenKind): boolean {
  return need === 'either' || isPhone(screen) === (need === 'device');
}

/** Which of a lane's phones and browsers a call is for. Every command and tool finds its phone or browser through this. */
export function chooseScreens(screens: readonly LaneScreen[], { on, need }: Asked): Choice {
  const fit = screens.filter(screen => fits(screen, need));
  const [first, ...others] = fit;
  if (on.length === 0) {
    if (!first) return { kind: 'none' };
    if (others.length === 0 || !needsNames(screens)) return { kind: 'chosen', screens: [fit.find(isPhone) ?? first] };
    return { kind: 'unnamed', fit };
  }
  if (on.includes(ALL_ON_NAME)) return first ? { kind: 'chosen', screens: [first, ...others] } : { kind: 'none' };
  const chosen = new Set<LaneScreen>();
  for (const name of on) {
    const found = findScreen(screens, name);
    if (found.kind === 'none') return { kind: 'unknown', name };
    if (found.kind === 'several') return { kind: 'several', name, fit: found.screens };
    if (!fits(found.screen, need)) return { kind: 'unfit', screen: found.screen };
    if (found.screen.state === 'lost') return { kind: 'lost', screen: found.screen };
    chosen.add(found.screen);
  }
  const [one, ...more] = chosen;
  return one ? { kind: 'chosen', screens: [one, ...more] } : { kind: 'none' };
}

export const UNTOUCHED = 'nothing was read or changed';

const IN_WORDS: Record<ScreenState, string> = { running: '', 'put away': ' (put away)', lost: ' (not up)' };

/** Phones and browsers in words, by name. */
export function screenNames(screens: readonly LaneScreen[]): string {
  return listed(screens.map(({ name, state }) => `${name}${IN_WORDS[state]}`));
}

/** What a refusal needs to say what is wrong with a call and how to make it again. */
export interface CallInWords {
  /** The command or tool, as it is typed. */
  what: string;
  /** How to make the same call again for one of `names`. */
  again: (names: readonly string[]) => string;
}

/**
 * The refusal of a call that leaves open which phone or browser it is for, or names one it can't be for: what the lane has,
 * that nothing was touched, and the call to make instead. `add` is the command that gives the lane the one called `name`,
 * or for null what the call needs. `isApp` says whether the project has an app by a name that the call can be for.
 */
export function unchosen(
  choice: Exclude<Choice, { kind: 'chosen' | 'none' }>,
  lane: { id: string; screens: readonly LaneScreen[]; need: ScreenKind; takesAll: boolean },
  { what, again }: CallInWords,
  add: (name: string | null) => string,
  isApp: (name: string) => boolean,
): UsageError {
  const instead = (some: readonly LaneScreen[]) =>
    some.length > 0 ? again([...new Set(some.map(screen => screen.name))]) : add(null);
  const fit = lane.screens.filter(screen => fits(screen, lane.need));
  switch (choice.kind) {
    case 'unnamed': {
      const names = [...new Set(choice.fit.map(screen => screen.name))];
      const [name = '', ...others] = names;
      return (
        (others.length === 0 ? sharedName(lane.id, lane.screens, name) : null) ??
        new UsageError(
          `${what} needs a name here: lane ${lane.id} has ${screenNames(choice.fit)}; ${UNTOUCHED}`,
          again([...names, ...(lane.takesAll ? [ALL_ON_NAME] : [])]),
        )
      );
    }
    case 'several':
      return (
        sharedName(lane.id, lane.screens, choice.name) ??
        new UsageError(
          `lane ${lane.id} has more than one for '${choice.name}': ${screenNames(choice.fit)}; ${UNTOUCHED}`,
          instead(choice.fit),
        )
      );
    case 'unfit':
      return new UsageError(
        `${choice.screen.name} is a ${isPhone(choice.screen) ? 'phone' : 'browser'}, and this ${what} needs a ${isPhone(choice.screen) ? 'browser' : 'phone'}; ${UNTOUCHED}`,
        instead(fit),
      );
    case 'lost': {
      const { name } = choice.screen;
      return new UsageError(
        `lane ${lane.id} came back without ${name}; ${UNTOUCHED}`,
        `${add(name)}; or ${CLI} release --on ${name}   (goes on without it)`,
      );
    }
    case 'unknown': {
      const { name } = choice;
      const has = lane.screens.length > 0 ? `it has ${screenNames(lane.screens)}` : 'it has none now';
      const platform = PROJECT_PLATFORMS.find(p => p === name);
      const adds = platform !== undefined && fits({ platform }, lane.need);
      return new UsageError(
        `lane ${lane.id} has no phone or browser called '${name}': ${has}; ${UNTOUCHED}`,
        adds || isApp(name) ? add(name) : instead(fit),
      );
    }
  }
}
