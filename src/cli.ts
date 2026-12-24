#!/usr/bin/env node
import './started.ts';
import fs from 'node:fs';
import path from 'node:path';
import { AGENT_COMMANDS, AGENT_HELP, AGENT_USAGE, runAgentCommand } from './agents/cli.ts';
import { realInstaller } from './agents/package.ts';
import { BENCH_COMMANDS, BENCH_HELP, BENCH_USAGE, runBenchCommand } from './bench-cli.ts';
import { systemClock } from './clock.ts';
import { createEmulatorBackend } from './devices/emulator.ts';
import { makesTemplates, simctlBackendFor } from './devices/simctl.ts';
import { createXcrunTools } from './devices/xcrun.ts';
import { prewarmEngine } from './driver/client.ts';
import { machineFailure } from './failure.ts';
import { DRIVER_COMMANDS, DRIVER_HELP, DRIVER_USAGE, runDriverCommand } from './driver-cli.ts';
import { TOOL } from './name.ts';
import {
  detachedWorker,
  HOOK_COMMANDS,
  HOOK_HELP,
  HOOK_USAGE,
  runHookCommand,
  SESSION_END_OWNER_ENV,
} from './plugin/hook-cli.ts';
import { systemProcesses } from './processes.ts';
import { stateDir } from './registry/paths.ts';
import { tcpProbe } from './registry/ports.ts';
import { REGISTRY_COMMANDS, REGISTRY_HELP, REGISTRY_USAGE, runRegistryCommand } from './registry-cli.ts';
import { realServiceSystem } from './services/system.ts';
import { UP_COMMANDS, UP_HELP, UP_USAGE, runUpCommand } from './up-cli.ts';
import type { EnvDeps } from './up/deps.ts';
import { systemToolchain } from './up/preflight.ts';
import { NO_TEMPLATES, passBy, runSweep, sweeper, SWEEP_COMMAND, type SweepSite, sweepTick } from './up/sweep.ts';
import { relaunchApp, signInApp } from './up/up.ts';
import { upWaker } from './up/waker.ts';
import { asksForHelp, helpOf, type UsageGroup } from './usage.ts';

const USAGE = `Usage: ${TOOL} <command>

${REGISTRY_USAGE}
${UP_USAGE}
${DRIVER_USAGE}
${HOOK_USAGE}
${AGENT_USAGE}
${BENCH_USAGE}
Options:
  --help     Print this help; ${TOOL} <command> --help prints one command's.
  --version  Print the version.
`;

const GROUPS: readonly UsageGroup<string>[] = [REGISTRY_HELP, UP_HELP, DRIVER_HELP, HOOK_HELP, AGENT_HELP, BENCH_HELP];

/** The commands that don't pass by the sweep first: those that run it, those that pass by later, and `schema`, which never opens the state folder. */
const WITHOUT_PASS_BY: ReadonlySet<string> = new Set(['hook', SWEEP_COMMAND, 'reap', 'schema']);

function commandHelp(command: string): string | null {
  for (const group of GROUPS) {
    const text = helpOf(group, command);
    if (text !== null) return text;
  }
  return null;
}

function version(): string {
  const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  return manifest.version;
}

function onCancel(cancel: () => void): () => void {
  const handler = (signal: NodeJS.Signals) => {
    cancel();
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', handler);
  process.once('SIGTERM', handler);
  return () => {
    process.off('SIGINT', handler);
    process.off('SIGTERM', handler);
  };
}

async function main(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  if (command === '--version') {
    process.stdout.write(`${version()}\n`);
    return 0;
  }
  if (command === '--help') {
    process.stdout.write(USAGE);
    return 0;
  }
  if (command === undefined) {
    process.stderr.write(USAGE);
    return 2;
  }
  const help = asksForHelp(command, rest) ? commandHelp(command) : null;
  if (help !== null) {
    process.stdout.write(help);
    return 0;
  }
  const stdout = (text: string) => process.stdout.write(text);
  const stderr = (text: string) => process.stderr.write(text);
  const state = stateDir(process.env);
  const startSweep = sweeper(process.argv[1] ?? '', process.env);
  const site: SweepSite = { dir: state, makesTemplates: makesTemplates(process.env) };
  const passingBy = () => {
    passBy(site, startSweep);
  };
  if (!WITHOUT_PASS_BY.has(command)) {
    passBy({ ...site, makesTemplates: false }, sweeper(process.argv[1] ?? '', process.env, [NO_TEMPLATES]));
  }
  const mac = process.platform === 'darwin';
  const android = createEmulatorBackend({ env: process.env, logDir: path.join(state, 'emulators') });
  const devices = mac ? { ios: simctlBackendFor(process.env), android } : { android };
  const sim = mac ? createXcrunTools() : null;
  const envDeps = (): EnvDeps => ({
    env: process.env,
    cwd: process.cwd(),
    log: line => stderr(`${line}\n`),
    processes: systemProcesses,
    ports: tcpProbe,
    devices,
    sim,
    system: realServiceSystem,
    toolchain: systemToolchain,
    startDriver: async (lane, at, javaHome) => {
      await prewarmEngine({
        stateDir: at,
        lane,
        env: process.env,
        ...(javaHome === undefined ? {} : { javaHome }),
        progress: line => stderr(`${TOOL} up: driver: ${line}\n`),
      });
    },
    clock: systemClock,
    onCancel,
    passBy: passingBy,
  });
  if (command === SWEEP_COMMAND) {
    const [option, ...extra] = rest;
    if (extra.length > 0 || (option !== undefined && option !== NO_TEMPLATES)) {
      process.stderr.write(`${TOOL} ${SWEEP_COMMAND} takes no argument but ${NO_TEMPLATES}\n`);
      return 2;
    }
    await runSweep({
      dir: state,
      env: process.env,
      processes: systemProcesses,
      system: realServiceSystem,
      clock: systemClock,
      devices,
      sim,
      ports: tcpProbe,
      makesTemplates: option !== NO_TEMPLATES,
      log: line => process.stderr.write(`${new Date().toISOString()} ${line}\n`),
    });
    return 0;
  }
  if ((REGISTRY_COMMANDS as readonly string[]).includes(command)) {
    return runRegistryCommand(command, rest, {
      env: process.env,
      cwd: process.cwd(),
      stdout,
      stderr,
      processes: systemProcesses,
      ports: tcpProbe,
      devices,
      onCancel,
      sim,
      system: realServiceSystem,
      passBy: passingBy,
    });
  }
  if ((HOOK_COMMANDS as readonly string[]).includes(command)) {
    const worker = process.env[SESSION_END_OWNER_ENV] !== undefined;
    const code = await runHookCommand(rest, {
      env: process.env,
      cwd: process.cwd(),
      stdout,
      stderr,
      processes: systemProcesses,
      ports: tcpProbe,
      devices,
      sim,
      system: realServiceSystem,
      stdin: worker || process.stdin.isTTY ? '' : fs.readFileSync(0, 'utf8'),
      startWorker: detachedWorker(process.argv[1] ?? ''),
    });
    if (worker) passingBy();
    return code;
  }
  if ((UP_COMMANDS as readonly string[]).includes(command)) {
    return runUpCommand(command, rest, envDeps(), stdout);
  }
  if ((DRIVER_COMMANDS as readonly string[]).includes(command)) {
    return runDriverCommand(command, rest, {
      env: process.env,
      cwd: process.cwd(),
      stdout,
      stderr,
      stdin: process.stdin,
      output: process.stdout,
      processes: systemProcesses,
      devices,
      wake: upWaker(envDeps()),
      relaunch: (lane, config) => relaunchApp(envDeps(), lane, config),
      signIn: (lane, config) => signInApp(envDeps(), lane, config),
      sweep: {
        run: () => {
          sweepTick(site, devices, startSweep);
        },
      },
    });
  }
  if ((AGENT_COMMANDS as readonly string[]).includes(command)) {
    return runAgentCommand(command, rest, {
      env: process.env,
      cwd: process.cwd(),
      stdout,
      stderr,
      install: realInstaller,
      terminal: process.stdin.isTTY && process.stdout.isTTY ? { input: process.stdin, output: process.stdout } : null,
    });
  }
  if ((BENCH_COMMANDS as readonly string[]).includes(command)) {
    return runBenchCommand(command, rest, {
      env: process.env,
      cwd: process.cwd(),
      argv: args,
      stdout,
      stderr,
      processes: systemProcesses,
      onSignal: handler => {
        process.on('SIGINT', handler);
        process.on('SIGTERM', handler);
        return () => {
          process.off('SIGINT', handler);
          process.off('SIGTERM', handler);
        };
      },
    });
  }
  process.stderr.write(`${TOOL}: '${command}' isn't built yet.\n`);
  return 2;
}

async function run(args: string[]): Promise<number> {
  try {
    return await main(args);
  } catch (error) {
    const [command = '', ...rest] = args;
    const failed = await machineFailure(error, { command, args: rest, env: process.env });
    if (failed === null) throw error;
    process.stderr.write(`${failed.text}\n`);
    return failed.code;
  }
}

process.exitCode = await run(process.argv.slice(2));
