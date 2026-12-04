import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

export interface Stretched<T> {
  value: T;
  wallMs: number;
  /** How many times longer than its CPU time a one-thread busy loop beside `work` took: 1 on an idle machine. */
  stretch: number;
}

const SPIN = 'trap "times; exit 0" TERM; echo spinning; while :; do :; done';

function cpuMs(times: string): number {
  const [user, sys] = [...times.matchAll(/(\d+)m([\d.]+)s/g)].map(m => Number(m[1]) * 60_000 + Number(m[2]) * 1000);
  assert.ok(user !== undefined && sys !== undefined, `the busy loop printed no times: ${times}`);
  return user + sys;
}

/**
 * Runs `work`, timing it, while a busy loop in a shell runs beside it, so a bound on a duration can take out what the
 * machine's load added: CPU-bound work took about `stretch` times longer than it would have on an idle machine.
 */
export async function withStretch<T>(work: () => T): Promise<Stretched<T>> {
  const spinner = spawn('/bin/sh', ['-c', SPIN], { stdio: ['ignore', 'pipe', 'ignore'] });
  let output = '';
  const closed = once(spinner, 'close');
  await new Promise<void>((resolve, reject) => {
    spinner.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes('spinning\n')) resolve();
    });
    spinner.once('close', () => {
      reject(new Error(`the busy loop exited before it spun: ${output}`));
    });
  });
  const spinStarted = performance.now();
  let value: T;
  let wallMs: number;
  try {
    const workStarted = performance.now();
    value = work();
    wallMs = performance.now() - workStarted;
  } finally {
    spinner.kill('SIGTERM');
    await closed;
  }
  const spinMs = performance.now() - spinStarted;
  const spun = cpuMs(output);
  assert.ok(spun > 0, `the busy loop got no CPU in ${spinMs.toFixed(0)} ms`);
  return { value, wallMs, stretch: Math.max(1, spinMs / spun) };
}
