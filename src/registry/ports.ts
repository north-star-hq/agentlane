import net from 'node:net';
import { Denied } from './refusal.ts';

export interface PortProbe {
  listening(ports: readonly number[]): Promise<ReadonlySet<number>>;
}

const NOTHING_THERE = new Set(['ECONNREFUSED', 'EADDRNOTAVAIL', 'ENETUNREACH', 'EAFNOSUPPORT', 'EHOSTUNREACH']);

function answers(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const done = (listening: boolean) => {
      socket.destroy();
      resolve(listening);
    };
    socket.setTimeout(timeoutMs, () => {
      // libuv runs expired timers before the I/O that arrived while the event loop was busy, so a refusal that came in
      // during a stall is only read after this timeout fires; setImmediate runs after that I/O.
      setImmediate(() => {
        done(true);
      });
    });
    socket.once('connect', () => {
      done(true);
    });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EPERM' || error.code === 'EACCES')
        reject(new Denied('ports', `the system lets this command reach no local port (${error.message})`));
      else done(!NOTHING_THERE.has(error.code ?? ''));
    });
  });
}

export const tcpProbe: PortProbe = {
  async listening(ports) {
    const results = await Promise.all(
      ports.map(async port => ((await answers('127.0.0.1', port, 500)) || (await answers('::1', port, 500)) ? port : null)),
    );
    return new Set(results.filter((p): p is number => p !== null));
  },
};
