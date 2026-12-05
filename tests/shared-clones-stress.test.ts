import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { systemProcesses } from '../src/processes.ts';
import type { RegistryConfig } from '../src/registry/config.ts';
import { readShared, SHARED_IDLE_MS } from '../src/registry/shared.ts';
import { Store } from '../src/registry/store.ts';
import { realServiceSystem } from '../src/services/system.ts';
import { runSweep } from '../src/up/sweep.ts';
import { tempDir } from './support/fakes.ts';
import { readRegistry } from './support/registry-read.ts';
import type { SharedClaimerPlan } from './support/shared-claimer.ts';
import type { SharedHolderPlan } from './support/shared-holder.ts';

const CLAIMERS_PER_CHECKOUT = 2;
const DOOMED_PER_CHECKOUT = 1;
const ROUNDS = 5;
const BARRIER_ROUND = 2;
const CLAIMER = path.join(import.meta.dirname, 'support', 'shared-claimer.ts');
const HOLDER = path.join(import.meta.dirname, 'support', 'shared-holder.ts');
const SWEEP_STEP_MS = SHARED_IDLE_MS + 60_000;
const SWEEP_TRIES = 200;
const DOOMED_COMMAND_SECONDS = '0.6';
const SEEDS = [21, 22];

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface ChildExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function runChild(script: string, plan: object, env: NodeJS.ProcessEnv = process.env): Promise<ChildExit> {
  const child = spawn(process.execPath, [script, JSON.stringify(plan)], { stdio: ['ignore', 'pipe', 'pipe'], env });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  return new Promise(resolve => {
    child.on('close', (code, signal) => {
      resolve({ code, signal, stdout, stderr });
    });
  });
}

function describeExit(exit: ChildExit): string {
  return `code ${String(exit.code)}, signal ${String(exit.signal)}\n${exit.stdout}${exit.stderr}`;
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Lanes of two checkouts of one repository, each a process of its own, wake and park around the server both declare
 * while sweeps stop it, and holders die mid-start and mid-stop. The start and stop write to one lock folder, so any
 * two that overlap, from either checkout, leave a line in `overlaps`.
 */
async function runSeed(seed: number): Promise<void> {
  const started = Date.now();
  const random = rng(seed);
  const root = tempDir(`stress-clones-${String(seed)}`);
  const stateDir = path.join(root, 'state');
  const checkouts = [path.join(root, 'repo'), path.join(root, 'repo-review')];
  const lock = path.join(root, 'lock');
  const overlaps = path.join(root, 'overlaps');
  const log = path.join(root, 'log');
  const up = path.join(root, 'up');
  const go = path.join(root, 'go');
  const parkedAtBarrier = (i: number) => path.join(root, `parked-${String(i)}`);
  for (const checkout of checkouts) fs.mkdirSync(checkout, { recursive: true });
  const guarded = (what: string, body: string) =>
    `mkdir '${lock}' 2>/dev/null || { echo '${what}' >> '${overlaps}'; exit 1; }; echo ${what} >> '${log}'; sleep \${STRESS_COMMAND_SECONDS:-0.03}; ${body}; rmdir '${lock}'`;
  const specIn = (checkout: string) => ({
    name: 'db',
    start: guarded('start', `touch '${up}'`),
    stop: guarded('stop', `rm -f '${up}'`),
    ready: `test -f '${up}'`,
    cwd: checkout,
    timeoutMs: 10_000,
  });
  const config: RegistryConfig = {
    poolSize: 0,
    emulatorPoolSize: 0,
    memoryBudgetMb: 0,
    parkMs: 365 * 24 * 60 * 60_000,
    blocks: { metro: { first: 48200, last: 48219 } },
  };
  let aheadMs = 0;
  const nextAheadMs = () => (aheadMs += SWEEP_STEP_MS);
  const state = { running: true, sweeps: 0, midStart: 0, midStop: 0, problems: [] as string[] };
  const sweep = async () => {
    const ahead = nextAheadMs();
    const report = await runSweep({
      dir: stateDir,
      env: process.env,
      processes: systemProcesses,
      system: realServiceSystem,
      clock: { now: () => Date.now() + ahead, sleep: delay },
      devices: {},
      ports: { listening: () => Promise.resolve(new Set<number>()) },
      config,
      log: () => undefined,
    });
    state.sweeps++;
    state.problems.push(...report.problems);
  };
  const doomedEnv = { ...process.env, STRESS_COMMAND_SECONDS: DOOMED_COMMAND_SECONDS };
  const doomedSweep = async (): Promise<'died' | 'lived'> => {
    const plan: SharedHolderPlan = {
      stateDir,
      config,
      aheadMs: nextAheadMs(),
      action: { kind: 'stop' },
      dieMidCommand: 'running',
    };
    const exit = await runChild(HOLDER, plan, doomedEnv);
    state.sweeps++;
    if (exit.signal === 'SIGKILL') {
      state.midStop++;
      return 'died';
    }
    if (exit.code !== 0) state.problems.push(`a sweeper that dies mid-stop: ${describeExit(exit)}`);
    return 'lived';
  };
  const records = () => readRegistry(stateDir, db => readShared(db, Date.now()).filter(s => s.name === 'db'));
  const stopped = () => {
    const all = records();
    return all.length === checkouts.length && all.every(s => s.state === 'stopped');
  };
  const sweepUntilStopped = async (when: string) => {
    for (let i = 0; i < SWEEP_TRIES; i++) {
      await sweep();
      if (stopped()) return;
      await delay(50);
    }
    state.problems.push(`${when}: the sweep did not stop the server: ${JSON.stringify(records())}`);
  };
  const events = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
  const total = checkouts.length * (CLAIMERS_PER_CHECKOUT + DOOMED_PER_CHECKOUT);
  const checkoutOf = (i: number) => checkouts[i % checkouts.length] ?? checkouts[0] ?? root;
  const claimerPlan = (i: number, rounds: SharedClaimerPlan['rounds']): SharedClaimerPlan => {
    const repository = checkoutOf(i);
    const worktree = path.join(root, 'worktrees', String(i));
    fs.mkdirSync(worktree, { recursive: true });
    return { stateDir, repository, worktree, config, spec: specIn(repository), up, startMs: Math.floor(random() * 200), rounds };
  };
  const killHoldersMidCommand = async () => {
    await sweepUntilStopped('with every lane parked');
    const lane = await runChild(
      CLAIMER,
      { ...claimerPlan(total, [{ upMs: 0, parkedMs: 0 }]), startMs: 0, dieMidCommand: 'running' },
      doomedEnv,
    );
    if (lane.signal === 'SIGKILL') state.midStart++;
    else state.problems.push(`a lane whose process dies mid-start lived: ${describeExit(lane)}`);
    for (let i = 0; i < SWEEP_TRIES && records().some(s => s.lanes.length > 0); i++) await sweep();
    for (let i = 0; i < SWEEP_TRIES; i++) {
      if ((await doomedSweep()) === 'died') break;
      await delay(50);
    }
    await sweepUntilStopped('after a sweeper died mid-stop');
  };
  try {
    Store.open(stateDir, 5000).close();
    const plans: SharedClaimerPlan[] = Array.from({ length: total }, (_, i) => ({
      ...claimerPlan(
        i,
        Array.from({ length: ROUNDS }, () => ({
          upMs: Math.floor(random() * 60),
          parkedMs: 150 + Math.floor(random() * 300),
        })),
      ),
      ...(i >= checkouts.length * CLAIMERS_PER_CHECKOUT ? { dieMidCommand: 'running' as const } : {}),
      barrier: { round: BARRIER_ROUND, parked: parkedAtBarrier(i), go },
    }));
    const exited = new Set<number>();
    const atBarrier = () => plans.every((_, i) => exited.has(i) || fs.existsSync(parkedAtBarrier(i)));
    const sweeper = (async () => {
      while (state.running) {
        if (!fs.existsSync(go) && atBarrier()) {
          try {
            await killHoldersMidCommand();
          } catch (error) {
            state.problems.push(`killing holders mid-command with every lane parked: ${String(error)}`);
          } finally {
            fs.writeFileSync(go, '');
          }
          continue;
        }
        if (random() < 0.3) await doomedSweep();
        else await sweep();
        await delay(Math.floor(random() * 20));
      }
    })();
    const exits = await Promise.all(
      plans.map(async (plan, i) => {
        const exit = await runChild(CLAIMER, plan, plan.dieMidCommand ? doomedEnv : process.env);
        exited.add(i);
        return exit;
      }),
    );
    state.running = false;
    await sweeper;
    const where = `seed ${String(seed)}`;
    for (const [i, exit] of exits.entries()) {
      if (plans[i]?.dieMidCommand && exit.signal === 'SIGKILL') state.midStart++;
      else assert.equal(exit.code, 0, `${where} claimer ${String(i)} in ${checkoutOf(i)}: ${describeExit(exit)}`);
    }
    await sweepUntilStopped('once every lane had parked and gone');
    assert.deepEqual(state.problems, [], `${where}: no sweep met a problem`);
    assert.deepEqual(
      records().map(s => [s.repository, s.state]),
      checkouts.map(c => [c, 'stopped']),
      `${where}: both checkouts record the server, and neither reads as running`,
    );
    const all = events();
    assert.equal(all.at(-1), 'stop', `${where}: once the last lane in either checkout has parked and gone, a sweep stops it`);
    assert.equal(fs.existsSync(up), false, `${where}: the last stop ran to its end`);

    assert.equal(
      fs.existsSync(overlaps) ? fs.readFileSync(overlaps, 'utf8') : '',
      '',
      `${where}: a start and a stop, or two starts, overlapped`,
    );
    const collapsed = all.filter((event, i) => !(event === 'stop' && all[i - 1] === 'stop'));
    assert.ok(
      all.length - collapsed.length <= state.midStop,
      `${where}: a stop runs again only after one whose sweeper died: ${all.join(' ')}`,
    );
    collapsed.forEach((event, i) => {
      assert.equal(event, i % 2 === 0 ? 'start' : 'stop', `${where}: event ${String(i)} of ${all.join(' ')}`);
    });
    const starts = exits.reduce((n, exit) => n + Number(/^starts (\d+)$/m.exec(exit.stdout)?.[1] ?? 0), 0);
    assert.equal(
      starts + state.midStart,
      all.filter(e => e === 'start').length,
      `${where}: every start in the log is one a lane ran, or one whose lane's process died running it`,
    );
    const stopsDuring = collapsed.filter(e => e === 'stop').length - 1;
    assert.ok(stopsDuring > 0, `${where}: the sweep stopped the server while lanes still woke and parked`);
    assert.ok(state.midStart > 0 && state.midStop > 0, `${where}: holders died mid-start and mid-stop`);
    console.log(
      `clone stress seed ${String(seed)}: ${String(total)} claimers over 2 checkouts x ${String(ROUNDS)} rounds; ${String(state.sweeps)} sweeps; ${String(starts + state.midStart)} starts and ${String(stopsDuring)} stops while lanes woke and parked; holders killed mid-start: ${String(state.midStart)}, mid-stop: ${String(state.midStop)}; ${String(Date.now() - started)} ms`,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('stress: lanes of two checkouts of one repository, in separate processes, wake and park around the server both declare while the sweep stops it and holders die mid-start and mid-stop: no start overlaps a stop or another start, and every start returns with it running', async () => {
  for (const seed of SEEDS) await runSeed(seed);
});
