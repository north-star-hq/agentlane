import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { Need } from './registry/refusal.ts';

/** What a sandbox around this process keeps it from. */
export interface Fence {
  needs: ReadonlySet<Need>;
  state: boolean;
  network: boolean;
}

const MAC = process.platform === 'darwin';

// macOS's sandbox answers EPERM. On Linux, Landlock answers EACCES and a folder mounted read-only answers EROFS.
const REFUSED: ReadonlySet<string> = new Set(MAC ? ['EPERM'] : ['EPERM', 'EACCES', 'EROFS']);

export function isRefused(error: unknown): boolean {
  return REFUSED.has((error as NodeJS.ErrnoException | undefined)?.code ?? '');
}

// Codex sets the first two for the commands it sandboxes, Anthropic's sandbox-runtime, which Claude Code uses, the third.
const MARKS = ['CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED', 'SANDBOX_RUNTIME'];

/**
 * Whether this process runs in a sandbox. On macOS one shows by what it refuses even when it allows the rest: starting
 * ps, a setuid program, or, when it allows that, a sandbox inside itself.
 */
function fenced(env: NodeJS.ProcessEnv): boolean {
  if (!MAC) return MARKS.some(name => (env[name] ?? '') !== '');
  if (psRefused()) return true;
  const inner = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  return inner.error ? isRefused(inner.error) : inner.stderr.includes('sandbox_apply');
}

function psRefused(): boolean {
  return isRefused(spawnSync('ps', ['-o', 'pid=', '-p', String(process.pid)], { timeout: 10_000 }).error);
}

function stateRefused(dir: string): boolean {
  for (let at = dir; ; at = path.dirname(at)) {
    try {
      fs.accessSync(at, fs.constants.W_OK);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || path.dirname(at) === at) return isRefused(error);
    }
  }
}

function connectRefused(host: string, port: number, waitMs: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.connect({ host, port });
    const done = (refused: boolean) => {
      socket.destroy();
      resolve(refused);
    };
    socket.setTimeout(waitMs, () => {
      done(false);
    });
    socket.once('connect', () => {
      done(false);
    });
    socket.once('error', error => {
      done(isRefused(error));
    });
  });
}

const LOOPBACK = '127.0.0.1';

function portsRefused(): Promise<boolean> {
  return new Promise(resolve => {
    const server = net.createServer();
    server.once('error', error => {
      resolve(isRefused(error));
    });
    server.listen(0, LOOPBACK, () => {
      const { port } = server.address() as net.AddressInfo;
      void connectRefused(LOOPBACK, port, 2000).then(refused => {
        server.close();
        resolve(refused);
      });
    });
  });
}

/** An address kept for documentation, which nothing answers on: https://datatracker.ietf.org/doc/html/rfc5737 */
const NOWHERE = '192.0.2.1';

/** What the sandbox around this process keeps it from, or null when it runs in none. */
export async function sandboxAround(env: NodeJS.ProcessEnv, stateDir: string): Promise<Fence | null> {
  if (!fenced(env)) return null;
  const [ports, network] = await Promise.all([portsRefused(), connectRefused(NOWHERE, 443, 300)]);
  return {
    needs: new Set<Need>([...(psRefused() ? (['processes'] as const) : []), ...(ports ? (['ports'] as const) : [])]),
    state: stateRefused(stateDir),
    network,
  };
}
