import fs from 'node:fs';
import path from 'node:path';
import { BIN, TOOL } from '../name.ts';
import { foldersInRepository, readText } from '../project/worktree.ts';
import { shellQuote } from '../registry/format.ts';
import type { Agent } from '../registry/owner.ts';
import { codexHome } from '../registry/owner.ts';
import { jsonObjectAt } from './claude-plugin.ts';
import { AGENT_NAMES } from './detect.ts';
import { fetchCommand } from './skills.ts';
import { outlineToml } from './toml.ts';

const END = `<!-- ${TOOL}:end -->`;

/** What init writes in the instructions file an agent reads at the start of every session. */
export const NOTE = `<!-- ${TOOL}:start (init rewrites this note, so write your own text outside it) -->

## Running the app

Run this project's app and its servers through ${TOOL}, from this folder, so sessions that work at the same time don't share a port, a browser or a device. In a fresh worktree, install the project's packages first.

- \`${BIN} up\` starts the app and says what to do next.
- \`${BIN} exec -- <command>\` runs a test or a script against it.
- \`${BIN} release\` stops it when you're done.

\`${fetchCommand('dev-loop', BIN)}\` prints the rest.

${END}`;

const START = `<!-- ${TOOL}:start\\b[^>]*-->`;
const BLOCK = new RegExp(`${START}(?:(?!${START})[^])*?${END}`, 'g');
const MARKER = new RegExp(`${START}|${END}`);

/** `text` without its characters from `start` to `end`, nor the line break after them where they are whole lines. */
function without(text: string, start: number, end: number): string {
  const after = text.slice(end);
  const wholeLines = start === 0 || text[start - 1] === '\n';
  return text.slice(0, start) + (wholeLines ? after.replace(/^\r?\n/, '') : after);
}

/**
 * `text` with one copy of the note, where it already stands or at the end, or with none when `wanted` is false. All of
 * the person's own text stays as it is, blank lines around a note taken out included. Null when one of the note's
 * markers lacks the other, so where the note ends can't be told.
 */
export function withNote(text: string, wanted: boolean): string | null {
  if (MARKER.test(text.replace(BLOCK, ''))) return null;
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const note = NOTE.replaceAll('\n', newline);
  const [first, ...others] = [...text.matchAll(BLOCK)];
  let out = text;
  for (const { index, 0: block } of (wanted || !first ? others : [first, ...others]).reverse())
    out = without(out, index, index + block.length);
  if (!wanted) return out;
  if (first) return out.slice(0, first.index) + note + out.slice(first.index + first[0].length);
  const gap = text === '' || text.endsWith(newline.repeat(2)) ? '' : text.endsWith(newline) ? newline : newline.repeat(2);
  return `${text}${gap}${note}${newline}`;
}

const SHARED = 'AGENTS.md';
const CLAUDE_FILES = ['CLAUDE.md', '.claude/CLAUDE.md'];

function exists(root: string, file: string): boolean {
  return fs.existsSync(path.join(root, file));
}

function sameFile(root: string, a: string, b: string): boolean {
  return exists(root, a) && exists(root, b) && fs.realpathSync(path.join(root, a)) === fs.realpathSync(path.join(root, b));
}

/** Whether an instructions file brings in another with an `@path` import, outside code and comments. */
function imports(root: string, file: string, other: string): boolean {
  const from = path.join(root, file);
  const text = readText(from).replace(/^(```|~~~)[^]*?^\1|`[^`\n]*`|<!--[^]*?-->/gm, '');
  return [...text.matchAll(/(?:^|\s)@(\S+)/g)].some(m => path.resolve(path.dirname(from), m[1] ?? '') === path.join(root, other));
}

/**
 * The file Codex reads where there is no AGENTS.md: the first of `project_doc_fallback_filenames` that exists, or would
 * once init creates `created`. Codex reads one file for each folder, so an AGENTS.md created beside it would hide it.
 * https://learn.chatgpt.com/docs/agent-configuration/agents-md
 */
function codexFallback(root: string, env: NodeJS.ProcessEnv, created?: string): string | null {
  for (const config of [path.join(root, '.codex', 'config.toml'), path.join(codexHome(env), 'config.toml')]) {
    try {
      const names = outlineToml(readText(config)).keys.find(k => k.path.join('.') === 'project_doc_fallback_filenames');
      const listed = [...(names?.value ?? '').matchAll(/"([^"]+)"|'([^']+)'/g)].map(m => m[1] ?? m[2] ?? '');
      const found = listed.find(name => name === created || exists(root, name));
      if (found !== undefined) return found;
    } catch {
      continue;
    }
  }
  return null;
}

/** Whether a folder above `root` in its repository has one of these files. */
function above(root: string, files: readonly string[]): boolean {
  return foldersInRepository(root)
    .slice(1)
    .some(dir => files.some(file => exists(dir, file)));
}

/** The files Gemini CLI reads in a project: GEMINI.md, unless the project's settings name others. */
function geminiFiles(root: string): string[] {
  const settings = jsonObjectAt(path.join(root, '.gemini', 'settings.json'));
  const named = (settings?.context as { fileName?: unknown } | undefined)?.fileName;
  const names = (Array.isArray(named) ? named : [named]).filter(name => typeof name === 'string');
  return names.length > 0 ? names : ['GEMINI.md'];
}

/** What these agents read beside AGENTS.md in a project's folder. */
const ALSO_READ: Record<'cursor' | 'copilot' | 'antigravity', readonly string[]> = {
  // https://docs.grok.com/build/features/project-rules
  cursor: ['AGENT.md', 'CLAUDE.md'],
  // https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-custom-instructions
  copilot: [...CLAUDE_FILES, 'GEMINI.md'],
  // https://antigravity.google/docs/rules
  antigravity: ['GEMINI.md'],
};

/**
 * The instructions file of the project that some agent stops reading once init creates `file`; null when there is none.
 * A file that holds nothing but the note doesn't count.
 *
 * OpenCode and Amp read a folder's CLAUDE.md only while it has no AGENTS.md, Zed reads the first it finds of AGENT.md,
 * AGENTS.md, CLAUDE.md and GEMINI.md, and Claude Code reads AGENTS.md only while there is no CLAUDE.md in the folder or
 * above it. https://opencode.ai/docs/rules https://ampcode.com/docs/customize/agents-md
 * https://zed.dev/docs/ai/instructions https://code.claude.com/docs/en/memory#agents-md
 */
function hiddenBy(file: string, root: string, env: NodeJS.ProcessEnv): string | null {
  const own = (name: string) => exists(root, name) && withNote(readText(path.join(root, name)), false)?.trim() !== '';
  const fallback = exists(root, SHARED) ? null : codexFallback(root, env);
  const codex = fallback !== null && (file === SHARED || codexFallback(root, env, file) !== fallback) ? [fallback] : [];
  switch (file) {
    case SHARED:
      return [...codex, 'AGENT.md', 'CLAUDE.md', 'GEMINI.md'].find(own) ?? null;
    case 'CLAUDE.md':
      if (!above(root, CLAUDE_FILES) && (own(SHARED) || above(root, [SHARED]))) return SHARED;
      return [...codex, ...(exists(root, SHARED) || exists(root, 'AGENT.md') ? [] : ['GEMINI.md'])].find(own) ?? null;
    default:
      return codex.find(own) ?? null;
  }
}

/** Where a note goes, and the files that must hold none because they bring that one in. */
interface Home {
  file: string;
  without: string[];
}

function ownOrShared(root: string, own: readonly string[], shared: string, otherwise: string): Home {
  const here = own.filter(file => exists(root, file));
  const without = here.filter(file => imports(root, file, shared) && !sameFile(root, file, shared));
  if (without.length > 0 || here.some(file => sameFile(root, file, shared))) return { file: shared, without };
  return { file: here[0] ?? otherwise, without: [] };
}

function homeOf(agent: Agent, root: string, env: NodeJS.ProcessEnv): Home {
  const fallback = exists(root, SHARED) ? null : codexFallback(root, env);
  const shared = fallback ?? SHARED;
  switch (agent) {
    case 'claude': {
      const created = [...(above(root, CLAUDE_FILES) ? [] : [SHARED]), 'CLAUDE.md'];
      const harmless = created.find(file => exists(root, file) || hiddenBy(file, root, env) === null);
      return ownOrShared(root, CLAUDE_FILES, shared, harmless ?? created[0] ?? SHARED);
    }
    case 'gemini': {
      const files = geminiFiles(root);
      if (files.includes(shared) && exists(root, shared)) return { file: shared, without: [] };
      return ownOrShared(root, files, shared, files[0] ?? 'GEMINI.md');
    }
    case 'codex':
      return { file: shared, without: [] };
    case 'cursor':
    case 'copilot':
    case 'antigravity':
      return { file: [SHARED, ...ALSO_READ[agent]].find(file => exists(root, file)) ?? SHARED, without: [] };
  }
}

export interface NotePlace {
  /** Relative to the project, with links followed. */
  file: string;
  agent: Agent;
  wanted: boolean;
}

export interface NotePlaces {
  places: NotePlace[];
  /** What init leaves alone, for the person to read. */
  left: string[];
}

/** Whether something has this name, a link that leads nowhere included. */
function taken(at: string): boolean {
  try {
    fs.lstatSync(at);
    return true;
  } catch {
    return false;
  }
}

/** The file behind an instructions file's name, or why init doesn't write there. */
function follow(root: string, file: string): { file: string } | { left: string } {
  const at = path.join(root, file);
  let there = at;
  while (!taken(there)) there = path.dirname(there);
  const kind = there === at ? 'file' : 'folder';
  const name = path.relative(root, there);
  if (!fs.existsSync(there)) return { left: `${name} is a link to a ${kind} that doesn't exist` };
  if (there !== at && !fs.statSync(there).isDirectory()) return { left: `${name} is not a folder` };
  const real = path.join(fs.realpathSync(there), path.relative(there, at));
  const inside = path.relative(root, real);
  if (inside.startsWith('..') || path.isAbsolute(inside)) return { left: `${file} leads to ${real}, outside ${root}` };
  if (fs.statSync(real, { throwIfNoEntry: false })?.isFile() === false) return { left: `${file} is not a file` };
  return { file: inside };
}

/** The command that makes `name`, which nothing in the project has yet, a link to `file`. `ln -s` replaces nothing. */
function linkCommand(root: string, name: string, file: string): string {
  const at = path.join(root, name);
  const dir = path.dirname(at);
  const target = shellQuote(path.relative(dir, path.join(root, file)));
  return `${fs.existsSync(dir) ? '' : `mkdir -p ${shellQuote(dir)} && `}ln -s ${target} ${shellQuote(at)}`;
}

/** What an agent without the note misses, and how its person can give it one: `name`, which it reads, becomes a link to `file`. */
function withoutNote(root: string, who: string, file: string, name: string): string {
  const misses = `gets the skills and no note, so a new session of ${who} won't know to run the app through ${TOOL} until someone tells it`;
  const followed = follow(root, name);
  return 'left' in followed
    ? `${misses}. ${followed.left}: once that is put right, run init again`
    : `${misses}. To change that, if the person you work for agrees, run this and then init again: ${linkCommand(root, followed.file, file)}`;
}

export function notePlaces(root: string, agents: readonly Agent[], env: NodeJS.ProcessEnv): NotePlaces {
  const places: NotePlace[] = [];
  const left = new Set<string>();
  for (const agent of agents) {
    const home = homeOf(agent, root, env);
    const hidden = exists(root, home.file) ? null : hiddenBy(home.file, root, env);
    if (hidden !== null) {
      left.add(
        `${AGENT_NAMES[agent]} doesn't read the project's ${hidden}, and a new ${home.file} would hide that file from other agents. ${AGENT_NAMES[agent]} ${withoutNote(root, 'it', hidden, home.file)}`,
      );
      continue;
    }
    if (agent === 'cursor' && home.file !== SHARED)
      left.add(
        `Grok Build's terminal program reads the note in ${home.file}. Its app doesn't read that file: it ${withoutNote(root, 'the app', home.file, SHARED)}`,
      );
    for (const [file, wanted] of [[home.file, true] as const, ...home.without.map(f => [f, false] as const)]) {
      const followed = follow(root, file);
      if ('file' in followed) places.push({ file: followed.file, agent, wanted });
      else if (wanted)
        left.add(
          `${followed.left}, so ${TOOL}'s note isn't in it, and a new session that reads it won't know to run the app through ${TOOL} until that file says so.`,
        );
    }
  }
  return { places, left: [...left] };
}
