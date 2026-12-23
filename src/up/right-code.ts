import dns from 'node:dns/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLI } from '../name.ts';
import { chainFrom } from '../processes.ts';
import { listenersOn, runsElsewhere } from '../services/services.ts';
import type { ServiceSystem } from '../services/system.ts';

/** A lane's service and the port it claimed for it. */
export interface ServicePort {
  name: string;
  port: number;
  /** The process `up` started for it. */
  leader?: number;
}

/** A service whose code may not be this worktree's, and why that can't be told. */
export interface UnsureService extends ServicePort {
  why: string;
}

/** A process that listens on a port and serves the code of `folder`. */
export interface Server {
  pid: number;
  folder: string;
}

/** What listens on a port: each process with its folder, null when it can't be read; null when the port can't be read. */
type Listening = { pid: number; folder: string | null }[] | null;

/** A process whose folder was read before, by pid; its start time tells it from a later process with the pid. */
export type KnownFolders = Map<number, { start: string; folder: string }>;

/**
 * The folder of each of `pids` that can be read, taken from `known` for a process that still runs. On macOS a folder
 * costs an lsof and a start time a ps, a tenth of the time, so what is read there is kept in `known`.
 */
async function foldersOf(
  system: ServiceSystem,
  reading: Promise<readonly number[]>,
  known: KnownFolders,
): Promise<ReadonlyMap<number, string>> {
  const starts = known.size === 0 ? undefined : system.running([...known.keys()]);
  const pids = await reading;
  const folders = new Map<number, string>();
  for (const pid of pids) {
    const before = known.get(pid);
    if (before && starts?.get(pid) === before.start) folders.set(pid, before.folder);
  }
  const unknown = pids.filter(pid => !folders.has(pid));
  if (unknown.length === 0) return folders;
  const read =
    (await system.foldersTogether?.(unknown)) ??
    new Map(unknown.flatMap(pid => [[pid, system.processes.cwd(pid)] as const]).filter(([, folder]) => folder !== undefined));
  const started = process.platform === 'darwin' ? system.running(unknown) : undefined;
  for (const [pid, folder] of read) {
    if (folder === undefined) continue;
    folders.set(pid, folder);
    const start = started?.get(pid);
    if (start !== undefined) known.set(pid, { start, folder });
  }
  return folders;
}

/**
 * What listens on each port. The fast read is trusted only when every process it names has a folder inside `worktree`;
 * otherwise the port is read again as `doctor` reads it, so the two judge the same listeners.
 */
async function listeningOn(
  system: ServiceSystem,
  ports: readonly number[],
  worktree: string,
  known: KnownFolders = new Map(),
): Promise<ReadonlyMap<number, Listening>> {
  const reading = system.listeningTogether?.(ports) ?? Promise.resolve(undefined);
  const folders = await foldersOf(
    system,
    reading.then(together => [...new Set([...(together?.values() ?? [])].flat())]),
    known,
  );
  const together = await reading;
  const found = new Map<number, Listening>();
  for (const port of ports) {
    const quick = together?.get(port)?.map(pid => ({ pid, folder: folders.get(pid) ?? null }));
    if (quick?.every(l => l.folder !== null && !runsElsewhere(l.folder, worktree))) {
      found.set(port, quick);
      continue;
    }
    const pids = system.listeners(port);
    found.set(port, pids?.map(pid => ({ pid, folder: system.processes.cwd(pid) ?? null })) ?? null);
  }
  return found;
}

export interface ServicesSeen {
  /** The services whose port another worktree's process answers on, with that process. */
  elsewhere: (ServicePort & Server)[];
  unsure: UnsureService[];
  /** The services something listens for. */
  answering: ServicePort[];
}

export const NOTHING_SEEN: ServicesSeen = { elsewhere: [], unsure: [], answering: [] };

/** The services whose every listener runs this worktree's code. */
export function ownServices(seen: ServicesSeen): ServicePort[] {
  const others = [...seen.unsure, ...seen.elsewhere].map(s => s.port);
  return seen.answering.filter(s => !others.includes(s.port));
}

/**
 * Whose code answers on each service's port. A listener outside the worktree is another worktree's only when its folder
 * says so and the lane's own `up` didn't start it: a service may run in a container or from another repository.
 */
export async function seeServices(
  system: ServiceSystem,
  worktree: string,
  services: readonly ServicePort[],
  known: KnownFolders = new Map(),
): Promise<ServicesSeen> {
  const seen: ServicesSeen = { elsewhere: [], unsure: [], answering: [] };
  if (services.length === 0) return seen;
  const listening = await listeningOn(
    system,
    services.map(s => s.port),
    worktree,
    known,
  );
  for (const service of services) {
    const listeners = listening.get(service.port) ?? null;
    if (listeners === null || listeners.some(l => l.folder === null)) {
      const why = `the folder of what answers on ${service.name}'s port ${String(service.port)} can't be read`;
      seen.unsure.push({ ...service, why });
    }
    if (listeners !== null && listeners.length > 0) seen.answering.push(service);
    for (const { pid, folder } of listeners ?? []) {
      if (folder === null || !runsElsewhere(folder, worktree)) continue;
      const own = listenersOn(system, service.port, service.leader ?? null)?.some(l => l.pid === pid && l.ours);
      const why = own
        ? `the lane's config starts ${service.name} in ${folder}`
        : notAnotherWorktree(system, { pid, folder }, worktree);
      if (why === null) seen.elsewhere.push({ ...service, pid, folder });
      else seen.unsure.push({ ...service, why });
    }
  }
  return seen;
}

/** The ways to get a lane off a port another folder's process answers on; the first stops no process, as it may be another lane's. */
export function freshPortFixes(pids: readonly number[]): string[] {
  const who = pids.map(pid => `pid ${String(pid)}`).join(', ');
  return [
    `${CLI} release   (then ${CLI} up, which gives this lane a fresh port and leaves ${who} running)`,
    `kill ${pids.join(' ')}   (only if ${who} is yours to stop; then ${CLI} up)`,
  ];
}

/** Whose code answers at an address a test uses. */
export type AddressCode =
  /** This worktree's: the lane's `service`, or another process of this worktree, `pid`. */
  | { kind: 'here'; service: string | null; pid: number | null }
  /** Another worktree's copy of what this lane serves. */
  | ({ kind: 'elsewhere' } & Server)
  | { kind: 'silent' }
  /** Another machine's, a server's that is no copy of the lane's for sure, or that of a process nothing can be read of. */
  | { kind: 'cant-tell'; of: 'machine' | 'server' | 'process'; why: string };

export interface AddressSite {
  worktree: string;
  /** The process that runs the tests, which may have started the server itself. */
  runner?: number;
  /** The lane's services whose code was already found to be this worktree's. */
  services: readonly ServicePort[];
  unsure?: readonly UnsureService[];
}

const LOOPBACK = /^(localhost|.+\.localhost|127(\.\d{1,3}){3}|0\.0\.0\.0|::1?|host\.docker\.internal)$/i;
const LOOKUP_MS = 1000;

async function onThisMachine(host: string): Promise<boolean> {
  if (LOOPBACK.test(host)) return true;
  const own = new Set(
    Object.values(os.networkInterfaces())
      .flat()
      .map(i => i?.address),
  );
  if (own.has(host)) return true;
  const timeout = new Promise<null>(resolve => setTimeout(resolve, LOOKUP_MS, null).unref());
  const found = await Promise.race([dns.lookup(host, { all: true }).catch(() => null), timeout]);
  return found !== null && found.length > 0 && found.every(a => LOOPBACK.test(a.address) || own.has(a.address));
}

const PASSES_ON =
  /^(com\.docker\..*|docker(d|-proxy)?|OrbStack|limactl|colima|gvproxy|rootlessport|podman|caddy|nginx|haproxy|traefik|envoy|cloudflared|ngrok|ssh|sshd|socat|portless|mitm\w*|kubectl)$/i;

/** Whether a program hands requests on to a server elsewhere, such as a container engine, a proxy or a tunnel. */
function passesOn(command: string): boolean {
  const [program = '', script = ''] = command.trim().split(/\s+/);
  return (
    [program, script].some(word => PASSES_ON.test(path.basename(word).replace(/:$/, ''))) || /[\\/]portless[\\/]/.test(script)
  );
}

/** Whether a folder holds the system's or an installed program's files, so a process there names no project. */
function holdsNoProject(folder: string): boolean {
  const home = os.homedir();
  return (
    folder === '/' ||
    folder === home ||
    folder.startsWith(path.join(home, 'Library') + path.sep) ||
    /^\/(usr|opt|Library|Applications|System|etc|run|var\/(lib|run))(\/|$)/.test(folder)
  );
}

function realOf(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return file;
  }
}

/** The checkout a folder is in, and its repository by its `.git` folder, which every worktree of it shares; null outside git. */
function checkoutOf(folder: string): { root: string; repository: string } | null {
  for (let dir = path.resolve(folder); ; dir = path.dirname(dir)) {
    const git = path.join(dir, '.git');
    try {
      const root = fs.realpathSync(dir);
      if (fs.statSync(git).isDirectory()) return { root, repository: fs.realpathSync(git) };
      const target = /^gitdir: (.*)$/m.exec(fs.readFileSync(git, 'utf8'))?.[1] ?? '';
      const shared = /^(.*)[\\/]worktrees[\\/][^\\/]+$/.exec(path.resolve(dir, target.trim()))?.[1];
      return { root, repository: fs.realpathSync(shared ?? path.resolve(dir, target.trim())) };
    } catch {
      if (dir === path.dirname(dir)) return null;
    }
  }
}

/** Why a server outside `worktree` can't be said to run another worktree's code; null when it does. */
function notAnotherWorktree(system: ServiceSystem, { pid, folder }: Server, worktree: string): string | null {
  const command = system.processes.info(pid)?.command ?? '';
  if (passesOn(command) || holdsNoProject(folder)) {
    const program = path.basename(command.trim().split(/\s+/)[0] ?? '') || 'a program';
    return `${program} (pid ${String(pid)}) answers there, and where it sends requests can't be read`;
  }
  const own = checkoutOf(worktree);
  const theirs = checkoutOf(folder);
  if (own !== null && theirs !== null && theirs.repository === own.repository && theirs.root !== own.root) return null;
  return `pid ${String(pid)} answers there from ${folder}, which is no other worktree of this repository`;
}

/** What a file is, the same for each copy of it: its place in the package that holds it, else in its checkout. */
function identityOf(file: string, repository: string): string {
  const at = realOf(file);
  const inPackage = at
    .split(/[\\/]node_modules[\\/]/)
    .slice(1)
    .at(-1);
  if (inPackage !== undefined) return `node_modules/${inPackage}`;
  const checkout = checkoutOf(path.dirname(at));
  return checkout?.repository === repository ? path.relative(checkout.root, at) : at;
}

/** What a process runs and where in its checkout, without what differs between copies of one server: its port, host and options. */
function roleOf(system: ServiceSystem, pid: number, folder: string): string | null {
  const checkout = checkoutOf(folder);
  const [program, ...rest] = (system.processes.info(pid)?.command ?? '').trim().split(/\s+/);
  if (checkout === null || !program) return null;
  const words = rest.flatMap(word => {
    const named = word.replace(/^file:\/\//, '');
    if (/^[-([]|^[\d.:]+$|^localhost\b|:\/\//.test(named)) return [];
    return identityOf(path.resolve(folder, named), checkout.repository);
  });
  return JSON.stringify([path.relative(checkout.root, realOf(folder)), path.basename(program), ...new Set(words)]);
}

/** Why another worktree's server isn't sure to be a copy of what the lane serves, as a shared one isn't; null when it is one. */
function notACopy(system: ServiceSystem, { pid, folder }: Server, site: AddressSite): string | null {
  for (const process of chainFrom(system.processes, pid)) {
    if (process.pid === site.runner) return `pid ${String(pid)}, which Playwright started, answers there from ${folder}`;
  }
  const role = roleOf(system, pid, folder);
  const own = site.services.flatMap(({ port }) =>
    (system.listeners(port) ?? []).map(pid => roleOf(system, pid, system.processes.cwd(pid) ?? '/')),
  );
  if (role !== null && own.includes(role)) return null;
  return `pid ${String(pid)} answers there from ${folder}, maybe as a server the worktrees share`;
}

export async function judgeAddress(system: ServiceSystem, site: AddressSite, address: string): Promise<AddressCode> {
  const cantTell = (of: 'machine' | 'server' | 'process', why: string): AddressCode => ({ kind: 'cant-tell', of, why });
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return cantTell('machine', `${address} is not a full address`);
  }
  if (url.protocol === 'file:') {
    return runsElsewhere(path.dirname(fileURLToPath(url)), site.worktree)
      ? cantTell('machine', 'it is a file outside this worktree')
      : { kind: 'here', service: null, pid: null };
  }
  const port = Number(url.port || (/^(https|wss):$/.test(url.protocol) ? 443 : 80));
  if (!(await onThisMachine(url.hostname.replace(/^\[|\]$/g, '')))) {
    return cantTell('machine', `${url.host} is not on this machine`);
  }
  const service = site.services.find(s => s.port === port);
  if (service) return { kind: 'here', service: service.name, pid: null };
  const unsure = site.unsure?.find(s => s.port === port);
  if (unsure) return cantTell('server', unsure.why);
  const listeners = (await listeningOn(system, [port], site.worktree)).get(port) ?? null;
  if (listeners === null) return cantTell('process', `what listens on ${String(port)} can't be read`);
  for (const { pid, folder } of listeners) {
    if (folder === null || !runsElsewhere(folder, site.worktree)) continue;
    const why = notAnotherWorktree(system, { pid, folder }, site.worktree) ?? notACopy(system, { pid, folder }, site);
    return why === null ? { kind: 'elsewhere', pid, folder } : cantTell('server', why);
  }
  const unread = listeners.find(l => l.folder === null);
  if (unread) return cantTell('process', `the folder of pid ${String(unread.pid)}, which answers there, can't be read`);
  const [first] = listeners;
  return first ? { kind: 'here', service: null, pid: first.pid } : { kind: 'silent' };
}
