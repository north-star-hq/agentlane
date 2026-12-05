import fs from 'node:fs';
import { systemClock } from '../../src/clock.ts';
import { systemProcesses } from '../../src/processes.ts';
import { tcpProbe } from '../../src/registry/ports.ts';
import { realServiceSystem } from '../../src/services/system.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import { FakeDevices } from './fakes.ts';
import { LinkedSim } from './linked-sim.ts';

/** What `exec-runner.ts` runs: `agentlane exec <args>` on the up world's fake devices, in a process of its own. */
export interface ExecRunPlan {
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** The folders of the world's fake iOS and Android backends. */
  devices: string;
  avds: string;
  args: string[];
  /** How long each simulator boot takes, and the file to create as the first one starts. */
  bootMs?: number;
  bootStarted?: string;
}

const plan = JSON.parse(process.argv[2] ?? '{}') as ExecRunPlan;
const ios = new FakeDevices(plan.devices);
const sim = new LinkedSim(ios);
sim.bootMs = plan.bootMs ?? 0;
const started = plan.bootStarted;
if (started !== undefined) {
  sim.booting = () => {
    fs.writeFileSync(started, '');
  };
}
process.exitCode = await runUpCommand(
  'exec',
  plan.args,
  {
    env: plan.env,
    cwd: plan.cwd,
    log: line => process.stderr.write(`${line}\n`),
    processes: systemProcesses,
    ports: tcpProbe,
    devices: { ios, android: new FakeDevices(plan.avds, 'android') },
    sim,
    system: realServiceSystem,
    toolchain: {
      xcodeVersion: () => Promise.resolve('Xcode 26.6 Build version 17F42'),
      androidToolchain: () => Promise.resolve(''),
      localeCharmap: () => Promise.resolve('UTF-8'),
      findJava17: () => Promise.resolve(null),
    },
    startDriver: () => Promise.resolve(),
    clock: systemClock,
  },
  text => process.stdout.write(text),
);
