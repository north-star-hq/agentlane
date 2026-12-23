import fs from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import path from 'node:path';

/** An address that a test's source names. */
export interface Mention {
  file: string;
  line: number;
  /** The address, or null for one built from values only the running test has. */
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
}

const MAX_FILES = 2000;
const EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'];
const IMPORTED = /(?:\bfrom|\bimport|\brequire\s*\(|\bimport\s*\()\s*(['"])([^'"\n]+)\1/g;
const TYPES_ONLY = /\b(?:import|export)\s+type\s[^'"`;]*?\bfrom\s*(['"])[^'"\n]+\1/g;
const ADDRESS = /\b(https?|wss?):\/\/((?:\$\{[^{}]*\}|[^\s'"`/?#\\<>(){}$,;])*)(['"`]?\s*(?:\+|\.concat\b))?/gi;
const LOCAL_HOST = /^(?:localhost|[\w.-]+\.localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1?\])$/i;
const ENDS_IN_A_DOMAIN = /\}(?:\.[\w-]+)*\.(?!localhost\b)[a-z]{2,}(?::\d+)?$/i;
const OWN_REQUEST = /\bhttps?\.(?:request|get)\(\s*(?!['"`\s])/;
const BASE =
  /\bbaseURL\s*:\s*((?:`[^`]*`|[^,}`\n])+)|(?:\b(?:const|let|var)\s+baseURL\b[^=\n]*|(?<!\bthis)\.baseURL\s*)=(?![=>])\s*([^;\n]+)|\basync\s+baseURL\s*(\()/g;
/** A `baseURL` handed on by its own name, and what stands before an object that sets up a context or the tests. */
const HANDED_ON = /[{,]\s*baseURL\s*(?=[,}])/g;
const SETS_UP = /(?:\b(?:newContext|newPage|launchPersistentContext)|\.use|\.extend(?:<[^()]*>)?)\(\s*(?:[^(){}]*,\s*)?$/;
/** How far before an object the call that takes it is looked for. */
const LONGEST_CALL = 300;
const FROM_FIXTURE = /\(\s*\{[^{}()]*\bbaseURL\b[^{}()]*\}[^()]*\)\s*(?::[^={]*)?(?:=>|\{)/;
const FROM_CALLER =
  /\bbaseURL\??\s*:\s*(?:string|any|unknown)\b(?![^=;,)\n]*=)|\((?:[^(){}]*,)?\s*baseURL\s*(?:,[^(){}]*)?\)\s*=>|\bfunction\b[^(){}]*\([^(){}]*\bbaseURL\b|\bbaseURL\s*=>/;
const FROM_CONFIG = /\buse\??\.baseURL\b/;
const WRITTEN = String.raw`(?:'([^'\\\n]*)'|"([^"\\\n]*)"|\`([^\`\\$]*)\`)`;
const OPENING = new RegExp(
  String.raw`\.\s*((?:goto|get|post|put|patch|delete|head|fetch)\(\s*${WRITTEN}\s*[,)]|(add(?:Script|Style)Tag)\(\s*\{(?:(?!\burl\b)[^{}])*\b(?:content|path)\b)`,
  'g',
);
const BOXED = /\bbox\s*:\s*(?!['"`]self\b|false\b)[^{}[\]]*\}\s*,?\s*\]/g;
/** What a boxed fixture does past setting up, or the name of a function that says what it does elsewhere. */
const DOES_MORE =
  /\bawait\s+(?!use\s*\(|[\w.]+\.(?:route|unroute|addInitScript|addCookies|setExtraHTTPHeaders|close)\s*\()|^\[\s*(?!true\b|false\b)[A-Za-z_$][\w.$]*\s*,/;
const AFTER_VARIABLE = /process\.env(?:\.(\w+)|\[['"](\w+)['"]\])!?\s*(?:\?\?|\|\|)[^;,]*$/;
const AFTER_NAME = /(\w+)\s*(?::\s*\w+\s*)?=\s*['"`]?$/;
const VARIABLE = /\bprocess\.env(?:\.(\w+)|\[['"](\w+)['"]\])/g;
const TAKEN_APART = /\{([^{}]*)\}\s*(?::[^=;]*)?=\s*process\.env\b(?!\s*[.[])/g;
const WHOLE_ENVIRONMENT = /\bprocess\.env\b(?!\s*(?:\?\.|\.\w|\[\s*['"]))|\bfrom\s+['"](?:node:)?process['"]/;
const COMMENT = /^\s*(\/\/|\*|\/\*)/;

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

/** The value of a source expression that names an environment variable, a literal or a constant of the same file. */
function valueOf(expression: string, source: string, env: NodeJS.ProcessEnv, depth = 0): string | null {
  for (const part of expression.split(/\?\?|\|\|/)) {
    const text = part.trim().replace(/^\(|[)!;]+$/g, '');
    const variable = /^process\.env(?:\.(\w+)|\[['"](\w+)['"]\])$/.exec(text);
    if (variable) {
      const value = env[variable[1] ?? variable[2] ?? ''];
      if (value === undefined || value === '') continue;
      return value;
    }
    const literal = /^(['"`])([^'"`]*)\1$/.exec(text)?.[2] ?? /^\d+$/.exec(text)?.[0];
    if (literal !== undefined) return filled(literal, source, env, depth);
    if (!/^\w+$/.test(text) || depth > 2) return null;
    const assigned = [...source.matchAll(new RegExp(`\\b(const|let|var)\\s+${text}\\s*(?::[^=\\n]+)?=\\s*([^;\\n]+)`, 'g'))];
    const [only] = assigned;
    return assigned.length === 1 && only?.[1] === 'const' ? valueOf(only[2] ?? '', source, env, depth + 1) : null;
  }
  return null;
}

function filled(template: string, source: string, env: NodeJS.ProcessEnv, depth: number): string | null {
  let text = '';
  let from = 0;
  for (const part of template.matchAll(/\$\{([^}]+)\}/g)) {
    const value = valueOf(part[1] ?? '', source, env, depth + 1);
    if (value === null) return null;
    text += template.slice(from, part.index) + value;
    from = part.index + part[0].length;
  }
  return text + template.slice(from);
}

type Address = Pick<Mention, 'url' | 'away'>;

/**
 * An address by what is written of its host and port, and what follows when the text ends there, where the source may add
 * a port; null for no address.
 */
function addressOf(
  scheme: string,
  written: string,
  added: string | null,
  source: string,
  env: NodeJS.ProcessEnv,
): Address | null {
  const more = added !== null;
  if (written === '') return more ? { url: null, away: false } : null;
  const port = more && written.endsWith(':') ? valueOf(/^\s*[^\s)+,;]+/.exec(added)?.[0] ?? '', source, env) : null;
  const place = filled(`${written}${port !== null && /^\d+$/.test(port) ? port : ''}`, source, env, 0);
  if (place === null) return { url: null, away: ENDS_IN_A_DOMAIN.test(written) };
  const local = LOCAL_HOST.test(place.replace(/^.*@/, '').replace(/:\d*$/, ''));
  const whole = /:\d+$/.test(place) || !(more || place.endsWith(':'));
  return { url: whole || !local ? `${scheme}://${place}` : null, away: !local };
}

/** The variables a source takes out of the environment by name, as `const { APP_URL } = process.env` does. */
function takenApart(source: string): { index: number; names: string[] }[] {
  return [...source.matchAll(TAKEN_APART)].map(match => ({
    index: match.index,
    names: (match[1] ?? '').split(',').flatMap(part => /^\s*(\w+)/.exec(part)?.[1] ?? []),
  }));
}

/** What gives the line that an index of `code` is on. */
function linesOf(code: string): (index: number) => number {
  const ends = [...code.matchAll(/\n/g)].map(match => match.index);
  return index => {
    const at = ends.findIndex(end => end >= index);
    return (at < 0 ? ends.length : at) + 1;
  };
}

/** Where the bracket opens that holds `index`; -1 when none does. */
function openingOf(code: string, index: number, open: '{' | '[', close: '}' | ']'): number {
  let depth = 0;
  for (let at = index; at >= 0; at--) {
    if (code[at] === close) depth++;
    else if (code[at] === open && depth-- === 0) return at;
  }
  return -1;
}

/** A mention as one file shows it: a base may be `set` for others to take, or `handedOn` from where it was set. */
type Found = Mention & { how?: 'set' | 'handedOn' };

/** The bases a source sets for contexts or tests of its own, over the config's. */
function basesIn(file: string, code: string, env: NodeJS.ProcessEnv): Found[] {
  const found: Found[] = [];
  const lineOf = linesOf(code);
  const add = (index: number, url: string | null, how?: Found['how']) =>
    found.push({ file, line: lineOf(index), url, base: true, away: false, ...(how && { how }) });
  const fromCaller = FROM_CALLER.test(code);
  const fromFixture = FROM_FIXTURE.test(code);
  const setsUp = (index: number) => {
    const object = openingOf(code, code[index] === '{' ? index : index - 1, '{', '}');
    return SETS_UP.test(code.slice(Math.max(object - LONGEST_CALL, 0), Math.max(object, 0)));
  };
  const byName = (index: number) => {
    if ((fromCaller || !fromFixture) && setsUp(index)) add(index, null, fromCaller ? undefined : 'handedOn');
  };
  for (const match of code.matchAll(BASE)) {
    const expression = (match[1] ?? match[2] ?? '').trim();
    if (/^(string|undefined|any|unknown)\b/.test(expression) || FROM_CONFIG.test(expression)) continue;
    if (/\.baseURL\b/.test(expression)) add(match.index, null, 'handedOn');
    else if (/\bbaseURL\b/.test(expression)) byName(match.index);
    else {
      const url = valueOf(expression.replace(/[)\]]+\s*;?\s*$/, ''), code, env);
      add(match.index, url, setsUp(match.index) ? undefined : 'set');
    }
  }
  for (const match of code.matchAll(HANDED_ON)) byName(match.index);
  return found;
}

function pathsOpenedIn(file: string, code: string): OpenedPath[] {
  const lineOf = linesOf(code);
  return [...code.matchAll(OPENING)].flatMap((match): OpenedPath[] => {
    const index = match.index + match[0].length - (match[1] ?? '').length;
    const place = { at: `${file}:${String(lineOf(index))}`, column: index - code.lastIndexOf('\n', index - 1) };
    if (match[5] !== undefined) return [{ path: null, ...place }];
    const path = match[2] ?? match[3] ?? match[4] ?? '';
    const base = 'http://base.invalid';
    return URL.canParse(path, base) && new URL(path, base).origin === base ? [{ path, ...place }] : [];
  });
}

function boxedIn(file: string, code: string): Sources['boxed'] {
  return [...code.matchAll(BOXED)].flatMap(match => {
    const fixture = code.slice(Math.max(openingOf(code, match.index, '[', ']'), 0), match.index);
    return DOES_MORE.test(fixture) ? [{ file, line: linesOf(code)(match.index) }] : [];
  });
}

function mentionsIn(file: string, source: string, env: NodeJS.ProcessEnv): Mention[] {
  const found: Mention[] = [];
  const apart = takenApart(source);
  const named = new Set(apart.flatMap(a => a.names));
  const isSet = (name: string | undefined) => (env[name ?? ''] ?? '') !== '';
  const isAddress = (value: string | undefined): value is string => /^(https?|wss?):\/\//.test(value ?? '');
  let at = 0;
  source.split('\n').forEach((text, index) => {
    const start = at;
    at += text.length + 1;
    if (COMMENT.test(text)) return;
    const add = (address: Address) => found.push({ file, line: index + 1, base: false, ...address });
    for (const match of text.matchAll(ADDRESS)) {
      const before = text.slice(0, match.index);
      const variable = AFTER_VARIABLE.exec(before);
      if (variable && isSet(variable[1] ?? variable[2])) continue;
      const name = AFTER_NAME.exec(before)?.[1];
      if (name !== undefined && named.has(name) && isSet(name)) continue;
      const after = text.slice(match.index + match[0].length);
      const added = match[3] !== undefined || (match[2] !== '' && /^['"`]/.test(after)) ? after : null;
      const address = addressOf(match[1] ?? '', match[2] ?? '', added, source, env);
      if (address) add(address);
    }
    const inLine = apart.filter(a => a.index >= start && a.index < at).flatMap(a => a.names);
    const read = [...text.matchAll(VARIABLE)].map(match => match[1] ?? match[2] ?? '');
    const all = WHOLE_ENVIRONMENT.test(text) && !/\}\s*(?::[^=;]*)?=\s*process\.env\b/.test(text) ? Object.keys(env) : [];
    for (const value of [...inLine, ...read, ...all].map(variable => env[variable])) {
      if (isAddress(value)) add({ url: value.replace(/\/\/[^/]*@/, '//'), away: false });
    }
    if (OWN_REQUEST.test(text)) add({ url: null, away: false });
  });
  return found;
}

/**
 * The addresses that the tests' files, and the project's files they import, name in their source. An address that comes
 * from a package, a file the tests read or an answer they get isn't among them.
 */
export function readSources(files: readonly string[], configFile: string | null, env: NodeJS.ProcessEnv): Sources {
  const queue = [...new Set(files)];
  const seen = new Set([...queue, ...(configFile === null ? [] : [configFile])]);
  const imports = new Imports();
  const found: Found[] = [];
  const read: Omit<Sources, 'mentions'> = { opens: [], boxed: [], unfollowed: [] };
  for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
    let source: string;
    try {
      source = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const lines = source.replace(TYPES_ONLY, types => types.replace(/[^\n]/g, ' ')).split('\n');
    const code = lines.map(line => (COMMENT.test(line) ? '' : line)).join('\n');
    found.push(...[...mentionsIn(file, source, env), ...basesIn(file, code, env)].sort((a, b) => a.line - b.line));
    read.opens.push(...pathsOpenedIn(file, code));
    read.boxed.push(...boxedIn(file, code));
    for (const match of code.matchAll(IMPORTED)) {
      const name = match[2] ?? '';
      const next = imports.resolve(file, name);
      if (next === 'not-ours' || (next !== 'nowhere' && seen.has(next.file))) continue;
      if (next === 'nowhere' || seen.size >= MAX_FILES) {
        read.unfollowed.push({ file, line: code.slice(0, match.index).split('\n').length, name });
        continue;
      }
      seen.add(next.file);
      queue.push(next.file);
    }
  }
  const isSet = found.some(mention => mention.how === 'set');
  return { ...read, mentions: found.filter(mention => !(mention.how === 'handedOn' && isSet)) };
}
