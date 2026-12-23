/** How far from an index the bracket around it, or what stands before that bracket, is looked for. */
const NEAR = 300;
const FAR = 5000;
const OPENS: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
/** What stands before the arguments of the calls that take a context's or the tests' options. */
const PLAYWRIGHT_CALL = /\b(?:use|extend|newContext|newPage|launchPersistentContext)\s*(?:<[^()]*>\s*)?$/;
const CALL = /([\w$\])])\s*(?:<[^()]*>\s*)?$/;
/** What stands before a bracket that opens parameters, a condition or the result of a function. */
const NO_CALL = /(?:=>|\b(?:async|if|while|for|switch|catch|function(?:\s+[\w$]+)?))\s*$/;
const GROUPS = /(?:\b(?:return|await|in|of)|\bObject\.\w+)\s*$/;
const BEFORE_OBJECT = /(?:[=(:,[?|&.]|\b(?:return|default|yield))\s*$/;
const DECLARES = /(\bexport\s+)?\b(?:const|let|var)\s+([\w$]+)\s*(?::[^=;]*)?=\s*$/;
const EXPORTS = /(?:\bexport\s+default|\bmodule\.exports\s*=)\s*$/;

/** The variable a value is kept in, by the place of what declares it; `default` is what a file exports without a name. */
export interface Holder {
  name: string;
  exported: boolean;
  at: number;
}

/**
 * Where a value in a source goes: to a call that sets up a Playwright context or tests, as an option of another call, as
 * an argument of one, into a variable, or somewhere the source doesn't show.
 */
export type GivenTo = 'playwright' | 'other' | 'argument' | 'unsaid' | Holder;

/** Where the bracket opens that holds `index`; -1 when none near it does. */
export function openingOf(code: string, index: number, brackets = '([{'): number {
  const closed: string[] = [];
  for (let at = index; at >= 0 && index - at < FAR; at--) {
    const each = code[at] ?? '';
    const opens = OPENS[each];
    if (opens !== undefined && brackets.includes(opens)) closed.push(opens);
    else if (brackets.includes(each) && closed.pop() !== each) return at;
  }
  return -1;
}

/** Where the value at `index` goes; `isOption` for an object that holds a baseURL, or the name of that option itself. */
export function givenTo(code: string, index: number, isOption: boolean): GivenTo {
  let option = isOption;
  for (let at = openingOf(code, index - 1); at >= 0; at = openingOf(code, at - 1)) {
    const before = code.slice(Math.max(at - NEAR, 0), at);
    if (code[at] === '(' && !GROUPS.test(before)) {
      if (NO_CALL.test(before)) return 'unsaid';
      if (PLAYWRIGHT_CALL.test(before)) return 'playwright';
      if (CALL.test(before)) return option || /(?<![.\w$])fetch\s*$/.test(before) ? 'other' : 'argument';
    }
    if (code[at] === '{' && !before.endsWith('$')) {
      if (!BEFORE_OBJECT.test(before)) return 'unsaid';
      option = true;
    }
    const [, exported, name] = DECLARES.exec(before) ?? [];
    if (name !== undefined) return { name, exported: exported !== undefined, at };
    if (EXPORTS.test(before)) return { name: 'default', exported: true, at };
  }
  return 'unsaid';
}

const named = (name: string) => name.replaceAll('$', String.raw`\$`);

/** Where a file uses `name` as a value: not where it is declared or given one, nor as a key or a property of another. */
export function usesOf(name: string): RegExp {
  const own = String.raw`(?:(?<![\w$.'"\x60]|\b(?:const|let|var)\s+)|(?<=\bthis\.|\.{3}))${named(name)}`;
  const isKey = String.raw`(?<!\?\s*${named(name)})\s*\??:`;
  return new RegExp(String.raw`${own}(?![\w$'"\x60]|\s*=(?![=>])|${isKey})`, 'g');
}

/** How often a file gives the variable `name` a value. */
export function timesGiven(name: string, code: string): number {
  return [...code.matchAll(new RegExp(String.raw`(?<![\w$.])${named(name)}\s*(?::[^=;,\n]{0,200})?=(?![=>])`, 'g'))].length;
}

/** A name that a file takes from another file, or from a value of its own when `from` is null. */
export interface Binding {
  /** `*` for every name of the other file. */
  local: string;
  from: string | null;
  /** Its name there: `*` for the whole file, and null for the options of the running test's project. */
  name: string | null;
}

export const BINDS =
  /\b(?:import|export)\s+([^'"`;()=]{1,1000}?)\s*\bfrom\s*['"]([^'"\n]+)['"]|\b(?:const|let|var)\s+([\w$]+|\{[^{}]{1,1000}\})\s*=\s*(?:require|await\s+import)\s*\(\s*['"]([^'"\n]+)['"]|\bexport\s+default\s+([\w$]+)\s*(?:;|\n|$)|\b(?:const|let|var)\s+(\{[^{}]{1,1000}\})\s*=\s*([\w$]+)([\w$.?()]*)/g;

function namesIn(clause: string, from: string | null, whole: string): Binding[] {
  const inside = /\{([^{}]*)\}/.exec(clause)?.[1] ?? '';
  const some = inside.split(',').flatMap((part): Binding[] => {
    const [, name, local = name] = /^\s*(?:type\s+)?([\w$]+)(?:\s*(?:\bas\b|:)\s*([\w$]+))?/.exec(part) ?? [];
    return name === undefined || local === undefined ? [] : [{ local, from, name }];
  });
  const others = clause
    .replace(/\{[^{}]*\}/, '')
    .split(',')
    .flatMap((part): Binding[] => {
      const [, all, local] = /^\s*(\*)?\s*(?:as\s+)?([\w$]+)?\s*$/.exec(part) ?? [];
      return all === undefined && local === undefined ? [] : [{ local: local ?? '*', from, name: all ?? whole }];
    });
  return [...some, ...others];
}

export function bindingOf([, clause, from, held, path, exported, apart, root, rest]: RegExpExecArray): Binding[] {
  if (clause !== undefined) return namesIn(clause, from ?? null, 'default');
  if (held !== undefined) return namesIn(held, path ?? null, '*');
  if (exported !== undefined) return [{ local: 'default', from: null, name: exported }];
  const name = rest?.endsWith('.use') ? null : (root ?? null);
  return namesIn(apart ?? '', null, '*').map(({ local }) => ({ local, from: null, name }));
}
