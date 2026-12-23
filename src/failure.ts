import { CLI, envName, TOOL } from './name.ts';
import { withoutFolder } from './printed.ts';
import { ProjectConfigError } from './project/config.ts';
import { shellQuote } from './registry/format.ts';
import { stateDir } from './registry/paths.ts';
import { Denied, NotClaimed, Refusal, UsageError } from './registry/refusal.ts';
import { isRefused, sandboxAround, type Fence } from './sandbox.ts';

/** The command that failed. */
export interface Attempt {
  command: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
}

const EXIT_FAILED = 1;
const EXIT_REFUSED = 3;

const SAYS_REFUSED =
  process.platform === 'darwin'
    ? /\bEPERM\b|operation not permitted/i
    : /\bE(?:PERM|ACCES|ROFS)\b|operation not permitted|permission denied|read-only file system/i;
const SAYS_NO_NETWORK = /\bENOTFOUND\b|\bEAI_AGAIN\b|\bENETUNREACH\b|could not resolve host/i;

// Primary result codes: https://www.sqlite.org/rescode.html
const SQLITE = { perm: 3, readOnly: 8, full: 13, cantOpen: 14 } as const;
const SQLITE_CANT_WRITE: ReadonlySet<number> = new Set([SQLITE.perm, SQLITE.readOnly, SQLITE.cantOpen]);

function sqliteCode(error: unknown): number | null {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  return typeof code === 'number' ? code & 0xff : null;
}

function cantWriteState(error: unknown, state: string): boolean {
  if (SQLITE_CANT_WRITE.has(sqliteCode(error) ?? 0)) return true;
  const { code, path } = error as NodeJS.ErrnoException;
  return ['EPERM', 'EACCES', 'EROFS'].includes(code ?? '') && path?.startsWith(state) === true;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isOurs(error: unknown): boolean {
  return [UsageError, NotClaimed, Refusal, ProjectConfigError].some(kind => error instanceof kind);
}

function explains(fence: Fence, error: unknown): boolean {
  if (isOurs(error)) return false;
  if (error instanceof Denied) return fence.needs.has(error.need);
  if (isRefused(error)) return true;
  if (SQLITE_CANT_WRITE.has(sqliteCode(error) ?? 0)) return fence.state;
  const said = messageOf(error);
  return SAYS_REFUSED.test(said) || (fence.network && SAYS_NO_NETWORK.test(said));
}

function listed(all: readonly string[]): string {
  return all.length < 2 ? all.join('') : `${all.slice(0, -1).join(', ')} and ${all.at(-1) ?? ''}`;
}

function blockedBy(fence: Fence, state: string): string {
  const all = [
    ...(fence.needs.has('processes') ? ['reading the process list'] : []),
    ...(fence.needs.has('ports') ? ['using local ports'] : []),
    ...(fence.state ? [`writing to ${state}`] : []),
    ...(fence.network ? ['reaching the network'] : []),
  ];
  return all.length === 0 ? 'something it needs' : listed(all);
}

function sameCommand({ command, args }: Attempt): string {
  return [CLI, command, ...withoutFolder(args).map(shellQuote)].join(' ');
}

function line(fence: Fence, attempt: Attempt, so: string): string {
  return `${TOOL} ${attempt.command}: a sandbox keeps this command from ${blockedBy(fence, stateDir(attempt.env))}, ${so}. Run it outside the sandbox. If you can't do that yourself, ask the person: "May I run ${TOOL} outside the sandbox? It runs this project's servers and a browser on this machine." Then run: ${sameCommand(attempt)}`;
}

/** The line that says a sandbox is why the command failed and what to ask the person; null when it isn't. */
export async function sandboxLine(error: unknown, attempt: Attempt): Promise<string | null> {
  if (isOurs(error)) return null;
  const fence = await sandboxAround(attempt.env, stateDir(attempt.env));
  return fence && explains(fence, error) ? line(fence, attempt, `which ${TOOL} needs`) : null;
}

/** The same for a `doctor` that can't see the lane's processes or ports from inside a sandbox. */
export async function blindDoctorLine(attempt: Attempt): Promise<string | null> {
  const fence = await sandboxAround(attempt.env, stateDir(attempt.env));
  return fence && fence.needs.size > 0
    ? line(fence, attempt, 'so what failed above says nothing about the lane, and there is nothing to fix yet')
    : null;
}

/** What to print, and the code to exit with, for an error the machine caused and no command reports; null for any other. */
export async function machineFailure(error: unknown, attempt: Attempt): Promise<{ code: number; text: string } | null> {
  const fenced = await sandboxLine(error, attempt);
  if (fenced !== null) return { code: EXIT_REFUSED, text: fenced };
  const state = stateDir(attempt.env);
  const problem = (what: string, fix: string) => ({
    code: EXIT_FAILED,
    text: `${TOOL} ${attempt.command}: ${what} (${messageOf(error)})\nto fix: ${fix}, then run: ${sameCommand(attempt)}`,
  });
  if ((error as NodeJS.ErrnoException).code === 'ENOSPC' || sqliteCode(error) === SQLITE.full)
    return problem('the disk is full', 'free some space');
  if (cantWriteState(error, state))
    return problem(
      `can't write to ${state}, where ${TOOL} keeps its lanes`,
      `make it writable, or set ${envName('STATE_DIR')} to a folder that is`,
    );
  if (!(error instanceof Denied)) return null;
  return error.need === 'processes'
    ? problem(`${TOOL} needs ps, which doesn't work here`, 'make "ps -p 1" print a line in this shell')
    : problem(`${TOOL} needs local ports, which this command can't use`, 'allow connections to 127.0.0.1');
}
