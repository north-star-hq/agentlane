import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import { setupFix } from '../agents/skills.ts';
import type { Clock } from '../clock.ts';
import { DeviceBackendError } from '../devices/backend.ts';
import { DeviceStateError } from '../devices/common.ts';
import { DeviceCommandError } from '../devices/xcrun.ts';
import { WEB_URL_ENV } from '../hooks/env.ts';
import { HookFailed } from '../hooks/run.ts';
import { CLI, CONFIG_FILE, TOOL } from '../name.ts';
import {
  forPlatform,
  parseProjectConfig,
  type PlatformConfig,
  type ProjectPlatform,
  type ServiceConfig,
} from '../project/config.ts';
import {
  CantWorkOut,
  isExpo,
  readProject,
  workOutIos,
  workOutWeb,
  type Answered,
  type AppToStart,
  type WorkedOut,
  type WorkedOutIos,
} from '../project/detect.ts';
import { rememberWorkedOut } from '../project/other-configs.ts';
import { DEFAULT_READY_HOST, WEB_PLATFORM } from '../project/schema.ts';
import { stateDir } from '../registry/paths.ts';
import { PortTaken, probeReady, ServiceFailed } from '../services/services.ts';
import { portsOf, type ServiceSystem } from '../services/system.ts';
import { commandIn } from '../printed.ts';
import { git, readText } from '../project/worktree.ts';
import { shellQuote } from '../registry/format.ts';
import { wholeInstall } from './cut-install.ts';
import type { EnvDeps } from './deps.ts';
import { serviceLog } from './lane-files.ts';
import { projectFindings, toolchainFindings } from './preflight.ts';

const ANSWER_POLL_MS = 250;
const PORT_POLL_MS = 1000;
/** How long a server may answer on another port before the lane's port counts as ignored: some open a second port first. */
const OTHER_PORT_MS = 10_000;
const STOP_MS = 3000;
/** How long the lane's port may stay closed again after it opened: a dev server that restarts itself closes it for a moment. */
const CLOSED_MS = 3000;
/** How long a server may answer with a server error before that counts as its page's answer: Nuxt sends 503 as it starts. */
const STARTING_MS = 15_000;
const UPGRADE_REQUIRED = 426;
/** How long a server that watches its folder may take to notice the config `up` wrote there. */
const NOTICES_MS = 3000;

/** A first `up`: one in a project with no config, on the config it worked out and hasn't written yet. */
export interface FirstUp<P extends WorkedOut | WorkedOutIos = WorkedOut | WorkedOutIos> {
  plan: P;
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

/** Stands for the bundle id until the build says it. */
const UNKNOWN_ID = 'not-built.yet';

export function iosConfig(plan: WorkedOutIos, bundleId: string): PlatformConfig {
  return forPlatform(parseProjectConfig(plan.config(bundleId), plan.file), 'ios');
}

export const isWebStart = (first: FirstUp): first is FirstUp<WorkedOut> => first.plan.platform === WEB_PLATFORM;
export const isIosStart = (first: FirstUp): first is FirstUp<WorkedOutIos> => first.plan.platform === 'ios';

/**
 * How to start an Expo project whose platform nobody named: on iOS, or in the browser where the project or this machine
 * can't do that. A platform somebody named is worked out as it is, and up's preflight says what the machine lacks for it.
 */
async function chooseExpoApp(deps: EnvDeps, project: AppToStart): Promise<WorkedOut | WorkedOutIos> {
  let lack: { found: string; fix: string };
  try {
    const plan = workOutIos(project);
    const config = iosConfig(plan, UNKNOWN_ID);
    const toolchain = await toolchainFindings(
      config,
      { env: deps.env, toolchain: deps.toolchain, backend: deps.devices.ios },
      true,
    );
    const own = await projectFindings(config, 'claim', deps.env, true);
    const unmet = [...toolchain.findings, ...own].find(finding => !finding.ok);
    if (unmet === undefined) return plan;
    lack = { found: `${unmet.name}: ${unmet.detail}`, fix: unmet.fix };
  } catch (error) {
    if (!(error instanceof CantWorkOut)) throw error;
    lack = error;
  }
  let web: WorkedOut;
  try {
    web = workOutWeb(project);
  } catch (error) {
    if (!(error instanceof CantWorkOut) || error.found === lack.found) throw error;
    throw new CantWorkOut(
      project.start,
      `it can't build this Expo app for iOS here (${lack.found}), and it can't open it in a browser either: ${error.found}`,
      `for iOS: ${lack.fix}; or for the browser: ${error.fix}. Then run ${CLI} up again`,
    );
  }
  const instead = `up starts this Expo app in the browser, since it can't build it for iOS here (${lack.found})`;
  const then = `Then delete the ${CONFIG_FILE} that up writes for the browser, unless you put iOS in it, and run ${CLI} up again`;
  return { ...web, notes: [`${instead}. For iOS: ${lack.fix}. ${then}`, ...web.notes] };
}

/** What a person would run in place of what `up` worked out. */
function asByHand({ runs, installs: { manager, command } }: FirstUp['plan']): string {
  return command === null ? `\`${runs}\`` : `\`${manager} install\` and \`${runs}\``;
}

export async function beginFirstUp(deps: EnvDeps, start: string, platform: ProjectPlatform | undefined): Promise<FirstUp> {
  const project = readProject(start, deps.env, stateDir(deps.env));
  const plan =
    platform === 'ios'
      ? workOutIos(project)
      : platform === undefined && isExpo(project)
        ? await chooseExpoApp(deps, project)
        : workOutWeb(project);
  const say = (line: string) => {
    deps.log(`${TOOL} up: ${line}`);
  };
  say(`no ${CONFIG_FILE} here, so up worked out how to start this project:`);
  for (const guess of plan.guesses) say(`  ${guess.what}: ${guess.value}   (${guess.from})`);
  say(
    `  this does what ${asByHand(plan)} would do here${plan.platform === 'ios' ? ', and builds the app' : ''}, and nothing worse`,
  );
  for (const note of [...(plan.platform === 'ios' ? plan.building : []), ...plan.notes]) say(note);
  const config =
    plan.platform === 'ios'
      ? iosConfig(plan, plan.bundleId ?? UNKNOWN_ID)
      : webConfig(plan, { path: '/', status: 200, host: null, again: true });
  return { plan, config, written: false, leader: null };
}

async function get(url: string, timeoutMs: number): Promise<Response | null> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
    await response.body?.cancel();
    return response;
  } catch {
    return null;
  }
}

interface Page {
  path: string;
  status: number;
  /** Where a redirect takes the browser outside the lane's server, without its query; null when it stays there. */
  leads: string | null;
}

const LOOPBACK = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|.+\.localhost)$/;
const REDIRECTS = 10;

/** A path of ordinary words, such as /en-US/sign-in. Any other may hold a token, as a sign-in link does. */
const WORD = '(?:[A-Z]?[a-z]{1,15}|[A-Z]{2})';
const PLAIN_PATH = new RegExp(`^(?:/${WORD}(?:[-_.]${WORD})*)*/?$`);

/** An address as `up` may print it. */
function shownAddress(address: string): string {
  const { origin, pathname } = new URL(address);
  return `${origin}${PLAIN_PATH.test(pathname) ? pathname : '/…'}`;
}

const onThisMachine = (address: string) => LOOPBACK.test(new URL(address).hostname);

/** What `page` answers on `port`, after the redirects that stay on it; null when nothing there speaks HTTP. */
async function pageAt(port: number, page: string, timeoutMs: number): Promise<Page | null> {
  let url = `http://localhost:${String(port)}${page}`;
  let answer: Page | null = null;
  for (let hop = 0; hop <= REDIRECTS; hop++) {
    const response = await get(url, timeoutMs);
    if (response === null) return answer;
    const { status } = response;
    answer = { path: page, status, leads: null };
    const location = status >= 300 && status < 400 ? response.headers.get('location') : null;
    if (location === null || !URL.canParse(location, url)) return answer;
    const next = new URL(location, url);
    if (!LOOPBACK.test(next.hostname) || next.port !== String(port) || next.protocol !== 'http:')
      return { ...answer, leads: `${next.origin}${next.pathname}` };
    url = `http://localhost:${String(port)}${next.pathname}${next.search}`;
  }
  return answer;
}

function speaksTls(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = tls.connect({ host: 'localhost', port, rejectUnauthorized: false, timeout: PORT_POLL_MS });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.once('secureConnect', () => {
      done(true);
    });
    socket.once('timeout', () => {
      done(false);
    });
    socket.once('error', () => {
      done(false);
    });
  });
}

type FirstAnswer =
  | { kind: 'page'; answered: Answered; leads: string | null }
  | { kind: 'leaves'; leads: string }
  | { kind: 'closed' | 'https' | 'silent' };

/**
 * The page to open in the lane for an app whose `/` redirects to another server on this machine: an app that has its own
 * address written down names that and not the lane's, and the page it means is here too. Null when this server hasn't it,
 * or when its path may hold a token, which has no place in the config.
 */
async function pageMeantBy(leads: string, port: number, timeoutMs: number): Promise<Page | null> {
  const { pathname } = new URL(leads);
  if (!PLAIN_PATH.test(pathname)) return null;
  const here = await pageAt(port, pathname, timeoutMs);
  return here !== null && here.leads === null && here.status < 400 ? here : null;
}

/**
 * The server's first answer; or that its pages lead to another server on this machine, that it speaks only HTTPS, stays
 * silent, or closed its port again, as one does that exits once it finds it can't run.
 */
async function firstAnswer(port: number, timeoutMs: number, clock: Clock): Promise<FirstAnswer> {
  const deadline = clock.now() + timeoutMs;
  const left = () => Math.max(1, deadline - clock.now());
  let closedAt: number | null = null;
  let failingSince: number | null = null;
  for (;;) {
    const first = await pageAt(port, '/', left());
    if (first !== null && first.status >= 500) failingSince ??= clock.now();
    const settled = failingSince !== null && clock.now() - failingSince >= STARTING_MS;
    if (first !== null && (first.status < 500 || settled)) {
      const { leads } = first;
      const page = leads !== null && onThisMachine(leads) ? await pageMeantBy(leads, port, left()) : first;
      if (page === null) return { kind: 'leaves', leads: leads ?? '' };
      const { path: opens, status } = page;
      const usual = await probeReady({ kind: 'tcp', host: DEFAULT_READY_HOST }, port);
      const host = usual.ready ? DEFAULT_READY_HOST : 'localhost';
      const steady = status < 500 && page.leads === null;
      const again = steady && (await probeReady({ kind: 'http', host, path: opens, status, body: null }, port)).ready;
      return { kind: 'page', answered: { path: opens, status, host: usual.ready ? null : host, again }, leads };
    }
    if (first === null && (await speaksTls(port))) return { kind: 'https' };
    const now = clock.now();
    const open = await probeReady({ kind: 'tcp', host: 'localhost' }, port);
    closedAt = open.ready ? null : (closedAt ?? now);
    if (closedAt !== null && now - closedAt >= CLOSED_MS) return { kind: 'closed' };
    if (now >= deadline) return { kind: 'silent' };
    await clock.sleep(ANSWER_POLL_MS);
  }
}

/** Waits for a server that starts again when its folder changes to have done so for the config, and to answer. */
async function afterRestart(port: number, timeoutMs: number, clock: Clock): Promise<void> {
  const noticed = clock.now() + NOTICES_MS;
  while ((await probeReady({ kind: 'tcp', host: 'localhost' }, port)).ready) {
    if (clock.now() >= noticed) return;
    await clock.sleep(ANSWER_POLL_MS);
  }
  const deadline = clock.now() + timeoutMs;
  while (clock.now() < deadline && (await get(`http://localhost:${String(port)}/`, timeoutMs)) === null)
    await clock.sleep(ANSWER_POLL_MS);
}

/** Whether a port is Node's debugger, which `--inspect` opens before the program runs. */
async function isDebugger(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://localhost:${String(port)}/json/version`, { signal: AbortSignal.timeout(PORT_POLL_MS) });
    return (await response.text()).includes('Protocol-Version');
  } catch {
    return false;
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
  const debuggers = new Set<number>();
  while (!stopped()) {
    await deps.clock.sleep(PORT_POLL_MS);
    const pid = leader();
    if (pid === null || stopped()) continue;
    const family = [pid, ...(deps.system.groupMembers(pid) ?? []), ...(deps.system.descendants(pid) ?? []).map(d => d.pid)];
    const open = portsOf([...new Set(family)]);
    if (open === undefined || open.has(port)) return null;
    for (const other of open) {
      if (debuggers.has(other)) continue;
      const response = await get(`http://localhost:${String(other)}/`, PORT_POLL_MS);
      if (response === null || response.status === UPGRADE_REQUIRED) continue;
      if (await isDebugger(other)) {
        debuggers.add(other);
        continue;
      }
      const first = since.get(other) ?? deps.clock.now();
      since.set(other, first);
      if (deps.clock.now() - first >= OTHER_PORT_MS && !stopped()) return other;
    }
  }
  return null;
}

async function end(deps: EnvDeps, group: number): Promise<void> {
  deps.system.signalGroup(group, 'SIGTERM');
  await deps.clock.sleep(STOP_MS);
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
export async function proveFirstUp(first: FirstUp<WorkedOut>, starting: Starting): Promise<string> {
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
  const answer = await firstAnswer(port, service.timeoutMs, deps.clock);
  if (answer.kind === 'leaves') {
    throw new FirstUpFailed(
      `the app sends the browser to ${shownAddress(answer.leads)} and not to port ${String(port)}, the lane's, so two lanes can't each show their own`,
      `make the app take its own address from a variable, and write ${CONFIG_FILE} with a start command that sets it to "$${WEB_URL_ENV}" ('${CLI} schema' prints its JSON Schema)`,
    );
  }
  if (answer.kind === 'https') {
    throw new FirstUpFailed(
      `\`${plan.runs}\` serves only HTTPS on port ${String(port)}, and a lane opens its web app over http`,
      `add a dev script that serves plain http, such as next dev without --experimental-https or Vite without its https option, and run ${CLI} up again`,
    );
  }
  if (answer.kind !== 'page') {
    const problem =
      answer.kind === 'closed'
        ? `opened port ${String(port)} and closed it again before it answered`
        : `opened port ${String(port)} and gave no HTTP answer there in ${String(service.timeoutMs / 1000)} s`;
    throw explained(plan, lastRun(log), port) ?? new ServiceFailed(service.name, problem, log);
  }
  const { answered, leads } = answer;
  first.config = webConfig(plan, answered);
  const wrote = writeFirst(deps, first, plan.config(answered));
  if (plan.restarts) await afterRestart(port, service.timeoutMs, deps.clock);
  return `${detail}; it answers, ${wrote}${describePage(answered, leads)}`;
}

function describePage({ path: opens, status }: Answered, leads: string | null): string {
  if (leads !== null) {
    const own = onThisMachine(leads)
      ? `, which isn't this lane's address, so up opens ${opens} here. If the app takes its own address from a variable, such as APP_URL, set it to "$${WEB_URL_ENV}" in that file's start command, or its links leave the lane`
      : '';
    return `. Its first page sends the browser to ${shownAddress(leads)}${own}`;
  }
  if (status === 200) return '';
  return status >= 500
    ? `. The server runs, but its first page fails with HTTP ${String(status)}`
    : `. Its first page answers HTTP ${String(status)}; set web.path there if the app lives at another path`;
}

/** What a file system without hard links answers when asked for one. */
const NO_LINKS = ['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'];

/** Makes `file` with all of `text` in it, or not at all; false when a file is there already, which stays as it is. */
function publish(file: string, text: string): boolean {
  const whole = `${file}.${String(process.pid)}.tmp`;
  try {
    fs.writeFileSync(whole, text);
    try {
      fs.linkSync(whole, file);
    } catch (error) {
      if (!NO_LINKS.includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      fs.copyFileSync(whole, file, fs.constants.COPYFILE_EXCL);
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    fs.rmSync(whole, { force: true });
  }
}

/** Writes the config unless a file is there by now, and says whether it did. */
function write(deps: EnvDeps, plan: WorkedOut | WorkedOutIos, config: Record<string, unknown>): boolean {
  if (!publish(plan.file, `${JSON.stringify(config, null, 2)}\n`)) return false;
  rememberWorkedOut(stateDir(deps.env), plan.file, config);
  return true;
}

/** Writes the config of a first `up` whose app answered, and says so as a clause. */
export function writeFirst(deps: EnvDeps, first: FirstUp, config: Record<string, unknown>): string {
  const { plan } = first;
  const wrote = write(deps, plan, config);
  first.written = true;
  return wrote
    ? `so up wrote ${plan.file} with the guesses above. Change a wrong one there`
    : `and ${plan.file} appeared meanwhile, so up left that file as it is`;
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
  const { plan } = first;
  if (error instanceof DeviceStateError || error instanceof DeviceCommandError || error instanceof DeviceBackendError)
    return new FirstUpFailed(plan.scrub(error.message), `run ${CLI} up again once that is right`);
  if (error instanceof PortTaken)
    return new FirstUpFailed(plan.scrub(error.message), `run ${CLI} up again, which takes another port for the lane`);
  if (!(error instanceof ServiceFailed) && !(error instanceof HookFailed)) return null;
  if (error instanceof HookFailed && error.run.hook === 'build') {
    return new FirstUpFailed(
      plan.scrub(error.message),
      `make the iOS build work, starting from the first error in that log, and run ${CLI} up again. If the project builds another way, ${setupFix(`write ${CONFIG_FILE} with that command as its build hook ('${CLI} schema' prints its JSON Schema)`)}`,
    );
  }
  const missing = plan.missingEnv.map(m => m.file);
  const { command, dir } = plan.installs;
  const unsure = command !== null && error instanceof ServiceFailed && !wholeInstall(dir);
  const before = [
    ...(missing.length > 0
      ? [`if the app needs ${missing.join(' and ')}, copy ${missing.length === 1 ? 'it' : 'them'} here as said above`]
      : []),
    ...(unsure
      ? [
          `if it lacks packages, stop what runs from ${dir} and run \`${command}\` there, since its node_modules has no sign of an install that finished`,
        ]
      : []),
    `make ${error instanceof HookFailed ? 'the install' : `\`${plan.runs}\``} work in ${path.dirname(plan.file)}`,
  ];
  const another = error instanceof HookFailed ? 'the project installs another way' : 'another command starts the app';
  const byHand = `write ${CONFIG_FILE} with that command ('${CLI} schema' prints its JSON Schema)`;
  return new FirstUpFailed(
    plan.scrub(error.message),
    `${before.join('; ')}; then run ${CLI} up again. If ${another}, ${setupFix(byHand)}`,
  );
}
