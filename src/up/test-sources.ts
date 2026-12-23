import fs from 'node:fs';
import path from 'node:path';

/** An address on this machine that a test's source names. */
export interface Mention {
  file: string;
  line: number;
  /** The address, or null for one built from values only the running test has. */
  url: string | null;
  /** Whether the source sets it as the tests' baseURL, over the config's. */
  base: boolean;
}

const MAX_FILES = 2000;
const EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const IMPORTED = /(?:\bfrom|\bimport|\brequire\s*\(|\bimport\s*\()\s*(['"])([^'"\n]+)\1/g;
const LOCAL_ADDRESS =
  /\bhttps?:\/\/(?:localhost|[\w.-]+\.localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1?\])(?::(?:(\d+)|\$\{([^}]+)\}))?/gi;
const OWN_BASE = /\bbaseURL\s*:\s*((?:`[^`\n]*`|[^,}`\n])+)/g;
const AFTER_VARIABLE = /process\.env(?:\.(\w+)|\[['"](\w+)['"]\])!?\s*(?:\?\?|\|\|)[^;,]*$/;
const VARIABLE = /\bprocess\.env(?:\.(\w+)|\[['"](\w+)['"]\])/g;
const COMMENT = /^\s*(\/\/|\*|\/\*)/;

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function resolveImport(from: string, specifier: string, roots: readonly string[]): string | null {
  const alias = /^(?:[@~]\/|#)(.+)$/.exec(specifier)?.[1];
  const bases =
    alias !== undefined
      ? roots.map(root => path.join(root, alias))
      : specifier.startsWith('.')
        ? [path.resolve(path.dirname(from), specifier)]
        : [];
  for (const base of bases) {
    const bare = base.replace(/\.[cm]?jsx?$/, '');
    const names = [base, ...EXTENSIONS.map(e => bare + e), ...EXTENSIONS.map(e => path.join(base, `index${e}`))];
    const found = names.find(name => EXTENSIONS.includes(path.extname(name)) && isFile(name));
    if (found) return found;
  }
  return null;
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
    const assigned = new RegExp(`\\b(?:const|let|var)\\s+${text}\\s*(?::[^=\\n]+)?=\\s*([^\\n]+)`).exec(source)?.[1];
    return assigned === undefined ? null : valueOf(assigned, source, env, depth + 1);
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

function mentionsIn(file: string, source: string, env: NodeJS.ProcessEnv): Mention[] {
  const found: Mention[] = [];
  let before = '';
  source.split('\n').forEach((text, index) => {
    const line = index + 1;
    if (COMMENT.test(text)) return;
    for (const match of text.matchAll(LOCAL_ADDRESS)) {
      const [whole, port, expression] = match;
      const variable = AFTER_VARIABLE.exec(text.slice(0, match.index));
      if (variable && (env[variable[1] ?? variable[2] ?? ''] ?? '') !== '') continue;
      const value = expression === undefined ? port : valueOf(expression, source, env);
      const url = expression === undefined ? whole : value === null ? null : whole.replace(/:\$\{.*$/, `:${value ?? ''}`);
      found.push({ file, line, url, base: false });
    }
    for (const match of text.matchAll(VARIABLE)) {
      const value = env[match[1] ?? match[2] ?? ''] ?? '';
      if (/^https?:\/\//.test(value)) found.push({ file, line, url: value, base: false });
    }
    for (const match of text.matchAll(OWN_BASE)) {
      const expression = match[1] ?? '';
      const context = `${before}${text.slice(0, match.index)}`;
      const forTests = context.lastIndexOf('newContext(') <= Math.max(context.lastIndexOf('use('), context.lastIndexOf('extend'));
      if (/^\s*(string|undefined|any|unknown)\b/.test(expression) || /\bbaseURL\b/.test(expression)) continue;
      const url = valueOf(expression.replace(/[)\]]+\s*;?\s*$/, ''), source, env);
      if (forTests || url !== null) found.push({ file, line, url, base: forTests });
    }
    before = `${before.slice(-400)}${text}\n`;
  });
  return found;
}

/**
 * The addresses on this machine that the tests' files, and the project's files they import, name in their source. It
 * misses one built outside those files, or imported through an alias other than `@/`, `~/` and `#`.
 */
export function readMentions(
  files: readonly string[],
  configFile: string | null,
  roots: readonly string[],
  env: NodeJS.ProcessEnv,
): Mention[] {
  const queue = [...new Set(files)];
  const seen = new Set([...queue, ...(configFile === null ? [] : [configFile])]);
  const found: Mention[] = [];
  for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
    let source: string;
    try {
      source = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    found.push(...mentionsIn(file, source, env));
    for (const match of source.matchAll(IMPORTED)) {
      const next = resolveImport(file, match[2] ?? '', roots);
      if (next === null || seen.has(next) || seen.size >= MAX_FILES || next.includes(`${path.sep}node_modules${path.sep}`))
        continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return found;
}
