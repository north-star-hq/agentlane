import fs from 'node:fs';
import { runCommand } from '../driver/exec.ts';
import { cwdOfProcLink } from '../processes.ts';

const TOOL_ENV: NodeJS.ProcessEnv = { PATH: `${process.env.PATH ?? ''}:/usr/sbin:/usr/bin:/bin:/sbin`, LC_ALL: 'C' };
const READ_TIMEOUT_MS = 10_000;

const LISTENING_PORT = /^tcp\S*\s+\d+\s+\d+\s+\S*\.(\d+)\s+\S+\s+LISTEN\s/;
// macOS's netstat names a socket's process as `name:pid`, where the name can hold spaces, before its state in five hex digits.
const PROCESS_PID = /:(\d+)\s+[0-9a-f]{5}\s/;

/** The pids listening on each of `ports` in the output of macOS's `netstat -anv -p tcp`; undefined when it names no process. */
export function netstatListeners(output: string, ports: readonly number[]): Map<number, number[]> | undefined {
  if (!/\sprocess:pid\s/.test(output)) return undefined;
  const found = new Map<number, number[]>(ports.map(port => [port, []]));
  for (const line of output.split('\n')) {
    const pids = found.get(Number(LISTENING_PORT.exec(line)?.[1]));
    if (!pids) continue;
    const pid = Number(PROCESS_PID.exec(line)?.[1]);
    if (!Number.isInteger(pid) || pid <= 0) return undefined;
    if (!pids.includes(pid)) pids.push(pid);
  }
  return found;
}

/** The pids listening on each of `ports`, from one read of every socket by macOS's netstat; undefined when it can't tell. */
export async function netstatListening(ports: readonly number[]): Promise<Map<number, number[]> | undefined> {
  if (process.platform !== 'darwin') return undefined;
  const ran = await runCommand('netstat', ['-anv', '-p', 'tcp'], { env: TOOL_ENV, timeoutMs: READ_TIMEOUT_MS });
  return ran.code === 0 ? netstatListeners(ran.stdout, ports) : undefined;
}

/** The working directory of each of `pids` that can be read, from one lsof on macOS and from procfs on Linux. */
export async function foldersTogether(pids: readonly number[]): Promise<Map<number, string>> {
  const found = new Map<number, string>();
  if (pids.length === 0) return found;
  if (process.platform === 'linux') {
    for (const pid of pids) {
      try {
        found.set(pid, cwdOfProcLink(fs.readlinkSync(`/proc/${String(pid)}/cwd`)));
      } catch {
        continue;
      }
    }
    return found;
  }
  const ran = await runCommand('lsof', ['-a', '-p', pids.join(','), '-d', 'cwd', '-Fpn'], {
    env: TOOL_ENV,
    timeoutMs: READ_TIMEOUT_MS,
  });
  let pid = 0;
  for (const line of ran.stdout.split('\n')) {
    if (/^p\d+$/.test(line)) pid = Number(line.slice(1));
    else if (line.startsWith('n') && pid > 0) found.set(pid, line.slice(1));
  }
  return found;
}
