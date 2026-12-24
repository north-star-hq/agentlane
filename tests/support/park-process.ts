import fs from 'node:fs';
import { systemProcesses } from '../../src/processes.ts';
import { tcpProbe } from '../../src/registry/ports.ts';
import { runRegistryCommand } from '../../src/registry-cli.ts';
import { realServiceSystem } from '../../src/services/system.ts';
import { FakeAdb } from '../devices/fake-adb.ts';
import { FakeDevices } from './fakes.ts';

/** `park --on android` in a process of its own, whose emulator is still saving until the file `gate` is there. */
const { avds, env, cwd, gate } = JSON.parse(process.env.PARK_PROCESS ?? '{}') as {
  avds: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  gate: string;
};

const android = new FakeDevices(avds, 'android');
android.during = what => {
  if (what !== 'shutdown') return;
  fs.writeFileSync(`${gate}.reached`, '');
  const pause = new Int32Array(new SharedArrayBuffer(4));
  while (!fs.existsSync(gate)) Atomics.wait(pause, 0, 0, 25);
};
const adbs = new Map<string, FakeAdb>();
const adb = (serial: string) => {
  const known = adbs.get(serial) ?? new FakeAdb(serial);
  adbs.set(serial, known);
  return known;
};
const say = (text: string) => {
  process.stderr.write(text);
};
process.exitCode = await runRegistryCommand('park', ['--on', 'android'], {
  env,
  cwd,
  stdout: say,
  stderr: say,
  processes: systemProcesses,
  ports: tcpProbe,
  devices: { android },
  system: realServiceSystem,
  sim: null,
  adb,
});
