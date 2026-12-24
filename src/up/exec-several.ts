import type { Readable } from 'node:stream';
import { TOOL } from '../name.ts';
import { listed } from '../registry/format.ts';
import type { EnvDeps } from './deps.ts';

/** How the command for one phone or browser ended. */
export interface Ended {
  /** The code `exec` would exit with for it alone. */
  code: number;
  /** The code the command itself ended with; null for one that never started. */
  command: number | null;
}

type Written = 'stdout' | 'stderr';

/** Where a command's output goes when several run at once, whole lines at a time. */
export interface Output {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  /** For each of the two, aborted once whoever read it has gone. */
  unread: Readonly<Record<Written, AbortSignal>>;
}

/** What the command for one of several names needs of the others. */
export interface Together {
  output: Output;
  /** Resolves once the command for each other name is ready to start too, or will never be. */
  ready: () => Promise<void>;
}

let readers: Readonly<Record<Written, AbortSignal>> | null = null;

/** Tells when nobody reads this process's output any more, which then fails without ending `exec`: it has commands to look after. */
function watchReaders(): Readonly<Record<Written, AbortSignal>> {
  const watch = (stream: Written) => {
    const gone = new AbortController();
    process[stream].on('error', () => {
      gone.abort();
    });
    return gone.signal;
  };
  readers ??= { stdout: watch('stdout'), stderr: watch('stderr') };
  return readers;
}

/** The same `deps` for one phone or browser, whose name each line then starts with. */
export function namedDeps(deps: EnvDeps, on: string): EnvDeps {
  return {
    ...deps,
    log: text => {
      for (const line of text.split('\n')) deps.log(`${on}: ${line}`);
    },
  };
}

/** Passes what a stream says on to `say`, whole lines at a time, and once it ends what is left without a line's end. */
export function byLine(stream: Readable, say: (line: string) => void): void {
  let rest = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop() ?? '';
    for (const line of lines) say(line);
  });
  stream.on('close', () => {
    if (rest !== '') say(rest);
    rest = '';
  });
}

/**
 * Lets several calls wait until each has come. One that fails first counts as having come, so it holds up no other.
 */
function meetingOf(count: number): () => { come: () => void; all: Promise<void> } {
  let waiting = count;
  let open: () => void = () => undefined;
  const all = new Promise<void>(resolve => {
    open = resolve;
  });
  return () => {
    let came = false;
    const come = () => {
      if (came) return;
      came = true;
      waiting -= 1;
      if (waiting === 0) open();
    };
    return { come, all };
  };
}

/**
 * Runs `work` for each name at the same time and gives the code to exit with: that of the first, in the order named, that
 * is not 0. Nothing starts before everything is ready, so a signal that comes earlier ends `exec` with nothing run. Each
 * one's lines start with its name, and at the end one line says how all of them ended. Once whoever read the
 * output has gone, a command ends when it writes more, as one that `exec` runs alone does.
 */
export async function forEachName(
  deps: EnvDeps,
  names: readonly string[],
  stdout: (text: string) => void,
  work: (index: number, deps: EnvDeps, together: Together) => Promise<Ended>,
): Promise<number> {
  const join = meetingOf(names.length);
  const unread = watchReaders();
  const settled = await Promise.allSettled(
    names.map(async (on, index) => {
      const own = namedDeps(deps, on);
      const { come, all } = join();
      const output: Output = {
        stdout: line => {
          stdout(`${on}: ${line}\n`);
        },
        stderr: own.log,
        unread,
      };
      const ready = () => {
        come();
        return all;
      };
      try {
        return await work(index, own, { output, ready });
      } finally {
        come();
      }
    }),
  );
  const said = settled.map((result, index) => {
    const on = names[index] ?? '';
    if (result.status === 'rejected') return `${on} failed`;
    const { code, command } = result.value;
    if (command === null) return `${on} did not run (exit ${String(code)})`;
    return `${on} exited ${String(command)}${command === code ? '' : `, which counts as ${String(code)} for the reason above`}`;
  });
  deps.log(`${TOOL} exec: ${listed(said)}`);
  const broken = settled.find(result => result.status === 'rejected');
  if (broken) throw broken.reason;
  return settled.map(result => (result.status === 'fulfilled' ? result.value.code : 1)).find(code => code !== 0) ?? 0;
}
