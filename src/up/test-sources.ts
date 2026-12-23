import fs from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import path from 'node:path';
import { isLoopback, originOf } from './address.ts';
import { BINDS, bindingOf, givenTo, openingOf, timesGiven, usesOf, type Binding, type GivenTo, type Holder } from './given-to.ts';

/** An address that a test's source names. */
export interface Mention {
  file: string;
  line: number;
  /** The address's origin, or null for one built from values only the running test has. */
  url: string | null;
  /** Whether the source sets it as a baseURL, over the config's. */
  base: boolean;
  /** Whether it is written out as an address of another machine. */
  away: boolean;
}

/** A path of baseURL's server that a call opens, by the place Playwright gives the call; null for a tag with no address. */
export interface OpenedPath {
  path: string | null;
  /** The file and line, as `file:line`. */
  at: string;
  column: number;
}

export interface Sources {
  mentions: Mention[];
  /** The calls that open a path written out in full, or add a tag from a file or text. */
  opens: OpenedPath[];
  /** The fixtures whose steps Playwright leaves out of its report since 1.53, as they are boxed, that do more than set up. */
  boxed: { file: string; line: number }[];
  /** The imports whose code wasn't read, as they lead to no file and no installed package. */
  unfollowed: { file: string; line: number; name: string }[];
  /** The file at which reading stopped, as all of them would take too long; null when each was read. */
  cutAt: string | null;
}

/** What reading the files of one run may take: files, characters of one file, and milliseconds of the processor. */
const MOST = { files: 2000, characters: 4_000_000, ms: 5000 };
/** How far from a match the expression it is part of is looked for. */
const NEAR = 300;
const EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'];
const IMPORTED = /(?:\bfrom|\bimport|\brequire\s*\(|\bimport\s*\()\s*(['"])([^'"\n]+)\1/g;
const TYPES_ONLY = /\b(?:import|export)\s+type\s[^'"`;]{0,3000}?\bfrom\s*(['"])[^'"\n]+\1/g;
const ADDRESS = /\b(https?|wss?):\/\/((?:\$\{[^{}]*\}|[^\s'"`/?#\\<>(){}$,;])*)(['"`]?\s*(?:\+|\.concat\b))?/gi;
const ENDS_IN_A_DOMAIN = /\}(?:\.[\w-]+)*\.(?!localhost\b)[a-z]{2,}(?::\d+)?$/i;
const OWN_REQUEST = /\bhttps?\.(?:request|get)\(\s*(?!['"`\s])/g;
/** The name of the option that sets a context's or a test's base, bare or as a string. */
const BASE = /(['"`]?)\bbaseURL\b\1/g;
/** What follows that name where a source gives it a type alone, or a value: a parameter's default, a property's or a variable's. */
const GIVEN =
  /^\s*\]?[?!]?\s*(?::\s*(?:string|undefined|any|unknown)\b[^=,;(){}\n]*(?:=(?![=>])\s*([^;\n]+))?|:\s*((?:`[^`]*`|[^,}`\n])+)|(?:\?\?|\|\||(?<!!))=(?![=>])\s*([^;\n]+))/;
/** What stands before a name given a value there that a caller, or the object it is taken from, may replace. */
const DEFAULT = /(?:[(,]|(?:^|[^>)\s])\s*\{)\s*$/;
const DECLARATION = /\bclass\b[^{}]*\{\s*$|\b(?:const|let|var)\s[^;{}()\n]*$/;
const FROM_FIXTURE = /\(\s*\{[^{}()]{0,1000}\bbaseURL\b[^{}()]{0,1000}\}[^()]{0,300}\)\s*(?::[^={]{0,300})?(?:=>|\{)/;
const FROM_CALLER =
  /\bbaseURL\??\s*:\s*(?:string|any|unknown)\b(?![^=;,)\n]*=)|\((?:[^(){}]*,)?\s*baseURL\s*(?:,[^(){}]*)?\)\s*=>|\bfunction\b[^(){}]{0,300}\([^(){}]{0,1000}\bbaseURL\b|\bbaseURL\s*=>/;
const WRITTEN = String.raw`(?:'([^'\\\n]*)'|"([^"\\\n]*)"|\`([^\`\\$]*)\`)`;
const OPENING = new RegExp(
  String.raw`\.\s*((?:goto|get|post|put|patch|delete|head|fetch)\(\s*${WRITTEN}\s*[,)]|(add(?:Script|Style)Tag)\(\s*\{(?:(?!\burl\b)[^{}]){0,1000}\b(?:content|path)\b)`,
  'g',
);
const BOXED = /\bbox\s*:\s*(?!['"`]self\b|false\b)[^{}[\]]{0,300}\}\s*,?\s*\]/g;
/** What a boxed fixture does past setting up, or the name of a function that says what it does elsewhere. */
const DOES_MORE =
  /\bawait\s+(?!use\s*\(|[\w.]+\.(?:route|unroute|addInitScript|addCookies|setExtraHTTPHeaders|close)\s*\()|^\[\s*(?!true\b|false\b)[A-Za-z_$][\w.$]*\s*,/;
const DECLARED = /\b(const|let|var)\s+(\w+)\s*(?::[^=\n]{1,200})?=(?![=>])(?=\s*([^;\n]{1,300}))/g;
const AFTER_VARIABLE = /process\.env(?:\.(\w+)|\[['"](\w+)['"]\])!?\s*(?:\?\?|\|\|)\s*[^;,\n]*$/;
const AFTER_NAME = /(\w+)\s*(?::\s*\w+\s*)?=\s*['"`]?$/;
/** A use of the environment: the names taken out of all of it, as `const { APP_URL } = process.env` does, else one name. */
const ENVIRONMENT =
  /(?:\{([^{}]*)\}\s*(?::[^=;]{0,200})?=\s*)?\bprocess\.env\b(?:\??\.(\w+)|\[\s*['"](\w+)['"]\s*\])?|\bfrom\s+['"](?:node:)?process['"]/g;
const COMMENT = /^\s*(\/\/|\*|\/\*)/;

class TooMuch extends Error {}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function sourceAt(base: string): string | null {
  const bare = base.replace(/\.[cm]?jsx?$/, '');
  const names = [base, ...EXTENSIONS.map(e => bare + e), ...EXTENSIONS.map(e => path.join(base, `index${e}`))];
  return names.find(name => EXTENSIONS.includes(path.extname(name)) && isFile(name)) ?? null;
}

interface PathMapping {
  base: string;
  paths: Record<string, string[]>;
}

interface TsConfig {
  extends?: string | string[];
  references?: { path: string }[];
  compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> };
}

/** The path aliases of a tsconfig, those it extends and those it refers to, as Playwright itself resolves imports by them. */
function aliasesOf(file: string, seen = new Set<string>()): PathMapping[] {
  if (seen.has(file)) return [];
  seen.add(file);
  let config: TsConfig;
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '$1');
    config = JSON.parse(text.replace(/,(?=\s*[}\]])/g, '')) as TsConfig;
  } catch {
    return [];
  }
  const { baseUrl, paths } = config.compilerOptions ?? {};
  const dir = path.dirname(file);
  const base = path.resolve(dir, baseUrl ?? '.');
  const own = [...(paths ? [{ base, paths }] : []), ...(baseUrl === undefined ? [] : [{ base, paths: { '*': ['*'] } }])];
  const more = [config.extends ?? [], (config.references ?? []).map(r => r.path)].flat().flatMap(name => {
    const at = path.resolve(dir, name);
    return aliasesOf([at, `${at}.json`, path.join(at, 'tsconfig.json')].find(isFile) ?? at, seen);
  });
  return [...own, ...more];
}

function byAlias(specifier: string, mappings: readonly PathMapping[]): string | null {
  for (const { base, paths } of mappings) {
    for (const [pattern, targets] of Object.entries(paths)) {
      const [before = '', after] = pattern.split('*');
      const matches = after === undefined ? specifier === pattern : specifier.startsWith(before) && specifier.endsWith(after);
      if (!matches) continue;
      const part = after === undefined ? '' : specifier.slice(before.length, specifier.length - after.length);
      for (const target of targets) {
        const found = sourceAt(path.resolve(base, target.replace('*', part)));
        if (found) return found;
      }
    }
  }
  return null;
}

function* foldersFrom(file: string): Generator<string> {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    yield dir;
    if (dir === path.dirname(dir)) return;
  }
}

function isDependency(specifier: string, from: string): boolean {
  const name = specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/');
  for (const dir of foldersFrom(from)) {
    try {
      const listed = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as Record<string, object | undefined>;
      if (['dependencies', 'devDependencies', 'peerDependencies'].some(kind => name in (listed[kind] ?? {}))) return true;
    } catch {
      continue;
    }
  }
  return false;
}

/** Where an import leads: a file of the project's, code that isn't the project's or isn't code, or nowhere. */
type Import = { file: string } | 'not-ours' | 'nowhere';

class Imports {
  private readonly mappings = new Map<string, PathMapping[]>();

  resolve(from: string, specifier: string): Import {
    if (isBuiltin(specifier)) return 'not-ours';
    if (/^\.{0,2}\//.test(specifier) || specifier === '.' || specifier === '..') {
      const at = path.resolve(path.dirname(from), specifier);
      return this.ours(sourceAt(at) ?? at);
    }
    const aliased = byAlias(specifier, this.aliasesFor(from));
    if (aliased) return this.ours(aliased);
    try {
      return this.ours(createRequire(from).resolve(specifier));
    } catch (error) {
      const installed = (error as { code?: string }).code === 'ERR_PACKAGE_PATH_NOT_EXPORTED';
      return installed || isDependency(specifier, from) ? 'not-ours' : 'nowhere';
    }
  }

  private ours(file: string): Import {
    if (!isFile(file)) return 'nowhere';
    return /[\\/]node_modules[\\/]/.test(file) || !EXTENSIONS.includes(path.extname(file)) ? 'not-ours' : { file };
  }

  private aliasesFor(from: string): PathMapping[] {
    for (const dir of foldersFrom(from)) {
      const known = this.mappings.get(dir);
      if (known) return known;
      const file = ['tsconfig.json', 'jsconfig.json'].map(name => path.join(dir, name)).find(isFile);
      if (file === undefined) continue;
      const found = aliasesOf(file);
      this.mappings.set(dir, found);
      return found;
    }
    return [];
  }
}

/** One file as it is read, without the lines that are comments. */
interface Source {
  file: string;
  code: string;
  env: NodeJS.ProcessEnv;
  matches: (pattern: RegExp) => Iterable<RegExpExecArray>;
  /** The line and column of an index, each from 1. */
  placeOf: (index: number) => { line: number; column: number };
  /** The expression a constant is declared as; null for a name that isn't one, or is declared twice. */
  constant: (name: string) => string | null;
  /** Where the file gives the variables asked for so far. */
  uses: Map<string, Set<GivenTo>>;
}

function sourceOf(file: string, text: string, env: NodeJS.ProcessEnv, spend: () => void): Source {
  const lines = text.replace(TYPES_ONLY, types => types.replace(/[^\n]/g, ' ')).split('\n');
  const code = lines.map(line => (COMMENT.test(line) ? '' : line)).join('\n');
  function* matches(pattern: RegExp): Generator<RegExpExecArray> {
    for (const match of code.matchAll(pattern)) {
      spend();
      yield match;
    }
  }
  const starts = [0];
  for (let at = code.indexOf('\n'); at >= 0; at = code.indexOf('\n', at + 1)) starts.push(at + 1);
  let constants: Map<string, string | null> | undefined;
  return {
    ...{ file, code, env, matches, uses: new Map<string, Set<GivenTo>>() },
    placeOf: index => {
      let [low, high] = [0, starts.length];
      while (high - low > 1) {
        const middle = (low + high) >> 1;
        if ((starts[middle] ?? 0) <= index) low = middle;
        else high = middle;
      }
      return { line: low + 1, column: index - (starts[low] ?? 0) + 1 };
    },
    constant: name => {
      if (!constants) {
        constants = new Map();
        for (const [, kind, each = '', value = ''] of matches(DECLARED))
          constants.set(each, kind === 'const' && !constants.has(each) ? value : null);
      }
      return constants.get(name) ?? null;
    },
  };
}

/** The value of an expression that names an environment variable, a literal or a constant of the same file. */
function valueOf(expression: string, source: Source, depth = 0): string | null {
  for (const part of expression.split(/\?\?|\|\|/)) {
    const text = part.trim().replace(/^\(|[)!;]+$/g, '');
    const variable = /^process\.env(?:\.(\w+)|\[['"](\w+)['"]\])$/.exec(text);
    if (variable) {
      const value = source.env[variable[1] ?? variable[2] ?? ''];
      if (value === undefined || value === '') continue;
      return value;
    }
    const literal = /^(['"`])([^'"`]*)\1$/.exec(text)?.[2] ?? /^\d+$/.exec(text)?.[0];
    if (literal !== undefined) return filled(literal, source, depth);
    const declared = /^\w+$/.test(text) && depth <= 2 ? source.constant(text) : null;
    return declared === null ? null : valueOf(declared, source, depth + 1);
  }
  return null;
}

function filled(template: string, source: Source, depth: number): string | null {
  let text = '';
  let from = 0;
  for (const part of template.matchAll(/\$\{([^}]+)\}/g)) {
    const value = valueOf(part[1] ?? '', source, depth + 1);
    if (value === null) return null;
    text += template.slice(from, part.index) + value;
    from = part.index + part[0].length;
  }
  return text + template.slice(from);
}

/**
 * An address by what is written of its host and port, and what follows when the text ends there, where the source may add
 * a port; null for no address.
 */
function addressOf(scheme: string, written: string, added: string | null, source: Source): Pick<Mention, 'url' | 'away'> | null {
  const more = added !== null;
  if (written === '') return more ? { url: null, away: false } : null;
  const port = more && written.endsWith(':') ? valueOf(/^\s*[^\s)+,;]+/.exec(added)?.[0] ?? '', source) : null;
  const place = filled(`${written}${port !== null && /^\d+$/.test(port) ? port : ''}`, source, 0);
  if (place === null) return { url: null, away: ENDS_IN_A_DOMAIN.test(written) };
  const away = !isLoopback(place.replace(/^.*@/, ''));
  const whole = /:\d+$/.test(place) || !(more || place.endsWith(':'));
  return { url: whole || away ? originOf(`${scheme}://${place}`) : null, away };
}

/** A mention as one file shows it. */
interface Found extends Mention {
  /** The variable that holds a base. */
  holder?: Holder;
  /** The variable whose baseURL a base is. */
  from?: string;
  /** Only another file can give it to the tests, as its own gives it to other calls. */
  spare?: boolean;
  /** Not an address to judge, but known all the same: the config's own base, a path with no server, or `from`'s again. */
  known?: boolean;
}

/** Where a file gives the value of a variable, by each of its uses. */
function usedFor({ name }: Holder, holdsObject: boolean, source: Source, depth = 0): Set<GivenTo> {
  const key = `${name} ${String(holdsObject)}`;
  const known = source.uses.get(key);
  if (known) return known;
  const goes = new Set<GivenTo>();
  source.uses.set(key, goes);
  if (name === 'default') return goes;
  for (const { 0: use, index } of source.matches(usesOf(name))) {
    const isWhole = holdsObject && !/^\??\./.test(source.code.slice(index + use.length, index + use.length + 2));
    const to = givenTo(source.code, index, isWhole);
    if (typeof to === 'string') goes.add(to);
    else if (depth === 3 || to.exported) goes.add('unsaid');
    else for (const further of usedFor(to, true, source, depth + 1)) goes.add(further);
  }
  return goes;
}

/** Whether the tests may take the base that a variable holds; null when only another file could give it to them. */
function reachesTests(holder: Holder, holdsObject: boolean, isRead: boolean, source: Source): boolean | null {
  const goes = usedFor(holder, holdsObject, source);
  if (goes.has('playwright') || goes.has('unsaid')) return true;
  const isOthers = goes.has('other') && !goes.has('argument');
  if (holder.exported) return isOthers ? null : true;
  return !isRead && !isOthers;
}

/** The variable that an assignment to a baseURL sets; null for the defaults of another client, as axios has them. */
function assigned(before: string, index: number): { holder: Holder; isObject: boolean } | null {
  const [, root, path = ''] = /([\w$]+)((?:\??\.[\w$]+)*)\??[.[]$/.exec(before) ?? [];
  if (path.endsWith('.defaults')) return null;
  const isExports = root === 'exports' || root === 'module';
  const exported = isExports || /\bexport\s+(?:const|let|var)\s+$/.test(before);
  const name = root === undefined || isExports ? 'baseURL' : root;
  return { holder: { name, exported, at: index }, isObject: name !== 'baseURL' };
}

/** The bases a source sets for contexts or tests of its own, over the config's. */
function basesIn(source: Source): Found[] {
  const { file, code, matches, placeOf } = source;
  const found: Found[] = [];
  const add = (index: number, value: string | null, more: Partial<Found> = {}) => {
    const url = value === null ? null : originOf(value);
    found.push({ file, line: placeOf(index).line, url, base: true, away: false, ...more });
  };
  const fromCaller = FROM_CALLER.test(code);
  const fromFixture = FROM_FIXTURE.test(code);
  const byName = (index: number) => {
    const to = givenTo(code, index, true);
    if (typeof to !== 'string') add(index, null, { holder: to, from: 'baseURL', known: true });
    else if (to === 'playwright' && fromCaller) add(index, null);
    else if (to === 'playwright' && !fromFixture) add(index, null, { from: 'baseURL' });
  };
  for (const { 0: name, 1: quote, index } of matches(BASE)) {
    const before = code.slice(Math.max(index - NEAR, 0), index);
    const after = code.slice(index + name.length, index + name.length + NEAR);
    const given = GIVEN.exec(after);
    const value = (given?.[1] ?? given?.[2] ?? given?.[3])?.trim();
    if (value === undefined) {
      if (given === null && (quote !== '' || /^\s*\(\s*\{/.test(after))) add(index, null);
      else if (/[{,]\s*$/.test(before) && /^\s*[,}]/.test(after)) byName(index);
      continue;
    }
    if (/(?:\bthis\.|[^?]\?\s*)$/.test(before)) continue;
    const inherits = /\.baseURL\b/.test(value);
    if (!inherits && /\bbaseURL\b/.test(value)) {
      byName(index);
      continue;
    }
    const isProperty = given?.[2] !== undefined;
    const set = isProperty ? null : assigned(before, index);
    const to = isProperty ? givenTo(code, index, true) : (set?.holder ?? 'other');
    if (to === 'other') continue;
    const written = inherits ? null : valueOf(value.replace(/[)\]]+\s*;?\s*$/, ''), source);
    const known = /\buse\??\.baseURL\b/.test(value) || written?.startsWith('/') === true;
    const from = inherits ? (/([\w$]+)[\w$.?![\]'"]*\.baseURL\b/.exec(value)?.[1] ?? '') : undefined;
    const more = { known, ...(from !== undefined && !known && { from }) };
    if (typeof to === 'string') {
      add(index, written, more);
      continue;
    }
    const reaches = reachesTests(to, set?.isObject ?? true, written !== null && originOf(written) !== null, source);
    const isDefault = !isProperty && DEFAULT.test(before) && !DECLARATION.test(before);
    if (reaches !== false) add(index, written, { ...more, spare: reaches === null, ...(!isDefault && { holder: to }) });
  }
  return found;
}

/** A binding with the file it leads to; null for a value of its own file's. */
type Bound = Binding & { target: string | null };

/** The bases of a run's files by the variables that hold them, through the files that import them. */
class Bases {
  private readonly bindings = new Map<string, Bound[]>();
  private readonly held = new Map<string, boolean>();
  private readonly found: readonly Found[];
  private readonly codes: ReadonlyMap<string, string>;
  private readonly imports: Imports;

  constructor(found: readonly Found[], codes: ReadonlyMap<string, string>, imports: Imports) {
    this.found = found.filter(each => each.base);
    this.codes = codes;
    this.imports = imports;
  }

  /** The mentions to judge: a base that another variable holds is left to that one's mention, once it is found. */
  judged(all: readonly Found[]): Mention[] {
    return all
      .filter(each => !each.known && !(each.spare && !this.isTaken(each)))
      .filter(({ file, from }) => from === undefined || !this.settles(file, from))
      .map(({ file, line, url, base, away }) => ({ file, line, url, base, away }));
  }

  private bindingsOf(file: string): Bound[] {
    const known = this.bindings.get(file);
    if (known) return known;
    const bound = [...(this.codes.get(file) ?? '').matchAll(BINDS)].flatMap(bindingOf).flatMap((binding): Bound[] => {
      if (binding.from === null) return [{ ...binding, target: null }];
      const target = this.imports.resolve(file, binding.from);
      return typeof target === 'string' ? [] : [{ ...binding, target: target.file }];
    });
    this.bindings.set(file, bound);
    return bound;
  }

  private isTaken({ file, holder }: Found): boolean {
    return [...this.codes.keys()].some(other =>
      this.bindingsOf(other).some(({ target, name }) => target === file && (name === '*' || name === holder?.name)),
    );
  }

  private settles(file: string, name: string): boolean {
    const key = `${file}\n${name}`;
    const known = this.held.get(key) ?? this.holds(file, name);
    this.held.set(key, known);
    return known;
  }

  /** Whether each value that `name` has in a file is among the bases found. */
  private holds(file: string, name: string, seen = new Set<string>()): boolean {
    const key = `${file}\n${name}`;
    if (seen.has(key)) return false;
    seen.add(key);
    const code = this.codes.get(file) ?? '';
    if (file.endsWith('.json')) return this.found.some(each => each.file === file);
    if (name === 'this') return !/\bthis\.baseURL\s*=(?!=)/.test(code) && this.holds(file, 'baseURL', seen);
    const own = this.found.filter(each => each.file === file && each.holder?.name === name);
    if (own.length > 0) {
      const given = new Set(own.map(each => each.holder?.at)).size;
      const isWhole = name === 'default' || given >= timesGiven(name, code);
      return isWhole && own.every(({ known, from }) => !known || from === undefined || this.holds(file, from, seen));
    }
    return this.bindingsOf(file).some(({ local, target, name: there }) => {
      if (local !== name && local !== '*') return false;
      if (there === null) return true;
      if (target === null) return this.holds(file, there, seen);
      if (there !== '*') return this.holds(target, there, seen);
      return (local === '*' ? [name] : ['baseURL', 'default']).some(each => this.holds(target, each, seen));
    });
  }
}

function pathsOpenedIn({ file, matches, placeOf }: Source): OpenedPath[] {
  return [...matches(OPENING)].flatMap((match): OpenedPath[] => {
    const { line, column } = placeOf(match.index + match[0].length - (match[1] ?? '').length);
    const place = { at: `${file}:${String(line)}`, column };
    if (match[5] !== undefined) return [{ path: null, ...place }];
    const path = match[2] ?? match[3] ?? match[4] ?? '';
    const base = 'http://base.invalid';
    return URL.canParse(path, base) && new URL(path, base).origin === base ? [{ path, ...place }] : [];
  });
}

function boxedIn({ file, code, matches, placeOf }: Source): Sources['boxed'] {
  const found: Sources['boxed'] = [];
  for (const { index } of matches(BOXED)) {
    const fixture = code.slice(Math.max(openingOf(code, index, '['), 0), index);
    if (DOES_MORE.test(fixture)) found.push({ file, line: placeOf(index).line });
  }
  return found;
}

function mentionsIn(source: Source): Mention[] {
  const { file, code, env, matches, placeOf } = source;
  const found: Mention[] = [];
  const add = (index: number, address: Pick<Mention, 'url' | 'away'>) =>
    found.push({ file, line: placeOf(index).line, base: false, ...address });
  const isSet = (name = '') => (env[name] ?? '') !== '';
  const takenApart = new Set<string>();
  for (const { 1: apart, 2: named, 3: quoted, index } of matches(ENVIRONMENT)) {
    const names = apart?.split(',').flatMap(part => /^\s*(\w+)/.exec(part)?.[1] ?? []);
    const one = named ?? quoted;
    for (const name of one === undefined ? (names ?? []) : []) takenApart.add(name);
    for (const name of one === undefined ? (names ?? Object.keys(env)) : [one]) {
      if (/^(https?|wss?):\/\//.test(env[name] ?? '')) add(index, { url: originOf(env[name] ?? ''), away: false });
    }
  }
  for (const match of matches(ADDRESS)) {
    const end = match.index + match[0].length;
    const before = code.slice(Math.max(match.index - NEAR, 0), match.index);
    const variable = AFTER_VARIABLE.exec(before);
    if (variable && isSet(variable[1] ?? variable[2])) continue;
    const name = AFTER_NAME.exec(before)?.[1];
    if (name !== undefined && takenApart.has(name) && isSet(name)) continue;
    const after = code.slice(end, end + NEAR);
    const added = match[3] !== undefined || (match[2] !== '' && /^['"`]/.test(after)) ? after : null;
    const address = addressOf(match[1] ?? '', match[2] ?? '', added, source);
    if (address) add(match.index, address);
  }
  for (const { index } of matches(OWN_REQUEST)) add(index, { url: null, away: false });
  return found;
}

/**
 * The addresses that the tests' files, and the project's files they import, name in their source. An address that comes
 * from a package, a file the tests read or an answer they get isn't among them. Each of `places` is a file, or a folder
 * that stands for the code below it.
 */
export function readSources(places: readonly string[], configFile: string | null, env: NodeJS.ProcessEnv): Sources {
  const due = new Set(places);
  const imports = new Imports();
  const codes = new Map<string, string>();
  let found: Found[] = [];
  const read: Omit<Sources, 'mentions'> = { opens: [], boxed: [], unfollowed: [], cutAt: null };
  const started = process.cpuUsage();
  const spend = () => {
    const { user, system } = process.cpuUsage(started);
    if (user + system > MOST.ms * 1000 || due.size > MOST.files) throw new TooMuch();
  };
  let at = '';
  try {
    for (at of due) {
      spend();
      const stat = fs.statSync(at, { throwIfNoEntry: false });
      if (stat?.isDirectory()) {
        for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
          const isCode = entry.isDirectory() ? entry.name !== 'node_modules' : /\.[cm]?[jt]sx?$/.test(entry.name);
          if (isCode && !entry.name.startsWith('.')) due.add(path.join(at, entry.name));
        }
      }
      if (!stat?.isFile() || at === configFile) continue;
      if (stat.size > MOST.characters) throw new TooMuch();
      const source = sourceOf(at, fs.readFileSync(at, 'utf8'), env, spend);
      codes.set(at, source.code);
      found = found.concat([...mentionsIn(source), ...basesIn(source)].sort((a, b) => a.line - b.line));
      if (at.endsWith('.json')) continue;
      read.opens = read.opens.concat(pathsOpenedIn(source));
      read.boxed = read.boxed.concat(boxedIn(source));
      for (const match of source.matches(IMPORTED)) {
        const name = match[2] ?? '';
        const next = imports.resolve(at, name);
        if (next === 'nowhere') read.unfollowed.push({ file: at, line: source.placeOf(match.index).line, name });
        else if (next !== 'not-ours') due.add(next.file);
      }
    }
  } catch (error) {
    if (!(error instanceof TooMuch)) throw error;
    read.cutAt = at;
  }
  return { ...read, mentions: new Bases(found, codes, imports).judged(found) };
}
