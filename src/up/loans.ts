import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ProcessIdentity } from '../processes.ts';
import type { ServiceSystem } from '../services/system.ts';

/**
 * A run's loan of pool simulators or emulators under `exec --devices`, as the lane's `maestro` and a nested `exec` read
 * it: the `exec` that holds it and the ids the command has (UDIDs or adb serials), the lane's own first. Its file is in
 * the lane's folder from before the command starts until `exec` gives the devices back; a loan whose holder has ended
 * counts for nothing.
 */
export interface Loan {
  id: string;
  holder: ProcessIdentity;
  devices: string[];
}

const LOAN_ID = /^[0-9a-f]{16}$/;

export function loansDir(laneDirPath: string): string {
  return path.join(laneDirPath, 'loans');
}

export function newLoanId(): string {
  return randomBytes(8).toString('hex');
}

/** The loan's file: the holder's pid, its start time as `ps -o lstart=` gives it in UTC, and the device ids, one per line. */
function loanText(loan: Loan): string {
  return `${String(loan.holder.pid)}\n${loan.holder.start}\n${loan.devices.join(',')}\n`;
}

function readLoan(dir: string, id: string): Loan | null {
  if (!LOAN_ID.test(id)) return null;
  let text: string;
  try {
    text = fs.readFileSync(path.join(dir, id), 'utf8');
  } catch {
    return null;
  }
  const [pid = '', start = '', devices = ''] = text.split('\n');
  if (!/^\d+$/.test(pid) || start === '' || devices === '') return null;
  return { id, holder: { pid: Number(pid), start }, devices: devices.split(',') };
}

type Holding = 'lives' | 'ended' | 'unknown';

/** Whether the loan's holder still runs: `ended` once the process table shows its pid gone, a zombie, or another process's. */
function holding(system: Pick<ServiceSystem, 'running'>, holder: ProcessIdentity): Holding {
  const now = system.running([holder.pid]);
  if (now === undefined) return 'unknown';
  return now.get(holder.pid) === holder.start ? 'lives' : 'ended';
}

/** Records the loan in `dir`, and drops the files of loans whose holder has ended. */
export function writeLoan(dir: string, loan: Loan, system: Pick<ServiceSystem, 'running'>): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(dir)) {
    const old = readLoan(dir, name);
    if (old && holding(system, old.holder) === 'ended') fs.rmSync(path.join(dir, name), { force: true });
  }
  const file = path.join(dir, loan.id);
  const tmp = `${file}.${String(process.pid)}.tmp`;
  fs.writeFileSync(tmp, loanText(loan), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function endLoan(dir: string, id: string): void {
  if (LOAN_ID.test(id)) fs.rmSync(path.join(dir, id), { force: true });
}

/** The loan `id` names in `dir` while its holder still runs; null for any other id. */
export function liveLoan(dir: string, id: string, system: Pick<ServiceSystem, 'running'>): Loan | null {
  const loan = readLoan(dir, id);
  return loan && holding(system, loan.holder) === 'lives' ? loan : null;
}
