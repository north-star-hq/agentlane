import { spawn } from 'node:child_process';
import { envName, TOOL } from '../name.ts';
import { hookEnvironment, resourceVariables } from '../hooks/env.ts';
import { resolveFolder } from '../registry-cli.ts';
import { runSetupHook } from './cut-install.ts';
import type { EnvDeps } from './deps.ts';
import { locateConfig } from './up.ts';

export interface SetupResult {
  ran: boolean;
  code: number;
  ms: number;
}

class SetupFailed extends Error {
  readonly code: number;

  constructor(code: number) {
    super(`the setup hook exited ${String(code)}`);
    this.name = 'SetupFailed';
    this.code = code;
  }
}

export async function runSetup(
  deps: Pick<EnvDeps, 'env' | 'cwd' | 'log' | 'processes' | 'system'>,
  worktree: string | undefined,
): Promise<SetupResult> {
  const start = worktree ?? deps.cwd;
  const folder = resolveFolder(start).worktree;
  const config = locateConfig(start);
  const hook = config.hooks.setup;
  if (!hook) {
    deps.log(`${TOOL} setup: ${config.file} has no setup hook; nothing to run`);
    return { ran: false, code: 0, ms: 0 };
  }
  const env = hookEnvironment(deps.env, { [envName('WORKTREE')]: folder }, resourceVariables(config));
  const run = (command: string, onStart?: (pid: number) => void) =>
    new Promise<void>((resolve, reject) => {
      deps.log(`${TOOL} setup: ${command}   (in ${config.dir})`);
      const child = spawn('/bin/sh', ['-c', command], { cwd: config.dir, env, stdio: ['ignore', 2, 2] });
      if (child.pid !== undefined) onStart?.(child.pid);
      child.once('error', reject);
      child.once('close', (exit, signal) => {
        const code = exit ?? (signal ? 128 : 1);
        if (code === 0) resolve();
        else reject(new SetupFailed(code));
      });
    });
  const started = Date.now();
  let failed: SetupFailed | null = null;
  try {
    await runSetupHook('setup', deps, config, hook, run);
  } catch (error) {
    if (!(error instanceof SetupFailed)) throw error;
    failed = error;
  }
  const ms = Date.now() - started;
  deps.log(`${TOOL} setup: ${failed?.message ?? 'done'} (${(ms / 1000).toFixed(1)} s)`);
  return { ran: true, code: failed?.code ?? 0, ms };
}
