import fs from 'node:fs';
import path from 'node:path';
import { setupFix } from '../agents/skills.ts';
import type { Clock } from '../clock.ts';
import { HookFailed } from '../hooks/run.ts';
import { CLI, CONFIG_FILE, TOOL } from '../name.ts';
import { forPlatform, parseProjectConfig, type PlatformConfig, type ServiceConfig } from '../project/config.ts';
import { workOutConfig, type Answered, type WorkedOut } from '../project/detect.ts';
import { rememberWorkedOut } from '../project/other-configs.ts';
import { DEFAULT_READY_HOST, WEB_PLATFORM } from '../project/schema.ts';
import { stateDir } from '../registry/paths.ts';
import { probeReady, ServiceFailed } from '../services/services.ts';
import { portsOf, type ServiceSystem } from '../services/system.ts';
import { commandIn } from '../printed.ts';
import { git, readText } from '../project/worktree.ts';
import { shellQuote } from '../registry/format.ts';
import type { EnvDeps } from './deps.ts';
import { serviceLog } from './lane-files.ts';

const ANSWER_POLL_MS = 250;
const PORT_POLL_MS = 1000;
/** How long a server may answer on another port before the lane's port counts as ignored: some open a second port first. */
const OTHER_PORT_MS = 3000;
/** How long the lane's port may stay closed again after it opened: a dev server that restarts itself closes it for a moment. */
const CLOSED_MS = 3000;
/** How long a server may answer with a server error before that counts as its page's answer: Nuxt sends 503 as it starts. */
const STARTING_MS = 15_000;
const UPGRADE_REQUIRED = 426;

/** A first `up`: one in a web project with no config, on the config it worked out and hasn't written yet. */
export interface FirstUp {
  plan: WorkedOut;
  config: PlatformConfig;
  written: boolean;
  /** The server this up started, by the pid that leads its process group. */
  leader: number | null;
}

/** The start `up` worked out didn't bring the app up. The lane is released and no config was written. */
export class FirstUpFailed extends Error {
  constructor(problem: string, fix: string) {
    super(`${problem}\nto fix: ${fix}`);
    this.name = 'FirstUpFailed';
  }
}

function webConfig(plan: WorkedOut, answered: Answered): PlatformConfig {
  return forPlatform(parseProjectConfig(plan.config(answered), plan.file), WEB_PLATFORM);
}

export function beginFirstUp(deps: EnvDeps, start: string): FirstUp {
  const plan = workOutConfig(start, deps.env, stateDir(deps.env));
  const say = (line: string) => {
    deps.log(`${TOOL} up: ${line}`);
  };
  say(`no ${CONFIG_FILE} here, so up worked out how to start this project:`);
  for (const guess of plan.guesses) say(`  ${guess.what}: ${guess.value}   (${guess.from})`);
  for (const note of plan.notes) say(note);
  return { plan, config: webConfig(plan, { status: 200, host: null, again: true }), written: false, leader: null };
}

async function answerOf(url: string, timeoutMs: number): Promise<number | null> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    await response.body?.cancel();
    return response.status;
  } catch {
    return null;
  }
}

/** The server's first answer; or that it closed its port again, as one does that exits once it finds it can't run. */
async function firstAnswer(port: number, timeoutMs: number, clock: Clock): Promise<Answered | 'closed' | 'silent'> {
  const deadline = clock.now() + timeoutMs;
  let closedAt: number | null = null;
  let failingSince: number | null = null;
  for (;;) {
    const status = await answerOf(`http://localhost:${String(port)}/`, Math.max(1, deadline - clock.now()));
    if (status !== null && status >= 500) failingSince ??= clock.now();
    const settled = failingSince !== null && clock.now() - failingSince >= STARTING_MS;
    if (status !== null && (status < 500 || settled)) {
      const usual = await probeReady({ kind: 'tcp', host: DEFAULT_READY_HOST }, port);
      const host = usual.ready ? DEFAULT_READY_HOST : 'localhost';
      const page = await probeReady({ kind: 'http', host, path: '/', status, body: null }, port);
      return { status, host: usual.ready ? null : host, again: page.ready && status < 500 };
    }
    const now = clock.now();
    const open = await probeReady({ kind: 'tcp', host: 'localhost' }, port);
    closedAt = open.ready ? null : (closedAt ?? now);
    if (closedAt !== null && now - closedAt >= CLOSED_MS) return 'closed';
    if (now >= deadline) return 'silent';
    await clock.sleep(ANSWER_POLL_MS);
  }
}

/** Waits for a server to answer HTTP on a port other than the lane's and nothing on the lane's; null once `stopped`. */
async function otherPort(
  deps: EnvDeps,
  leader: () => number | null,
  port: number,
  stopped: () => boolean,
): Promise<number | null> {
  const since = new Map<number, number>();
  while (!stopped()) {
    await deps.clock.sleep(PORT_POLL_MS);
    const pid = leader();
    if (pid === null || stopped()) continue;
    const family = [pid, ...(deps.system.groupMembers(pid) ?? []), ...(deps.system.descendants(pid) ?? []).map(d => d.pid)];
    const open = portsOf([...new Set(family)]);
    if (open === undefined || open.has(port)) return null;
    for (const other of open) {
      const status = await answerOf(`http://localhost:${String(other)}/`, PORT_POLL_MS);
      if (status === null || status === UPGRADE_REQUIRED) continue;
      const first = since.get(other) ?? deps.clock.now();
      since.set(other, first);
      if (deps.clock.now() - first >= OTHER_PORT_MS && !stopped()) return other;
    }
  }
  return null;
}

async function end(deps: EnvDeps, group: number): Promise<void> {
  deps.system.signalGroup(group, 'SIGTERM');
  await deps.clock.sleep(OTHER_PORT_MS);
  deps.system.signalGroup(group, 'SIGKILL');
}

/** What a service's log holds since its last start. */
function lastRun(log: string): string {
  const text = readText(log);
  return text.slice(text.lastIndexOf('\n--- ') + 1);
}

/** What makes a new git worktree beside this one and brings the app up there; nothing outside a repository. */
function ownWorktree(folder: string): string[] {
  const top = git(folder, ['rev-parse', '--show-toplevel'])?.trim();
  if (top === undefined) return [];
  let own = `${top}-2`;
  for (let n = 3; fs.existsSync(own); n += 1) own = `${top}-${String(n)}`;
  const app = path.join(own, path.relative(fs.realpathSync(top), fs.realpathSync(folder)));
  return [
    `work in a git worktree of your own: git -C ${shellQuote(top)} worktree add ${shellQuote(own)} && ${commandIn(app)} up`,
  ];
}

/** Why a server failed to start, where its output says so: a port of its own is taken, or its folder has another one. */
function explained(plan: WorkedOut, output: string, port: number): FirstUpFailed | null {
  const taken = Number(/EADDRINUSE[^\n]*?:(\d{2,5})\b/.exec(output)?.[1] ?? port);
  if (taken !== port) return ignoresPort(plan, taken, port);
  const rival = /\b(?:already running|Found another)\b[\s\S]{0,200}?(https?:\/\/[^\s)]+)/i.exec(output)?.[1];
  if (rival === undefined) return null;
  const folder = path.dirname(plan.file);
  return new FirstUpFailed(
    `another dev server already runs in ${folder}, at ${rival}, and \`${plan.runs}\` allows one for each folder. It may be the person's own, so leave it running`,
    [...ownWorktree(folder), `ask the person to stop theirs, then run ${CLI} up again`].join('\nor '),
  );
}

export interface Starting {
  deps: EnvDeps;
  port: number;
  /** The lane's folder. */
  dir: string;
  /** Starts the service, or keeps the one the lane runs, with the system it's given. */
  ensure: (service: ServiceConfig, system: ServiceSystem) => Promise<string>;
}

/**
 * Starts the server with what `up` worked out, and writes the config once the server has answered on the lane's port,
 * with the ready check its answer fits.
 */
export async function proveFirstUp(first: FirstUp, starting: Starting): Promise<string> {
  const { deps, port, dir } = starting;
  const { plan } = first;
  const [declared] = first.config.services;
  if (!declared) throw new Error('a worked-out config declares its web service');
  const service: ServiceConfig = { ...declared, ready: { kind: 'tcp', host: 'localhost' } };
  const log = serviceLog(dir, service.name);
  deps.log(
    `${TOOL} up: running \`${plan.runs}\` on port ${String(port)}, and waiting up to ${String(service.timeoutMs / 1000)} s for it to answer   (log: ${log})`,
  );
  let done = false;
  const system: ServiceSystem = {
    ...deps.system,
    spawnGroup(command, options) {
      first.leader = deps.system.spawnGroup(command, options);
      return first.leader;
    },
  };
  const ignored = plan.mayIgnorePort
    ? otherPort(
        deps,
        () => first.leader,
        port,
        () => done,
      ).then(async other => {
        if (other !== null && first.leader !== null) await end(deps, first.leader);
        return other;
      })
    : Promise.resolve(null);
  let detail: string;
  try {
    detail = await starting.ensure(service, system);
  } catch (error) {
    done = true;
    const other = await ignored;
    if (other !== null) throw ignoresPort(plan, other, port);
    if (error instanceof ServiceFailed) throw explained(plan, lastRun(log), port) ?? error;
    throw error;
  }
  done = true;
  await ignored;
  const answered = await firstAnswer(port, service.timeoutMs, deps.clock);
  if (answered === 'closed' || answered === 'silent') {
    const problem =
      answered === 'closed'
        ? `opened port ${String(port)} and closed it again before it answered`
        : `opened port ${String(port)} and gave no HTTP answer there in ${String(service.timeoutMs / 1000)} s`;
    throw explained(plan, lastRun(log), port) ?? new ServiceFailed(service.name, problem, log);
  }
  first.config = webConfig(plan, answered);
  const wrote = write(deps, plan, plan.config(answered))
    ? `so up wrote ${plan.file} with the guesses above. Change a wrong one there`
    : `and ${plan.file} appeared meanwhile, so up left that file as it is`;
  first.written = true;
  const page =
    answered.status === 200
      ? ''
      : answered.status >= 500
        ? `. The server runs, but its first page fails with HTTP ${String(answered.status)}`
        : `. Its first page answers HTTP ${String(answered.status)}; set web.path there if the app lives at another path`;
  return `${detail}; it answers, ${wrote}${page}`;
}

/** Writes the config unless a file is there by now, and says whether it did. */
function write(deps: EnvDeps, plan: WorkedOut, config: Record<string, unknown>): boolean {
  try {
    fs.writeFileSync(plan.file, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  rememberWorkedOut(stateDir(deps.env), plan.file, config);
  return true;
}

function ignoresPort(plan: WorkedOut, other: number, port: number): FirstUpFailed {
  const file = plan.entry === null ? 'its code' : `${plan.entry} or a file it loads`;
  return new FirstUpFailed(
    `the server uses port ${String(other)} although it was given ${String(port)}, the lane's port, so two lanes can't both run it`,
    `make ${file} take the port from the environment, such as process.env.PORT ?? ${String(other)}, and run ${CLI} up again`,
  );
}

/** Whether an error says the worked-out start failed, as opposed to the machine or the lane. */
export function firstUpFailure(first: FirstUp, error: unknown): FirstUpFailed | null {
  if (error instanceof FirstUpFailed) return error;
  if (!(error instanceof ServiceFailed) && !(error instanceof HookFailed)) return null;
  const { plan } = first;
  const missing = plan.missingEnv.map(m => m.file);
  const before = [
    ...(missing.length > 0
      ? [`if the app needs ${missing.join(' and ')}, copy ${missing.length === 1 ? 'it' : 'them'} here as said above`]
      : []),
    ...(halfInstalled(plan)
      ? [`delete ${path.join(plan.installs.dir, 'node_modules')}, whose install doesn't look finished`]
      : []),
    `make ${error instanceof HookFailed ? 'the install' : `\`${plan.runs}\``} work in ${path.dirname(plan.file)}`,
  ];
  const another = error instanceof HookFailed ? 'the project installs another way' : 'another command starts the app';
  const byHand = `write ${CONFIG_FILE} with that command ('${CLI} schema' prints its JSON Schema)`;
  return new FirstUpFailed(error.message, `${before.join('; ')}; then run ${CLI} up again. If ${another}, ${setupFix(byHand)}`);
}

/** Whether node_modules lacks the file its package manager writes last. */
function halfInstalled({ installs }: WorkedOut): boolean {
  const last = { npm: '.package-lock.json', pnpm: '.modules.yaml', yarn: null, bun: null }[installs.manager];
  if (last === null) return false;
  const modules = path.join(installs.dir, 'node_modules');
  return fs.existsSync(modules) && !fs.existsSync(path.join(modules, last));
}
