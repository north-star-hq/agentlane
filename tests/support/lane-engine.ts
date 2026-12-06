import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { TestContext } from 'node:test';
import type { EngineTarget } from '../../src/driver/client.ts';
import { enginePaths, ensurePrivateDir } from '../../src/driver/paths.ts';
import { identityOf, systemProcesses } from '../../src/processes.ts';
import type { Lane } from '../../src/registry/types.ts';
import { writeFakeAndroidSdk, writeFakeToolchain } from './driver-world.ts';

/** The lane's driver engine on the fake Maestro, whose `run` hangs until the engine is stopped. */
export function fakeDriver(root: string, stateDir: string, lane: Lane, env: NodeJS.ProcessEnv): EngineTarget {
  return {
    stateDir,
    lane,
    env: {
      ...env,
      ANDROID_HOME: writeFakeAndroidSdk(path.join(root, 'driver')).sdk,
      FAKE_LOG: path.join(root, 'maestro-events.jsonl'),
      FAKE_STATE: path.join(root, 'screen.txt'),
      FAKE_START: 'settings',
      FAKE_TAPS: '{}',
      FAKE_HANG_TOOL: 'run',
    },
    toolchain: writeFakeToolchain(path.join(root, 'driver')),
    tuning: { lanePollMs: 100, ownerPollMs: 200, touchEveryMs: 0, runnerWatchMs: 100, idleSampleMs: 3_600_000 },
  };
}

/**
 * Stands in for a driver engine from agentlane 0.6.4: its lock names only its process, and it queues `flows`, which it
 * doesn't know, behind the call it is running, then answers it with `undefined`.
 */
export async function olderEngine(t: TestContext, stateDir: string, lane: Lane, busy: boolean): Promise<void> {
  const paths = enginePaths(stateDir, lane.id);
  ensurePrivateDir(paths.dir);
  ensurePrivateDir(path.dirname(paths.socket));
  fs.writeFileSync(paths.lock, JSON.stringify(identityOf(systemProcesses, process.pid)));
  const held: net.Socket[] = [];
  const server = net.createServer(socket => {
    createInterface({ input: socket }).once('line', () => {
      if (busy) held.push(socket);
      else socket.end('undefined\n');
    });
  });
  await new Promise<void>(resolve => server.listen(paths.socket, resolve));
  t.after(() => {
    for (const socket of held) socket.destroy();
    server.close();
    fs.rmSync(paths.lock, { force: true });
  });
}
