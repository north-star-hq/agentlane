import dns from 'node:dns/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CLI } from '../name.ts';
import { runsElsewhere } from '../services/services.ts';
import type { ServiceSystem } from '../services/system.ts';

/** A lane's service and the port it claimed for it. */
export interface ServicePort {
  name: string;
  port: number;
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
  /** The services whose port another folder's process listens on, with that process. */
  elsewhere: (ServicePort & Server)[];
  /** The services whose listener, or its folder, can't be read. */
  unread: ServicePort[];
  /** The services something listens for. */
  answering: ServicePort[];
}

/** The services whose every listener runs this worktree's code. */
export function ownServices(seen: ServicesSeen): ServicePort[] {
  const others = [...seen.unread, ...seen.elsewhere].map(s => s.port);
  return seen.answering.filter(s => !others.includes(s.port));
}

/** Whose code answers on each service's port, judged as `doctor` judges it. */
export async function seeServices(
  system: ServiceSystem,
  worktree: string,
  services: readonly ServicePort[],
  known: KnownFolders = new Map(),
): Promise<ServicesSeen> {
  const seen: ServicesSeen = { elsewhere: [], unread: [], answering: [] };
  if (services.length === 0) return seen;
  const listening = await listeningOn(
    system,
    services.map(s => s.port),
    worktree,
    known,
  );
  for (const service of services) {
    const listeners = listening.get(service.port) ?? null;
    if (listeners === null || listeners.some(l => l.folder === null)) seen.unread.push(service);
    if (listeners !== null && listeners.length > 0) seen.answering.push(service);
    for (const { pid, folder } of listeners ?? []) {
      if (folder !== null && runsElsewhere(folder, worktree)) seen.elsewhere.push({ ...service, pid, folder });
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
  | ({ kind: 'elsewhere' } & Server)
  | { kind: 'silent' }
  | { kind: 'cant-tell'; why: string };

export interface AddressSite {
  worktree: string;
  /** The lane's services whose code was already found to be this worktree's. */
  services: readonly ServicePort[];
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

export async function judgeAddress(system: ServiceSystem, site: AddressSite, address: string): Promise<AddressCode> {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return { kind: 'cant-tell', why: `${address} is not a full address` };
  }
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  if (!(await onThisMachine(url.hostname.replace(/^\[|\]$/g, '')))) {
    return { kind: 'cant-tell', why: `${url.host} is not on this machine` };
  }
  const service = site.services.find(s => s.port === port);
  if (service) return { kind: 'here', service: service.name, pid: null };
  const listeners = (await listeningOn(system, [port], site.worktree)).get(port) ?? null;
  if (listeners === null) return { kind: 'cant-tell', why: `what listens on ${String(port)} can't be read` };
  for (const { pid, folder } of listeners) {
    if (folder === null || !runsElsewhere(folder, site.worktree)) continue;
    const command = system.processes.info(pid)?.command ?? '';
    if (passesOn(command) || holdsNoProject(folder)) {
      const program = path.basename(command.trim().split(/\s+/)[0] ?? '') || 'a program';
      return {
        kind: 'cant-tell',
        why: `${program} (pid ${String(pid)}) answers there, and where it sends requests can't be read`,
      };
    }
    return { kind: 'elsewhere', pid, folder };
  }
  const unread = listeners.find(l => l.folder === null);
  if (unread) return { kind: 'cant-tell', why: `the folder of pid ${String(unread.pid)}, which answers there, can't be read` };
  const [first] = listeners;
  return first ? { kind: 'here', service: null, pid: first.pid } : { kind: 'silent' };
}

/** The repository a folder belongs to, by its `.git` folder, which every worktree of the repository shares; null outside git. */
export function repositoryOf(folder: string): string | null {
  for (let dir = path.resolve(folder); ; dir = path.dirname(dir)) {
    const git = path.join(dir, '.git');
    try {
      if (fs.statSync(git).isDirectory()) return fs.realpathSync(git);
      const target = /^gitdir: (.*)$/m.exec(fs.readFileSync(git, 'utf8'))?.[1] ?? '';
      const shared = /^(.*)[\\/]worktrees[\\/][^\\/]+$/.exec(path.resolve(dir, target.trim()))?.[1];
      return fs.realpathSync(shared ?? path.resolve(dir, target.trim()));
    } catch {
      if (dir === path.dirname(dir)) return null;
    }
  }
}
