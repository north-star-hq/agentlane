import fs from 'node:fs';
import path from 'node:path';
import { DriverError } from '../driver/errors.ts';
import { runCommand, tail, type Ran } from '../driver/exec.ts';
import { CLI } from '../name.ts';
import { upOptionsFor } from '../printed.ts';
import { parseAriaSnapshot, type AriaNode } from './aria.ts';
import type { BrowserDriverName } from './kinds.ts';

/** Runs the lane's driver CLI with the lane's variables. */
export type DriverRun = (args: readonly string[], timeoutMs?: number) => Promise<Ran>;

export interface PageRead {
  url: string;
  title: string;
  tree: AriaNode[];
  /** The name of the context the current tab is in, for a tab opened in one of its own; its sign-in isn't the browser's. */
  context?: string;
}

/** What the toolkit asks of a lane's browser, through the driver's own CLI. */
export interface BrowserControl {
  readonly driver: BrowserDriverName;
  /** Whether the lane's own session is open; one a command opened under another name isn't it. */
  isOpen(): Promise<boolean>;
  /** Every open session of the driver that belongs to this browser's folder: its own, and those a command opened. */
  sessions(): Promise<string[]>;
  /** Navigates the lane's browser, starting it with the lane's profile when it isn't running. */
  open(url: string): Promise<void>;
  loadState(file: string): Promise<void>;
  /** Writes how the browser is signed in to `file`, in Playwright's storage-state format. The browser is about to close. */
  saveState(file: string): Promise<void>;
  read(): Promise<PageRead>;
  screenshot(file: string): Promise<void>;
  /** False when the driver keeps no trace of its own actions. */
  readonly tracesActions: boolean;
  /** Starts a new trace of the driver's actions, ending the one that runs. */
  traceStart(): Promise<void>;
  /** Stops the trace and copies what it wrote into `into`, returning the files kept. */
  traceStop(into: string): Promise<string[]>;
  videoStart(file: string): Promise<void>;
  videoStop(): Promise<void>;
  console(): Promise<string>;
  /** Closes every session `sessions` lists. */
  close(): Promise<void>;
}

const CALL_MS = 60_000;

/** The driver's CLI, and the name of the browser it drives in a lane whose commands need one. */
interface Driven {
  cli: string;
  on: string | null;
}

/** The commands that run the driver on this browser, and that bring this browser up. */
function commandsFor({ cli, on }: Driven): { driver: string; up: string } {
  return {
    driver: `${CLI} exec${on === null ? '' : ` --on ${on}`} -- ${cli}`,
    up: `${CLI} up${on === null ? '' : ` ${upOptionsFor(on)}`}`,
  };
}

function failed(driven: Driven, args: readonly string[], ran: Ran): DriverError {
  const said = tail(`${ran.stdout}\n${ran.stderr}`.trim(), 8);
  const { driver, up } = commandsFor(driven);
  return new DriverError(
    `${driven.cli} ${args.join(' ')} ${ran.error ?? `exited ${String(ran.code)}`}${said ? `:\n${said}` : ''}`,
    `${CLI} doctor names what is wrong with the lane's browser or its web app; when it reports ready, close the browser with ${driver} close, and ${up} opens a new one`,
  );
}

async function ok(driven: Driven, run: DriverRun, args: readonly string[], timeoutMs = CALL_MS): Promise<Ran> {
  const ran = await run(args, timeoutMs);
  if (ran.code !== 0 || ran.error !== undefined) throw failed(driven, args, ran);
  return ran;
}

function yamlBlock(text: string): string {
  const match = /```yaml\n([\s\S]*?)```/.exec(text);
  return match?.[1] ?? '';
}

function pageField(text: string, field: string): string {
  return new RegExp(`^- Page ${field}: (.*)$`, 'm').exec(text)?.[1]?.trim() ?? '';
}

/** Paths the driver lists as markdown links: `- [Trace](out/traces/x.trace)`, relative to where it ran. */
function linkedFiles(text: string, base: string): string[] {
  return [...text.matchAll(/\]\(([^)]+)\)/g)].flatMap(m => (m[1] ? [path.resolve(base, m[1])] : []));
}

function copyInto(files: readonly string[], into: string): string[] {
  fs.mkdirSync(into, { recursive: true, mode: 0o700 });
  const kept: string[] = [];
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    const target = path.join(into, path.basename(file));
    fs.cpSync(file, target, { recursive: true });
    kept.push(target);
  }
  return kept;
}

/**
 * What a live Playwright trace names beside it that tracing-stop doesn't list: its `.stacks` file and the screencast
 * frames it records as `"file":"screencast/<frame>.jpeg"`, relative to the trace's folder.
 */
function traceCompanions(trace: string): string[] {
  const dir = path.dirname(trace);
  const named = new Set([path.basename(trace).replace(/\.trace$/, '.stacks')]);
  const text = fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8') : '';
  for (const match of text.matchAll(/"file":"(screencast\/[^"/]+)"/g)) if (match[1]) named.add(match[1]);
  return [...named].map(name => path.join(dir, name));
}

function copyCompanions(traces: readonly string[], into: string): string[] {
  const kept: string[] = [];
  for (const trace of traces) {
    const dir = path.dirname(trace);
    for (const file of traceCompanions(trace)) {
      if (!fs.existsSync(file)) continue;
      const target = path.join(into, path.relative(dir, file));
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.copyFileSync(file, target);
      kept.push(target);
    }
  }
  return kept;
}

/** playwright-cli 1.64 keeps one trace per session, and refuses a second `tracing-start` with this. */
const TRACE_RUNS = 'Tracing has already been started';

/** How Playwright 1.64 refuses to start a browser on a profile that another of its sessions runs on. */
const PROFILE_TAKEN = 'Browser is already in use';

/** The context the current tab is in, which playwright-cli 1.64 names in its answers for a tab not in the browser's own. */
function contextOf(stdout: string): string | undefined {
  return /^- Isolated context: (.*)$/m.exec(stdout)?.[1]?.trim();
}

export function playwrightControl(run: DriverRun, cwd: string, session: string, on: string | null = null): BrowserControl {
  const driven = { cli: 'playwright-cli', on };
  const call = (args: readonly string[], timeoutMs?: number) => ok(driven, run, args, timeoutMs);
  return {
    driver: 'playwright',
    tracesActions: true,
    async isOpen() {
      return (await this.sessions()).includes(session);
    },
    async sessions() {
      const ran = await run(['--json', 'list'], CALL_MS);
      if (ran.code !== 0) return [];
      try {
        const listed = JSON.parse(ran.stdout) as { browsers?: { name?: string; status?: string }[] };
        return (listed.browsers ?? []).flatMap(b => (b.status === 'open' && b.name !== undefined ? [b.name] : []));
      } catch {
        return [];
      }
    },
    async open(url) {
      const open = await this.sessions();
      if (!open.includes(session)) {
        const ran = await run(['open', url], 120_000);
        if (ran.code === 0 && ran.error === undefined) return;
        const [other] = open;
        if (other === undefined || !`${ran.stdout}\n${ran.stderr}`.includes(PROFILE_TAKEN))
          throw failed(driven, ['open', url], ran);
        const { driver, up } = commandsFor(driven);
        throw new DriverError(
          `the lane's browser can't start, because the playwright-cli session '${other}', which a command opened, runs on its profile`,
          `${driver} -s=${other} close, then ${up}`,
        );
      }
      if (contextOf((await call(['goto', url])).stdout) !== undefined) await call(['tab-new', url]);
    },
    async loadState(file) {
      await call(['state-load', file]);
    },
    async saveState(file) {
      await call(['tab-new', 'about:blank']);
      await call(['state-save', file]);
    },
    async read() {
      const ran = await call(['snapshot']);
      const context = contextOf(ran.stdout.slice(0, ran.stdout.indexOf('```yaml')));
      return {
        url: pageField(ran.stdout, 'URL'),
        title: pageField(ran.stdout, 'Title'),
        tree: parseAriaSnapshot(yamlBlock(ran.stdout)),
        ...(context === undefined ? {} : { context }),
      };
    },
    async screenshot(file) {
      await call(['screenshot', `--filename=${file}`]);
    },
    async traceStart() {
      const ran = await run(['tracing-start'], CALL_MS);
      if (ran.code === 0 && ran.error === undefined) return;
      if (!`${ran.stdout}\n${ran.stderr}`.includes(TRACE_RUNS)) throw failed(driven, ['tracing-start'], ran);
      await call(['tracing-stop']);
      await call(['tracing-start']);
    },
    async traceStop(into) {
      const ran = await call(['tracing-stop']);
      const linked = linkedFiles(ran.stdout, cwd);
      const kept = copyInto(linked, into);
      return [
        ...kept,
        ...copyCompanions(
          linked.filter(file => file.endsWith('.trace')),
          into,
        ),
      ];
    },
    async videoStart(file) {
      await call(['video-start', file]);
    },
    async videoStop() {
      await call(['video-stop']);
    },
    async console() {
      return (await call(['console'])).stdout;
    },
    async close() {
      await call(['close-all']);
    },
  };
}

/** agent-browser's `--json session list`: the sessions whose daemon runs, by name. */
function listedSessions(stdout: string): string[] {
  try {
    const listed = JSON.parse(stdout) as { data?: { sessions?: unknown } };
    const sessions = listed.data?.sessions;
    return Array.isArray(sessions) ? sessions.filter(name => typeof name === 'string') : [];
  } catch {
    return [];
  }
}

export function agentBrowserControl(run: DriverRun, session: string, on: string | null = null): BrowserControl {
  const driven = { cli: 'agent-browser', on };
  const call = (args: readonly string[], timeoutMs?: number) => ok(driven, run, args, timeoutMs);
  return {
    driver: 'agent-browser',
    tracesActions: false,
    async isOpen() {
      return (await this.sessions()).includes(session);
    },
    async sessions() {
      const ran = await run(['--json', 'session', 'list'], CALL_MS);
      return ran.code === 0 ? listedSessions(ran.stdout) : [];
    },
    async open(url) {
      await call(['open', url], 120_000);
    },
    async loadState(file) {
      await call(['state', 'load', file]);
    },
    async saveState(file) {
      await call(['state', 'save', file]);
    },
    async read() {
      const snapshot = await call(['snapshot']);
      const url = (await call(['get', 'url'])).stdout.trim();
      const title = (await call(['get', 'title'])).stdout.trim();
      return { url, title, tree: parseAriaSnapshot(snapshot.stdout) };
    },
    async screenshot(file) {
      await call(['screenshot', file]);
    },
    async traceStart() {
      await call(['trace', 'start']);
    },
    async traceStop(into) {
      fs.mkdirSync(into, { recursive: true, mode: 0o700 });
      const file = path.join(into, 'devtools-trace.json');
      await call(['trace', 'stop', file]);
      return fs.existsSync(file) ? [file] : [];
    },
    async videoStart(file) {
      await call(['record', 'start', file]);
    },
    async videoStop() {
      await call(['record', 'stop']);
    },
    async console() {
      const messages = (await call(['console'])).stdout;
      const errors = (await call(['errors'])).stdout;
      return `${messages.trimEnd()}\n${errors.trimEnd()}\n`;
    },
    async close() {
      await call(['close', '--all']);
    },
  };
}

export function controlFor(
  driver: BrowserDriverName,
  shim: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
  session: string,
  on: string | null,
): BrowserControl {
  const run: DriverRun = (args, timeoutMs) => runCommand(shim, args, { env, cwd, timeoutMs: timeoutMs ?? CALL_MS });
  return driver === 'playwright' ? playwrightControl(run, cwd, session, on) : agentBrowserControl(run, session, on);
}
