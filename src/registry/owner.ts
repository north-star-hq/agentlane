import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { envName } from '../name.ts';
import type { ProcessIdentity, ProcessInfo, ProcessTable } from '../processes.ts';
import { chainFrom, identityOf } from '../processes.ts';
import { Denied, UsageError } from './refusal.ts';

export type OwnerKind = 'claude' | 'codex' | 'process';

export interface Owner {
  kind: OwnerKind;
  process: ProcessIdentity | null;
  sessionId: string | null;
  threadId: string | null;
}

export const AGENTS = ['claude', 'codex', 'cursor', 'copilot', 'gemini', 'antigravity'] as const;
export type Agent = (typeof AGENTS)[number];
export type ProcessAgent = Exclude<Agent, 'claude' | 'codex'>;

/**
 * How a host's processes and shells look. A marker is a variable's name, or `NAME=value` where only that value marks
 * the host. `hookMarkers` are variables documented for the hooks it runs. `aliases` are program names too common to
 * trust without a marker, and `services` are scripts of a helper process that runs the host's commands and hooks
 * beneath the process a person started.
 */
interface Signature {
  markers: readonly string[];
  hookMarkers?: readonly string[];
  sessions: readonly string[];
  programs: readonly string[];
  aliases?: readonly string[];
  paths: readonly string[];
  services?: readonly string[];
  apps: readonly string[];
}

const SIGNATURES: Record<ProcessAgent, Signature> = {
  // Cursor became Grok Build on 2026-11-30 and kept its variables: https://grok.com/news/cursor-is-now-grok-build
  // Grok Build reads GROK_AGENT as the name of an agent to run, and sets it to 1 in the shells it starts.
  cursor: {
    markers: ['CURSOR_AGENT', 'CURSOR_CONVERSATION_ID', 'GROK_SESSION_ID', 'GROK_AGENT=1'],
    hookMarkers: ['CURSOR_VERSION'],
    sessions: ['CURSOR_CONVERSATION_ID', 'GROK_SESSION_ID'],
    programs: ['cursor-agent', 'grok', 'gork', 'agent-host'],
    aliases: ['agent'],
    paths: ['/cursor-agent/', '/downloads/agent-host-'],
    services: ['/xai-grok-agent-host.cjs'],
    apps: ['/Cursor.app/', '/Grok Build.app/', '/Cursor Nightly.app/', '/Grok Build Nightly.app/'],
  },
  copilot: {
    markers: ['COPILOT_CLI', 'COPILOT_AGENT_SESSION_ID', 'COPILOT_RUN_APP'],
    sessions: ['COPILOT_AGENT_SESSION_ID'],
    programs: ['copilot', 'github-copilot-cli'],
    paths: ['/@github/copilot/'],
    apps: [],
  },
  gemini: {
    markers: ['GEMINI_CLI'],
    sessions: ['GEMINI_SESSION_ID'],
    programs: ['gemini'],
    paths: ['/@google/gemini-cli/'],
    apps: [],
  },
  antigravity: {
    markers: ['ANTIGRAVITY_AGENT', 'ANTIGRAVITY_TRAJECTORY_ID'],
    sessions: ['ANTIGRAVITY_TRAJECTORY_ID'],
    programs: ['agy'],
    paths: [],
    apps: ['/Antigravity.app/'],
  },
};

const PROCESS_AGENTS = Object.keys(SIGNATURES) as ProcessAgent[];

/** Names people know an agent by that differ from the id it is stored under. */
const OTHER_NAMES: ReadonlyMap<string, Agent> = new Map([['grok', 'cursor']]);

export function agentNamed(name: string): Agent | null {
  return AGENTS.find(agent => agent === name) ?? OTHER_NAMES.get(name) ?? null;
}

function isProcessAgent(value: string): value is ProcessAgent {
  return (PROCESS_AGENTS as readonly string[]).includes(value);
}

/**
 * The agent behind an owner. Toolkit 0.1.3 throws when it releases a lane whose stored kind it doesn't know, so an
 * owner from Cursor, Copilot, Gemini or Antigravity is stored as kind `process`, with `<agent>[:<session id>]` in
 * its session column. Grok Build is stored as `cursor`, the only name for it that versions up to 0.7.2 read.
 */
export function agentOf(owner: Owner): Agent | null {
  if (owner.kind !== 'process') return owner.kind;
  const tag = owner.sessionId?.split(':', 1)[0] ?? '';
  return isProcessAgent(tag) ? tag : null;
}

function agentSession(owner: Owner): string | null {
  const id = owner.sessionId;
  if (id === null) return null;
  const at = id.indexOf(':');
  return at === -1 ? null : id.slice(at + 1);
}

export type ProcessVerdict = 'alive' | 'dead' | 'pid-reused' | 'cant-tell';
export type ProvenState = 'dead' | 'pid-reused' | 'worktree-gone';
export type OwnerState = 'alive' | 'cant-tell' | ProvenState;
export type WorktreeState = 'present' | 'gone' | 'unknown';

export function isProven(state: OwnerState | ProcessVerdict): state is ProvenState {
  return state === 'dead' || state === 'pid-reused' || state === 'worktree-gone';
}

export const OWNER_PID_ENV = envName('OWNER_PID');
/**
 * Set by agentlane for the commands it runs for a lane whose owner is a process with no agent behind it, such as a
 * terminal's shell: that process as `<pid>:<start time>`. An agentlane call from such a command, with no agent nearer
 * than that process, belongs to it, since it would otherwise find the nearest shell above itself.
 */
export const OWNER_PROCESS_ENV = envName('OWNER_PROCESS');

/** OWNER_PROCESS naming `owner`, for an owner that is a process with no agent behind it; nothing for an agent's owner. */
export function ownerPin(owner: Owner): Record<string, string> {
  return owner.kind === 'process' && owner.sessionId === null && owner.process !== null
    ? { [OWNER_PROCESS_ENV]: `${String(owner.process.pid)}:${owner.process.start}` }
    : {};
}

/** `otherwise`, unless ps can't read even this process: what it couldn't find then says nothing about what runs. */
function unlessBlind(table: ProcessTable, otherwise: UsageError): Error {
  return table.startTimes([process.pid]) === undefined
    ? new Denied('processes', "ps can't read this machine's processes, so there is no telling which session owns the lane")
    : otherwise;
}

/** The process OWNER_PROCESS names, as long as it still runs: the same pid, started at the same time. */
function pinnedProcess(table: ProcessTable, raw: string): ProcessIdentity {
  const at = raw.indexOf(':');
  const pid = Number(raw.slice(0, at));
  const start = raw.slice(at + 1);
  const now = at > 0 && Number.isInteger(pid) && pid > 1 ? identityOf(table, pid) : undefined;
  if (now?.start === start) return now;
  throw unlessBlind(
    table,
    new UsageError(
      `${OWNER_PROCESS_ENV}=${raw} names the process that owns the lane this command was started for, and that process has ended`,
      `run it again from a terminal or script that is still running; or unset ${OWNER_PROCESS_ENV} to give it a lane of its own`,
    ),
  );
}

export function ownerKey(owner: Owner): string {
  if (owner.kind === 'codex' && owner.threadId) return `codex:thread:${owner.threadId}`;
  if (!owner.process) throw new Error(`a ${owner.kind} owner needs a process or a thread id`);
  const label = owner.kind === 'process' ? (agentOf(owner) ?? 'process') : owner.kind;
  return `${label}:${String(owner.process.pid)}:${owner.process.start}`;
}

/**
 * The host's own id for the session behind an owner, which a later process of that session presents again: Claude
 * Code's session id, or a Codex thread's id. Null for the other agents, whose hosts give none that outlives a process.
 */
export function hostSession(owner: Owner): string | null {
  if (owner.kind === 'claude') return owner.sessionId;
  if (owner.kind === 'codex') return owner.threadId;
  return null;
}

/** The session that can still take its lane back, for people: null when nothing can. */
export function describeHostSession(owner: Owner): string | null {
  const session = hostSession(owner);
  if (session === null) return null;
  return owner.kind === 'codex' ? `codex thread ${session}` : `claude session ${session.slice(0, 8)}`;
}

export function describeOwner(owner: Owner): string {
  const pid = owner.process ? `pid ${String(owner.process.pid)}` : null;
  const agent = agentOf(owner);
  if (owner.kind === 'process' && agent !== null) {
    const name = agent === 'cursor' ? 'cursor (Grok Build)' : agent;
    const session = agentSession(owner);
    return session ? `${name} session ${session.slice(0, 8)} (${pid ?? 'no pid'})` : `${name} ${pid ?? 'session'}`;
  }
  switch (owner.kind) {
    case 'claude':
      return owner.sessionId
        ? `claude session ${owner.sessionId.slice(0, 8)} (${pid ?? 'no pid'})`
        : `claude ${pid ?? 'session'}`;
    case 'codex':
      if (owner.threadId) return `codex thread ${owner.threadId}${pid ? ` (${pid})` : ' (no process recorded)'}`;
      return `codex ${pid ?? 'session'}`;
    case 'process':
      return owner.process ? `process ${String(owner.process.pid)}` : 'process (unknown pid)';
  }
}

export function judgeProcess(identity: ProcessIdentity | null, table: ReadonlyMap<number, string> | undefined): ProcessVerdict {
  if (!identity || !table) return 'cant-tell';
  const start = table.get(identity.pid);
  if (start === undefined) return 'dead';
  return start === identity.start ? 'alive' : 'pid-reused';
}

export function worktreeState(dir: string): WorktreeState {
  try {
    return fs.statSync(dir).isDirectory() ? 'present' : 'gone';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'gone' : 'unknown';
  }
}

export function ownerState(verdict: ProcessVerdict, worktree: WorktreeState): OwnerState {
  if (verdict === 'dead' || verdict === 'pid-reused') return verdict;
  if (worktree === 'gone') return 'worktree-gone';
  return verdict;
}

export function describeState(state: OwnerState): string {
  switch (state) {
    case 'alive':
      return 'alive';
    case 'dead':
      return 'owner dead';
    case 'pid-reused':
      return 'owner pid reused by another process';
    case 'worktree-gone':
      return 'worktree gone';
    case 'cant-tell':
      return "can't tell";
  }
}

const WRAPPERS = new Set(['node', 'npm', 'npx', 'pnpm', 'pnpx', 'yarn', 'corepack', 'env', 'bun', 'tsx']);

function argv(info: ProcessInfo): string[] {
  return info.command.trim().split(/\s+/);
}

function commandNames(info: ProcessInfo): string[] {
  return argv(info)
    .slice(0, 2)
    .map(token => path.basename(token).replace(/^-/, ''));
}

export function codexHome(env: NodeJS.ProcessEnv): string {
  const configured = env.CODEX_HOME;
  if (configured && path.isAbsolute(configured)) return path.resolve(configured);
  return path.join(env.HOME && path.isAbsolute(env.HOME) ? env.HOME : os.homedir(), '.codex');
}

export function isCodexDaemon(info: ProcessInfo, home: string): boolean {
  const args = argv(info);
  const executable = args[0] ?? '';
  if (path.basename(executable) !== 'codex') return false;
  if (executable.startsWith(path.join(home, 'packages', 'app-server-daemon') + path.sep)) return true;
  if (!args.includes('app-server')) return false;
  const listensOnSocket = args.some(
    (arg, i) => arg.startsWith('--listen=unix://') || (arg === '--listen' && (args[i + 1] ?? '').startsWith('unix://')),
  );
  return listensOnSocket || args.includes('--managed-daemon');
}

export interface SessionChain {
  ancestors: ProcessInfo[];
  underCodexDaemon: boolean;
}

/**
 * `pid` and the processes above it that belong to its session, nearest first. The walk stops before a Codex app-server
 * daemon, since one daemon runs the commands of every Codex TUI and outlives the TUI that started it, so nothing above
 * it belongs to the session.
 */
export function sessionChain(table: ProcessTable, pid: number, env: NodeJS.ProcessEnv): SessionChain {
  const home = codexHome(env);
  const ancestors: ProcessInfo[] = [];
  for (const info of chainFrom(table, pid)) {
    if (isCodexDaemon(info, home)) return { ancestors, underCodexDaemon: true };
    ancestors.push(info);
  }
  return { ancestors, underCodexDaemon: false };
}

const INTERPRETERS = new Set(['node', 'bun', 'deno']);

function programPaths(info: ProcessInfo): string[] {
  const args = argv(info);
  const executable = args[0] ?? '';
  if (!INTERPRETERS.has(path.basename(executable))) return [executable];
  const script = args.slice(1).find(arg => !arg.startsWith('-'));
  return script === undefined ? [executable] : [executable, script];
}

function programNames(info: ProcessInfo): string[] {
  return programPaths(info).map(program => path.basename(program).replace(/^-/, ''));
}

function signatureOf(agent: Agent): Signature | null {
  return agent === 'claude' || agent === 'codex' ? null : SIGNATURES[agent];
}

function runsProgram(info: ProcessInfo, agent: Agent, claudeOrCodexNames = programNames): boolean {
  const signature = signatureOf(agent);
  if (signature === null) return claudeOrCodexNames(info).includes(agent);
  return (
    programNames(info).some(name => signature.programs.includes(name)) ||
    programPaths(info).some(program => signature.paths.some(fragment => program.includes(fragment)))
  );
}

function runsAlias(info: ProcessInfo, agent: Agent): boolean {
  const aliases = signatureOf(agent)?.aliases ?? [];
  return programNames(info).some(name => aliases.includes(name));
}

function runsService(info: ProcessInfo, agent: Agent): boolean {
  if (!INTERPRETERS.has(path.basename(argv(info)[0] ?? ''))) return false;
  return signatureOf(agent)?.services?.some(script => info.command.includes(script)) ?? false;
}

function insideApp(info: ProcessInfo, agent: Agent): boolean {
  return signatureOf(agent)?.apps.some(app => info.command.includes(app)) ?? false;
}

function present(env: NodeJS.ProcessEnv, name: string): string | null {
  const value = env[name];
  return value === undefined || value === '' ? null : value;
}

export function agentMarker(env: NodeJS.ProcessEnv, agent: Agent): string | null {
  const markers = agent === 'claude' ? ['CLAUDE_PID'] : agent === 'codex' ? ['CODEX_THREAD_ID'] : SIGNATURES[agent].markers;
  for (const marker of markers) {
    const [name = marker, value] = marker.split('=', 2);
    const found = present(env, name);
    if (found !== null && (value === undefined || found === value)) return name;
  }
  return null;
}

function ranHook(env: NodeJS.ProcessEnv, agent: Agent): boolean {
  return signatureOf(agent)?.hookMarkers?.some(name => present(env, name) !== null) ?? false;
}

function markedAgents(env: NodeJS.ProcessEnv): Agent[] {
  return AGENTS.filter(agent => agentMarker(env, agent) !== null);
}

interface Found {
  agent: Agent;
  info: ProcessInfo;
}

/** The last of the processes above `chain[at]`, itself included, that pass `belongs` with no other process between them. */
function topOf(chain: readonly ProcessInfo[], at: number, belongs: (info: ProcessInfo) => boolean): ProcessInfo | undefined {
  const end = chain.findIndex((info, i) => i > at && !belongs(info));
  return chain[(end === -1 ? chain.length : end) - 1];
}

function nearestAgent(chain: readonly ProcessInfo[], env: NodeJS.ProcessEnv): Found | null {
  // Claude Code sets CLAUDE_PID for its Bash commands only. Its MCP servers inherit the value from whatever started
  // Claude Code, which names another session when one Claude Code runs inside another. Codex sets CODEX_THREAD_ID the
  // same way, and Cursor, Copilot, Gemini and Antigravity mark the shell commands they run with their own variables,
  // so with more than one agent's variable set, all but one were inherited from an outer session.
  // Grok Build also sets GROK_SESSION_ID for its hooks and MCP servers. An agent started from a Cursor or Grok Build
  // shell passes that shell's variables on to its own hooks and MCP servers, which may carry no variable of its own, so
  // Cursor's variables alone don't rule out a nearer agent.
  const marked = markedAgents(env);
  const only = marked.length === 1 ? marked[0] : undefined;
  const candidates = only === undefined || only === 'cursor' ? AGENTS : [only];
  const claudeOrCodexNames = only === 'cursor' ? programNames : commandNames;
  const trusted = AGENTS.filter(a => marked.includes(a) || ranHook(env, a));
  for (const [i, info] of chain.entries()) {
    const runs = (a: Agent) => runsProgram(info, a, claudeOrCodexNames) || runsService(info, a);
    const agent =
      only !== undefined && runs(only)
        ? only
        : candidates.find(a => runs(a) || (trusted.includes(a) && (insideApp(info, a) || runsAlias(info, a))));
    if (agent === undefined) continue;
    if (insideApp(info, agent)) return { agent, info: topOf(chain, i, above => insideApp(above, agent)) ?? info };
    const service = [info, chain[i + 1]].some(near => near !== undefined && runsService(near, agent));
    if (!service) return { agent, info };
    const ours = (above: ProcessInfo) => runsProgram(above, agent) || runsService(above, agent) || runsAlias(above, agent);
    return { agent, info: topOf(chain, i, ours) ?? info };
  }
  return null;
}

function agentOwner(agent: ProcessAgent, process: ProcessIdentity, env: NodeJS.ProcessEnv): Owner {
  const session = SIGNATURES[agent].sessions.map(name => present(env, name)).find(id => id !== null) ?? null;
  return { kind: 'process', process, sessionId: session === null ? agent : `${agent}:${session}`, threadId: null };
}

function liveIdentity(table: ProcessTable, raw: string, variable: string, fix: string): ProcessIdentity {
  const pid = Number(raw);
  const identity = Number.isInteger(pid) && pid > 1 ? identityOf(table, pid) : undefined;
  if (!identity) throw unlessBlind(table, new UsageError(`${variable}=${raw} is not a running process`, fix));
  return identity;
}

export function resolveOwner(env: NodeJS.ProcessEnv, table: ProcessTable, selfPid: number = process.pid): Owner {
  const pinned = env[OWNER_PID_ENV];
  if (pinned) {
    const identity = liveIdentity(
      table,
      pinned,
      OWNER_PID_ENV,
      `set ${OWNER_PID_ENV} to the pid of a process that lives as long as the lane should`,
    );
    return { kind: 'process', process: identity, sessionId: null, threadId: null };
  }
  const sessionId = present(env, 'CLAUDE_CODE_SESSION_ID');
  const { ancestors: chain, underCodexDaemon } = sessionChain(table, table.info(selfPid)?.ppid ?? 0, env);
  const identity = (info: ProcessInfo): ProcessIdentity => ({ pid: info.pid, start: info.start });
  const threadId = present(env, 'CODEX_THREAD_ID');
  const claudePid = present(env, 'CLAUDE_PID');
  const nearest = nearestAgent(chain, env);
  if (nearest?.agent === 'claude') return { kind: 'claude', process: identity(nearest.info), sessionId, threadId: null };
  if (nearest?.agent === 'codex') return { kind: 'codex', process: identity(nearest.info), sessionId: null, threadId };
  if (nearest) return agentOwner(nearest.agent, identity(nearest.info), env);
  if (threadId && (underCodexDaemon || claudePid === null)) return { kind: 'codex', process: null, sessionId: null, threadId };
  if (claudePid !== null) {
    const fromEnv = liveIdentity(
      table,
      claudePid,
      'CLAUDE_PID',
      `run this from a live Claude Code session, or set ${OWNER_PID_ENV}`,
    );
    return { kind: 'claude', process: fromEnv, sessionId, threadId: null };
  }
  const owning = env[OWNER_PROCESS_ENV];
  if (owning) return { kind: 'process', process: pinnedProcess(table, owning), sessionId: null, threadId: null };
  const shell = chain.find(info => !WRAPPERS.has(commandNames(info)[0] ?? ''));
  if (!shell) {
    throw unlessBlind(
      table,
      new UsageError(
        'could not find the session or shell that owns this lane',
        `set ${OWNER_PID_ENV} to the pid of a process that lives as long as the lane should`,
      ),
    );
  }
  return { kind: 'process', process: identity(shell), sessionId: null, threadId: null };
}
