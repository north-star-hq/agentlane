import fs from 'node:fs';
import path from 'node:path';
import type { Ran } from '../../src/driver/exec.ts';
import type { EvidenceSystem } from '../../src/evidence/device.ts';

/** xcrun and adb as device evidence runs them: recorders that write their file on SIGINT, and canned log output. */
export class FakeRecorders implements EvidenceSystem {
  readonly runs: string[] = [];
  readonly started: { command: string; args: readonly string[]; pid: number }[] = [];
  private readonly running = new Map<number, { line: string; file: string }>();
  private next = 8_000_000;

  run(command: string, args: readonly string[]): Promise<Ran> {
    this.runs.push([path.basename(command), ...args].join(' '));
    const ok = (stdout: string): Ran => ({ code: 0, signal: null, stdout, stderr: '', error: undefined });
    if (args.includes('appinfo'))
      return Promise.resolve(ok('{\n    CFBundleExecutable = FakeApp;\n    CFBundleIdentifier = "com.example.fake";\n}\n'));
    if (args.includes('log')) return Promise.resolve(ok('2026-10-13 09:00:00.000 Df FakeApp[1:2] hello from the app\n'));
    return Promise.resolve(ok(''));
  }

  start(command: string, args: readonly string[], log: string): number {
    this.next += 1;
    this.started.push({ command, args, pid: this.next });
    fs.writeFileSync(log, 'Recording started\n');
    this.running.set(this.next, { line: [command, ...args].join(' '), file: args.at(-1) ?? '' });
    return this.next;
  }

  commandOf(pid: number): string | undefined {
    return this.running.get(pid)?.line;
  }

  startTimes(pids: readonly number[]): ReadonlyMap<number, string> {
    return new Map(pids.filter(pid => this.running.has(pid)).map(pid => [pid, `started #${String(pid)}`]));
  }

  signal(pid: number, signal: NodeJS.Signals): void {
    const recording = this.running.get(pid);
    if (!recording) return;
    if (signal === 'SIGINT') fs.writeFileSync(recording.file, 'mp4');
    this.running.delete(pid);
  }
}
