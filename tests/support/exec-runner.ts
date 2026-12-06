import fs from 'node:fs';
import { systemClock } from '../../src/clock.ts';
import { systemProcesses } from '../../src/processes.ts';
import { tcpProbe } from '../../src/registry/ports.ts';
import { realServiceSystem } from '../../src/services/system.ts';
import { runUpCommand } from '../../src/up-cli.ts';
import { FakeDevices } from './fakes.ts';
import { LinkedSim } from './linked-sim.ts';

/** What `exec-runner.ts` runs, from the file its one argument names: `agentlane exec <args>` on the up world's fake devices, in a process of its own. */
export interface ExecRunPlan {
  /** The environment exec reads; the runner's own when absent, as for an exec a command runs. */
  env?: NodeJS.ProcessEnv;
  /** Variables set on top of `env`. */
  envAdded?: Record<string, string>;
  cwd: string;
  /** The folders of the world's fake iOS and Android backends. */
  devices: string;
  avds: string;
  args: string[];
  /** How long each simulator boot takes, and the file to create as the first one starts. */
  bootMs?: number;
  bootStarted?: string;
  /** How many of the next simulator boots fail. */
  failBoots?: number;
  /** How long each simulator shutdown holds exec up, and the file to create as each starts. */
  shutdownMs?: number;
  shuttingDown?: string;
  stopGraceMs?: number;
  /** How often exec looks at its caller, and at the processes of a command with borrowed simulators. */
  callerPollMs?: number;
}

const plan = JSON.parse(fs.readFileSync(process.argv[2] ?? '', 'utf8')) as ExecRunPlan;
const ios = new FakeDevices(plan.devices);
const sim = new LinkedSim(ios);
sim.bootMs = plan.bootMs ?? 0;
sim.failBoots = plan.failBoots ?? 0;
const started = plan.bootStarted;
if (started !== undefined) {
  sim.booting = () => {
    fs.writeFileSync(started, '');
  };
}
const { shutdownMs, shuttingDown } = plan;
if (shutdownMs !== undefined) {
  ios.during = call => {
    if (call !== 'shutdown') return;
    if (shuttingDown !== undefined) fs.writeFileSync(shuttingDown, '');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, shutdownMs);
  };
}
process.exitCode = await runUpCommand(
  'exec',
  plan.args,
  {
    env: { ...(plan.env ?? process.env), ...plan.envAdded },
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
      findJava17: () => Promise.resolve({ home: '/jdk17', version: '17.0.20' }),
    },
    startDriver: () => Promise.resolve(),
    clock: systemClock,
    ...(plan.stopGraceMs === undefined ? {} : { stopGraceMs: plan.stopGraceMs }),
    ...(plan.callerPollMs === undefined ? {} : { callerPollMs: plan.callerPollMs }),
  },
  text => process.stdout.write(text),
);
