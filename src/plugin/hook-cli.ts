import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { systemClock } from '../clock.ts';
import { rotateLog } from '../disk-limits.ts';
import { envName, TOOL } from '../name.ts';
import type { Agent, Owner } from '../registry/owner.ts';
import { agentOf, AGENTS, describeOwner, judgeProcess, ownerKey, resolveOwner } from '../registry/owner.ts';
import { stateDir } from '../registry/paths.ts';
import { tcpProbe } from '../registry/ports.ts';
import { readRegistryStatus, Registry } from '../registry/registry.ts';
import { recordCall, TOUCH_WAIT_MS } from '../registry/touch.ts';
import type { LaneStatus } from '../registry/types.ts';
import type { CliDeps } from '../registry-cli.ts';
import { releaseEveryLaneOf, resolveFolder } from '../registry-cli.ts';
import { commandUsage, groupUsage, type UsageGroup } from '../usage.ts';
import { canPutAway, markUsed } from '../up/phone-use.ts';
import type { HookEvent } from '../agents/launcher.ts';
import { toolVersion } from '../agents/package.ts';
import { aimsOf } from './aims.ts';
import type { HookInput, HookReply } from './conventions.ts';
import { conventionFor, CONVENTIONS, readHookInput } from './conventions.ts';
import { aimedOwnLanes, aimedOwnPhones, containerBlock, guard, type GuardContext } from './guard.ts';
import { HOOK_PROBE_ENV, writeHookMark } from './hook-mark.ts';
import { claimOnce } from './hook-once.ts';
import { claudeSessionName } from './session-name.ts';

export const HOOK_COMMANDS = ['hook'] as const;

export const HOOK_HELP: UsageGroup<(typeof HOOK_COMMANDS)[number]> = {
  title: "Agent hooks (the plugin's hooks call these with the hook's JSON on stdin):",
  entries: {
    hook: `  hook pre-tool-use    Deny a simctl, adb, emulator or avdmanager command aimed at a device
                       another session holds, and a playwright-cli or agent-browser command
                       aimed at another session's browser, and a docker or podman command that
                       starts a container which outlives it (run -d, start, compose up -d),
                       the way the agent's hooks block.
  hook session-end     Release every lane this session holds and stop their services, in a
                       detached process (the session-end budget is short).
                       Both take --agent ${AGENTS.join('|')} (default claude).
`,
  },
};

export const HOOK_USAGE = groupUsage(HOOK_HELP);

export const SESSION_END_OWNER_ENV = envName('SESSION_END_OWNER');
export const SESSION_END_WAIT_ENV = envName('SESSION_END_WAIT_MS');
export const SESSION_END_ONCE_ENV = envName('SESSION_END_ONCE');
const OWNER_EXIT_WAIT_MS = 30_000;
const OWNER_EXIT_POLL_MS = 250;
const PLUGIN_AND_SETTINGS: ReadonlySet<Agent> = new Set(['claude']);
export const SESSION_END_LOG_MAX_BYTES = 1024 * 1024;

export interface HookDeps extends CliDeps {
  stdin: string;
  startWorker: (env: NodeJS.ProcessEnv, log: string) => void;
  /** The toolkit's entry point, recorded in the hook's mark. */
  toolkit?: string;
}

function selfOwner(deps: HookDeps): Owner | null {
  try {
    return resolveOwner(deps.env, deps.processes, deps.selfPid);
  } catch {
    return null;
  }
}

function worktreeOf(dir: string): string | null {
  try {
    return resolveFolder(dir).worktree;
  } catch {
    return null;
  }
}

function guardReply(raw: string, agent: Agent, deps: HookDeps): HookReply {
  const input = readHookInput(raw);
  const convention = conventionFor(agent, input);
  const { command } = input;
  const cwd = input.cwd ?? deps.cwd;
  if (command === null) return convention.allow;
  const aims = aimsOf(command, deps.env, cwd);
  if (aims.length === 0) return convention.allow;
  const container = containerBlock(aims);
  if (!container.allow) return convention.deny(container.reason);
  const owner = selfOwner(deps);
  const report = readRegistryStatus({
    dir: stateDir(deps.env),
    processes: deps.processes,
    devices: deps.devices,
    ...(deps.clock ? { clock: deps.clock } : {}),
  });
  const context: GuardContext = {
    self: owner ? ownerKey(owner) : null,
    cwd,
    lanes: report.lanes,
    pool: report.pool,
    now: report.now,
    worktreeOf,
    sessionName: lane => claudeSessionName(lane.owner, deps.env),
  };
  const verdict = guard(command, deps.env, context);
  if (!verdict.allow) return convention.deny(verdict.reason);
  if (owner) {
    recordCalls(owner, aimedOwnLanes(command, deps.env, context), aimedOwnPhones(command, deps.env, context), deps);
  }
  return convention.allow;
}

/** Records an allowed simctl, adb, playwright-cli or agent-browser command on the caller's own lanes and `phones` as a call on each. */
function recordCalls(owner: Owner, lanes: readonly LaneStatus[], phones: ReadonlySet<string>, deps: HookDeps): void {
  if (lanes.length === 0) return;
  const dir = stateDir(deps.env);
  let registry: Registry;
  try {
    registry = Registry.open({ dir, processes: deps.processes, ports: tcpProbe, devices: {}, lockWaitMs: TOUCH_WAIT_MS });
  } catch {
    return;
  }
  try {
    const at = (deps.clock ?? systemClock).now();
    for (const lane of lanes) {
      const found = registry.find(owner, lane.worktree);
      if (found?.id !== lane.id) continue;
      recordCall(dir, { id: found.id, token: found.token }, at);
      for (const screen of registry.screens(found.id)) {
        if (canPutAway(screen) && phones.has(screen.row.device?.id ?? '')) markUsed(dir, screen.row.id);
      }
    }
  } catch {
    return;
  } finally {
    registry.close();
  }
}

function preToolUse(raw: string, agent: Agent, deps: HookDeps): number {
  let reply: HookReply;
  try {
    reply = guardReply(raw, agent, deps);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    reply = {
      stdout: '',
      stderr: `${TOOL}: the device guard failed, so this command runs unguarded: ${message}\n`,
      code: CONVENTIONS[agent].failExit,
    };
  }
  if (reply.stdout) deps.stdout(reply.stdout);
  if (reply.stderr) deps.stderr(reply.stderr);
  return reply.code;
}

function parseOwner(raw: string): Owner {
  const value = JSON.parse(raw) as Partial<Owner>;
  const kinds = ['claude', 'codex', 'process'];
  if (typeof value.kind !== 'string' || !kinds.includes(value.kind))
    throw new Error(`${SESSION_END_OWNER_ENV} has no owner kind`);
  return {
    kind: value.kind,
    process:
      value.process && typeof value.process.pid === 'number' && typeof value.process.start === 'string'
        ? { pid: value.process.pid, start: value.process.start }
        : null,
    sessionId: typeof value.sessionId === 'string' ? value.sessionId : null,
    threadId: typeof value.threadId === 'string' ? value.threadId : null,
  };
}

function sessionEnd(input: HookInput, agent: Agent, deps: HookDeps): number {
  const convention = CONVENTIONS[agent];
  if (input.reason !== null && convention.keepOn.has(input.reason)) return 0;
  const threadId = input.sessionId;
  const owner: Owner | null =
    convention.release === 'by-thread' && !deps.env.CODEX_THREAD_ID && threadId
      ? { kind: 'codex', process: null, sessionId: null, threadId }
      : selfOwner(deps);
  if (!owner) {
    deps.stderr(`${TOOL}: session end: could not tell which session ended; its lanes stay until their owner is proven gone\n`);
    return 1;
  }
  const dir = stateDir(deps.env);
  const key = ownerKey(owner);
  const held = readRegistryStatus({ dir, processes: deps.processes, devices: {} }).lanes.filter(c => c.ownerKey === key);
  if (held.length === 0) return 0;
  const once = PLUGIN_AND_SETTINGS.has(agent) ? ['session-end', input.sessionId ?? '', key] : null;
  const log = path.join(dir, 'session-end.log');
  const releases = [convention.release, CONVENTIONS[agentOf(owner) ?? agent].release];
  const waits = owner.process !== null && releases.some(release => release !== 'at-once' && release !== 'by-thread');
  deps.startWorker(
    {
      ...deps.env,
      [SESSION_END_OWNER_ENV]: JSON.stringify(owner),
      [SESSION_END_ONCE_ENV]: once ? JSON.stringify(once) : undefined,
      ...(waits ? { [SESSION_END_WAIT_ENV]: String(OWNER_EXIT_WAIT_MS) } : {}),
    },
    log,
  );
  const when = waits ? ' once that process exits' : '';
  deps.stderr(
    `${TOOL}: releasing ${String(held.length)} lane(s) of ${describeOwner(owner)} in the background${when}: ${held.map(c => c.id).join(', ')} (log: ${log})\n`,
  );
  return 0;
}

export function detachedWorker(cli: string): (env: NodeJS.ProcessEnv, log: string) => void {
  return (env, log) => {
    fs.mkdirSync(path.dirname(log), { recursive: true });
    rotateLog(log, SESSION_END_LOG_MAX_BYTES);
    const fd = fs.openSync(log, 'a');
    try {
      const child = spawn(process.execPath, [cli, 'hook', 'session-end'], {
        env,
        detached: true,
        stdio: ['ignore', fd, fd],
      });
      child.unref();
    } finally {
      fs.closeSync(fd);
    }
  };
}

const PROJECT_ENV: Partial<Record<Agent, string>> = { claude: 'CLAUDE_PROJECT_DIR', cursor: 'CURSOR_PROJECT_DIR' };

function realEntry(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return file;
  }
}

function leaveMark(agent: Agent, event: HookEvent, deps: HookDeps): void {
  try {
    let cwd: string | null = null;
    try {
      cwd = readHookInput(deps.stdin).cwd;
    } catch {
      cwd = null;
    }
    const named = PROJECT_ENV[agent];
    const project = named ? deps.env[named] : undefined;
    writeHookMark(stateDir(deps.env), {
      agent,
      event,
      project: project !== undefined && project !== '' ? project : (cwd ?? deps.cwd),
      at: (deps.clock ?? systemClock).now(),
      toolkit: realEntry(deps.toolkit ?? process.argv[1] ?? ''),
      version: toolVersion(),
      probe: deps.env[HOOK_PROBE_ENV] ?? null,
      node: realEntry(process.execPath),
    });
  } catch {
    return;
  }
}

async function ownerExited(owner: Owner, waitMs: number, deps: HookDeps): Promise<boolean> {
  const identity = owner.process;
  if (identity === null) return true;
  const clock = deps.clock ?? systemClock;
  const deadline = clock.now() + waitMs;
  for (;;) {
    const verdict = judgeProcess(identity, deps.processes.startTimes([identity.pid]));
    if (verdict === 'dead' || verdict === 'pid-reused') return true;
    if (clock.now() >= deadline) return false;
    await clock.sleep(deps.pollMs ?? OWNER_EXIT_POLL_MS);
  }
}

function onceParts(raw: string | undefined): string[] | null {
  if (raw === undefined) return null;
  const parts: unknown = JSON.parse(raw);
  if (!Array.isArray(parts) || !parts.every(part => typeof part === 'string'))
    throw new Error(`${SESSION_END_ONCE_ENV} is not a list of strings`);
  return parts;
}

async function releaseWorker(raw: string, deps: HookDeps): Promise<number> {
  const owner = parseOwner(raw);
  const clock = deps.clock ?? systemClock;
  const stamp = () => new Date(clock.now()).toISOString();
  const once = onceParts(deps.env[SESSION_END_ONCE_ENV]);
  if (once && !claimOnce(stateDir(deps.env), once, clock.now())) {
    deps.stderr(`${stamp()} session end: another copy of this hook is already releasing the lanes of ${describeOwner(owner)}\n`);
    return 0;
  }
  const waitMs = Number(deps.env[SESSION_END_WAIT_ENV] ?? 0);
  if (waitMs > 0 && !(await ownerExited(owner, waitMs, deps))) {
    deps.stderr(
      `${stamp()} session end: ${describeOwner(owner)} is still running after ${String(waitMs / 1000)} s (a cleared session, or another conversation in the same app), so its lanes stay; they are freed once it exits\n`,
    );
    return 0;
  }
  deps.stderr(`${stamp()} session end: releasing every lane of ${describeOwner(owner)}\n`);
  return releaseEveryLaneOf(deps, owner);
}

function parseHookArgs(args: string[]) {
  return parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: { codex: { type: 'boolean', default: false }, agent: { type: 'string' } },
  });
}

export async function runHookCommand(args: string[], deps: HookDeps): Promise<number> {
  let parsed: ReturnType<typeof parseHookArgs>;
  try {
    parsed = parseHookArgs(args);
  } catch (error) {
    if (!(error instanceof TypeError && (error as NodeJS.ErrnoException).code?.startsWith('ERR_PARSE_ARGS'))) throw error;
    deps.stderr(`${TOOL} hook: ${error.message}\n\n${commandUsage(HOOK_HELP, 'hook')}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [event] = positionals;
  const named = values.agent ?? (values.codex ? 'codex' : 'claude');
  if (!(AGENTS as readonly string[]).includes(named)) {
    deps.stderr(`${TOOL} hook: '${named}' is not an agent; pass --agent ${AGENTS.join('|')}\n`);
    return 2;
  }
  const agent = named as Agent;
  if (event === 'session-end') {
    const owner = deps.env[SESSION_END_OWNER_ENV];
    if (owner) return releaseWorker(owner, deps);
    leaveMark(agent, event, deps);
    return sessionEnd(readHookInput(deps.stdin), agent, deps);
  }
  if (event === 'pre-tool-use') {
    leaveMark(agent, event, deps);
    return preToolUse(deps.stdin, agent, deps);
  }
  deps.stderr(`${TOOL} hook: '${event ?? ''}' is not a hook\n\n${HOOK_USAGE}`);
  return 2;
}
