import fs from 'node:fs';
import path from 'node:path';
import { CLI, TOOL } from '../name.ts';
import type { Agent } from '../registry/owner.ts';
import type { PluginSource } from './claude-plugin.ts';
import { claudePluginSource, jsonObjectAt } from './claude-plugin.ts';
import { notePlaces, withNote } from './note.ts';
import type { Skill } from './skills.ts';
import { removeTable, upsertTable } from './toml.ts';
import type { Edit, Json } from './wiring.ts';
import { agentEdits, formerServerIn, mirrorEdit, SKILLS, stubEdits, unlinkEdit } from './wiring.ts';
import { isStubOf, parseSkill } from './skills.ts';

export type FileStatus = 'create' | 'update' | 'remove' | 'unchanged' | 'refused';

export type Desired = { kind: 'text'; text: string } | { kind: 'link'; target: string };

export interface FilePlan {
  file: string;
  status: FileStatus;
  reason: string | null;
  desired: Desired | null;
  edits: Edit[];
}

export interface InitPlan {
  root: string;
  agents: Agent[];
  claudePlugin: PluginSource | null;
  files: FilePlan[];
  /** The agents' instructions files init leaves without its note, each with why. */
  left: string[];
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function indentOf(text: string): string | number {
  const indented = /\n([ \t]+)\S/.exec(text);
  const unit = indented?.[1];
  if (unit === undefined) return 2;
  return unit.startsWith('\t') ? '\t' : unit.length;
}

function readJson(text: string | null): Json | string {
  if (text === null || text.trim() === '') return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return `it isn't valid JSON (${(error as Error).message})`;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'it holds JSON that is not an object';
  return value as Json;
}

function refused(file: string, edits: Edit[], reason: string): FilePlan {
  return {
    file,
    status: 'refused',
    reason: `${file}: ${reason}; init leaves a file it can't merge into untouched`,
    desired: null,
    edits,
  };
}

function shortfalls(found: (string | null | undefined)[]): string | null {
  const named = [...new Set(found.filter(reason => typeof reason === 'string'))];
  return named.length > 0 ? named.join('; ') : null;
}

function planJson(root: string, file: string, edits: Edit[]): FilePlan {
  const text = readText(path.join(root, file));
  const doc = readJson(text);
  if (typeof doc === 'string') return refused(file, edits, doc);
  const before = JSON.stringify(doc);
  const next = structuredClone(doc);
  for (const edit of edits) {
    if (edit.kind !== 'json') continue;
    const problem = edit.apply(next);
    if (problem !== null) return refused(file, edits, problem);
  }
  if (text !== null && JSON.stringify(next) === before) return { file, status: 'unchanged', reason: null, desired: null, edits };
  if (edits.some(edit => edit.kind === 'json' && edit.emptied?.(next) === true)) {
    return text === null
      ? { file, status: 'unchanged', reason: null, desired: null, edits }
      : { file, status: 'remove', reason: null, desired: null, edits };
  }
  return {
    file,
    status: text === null ? 'create' : 'update',
    reason: text === null ? null : shortfalls(edits.map(edit => (edit.kind === 'json' ? edit.shortfall?.(doc) : null))),
    desired: { kind: 'text', text: `${JSON.stringify(next, null, text === null ? 2 : indentOf(text))}\n` },
    edits,
  };
}

function planToml(root: string, file: string, edits: Edit[]): FilePlan {
  const text = readText(path.join(root, file));
  let next = text ?? '';
  let changed = text === null;
  for (const edit of edits) {
    if (edit.kind !== 'toml') continue;
    const result = edit.entries === null ? removeTable(next, edit.table) : upsertTable(next, edit.table, edit.entries);
    if (result.kind === 'refused') return refused(file, edits, result.reason);
    if (result.kind === 'changed') {
      next = result.text;
      changed = true;
    }
  }
  if (!changed) return { file, status: 'unchanged', reason: null, desired: null, edits };
  return {
    file,
    status: text === null ? 'create' : 'update',
    reason: text === null ? null : shortfalls(edits.map(edit => (edit.kind === 'toml' ? edit.shortfall?.(text) : null))),
    desired: { kind: 'text', text: next },
    edits,
  };
}

function planStub(root: string, edit: Edit & { kind: 'stub' }): FilePlan {
  const text = readText(path.join(root, edit.file));
  const desired: Desired = { kind: 'text', text: edit.content };
  if (text === null) return { file: edit.file, status: 'create', reason: null, desired, edits: [edit] };
  if (text === edit.content) return { file: edit.file, status: 'unchanged', reason: null, desired: null, edits: [edit] };
  if (isStubOf(text, edit.skill)) return { file: edit.file, status: 'update', reason: null, desired, edits: [edit] };
  return refused(edit.file, [edit], `it holds a different skill named ${edit.skill}; rename one of them`);
}

function planNote(root: string, file: string, edits: Edit[]): FilePlan[] {
  const wanted = edits.some(edit => edit.kind === 'note' && edit.wanted);
  const bytes = fs.existsSync(path.join(root, file)) ? fs.readFileSync(path.join(root, file)) : null;
  const text = bytes?.toString('utf8') ?? '';
  const next = withNote(text, wanted);
  if (!wanted && (next === null || next === text)) return [];
  if (bytes !== null && !Buffer.from(text).equals(bytes)) return [refused(file, edits, "it isn't UTF-8 text")];
  if (next === null) {
    const markers = `<!-- ${TOOL}:start --> and <!-- ${TOOL}:end -->`;
    return [refused(file, edits, `it holds only one of the two ${markers} lines; delete that line`)];
  }
  if (bytes !== null && next === text) return [{ file, status: 'unchanged', reason: null, desired: null, edits }];
  return [{ file, status: bytes === null ? 'create' : 'update', reason: null, desired: { kind: 'text', text: next }, edits }];
}

function onlySkillFile(dir: string): string | null {
  const entries = fs.readdirSync(dir).filter(name => !name.startsWith(asideOf('SKILL.md')));
  if (entries.length !== 1 || entries[0] !== 'SKILL.md') return null;
  return readText(path.join(dir, 'SKILL.md'));
}

function planLink(root: string, edit: Edit & { kind: 'link' }): FilePlan {
  const at = path.join(root, edit.file);
  const desired: Desired = { kind: 'link', target: edit.target };
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(at);
  } catch {
    return { file: edit.file, status: 'create', reason: null, desired, edits: [edit] };
  }
  if (stat.isSymbolicLink()) {
    const target = fs.readlinkSync(at);
    if (target === edit.target) return { file: edit.file, status: 'unchanged', reason: null, desired: null, edits: [edit] };
    return refused(edit.file, [edit], `it is a link to ${target}, not to ${edit.target}`);
  }
  const copy = stat.isDirectory() ? onlySkillFile(at) : null;
  if (copy !== null && (copy === edit.source || isStubOf(copy, edit.skill)))
    return { file: edit.file, status: 'update', reason: null, desired, edits: [edit] };
  return refused(
    edit.file,
    [edit],
    `it holds its own copy of the ${edit.skill} skill; keep one copy, in ${SKILLS}/${edit.skill}/, and run ${CLI} init again`,
  );
}

function planUnlink(root: string, edit: Edit & { kind: 'unlink' }): FilePlan | null {
  const at = path.join(root, edit.file);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(at);
  } catch {
    return null;
  }
  const ours = stat.isSymbolicLink()
    ? fs.readlinkSync(at) === edit.target
    : stat.isDirectory() && isStubOf(onlySkillFile(at) ?? '', edit.skill);
  return ours ? { file: edit.file, status: 'remove', reason: null, desired: null, edits: [edit] } : null;
}

function projectSkills(root: string, toolkit: ReadonlySet<string>): { name: string; source: string }[] {
  const dir = path.join(root, SKILLS);
  let names: string[];
  try {
    names = fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
  return names.flatMap(name => {
    if (toolkit.has(name)) return [];
    const source = readText(path.join(dir, name, 'SKILL.md'));
    if (source === null) return [];
    try {
      parseSkill(source, name);
    } catch {
      return [];
    }
    return [{ name, source }];
  });
}

function mcpServerIn(root: string): boolean {
  const servers = jsonObjectAt(path.join(root, '.mcp.json'))?.mcpServers;
  return (typeof servers === 'object' && servers !== null && TOOL in servers) || formerServerIn(servers);
}

export function planInit(root: string, agents: readonly Agent[], skills: readonly Skill[], env: NodeJS.ProcessEnv): InitPlan {
  const claudePlugin = agents.includes('claude') ? claudePluginSource(root, env) : null;
  const stubs = agents.some(agent => agent !== 'claude') || claudePlugin === null ? stubEdits(skills) : [];
  const disableServer =
    claudePlugin !== null && (claudePlugin.kind !== 'project' || agents.includes('copilot') || mcpServerIn(root));
  const edits: Edit[] = [...stubs, ...agents.flatMap(agent => agentEdits(agent, claudePlugin !== null, disableServer))];
  if (agents.includes('claude')) {
    if (claudePlugin) for (const skill of skills) edits.push(unlinkEdit(skill.name));
    else for (const stub of stubs) if (stub.kind === 'stub') edits.push(mirrorEdit(stub.skill, stub.content));
    for (const own of projectSkills(root, new Set(skills.map(s => s.name)))) edits.push(mirrorEdit(own.name, own.source));
  }
  const { places, left } = notePlaces(root, agents, env);
  for (const place of places) edits.push({ ...place, kind: 'note', part: 'how to run the app' });
  const byFile = new Map<string, Edit[]>();
  for (const edit of edits) byFile.set(edit.file, [...(byFile.get(edit.file) ?? []), edit]);
  const files = [...byFile].flatMap(([file, group]) => planFile(root, file, group));
  return { root, agents: [...agents], claudePlugin, files, left };
}

/** What init would do to one file with these edits, all of which name that file. */
export function planFile(root: string, file: string, group: Edit[]): FilePlan[] {
  const [first] = group;
  if (first?.kind === 'stub') return [planStub(root, first)];
  if (first?.kind === 'link') return [planLink(root, first)];
  if (first?.kind === 'unlink') {
    const removal = planUnlink(root, first);
    return removal ? [removal] : [];
  }
  if (first?.kind === 'note') return planNote(root, file, group);
  if (first?.kind === 'toml') return [planToml(root, file, group)];
  const plan = planJson(root, file, group);
  const cleanupOnly = group.every(edit => edit.kind === 'json' && edit.cleanup === true);
  return cleanupOnly && plan.status === 'unchanged' ? [] : [plan];
}

/** The file that writing to `at` changes: the one behind its links, which may not exist yet. */
function landing(at: string): string {
  try {
    return fs.realpathSync(at);
  } catch {
    const link = fs.lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink() === true ? fs.readlinkSync(at) : null;
    return link === null ? at : path.resolve(path.dirname(at), link);
  }
}

/** How the name of a file that init makes beside another starts; one is left there only when init is killed. */
const asideOf = (name: string) => `.${name}.${TOOL}-`;

function beside(at: string): string {
  return path.join(path.dirname(at), `${asideOf(path.basename(at))}${String(process.pid)}`);
}

/**
 * Writes a file whole or not at all: the text goes into a file beside it, which then takes its place. That one is only
 * the user's to read until it has the mode of the file it replaces.
 */
export function swapIn(at: string, text: string | Buffer): void {
  const file = landing(at);
  const aside = beside(file);
  const old = fs.statSync(file, { throwIfNoEntry: false });
  try {
    fs.writeFileSync(aside, text, { flag: 'wx', flush: true, mode: old ? 0o600 : 0o666 });
    if (old) {
      if (process.getuid?.() === 0) fs.chownSync(aside, old.uid, old.gid);
      fs.chmodSync(aside, old.mode & 0o7777);
    }
    fs.renameSync(aside, file);
  } catch (error) {
    fs.rmSync(aside, { force: true });
    throw error;
  }
}

/** The folders on the way to a path that don't exist, the deepest first. */
function missingFolders(at: string): string[] {
  const missing: string[] = [];
  for (let dir = path.dirname(at); !fs.existsSync(dir); dir = path.dirname(dir)) missing.push(dir);
  return missing;
}

/**
 * Opens the file that is there, or creates and removes one beside it, or beside the first folder it lacks; throws where
 * that isn't allowed. An init killed here leaves nothing under a name that something reads.
 */
function tryToWrite(at: string): void {
  if (fs.existsSync(at)) {
    fs.closeSync(fs.openSync(at, 'r+'));
    return;
  }
  const probe = beside(missingFolders(at).at(-1) ?? at);
  fs.closeSync(fs.openSync(probe, 'wx'));
  fs.rmSync(probe);
}

/** What to try for a change: a file beside the one that changes, and that file itself, or one inside a folder that goes away. */
function trials(root: string, { file, status, desired }: FilePlan): string[] {
  const at = path.join(root, file);
  if (status !== 'remove' && desired?.kind !== 'link') return [landing(at), beside(landing(at))];
  const folder = fs.lstatSync(at, { throwIfNoEntry: false })?.isDirectory() === true;
  return [beside(at), ...(folder ? [beside(path.join(at, 'SKILL.md'))] : [])];
}

function problemOf(error: unknown): string {
  return (error as Error).message.split(',')[0] ?? '';
}

export interface Unwritable {
  file: string;
  problem: string;
}

/**
 * The files init can't write here, found by trying each and leaving nothing behind. A sandbox can still refuse a file that
 * doesn't exist yet in a folder it lets others write. `applyInit` finds that out and takes back what it changed.
 * `beside` are paths init needs besides the plan's own files.
 */
export function unwritable({ root, files }: InitPlan, beside: readonly string[]): Unwritable[] {
  const changes = files.filter(changed).map(plan => ({ file: plan.file, tries: trials(root, plan) }));
  return [...changes, ...beside.map(at => ({ file: at, tries: [at] }))].flatMap(({ file, tries }) => {
    try {
      tries.forEach(tryToWrite);
      return [];
    } catch (error) {
      return [{ file, problem: problemOf(error) }];
    }
  });
}

export function changed(plan: FilePlan): boolean {
  return plan.status === 'create' || plan.status === 'update' || plan.status === 'remove';
}

function backup(root: string, file: string, into: string): void {
  const from = path.join(root, file);
  try {
    fs.lstatSync(from);
  } catch {
    return;
  }
  const to = path.join(into, file);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true });
}

/** A file init couldn't change after it had tried every one, as on a disk that fills up meanwhile; it is as it was, and so are the others. */
export class StoppedAt extends Error {
  readonly file: string;
  readonly problem: string;
  /** The files changed before it that couldn't be put back. */
  readonly written: string[];
  readonly backups: string | null;

  constructor(file: string, cause: unknown, written: string[], backups: string | null) {
    const problem = problemOf(cause);
    super(`${file}: ${problem}`, { cause });
    this.name = 'StoppedAt';
    this.file = file;
    this.problem = problem;
    this.written = written;
    this.backups = backups;
  }
}

/** Makes one change, whole or not at all, and gives back what undoes it; `saved` is the copy of what was there. */
function applyFile(at: string, { status, desired }: FilePlan, saved: string): () => void {
  const made = missingFolders(at);
  const removeMade = () => {
    for (const dir of made) if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  };
  const remove = (file: string) => {
    fs.rmSync(file, { recursive: true, force: true });
  };
  const undo = () => {
    remove(at);
    if (status === 'create') removeMade();
    else fs.cpSync(saved, at, { recursive: true, verbatimSymlinks: true });
  };
  try {
    fs.mkdirSync(path.dirname(at), { recursive: true });
    if (desired?.kind === 'text') {
      const file = landing(at);
      const old = status === 'create' ? null : fs.readFileSync(file);
      swapIn(file, desired.text);
      return () => {
        if (old !== null) swapIn(file, old);
        else {
          remove(file);
          removeMade();
        }
      };
    }
    if (desired?.kind === 'link') fs.symlinkSync(desired.target, beside(at));
  } catch (error) {
    removeMade();
    throw error;
  }
  try {
    remove(at);
    if (desired?.kind === 'link') fs.renameSync(beside(at), at);
  } catch (error) {
    remove(beside(at));
    undo();
    throw error;
  }
  return undo;
}

export function applyInit(plan: InitPlan, backupDir: string): { written: FilePlan[]; backups: string | null } {
  if (plan.files.some(f => f.status === 'refused')) throw new Error('a refused plan is never applied');
  const written: FilePlan[] = [];
  const undoing: { file: string; undo: () => void }[] = [];
  let backups: string | null = null;
  for (const file of plan.files.filter(changed)) {
    try {
      if (file.status !== 'create') {
        backup(plan.root, file.file, backupDir);
        backups = backupDir;
      }
      const undo = applyFile(path.join(plan.root, file.file), file, path.join(backupDir, file.file));
      undoing.push({ file: file.file, undo });
    } catch (error) {
      const left = undoing.reverse().filter(({ undo }) => {
        try {
          undo();
          return false;
        } catch {
          return true;
        }
      });
      throw new StoppedAt(
        file.file,
        error,
        left.map(({ file }) => file),
        backups,
      );
    }
    written.push(file);
  }
  return { written, backups };
}
