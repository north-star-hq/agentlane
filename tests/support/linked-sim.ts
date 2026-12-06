import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import type { DeviceInfo } from '../../src/devices/tools.ts';
import { FakeSim } from '../devices/fake.ts';
import type { FakeDevices } from './fakes.ts';

/** Resolves once `file` exists. */
export async function untilFile(file: string): Promise<void> {
  while (!fs.existsSync(file)) await sleep(20);
}

/**
 * A fake simulator tool over the same devices as the pool's fake backend, as xcrun's simctl and the registry's share one
 * device set: it reads each device's booted state from the backend and writes its own boots and shutdowns there.
 */
export class LinkedSim extends FakeSim {
  readonly backend: FakeDevices;
  /** How many of the next boots fail. */
  failBoots = 0;
  /** How long each boot takes. */
  bootMs = 0;
  /** Called as each boot starts. */
  booting: ((udid: string) => void) | null = null;
  /** A file each boot waits for once it has started, before it takes bootMs. */
  bootGate: string | null = null;

  constructor(backend: FakeDevices) {
    super();
    this.backend = backend;
  }

  override device(udid: string): Promise<DeviceInfo | undefined> {
    const stored = this.backend.all().find(d => d.id === udid);
    if (stored) {
      const state = stored.booted ? 'Booted' : 'Shutdown';
      if (this.devices.has(udid)) this.get(udid).info.state = state;
      else this.addDevice(udid, state, stored.name);
    }
    return super.device(udid);
  }

  override async boot(udid: string): Promise<void> {
    this.booting?.(udid);
    if (this.bootGate !== null) await untilFile(this.bootGate);
    if (this.bootMs > 0) await sleep(this.bootMs);
    if (this.failBoots > 0) {
      this.failBoots -= 1;
      this.calls.push(`boot ${udid}`);
      throw new Error('boot failed (fake)');
    }
    await super.boot(udid);
    this.backend.setBooted(udid, true);
  }

  override async shutdown(udid: string): Promise<void> {
    await super.shutdown(udid);
    this.backend.setBooted(udid, false);
  }
}
