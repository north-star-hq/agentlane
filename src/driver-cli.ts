import fs from 'node:fs';
import path from 'node:path';
import { text as readAll } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import { adbTools, type AdbFactory, type AdbTools } from './devices/adb.ts';
import { requireEmulatorBooted } from './devices/android.ts';
import { PLATFORM_NAME, type DeviceBackend, type Platform } from './devices/backend.ts';
import {
  ANDROID_SERVICES,
  androidPermissionsOf,
  createXcrunControls,
  isPrivacyService,
  PRIVACY_SERVICES,
  type ControlTools,
} from './devices/controls.ts';
import { DeviceStateError, requireBooted } from './devices/common.ts';
import { resetAndroidApp, resetApp, type UpBuild } from './devices/reset-app.ts';
import { APP_ID_ENV, APP_NAME_ENV, ON_ENV, PLATFORM_ENV } from './hooks/env.ts';
import type { HookRun } from './hooks/run.ts';
import type { SimTools } from './devices/tools.ts';
import { createXcrunTools, DeviceCommandError } from './devices/xcrun.ts';
import { screenshotBrowser, type BrowserScreenTarget } from './browser/screen.ts';
import { describeInstallState, ensureBrowserDriver } from './browser/install.ts';
import { BROWSER_DRIVERS, DEFAULT_BROWSER_DRIVER, isBrowserDriver } from './browser/kinds.ts';
import { realBrowserTools, type BrowserTools } from './browser/tools.ts';
import { systemClock } from './clock.ts';
import { realEvidenceSystem, type EvidenceSystem } from './evidence/device.ts';
import {
  laneEvidence,
  evidenceTarget,
  keepLogs,
  keepRunFailure,
  keepScreenshot,
  startTrace,
  startVideo,
  stopTrace,
  stopVideo,
  type EvidenceContext,
  type Kept,
} from './evidence/evidence.ts';
import { keptByName, keptFrom, sizeOf } from './evidence/files.ts';
import { addCommand } from './driver/add-command.ts';
import {
  aimAtScreen,
  atWork,
  browserRow,
  commandInWords,
  enterCallerLane,
  laneOfCaller,
  notesAfter,
  onEach,
  resolveCallerLanes,
  severalFailed,
  severalRefused,
  whileWaiting,
  type Caller,
  type CallerLane,
  type LaneOfCaller,
  type Waking,
} from './driver/caller.ts';
import { isPhone, type ScreenKind } from './driver/choose.ts';
import { callEngine, engineFlows, engineStatus, stopEngine, type EngineTarget } from './driver/client.ts';
import type { EngineResponse } from './driver/engine.ts';
import { DriverError, messageOf } from './driver/errors.ts';
import { flowEnvs, readFlowEnv, type FlowEnv } from './driver/flow-env.ts';
import type { Crop } from './driver/images.ts';
import { ensureMaestro, findJdk17, installedMaestro } from './driver/install.ts';
import { enginePaths } from './driver/paths.ts';
import { MAESTRO_RELEASE } from './driver/release.ts';
import type { LookArgs, RunArgs, ScreenshotArgs } from './driver/session.ts';
import { lookAtPage, lookAtPhone, WAIT_SECONDS, waitOf, type Wait } from './driver/wait.ts';
import { serveMcp, type Every } from './mcp/server.ts';
import { createToolHandler, TOOLS } from './mcp/tools.ts';
import { CLI, TOOL } from './name.ts';
import { namesIn } from './on-names.ts';
import { aimedOn, fromIt, jsonFromIt, oneCall, onIt, upIt } from './printed.ts';
import type { ProcessTable } from './processes.ts';
import { asMobile, loadLaneConfig, loadProjectConfig, ProjectConfigError, type MobileConfig } from './project/config.ts';
import { formatTime, shellQuote } from './registry/format.ts';
import { readScreens } from './registry/registry.ts';
import { NotClaimed, Refusal, UsageError } from './registry/refusal.ts';
import { touchLane } from './registry/touch.ts';
import type { Lane } from './registry/types.ts';
import { goneFrom } from './up/aim.ts';
import { dataAfter, onceEach } from './up/app-data.ts';
import { comeBack } from './up/coming-back.ts';
import { laneAt } from './up/standing.ts';
import { configOf, laneDir, readRowRecord, startsSignedOut, upPlatforms, type OnRecord, type UpRecord } from './up/lane-files.ts';
import { upAppFile, upInstallsFix } from './up/up-app.ts';
import { SWEEP_INTERVAL_MS } from './up/sweep.ts';
import type { LaneWaker } from './up/wake.ts';
import { groupUsage, helpOf, type UsageGroup } from './usage.ts';

export interface DriverCliDeps {
  env: NodeJS.ProcessEnv;
  cwd: string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  stdin: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  processes: ProcessTable;
  /** What makes the machine's simulators and emulators, whose types `device types` lists. */
  devices?: Partial<Record<Platform, DeviceBackend>>;
  sim?: SimTools;
  controls?: ControlTools;
  adb?: AdbFactory;
  browser?: BrowserTools;
  evidence?: EvidenceSystem;
  /** Brings a parked lane back before a call on it runs; without it, a call on a parked lane is refused. */
  wake?: LaneWaker;
  /** Launches the app on the lane's device as `up` does and says how; `device reset-app` refuses without it. */
  relaunch?: (lane: Lane, config: MobileConfig) => Promise<string>;
  /** Runs the project's signin hook as `up` does after the launch; `device reset-app` needs it when there is one. */
  signIn?: (lane: Lane, config: MobileConfig) => Promise<HookRun | null>;
  /** The sweep `mcp` runs every SWEEP_INTERVAL_MS, for every lane on the Mac; `wait` stands in for the timer. */
  sweep?: Omit<Every, 'ms'>;
}

/** The same for one call among several made at once, whose output is kept until all have answered. */
interface CallDeps extends DriverCliDeps {
  /** Where the lines go that say how the call goes on. */
  progress?: (text: string) => void;
  /** Takes the answer of a call that asked for JSON. */
  answered?: (answer: object) => void;
}

export const DRIVER_COMMANDS = ['look', 'run', 'screenshot', 'record', 'evidence', 'driver', 'browser', 'device', 'mcp'] as const;

export const DRIVER_HELP: UsageGroup<(typeof DRIVER_COMMANDS)[number]> = {
  title: 'Driving (always the simulator, emulator or browser this session claimed for this folder):',
  entries: {
    look: `  look       What's on screen, one line per element.
               --interactive   only what you can tap, toggle or type into
               --within <id|label>  only that element's subtree
               --depth <n>     how many levels to show
               --bounds        each element's bounds in points (device only)
               --raw           Maestro's own inspect_screen output (device only)
               --wait-for <text|id>  answer once this is on screen: an id, or text in any case that an
                               element has in it (text only in a browser). When it doesn't come in
                               time, look fails and shows the screen as it is then
               --timeout <s>   how long to wait for that (default ${String(WAIT_SECONDS)})
               --browser       read the lane's browser (the default when it holds no device)
               --device        read the lane's simulator or emulator
`,
    run: `  run        Run Maestro YAML and print what changed: run <flow.yaml>, run --yaml '<yaml>', or run - (stdin).
               --quick         tap without waiting for the screen to settle
               --app-id <id>   the bundle id for YAML without an appId header
               --env NAME=VALUE  a flow variable (repeatable); --env ios:NAME=VALUE sets it for the
                               phone called ios alone, over a value for all of them
               A flow also gets its phone's name as ${ON_ENV}, its platform as ${PLATFORM_ENV},
               the id of the app up installed, or --app-id, as ${APP_ID_ENV}, and with several
               apps in agentlane.json that app's name there as ${APP_NAME_ENV}.
`,
    screenshot: `  screenshot Save the screen as a JPEG (a browser's as a PNG) and print its path.
               --out <file>    where to write it
               --scale <0-1>   shrink it (device only)
               --crop x,y,w,h  a region in points, as look --bounds prints them (device only)
               --browser | --device   which screen, when the lane holds both
`,
    record: `  record     record save <file> writes this session's passing run steps as a flow; record show; record clear.
`,
    evidence: `  evidence   Keep evidence in the lane's evidence folder, which outlives release; each prints what it wrote.
               evidence screenshot
               evidence video start | stop
               evidence trace start | stop
               evidence logs [--since <n>m|<n>s|<n>h]   services, hooks, driver, device log, browser console
               evidence list
               --browser | --device   which screen, when the lane holds both
             A failed run, and a failed command under exec, keep their own evidence there on their own.
`,
    driver: `  driver     driver start | status | stop: the warm Maestro session behind look, run and screenshot.
             driver install [--from <zip>]: install the pinned Maestro build (first use does this on its own).
`,
    browser: `  browser    browser install [--driver playwright|agent-browser] [--from <dir>]: install the pinned driver and
             its browsers into the toolkit's data folder (up does this on its own); browser status.
`,
    device: `  device     Controls for the claimed simulator or emulator:
               device location <lat>,<lon> | clear     (clear: simulator only)
               device permission grant|revoke|reset <service> [<bundle id>]
               device appearance light|dark
               device push <bundle id> <payload.json | ->   (simulator only)
               device clipboard set <text> | get       (simulator only)
               device open <url>
               device types [--platform ios|android]   the phones and tablets this machine can make, by the
                 names up --device-type takes. It needs no lane.
               device reset-app                        a clean start for the app: on a simulator it reinstalls
                 its build, resets the keychain and restarts SpringBoard; on an emulator it clears the app's
                 data. Then it launches the app and runs the signin hook as up does. Refuses while the driver
                 runs a flow; don't run it beside a test run or a flow started any other way.
`,
    mcp: `  mcp        Serve look, run and screenshot over MCP on stdio (look and screenshot read a browser lane too).
`,
  },
  footer: `  Each of these takes --worktree <dir> to name the folder whose lane to use. In a lane with several phones or
  browsers, --on <name> says which one look, run, screenshot, record, evidence, device and driver are for: ios,
  android, web, or the name it was added under. A lane with one needs no name. With several names and commas,
  --on ios,android makes the same call on each at the same time, and look and screenshot take --on all. Each
  phone's answer stands under its name, and the call fails if any did.
`,
};

export const DRIVER_USAGE = groupUsage(DRIVER_HELP);

const EXIT_FAILED = 1;
const EXIT_USAGE = 2;
const EXIT_REFUSED = 3;

function packageVersion(): string {
  const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  return manifest.version;
}

function stamp(): string {
  return new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
}

/** The options that say whose lane a command is for and which of its phones and browsers. */
const WHICH = { worktree: { type: 'string' }, on: { type: 'string', multiple: true } } as const;

interface Which {
  worktree?: string | undefined;
  on?: string[] | undefined;
}

/** The name a command said next is for: the call's, once its lane is known to need one, or else as the call gave it. */
function sameOn({ on = [] }: Which): string {
  return onIt() || on.map(name => ` --on ${shellQuote(name)}`).join('');
}

function callerOf(deps: DriverCliDeps, command: string, args: readonly string[], which: Which, need: ScreenKind): Caller {
  return {
    env: deps.env,
    cwd: deps.cwd,
    worktree: which.worktree,
    processes: deps.processes,
    need,
    on: (which.on ?? []).flatMap(namesIn),
    words: commandInWords(command, args),
  };
}

/** How a call goes into its lane; `heard` gets what it was told of what came back. One that `tests` the app gets no app that failed to come up. */
function wakingOf(deps: CallDeps, { heard = new Set<string>(), tests = false } = {}): Waking {
  const log = (line: string) => {
    progress(deps, line);
  };
  return { processes: deps.processes, wake: deps.wake, log, say: onceEach(heard, log), asItIs: !tests };
}

/** Tells the caller how a call goes on, at once, also while the call's own answer waits for others. */
function progress(deps: CallDeps, line: string): void {
  (deps.progress ?? deps.stderr)(`${TOOL}: ${line}\n`);
}

/** What a command does on one phone or browser: the code it exits with. */
type Work = (called: CallerLane, deps: CallDeps) => Promise<number>;

interface CallOptions {
  /** Whether the call is a use of the phone or browser, recorded, and brings it back first when it was put away. */
  uses?: boolean;
  json?: boolean;
  /** Set for a call that can't be for several at once. */
  alone?: boolean;
  /** Whether the call tests the app, for which one whose last `up` failed is brought up again first. */
  tests?: boolean;
  /** What the call does, for a `park --on` it is in the way of; the command's name when absent. */
  doing?: string;
  /** Refuses the call, before it touches anything. */
  check?: (called: readonly CallerLane[]) => void;
}

/** Does `work` on the phone or browser a call is for, or on each at the same time when it names several. */
async function onThose(deps: DriverCliDeps, caller: Caller, options: CallOptions, work: Work): Promise<number> {
  const { uses = true, alone = false, tests, check } = options;
  const called = resolveCallerLanes({ ...caller, counts: uses });
  const [first] = called;
  const several = called.length > 1;
  if (several && alone) throw severalRefused(called, caller.words);
  if (!several) aimAtScreen(first);
  check?.(called);
  if (!uses) return answerFor(deps, caller, called, null, options, work);
  const { called: now, began, done } = atWork(called, options.doing ?? caller.words?.what ?? 'a call');
  const heard = new Set<string>();
  let passed = false;
  try {
    const code = await answerFor(deps, caller, now, wakingOf(deps, { heard, tests }), options, work);
    passed = code === 0;
    return code;
  } finally {
    done();
    const data = dataAfter(called, deps.processes, heard);
    for (const note of [...data.lines, ...(await notesAfter(called, began, deps))]) deps.stderr(`${TOOL}: ${note}\n`);
    if (passed) data.told();
  }
}

async function answerFor(
  deps: DriverCliDeps,
  caller: Caller,
  called: readonly [CallerLane, ...CallerLane[]],
  waking: Waking | null,
  { json = false }: CallOptions,
  work: Work,
): Promise<number> {
  const [first] = called;
  if (called.length === 1) return work(waking ? await enterCallerLane(first, waking) : first, deps);
  const answers = await onEach(called, waking, one => answerOf(one, deps, work), failedAnswer);
  return printSeveral(deps, caller.words?.what ?? 'the call', json, answers);
}

/** What a call came to on one of the phones and browsers it named. */
interface Answer {
  name: string;
  code: number;
  text: string;
  /** Its answer in JSON, for a call that has one. */
  json?: object;
  /** What went wrong, when nothing here knows how to tell it. */
  unknown?: unknown;
}

async function answerOf(called: CallerLane, deps: DriverCliDeps, work: Work): Promise<Answer> {
  let text = '';
  let json: object | undefined;
  const add = (more: string) => {
    text += more;
  };
  const code = await work(called, {
    ...deps,
    stdout: add,
    stderr: add,
    progress: deps.stderr,
    answered: answer => {
      json = answer;
    },
  });
  return { name: called.screen.name, code, text, ...(json ? { json } : {}) };
}

function failedAnswer(error: unknown): Answer {
  const code = codeOf(error);
  const name = aimedOn() ?? '';
  const json = { ok: false, error: messageOf(error) };
  return {
    name,
    code: code ?? EXIT_FAILED,
    text: `${fromIt(messageOf(error))}\n`,
    json,
    ...(code === null ? { unknown: error } : {}),
  };
}

/** Says which of several failed, before every answer under its name, in the order named: a reader may see only the start. */
function printSeveral(deps: DriverCliDeps, command: string, json: boolean, answers: readonly Answer[]): number {
  const failed = answers.filter(({ code }) => code !== 0);
  const names = (some: readonly Answer[]) => some.map(({ name }) => name);
  const [first] = failed;
  const summary = first ? `${TOOL}: ${severalFailed(command, names(failed), names(answers))}\n` : '';
  if (json) {
    const all = answers.map(({ name, code, text, json: answer }) => ({ on: name, ok: code === 0, ...(answer ?? { text }) }));
    if (first) deps.stderr(summary);
    deps.stdout(`${JSON.stringify({ ok: failed.length === 0, failed: names(failed), answers: all }, null, 2)}\n`);
  } else {
    const texts = answers.map(({ text }) => (text.endsWith('\n') ? text : `${text}\n`));
    deps.stdout([...(first ? [summary] : []), ...texts].join('\n'));
  }
  if (!first) return 0;
  const unknown = failed.find(answer => answer.unknown !== undefined);
  if (unknown) throw unknown.unknown;
  return failed.every(({ code }) => code === first.code) ? first.code : EXIT_FAILED;
}

/** The browser a call is for; null when it is for a phone. */
function browserTarget(deps: DriverCliDeps, called: CallerLane): BrowserScreenTarget | null {
  const lane = browserRow(called);
  if (!lane) return null;
  return { tools: deps.browser ?? realBrowserTools, stateDir: called.stateDir, lane, env: deps.env, on: aimedOn() };
}

function notOnBrowser(flags: Record<string, unknown>, command: string): void {
  const used = Object.entries(flags)
    .filter(([, value]) => value !== undefined && value !== false)
    .map(([flag]) => `--${flag}`);
  if (used.length > 0) {
    throw new UsageError(
      `${used.join(', ')} ${used.length === 1 ? 'reads' : 'read'} a device screen; the lane's browser has no ${command === 'look' ? 'bounds or Maestro output' : 'crop or scale'}`,
      `drop ${used.join(' ')}, or ${aimedOn() === null ? "pass --device for the lane's simulator or emulator" : 'name one of the phones with --on'}`,
    );
  }
}

function targetOf(deps: CallDeps, resolved: CallerLane): EngineTarget {
  return {
    stateDir: resolved.stateDir,
    lane: resolved.screen.row,
    on: resolved.screen.name,
    env: deps.env,
    progress: line => {
      progress(deps, line);
    },
  };
}

function saveImage({ stateDir, screen }: CallerLane, prefix: string, data: string, out?: string): string {
  const name = [...(aimedOn() === null ? [] : [screen.name]), prefix, stamp()].join('-');
  const file = out ?? path.join(enginePaths(stateDir, screen.row.id).shots, `${name}.jpg`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.from(data, 'base64'));
  return file;
}

function printJson(deps: CallDeps, answer: object): void {
  if (deps.answered) deps.answered(answer);
  else deps.stdout(`${JSON.stringify(jsonFromIt(answer), null, 2)}\n`);
}

function print(deps: CallDeps, response: EngineResponse, json: boolean, extra: Record<string, unknown> = {}): number {
  if (json) {
    const { image, ...rest } = response;
    printJson(deps, {
      ...rest,
      ...(image ? { image: { mimeType: image.mimeType, bytes: Math.round((image.data.length * 3) / 4) } } : {}),
      ...extra,
    });
  } else {
    const text = response.text ?? response.error ?? '';
    if (text) (response.ok ? deps.stdout : deps.stderr)(`${fromIt(text)}\n`);
  }
  return response.ok ? 0 : EXIT_FAILED;
}

function parseCrop(raw: string): Crop {
  const parts = raw.split(',').map(Number);
  const [x, y, width, height] = parts;
  if (
    parts.length !== 4 ||
    x === undefined ||
    y === undefined ||
    width === undefined ||
    height === undefined ||
    parts.some(n => !Number.isFinite(n))
  ) {
    throw new UsageError(
      `--crop ${raw} is not x,y,width,height`,
      'pass --crop 0,100,402,300 (points, as look --bounds prints them)',
    );
  }
  if (width <= 0 || height <= 0) throw new UsageError(`--crop ${raw} has no area`, 'give a positive width and height');
  return { x, y, width, height };
}

function parseEnv(pairs: readonly string[]): FlowEnv {
  return readFlowEnv(
    pairs.map(pair => {
      const at = pair.indexOf('=');
      if (at <= 0) throw new UsageError(`--env ${pair} is not NAME=VALUE`, 'pass --env USER=alice');
      return [pair.slice(0, at), pair.slice(at + 1)];
    }),
  );
}

function kindOf({ device, browser }: { device: boolean; browser: boolean }): ScreenKind {
  return device ? 'device' : browser ? 'browser' : 'either';
}

async function look(args: string[], deps: DriverCliDeps): Promise<number> {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      interactive: { type: 'boolean', default: false },
      within: { type: 'string' },
      depth: { type: 'string' },
      bounds: { type: 'boolean', default: false },
      raw: { type: 'boolean', default: false },
      'wait-for': { type: 'string' },
      timeout: { type: 'string' },
      browser: { type: 'boolean', default: false },
      device: { type: 'boolean', default: false },
      ...WHICH,
      json: { type: 'boolean', default: false },
    },
  });
  const lookArgs: LookArgs = { interactiveOnly: values.interactive, bounds: values.bounds, raw: values.raw };
  if (values.within !== undefined) lookArgs.within = values.within;
  if (values.depth !== undefined) {
    const depth = Number(values.depth);
    if (!Number.isInteger(depth) || depth < 1)
      throw new UsageError(`--depth ${values.depth} is not a level count`, 'pass --depth 2');
    lookArgs.depth = depth;
  }
  const waitFor = values['wait-for'];
  if (waitFor === undefined && values.timeout !== undefined) {
    throw new UsageError(
      '--timeout is how long --wait-for waits, and this look waits for nothing',
      'add --wait-for "<text or id>"',
    );
  }
  const limit = values.timeout ?? String(WAIT_SECONDS);
  const seconds = limit.trim() === '' ? Number.NaN : Number(limit);
  const wait = waitFor === undefined ? null : waitOf(waitFor, seconds, { option: '--wait-for', limit: `--timeout ${limit}` });
  const caller = { ...callerOf(deps, 'look', args, values, kindOf(values)), takesAll: true };
  const waits = waitFor === undefined ? {} : { doing: `look --wait-for ${JSON.stringify(waitFor)}` };
  return onThose(deps, caller, { json: values.json, ...waits }, (resolved, to) => {
    const doing = `look waited for ${JSON.stringify(waitFor)}`;
    const shown = (still: () => void) => showScreen(to, resolved, lookArgs, { wait, still, json: values.json });
    return wait ? whileWaiting(resolved, to.processes, doing, shown) : shown(() => undefined);
  });
}

async function showScreen(
  deps: CallDeps,
  resolved: CallerLane,
  lookArgs: LookArgs,
  { wait, still, json }: { wait: Wait | null; still: () => void; json: boolean },
): Promise<number> {
  const browser = browserTarget(deps, resolved);
  if (browser) {
    const { bounds, raw, ...options } = lookArgs;
    notOnBrowser({ bounds, raw }, 'look');
    touch(deps, resolved, 'look: browser');
    const page = await lookAtPage(browser, options, wait, still);
    const { ok, text, url, title, driver, shown, interactive, found, waitedSeconds } = page;
    if (json) printJson(deps, { ok, text, url, title, driver, shown, interactive, ...(wait ? { found, waitedSeconds } : {}) });
    else (ok ? deps.stdout : deps.stderr)(`${fromIt(text)}\n`);
    return ok ? 0 : EXIT_FAILED;
  }
  const response = await lookAtPhone(targetOf(deps, resolved), lookArgs, wait, still);
  let screenshot: string | undefined;
  if (response.image) {
    screenshot = saveImage(resolved, 'look', response.image.data);
    if (!json) response.text = `${response.text ?? ''}\nScreenshot: ${screenshot}`;
  }
  return print(deps, response, json, screenshot ? { screenshot } : {});
}

function joinYamlValue(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    const next = args[i + 1];
    if (arg === '--yaml' && next !== undefined) {
      out.push(`--yaml=${next}`);
      i += 1;
    } else out.push(arg);
  }
  return out;
}

async function run(args: string[], deps: DriverCliDeps): Promise<number> {
  const { values, positionals } = parseArgs({
    args: joinYamlValue(args),
    strict: true,
    allowPositionals: true,
    options: {
      yaml: { type: 'string' },
      quick: { type: 'boolean', default: false },
      'app-id': { type: 'string' },
      env: { type: 'string', multiple: true, default: [] },
      ...WHICH,
      json: { type: 'boolean', default: false },
    },
  });
  const [source, ...rest] = positionals;
  if (rest.length > 0 || (source === undefined) === (values.yaml === undefined)) {
    const again = `${CLI} run${sameOn(values)}`;
    throw new UsageError('run takes one flow', `${again} <flow.yaml>, ${again} --yaml '<yaml>', or ${again} - < flow.yaml`);
  }
  const env = parseEnv(values.env);
  const runArgs: RunArgs = { quick: values.quick };
  if (values['app-id'] !== undefined) runArgs.appId = values['app-id'];
  if (values.yaml !== undefined) runArgs.yaml = values.yaml;
  else if (source === '-') runArgs.yaml = await readAll(deps.stdin);
  else if (source !== undefined) {
    const file = path.resolve(deps.cwd, source);
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile())
      throw new UsageError(`no flow file at ${file}`, 'pass the path of a Maestro flow');
    runArgs.file = file;
  }
  let envs = new Map<string, Record<string, string>>();
  const options: CallOptions = {
    json: values.json,
    tests: true,
    ...(runArgs.file === undefined ? {} : { doing: `run ${path.basename(runArgs.file)}` }),
    check: called => {
      envs = flowEnvs(called, env, values['app-id']);
    },
  };
  return onThose(deps, callerOf(deps, 'run', args, values, 'device'), options, (resolved, to) =>
    runOn(to, resolved, { ...runArgs, env: envs.get(resolved.screen.row.id) ?? {} }, values.json),
  );
}

async function runOn(deps: CallDeps, resolved: CallerLane, runArgs: RunArgs, json: boolean): Promise<number> {
  const { stateDir, lane, screen } = resolved;
  const on = aimedOn();
  if (on !== null) runArgs.label = on;
  const driverLogFrom = sizeOf(enginePaths(stateDir, screen.row.id).log);
  const response = await callEngine(targetOf(deps, resolved), { op: 'run', args: runArgs });
  let screenshot: string | undefined;
  if (response.image) {
    screenshot = saveImage(resolved, 'run', response.image.data);
    if (!json) response.text = `${response.text ?? ''}\nScreenshot: ${screenshot}`;
  }
  let kept: string | undefined;
  if (!response.ok) {
    const run = {
      flow: runArgs.yaml ?? (runArgs.file === undefined ? '' : fs.readFileSync(runArgs.file, 'utf8')),
      failure: response.text ?? response.error ?? '',
      screenshot: response.image ? Buffer.from(response.image.data, 'base64') : null,
      driverLogFrom,
    };
    kept = keepRunFailure(stateDir, screen.row.id, run, { of: lane.id, on });
    if (!json) response.text = `${response.text ?? response.error ?? ''}\nKept (after release too): ${kept}`;
  }
  return print(deps, response, json, { ...(screenshot ? { screenshot } : {}), ...(kept ? { evidence: kept } : {}) });
}

async function screenshot(args: string[], deps: DriverCliDeps): Promise<number> {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      out: { type: 'string' },
      scale: { type: 'string' },
      crop: { type: 'string' },
      browser: { type: 'boolean', default: false },
      device: { type: 'boolean', default: false },
      ...WHICH,
      json: { type: 'boolean', default: false },
    },
  });
  const shotArgs: ScreenshotArgs = {};
  if (values.scale !== undefined) {
    const scale = Number(values.scale);
    if (!(scale > 0 && scale <= 1)) throw new UsageError(`--scale ${values.scale} is not between 0 and 1`, 'pass --scale 0.5');
    shotArgs.scale = scale;
  }
  if (values.crop !== undefined) shotArgs.crop = parseCrop(values.crop);
  const caller = { ...callerOf(deps, 'screenshot', args, values, kindOf(values)), takesAll: true };
  const { out, json } = values;
  const options: CallOptions = {
    json,
    check: called => {
      if (called.length > 1 && out !== undefined) {
        throw new UsageError(
          `--out ${out} is one file, and this is a screenshot of ${String(called.length)} screens`,
          'leave --out away: each gets a file of its own, named after it',
        );
      }
    },
  };
  return onThose(deps, caller, options, (resolved, to) =>
    shoot(to, resolved, shotArgs, { out: out === undefined ? undefined : path.resolve(deps.cwd, out), json }),
  );
}

async function shoot(
  deps: CallDeps,
  resolved: CallerLane,
  shotArgs: ScreenshotArgs,
  { out, json }: { out: string | undefined; json: boolean },
): Promise<number> {
  const browser = browserTarget(deps, resolved);
  if (browser) {
    notOnBrowser({ ...shotArgs }, 'screenshot');
    touch(deps, resolved, 'screenshot: browser');
    const file = await screenshotBrowser(browser, out);
    if (json) printJson(deps, { ok: true, file, mimeType: 'image/png' });
    else deps.stdout(`${fromIt(`Screenshot of the lane's browser saved to ${file}`)}\n`);
    return 0;
  }
  const response = await callEngine(targetOf(deps, resolved), { op: 'screenshot', args: shotArgs });
  if (!response.ok || !response.image) return print(deps, response, json);
  const file = saveImage(resolved, 'screenshot', response.image.data, out);
  response.text = `${response.text ?? ''} Saved to ${file}`;
  return print(deps, response, json, { file });
}

async function record(args: string[], deps: DriverCliDeps): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: { ...WHICH, json: { type: 'boolean', default: false } },
  });
  const [action, file, ...rest] = positionals;
  if (
    rest.length > 0 ||
    !(action === 'save' || action === 'show' || action === 'clear') ||
    (action === 'save') !== (file !== undefined)
  ) {
    throw new UsageError('record takes save <file>, show or clear', `${CLI} record${sameOn(values)} save flows/probe.yaml`);
  }
  const options: CallOptions = { json: values.json, alone: action === 'save' };
  return onThose(deps, callerOf(deps, 'record', args, values, 'device'), options, async (resolved, to) => {
    const response = await callEngine(targetOf(to, resolved), {
      op: 'record',
      args: { action, ...(file === undefined ? {} : { file: path.resolve(deps.cwd, file) }) },
    });
    if (action === 'show' && response.ok && !values.json && aimedOn() !== null) {
      to.stdout(`# ${resolved.screen.name}\n${response.text ?? ''}\n`);
      return 0;
    }
    return print(to, response, values.json);
  });
}

async function driver(args: string[], deps: DriverCliDeps): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: { from: { type: 'string' }, ...WHICH, json: { type: 'boolean', default: false } },
  });
  const [action, ...rest] = positionals;
  if (rest.length > 0)
    throw new UsageError(`unexpected ${rest.join(' ')}`, `${CLI} driver${sameOn(values)} start|status|stop|install`);
  const caller = callerOf(deps, 'driver', args, values, 'device');
  switch (action) {
    case 'install': {
      const before = installedMaestro(deps.env);
      const jdk = await findJdk17(deps.env);
      const installed = await ensureMaestro({
        env: deps.env,
        ...(values.from === undefined ? {} : { from: path.resolve(deps.cwd, values.from) }),
        log: line => {
          deps.stderr(`${TOOL}: ${line}\n`);
        },
      });
      const summary = {
        version: installed.version,
        binary: installed.binary,
        javaHome: jdk.javaHome,
        jdk: jdk.origin,
        installedNow: installed.installedNow,
        alreadyInstalled: before !== undefined && values.from === undefined,
        seconds: installed.ms / 1000,
        sha256: MAESTRO_RELEASE.sha256,
      };
      if (values.json) deps.stdout(`${JSON.stringify(summary, null, 2)}\n`);
      else {
        deps.stdout(
          installed.installedNow
            ? `Installed Maestro ${installed.version} in ${(installed.ms / 1000).toFixed(1)} s: ${installed.binary}\n`
            : `Maestro ${installed.version} is installed: ${installed.binary}\n`,
        );
      }
      return 0;
    }
    case 'start':
      return onThose(deps, caller, { json: values.json }, (resolved, to) => startDriver(to, resolved, values.json));
    case 'status':
      return onThose(deps, caller, { uses: false, json: values.json }, (resolved, to) => driverStatus(to, resolved, values.json));
    case 'stop':
      return onThose(deps, caller, { uses: false, json: values.json }, stopDriver);
    default:
      throw new UsageError(
        `'driver ${action ?? ''}' is not a driver command`,
        `${CLI} driver${sameOn(values)} start|status|stop|install`,
      );
  }
}

async function startDriver(deps: CallDeps, resolved: CallerLane, json: boolean): Promise<number> {
  const started = Date.now();
  const response = await callEngine(targetOf(deps, resolved), { op: 'look', args: { interactiveOnly: true } });
  const seconds = (Date.now() - started) / 1000;
  if (json) printJson(deps, { ok: response.ok, pid: response.pid, seconds, error: response.error });
  else if (response.ok) {
    const { lane, screen } = resolved;
    const ready = `Driver ready for lane ${lane.id} (${screen.row.device?.name ?? ''}): first read in ${seconds.toFixed(2)} s.`;
    deps.stdout(`${fromIt(ready)}\n`);
  } else deps.stderr(`${fromIt(response.error ?? response.text ?? 'the driver failed')}\n`);
  return response.ok ? 0 : EXIT_FAILED;
}

async function driverStatus(deps: CallDeps, { stateDir, lane, screen }: CallerLane, json: boolean): Promise<number> {
  const response = await engineStatus(stateDir, screen.row);
  if (json) printJson(deps, response?.status ?? { running: false });
  else if (!response?.status)
    deps.stdout(`${fromIt(`No driver runs for lane ${lane.id}; the next look, run or screenshot starts one.`)}\n`);
  else {
    const s = response.status;
    const said = fromIt(
      [
        `Driver for lane ${s.laneId} on ${s.device}: engine pid ${String(s.enginePid)}, up ${String(Math.round((Date.now() - s.startedAt) / 1000))} s`,
        `  maestro pid ${String(s.maestroPid ?? 'none')}, runner pid ${String(s.runnerPid ?? 'none')}${s.runnerPorts.length ? ` on port ${s.runnerPorts.join(', ')}` : ''}`,
        `  Maestro started ${String(s.starts)} time${s.starts === 1 ? '' : 's'}${s.restarts.length ? `; restarts: ${s.restarts.join('; ')}` : ''}`,
        `  log: ${s.log}`,
      ].join('\n'),
    );
    deps.stdout(`${said}\n`);
  }
  return 0;
}

async function stopDriver(resolved: CallerLane, deps: CallDeps): Promise<number> {
  const { stateDir, lane, screen } = resolved;
  touch(deps, resolved, 'driver stop');
  const stopped = await stopEngine(stateDir, screen.row);
  deps.stdout(`${fromIt(stopped ? `Stopped the driver for lane ${lane.id}.` : `No driver ran for lane ${lane.id}.`)}\n`);
  return 0;
}

function parseSince(raw: string): number {
  const m = /^(\d+)(s|m|h)$/.exec(raw);
  if (!m) throw new UsageError(`--since ${raw} is not a duration`, 'pass --since 10m, 90s or 1h');
  return Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[m[2] as 's' | 'm' | 'h'];
}

function evidenceContext(deps: DriverCliDeps, resolved: CallerLane): EvidenceContext {
  return {
    stateDir: resolved.stateDir,
    lane: resolved.screen.row,
    of: resolved.lane.id,
    on: aimedOn(),
    env: deps.env,
    clock: systemClock,
    system: deps.evidence ?? realEvidenceSystem,
    browser: deps.browser ?? realBrowserTools,
    deviceShot: async () => {
      const response = await callEngine(targetOf(deps, resolved), { op: 'screenshot', args: {} });
      if (!response.ok || !response.image)
        throw new DriverError(response.error ?? response.text ?? 'the driver took no screenshot', `${CLI} doctor`);
      return Buffer.from(response.image.data, 'base64');
    },
  };
}

function listEvidence(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter(name => !name.startsWith('.'))
      .sort();
  } catch {
    return [];
  }
}

function evidenceFix(which: Which): string {
  return `${CLI} evidence${sameOn(which)} screenshot | video start|stop | trace start|stop | logs | list`;
}

/** The folder with everything kept of the lane, whichever phone or browser it is from, or what is from the one named. */
function printEvidence(deps: CallDeps, { stateDir, lane }: LaneOfCaller, json: boolean): number {
  const folder = laneEvidence(stateDir, lane.id);
  const on = aimedOn();
  const all = listEvidence(folder);
  const entries = all.filter(entry => on === null || keptFrom(entry, on));
  const unnamed = on === null ? [] : all.filter(entry => !keptByName(entry));
  if (json) printJson(deps, { folder, entries, ...(unnamed.length > 0 ? { unnamed } : {}) });
  else {
    const listed = `${folder}\n${entries.map(e => `  ${e}`).join('\n')}${entries.length > 0 ? '\n' : '  (empty)\n'}`;
    const more =
      unnamed.length > 0
        ? `  and ${String(unnamed.length)} that ${unnamed.length === 1 ? "doesn't" : "don't"} say which phone or browser, such as from before the lane had several: ${CLI} evidence list shows all\n`
        : '';
    deps.stdout(fromIt(`${listed}${more}`));
  }
  return 0;
}

/** Does `work` on the phone and the browser whose logs a call that names neither keeps, in a lane with one of each. */
async function onBoth<T>(deps: CallDeps, one: CallerLane, work: (both: CallerLane[]) => Promise<T>): Promise<T> {
  const { stateDir, lane, inside } = one;
  const screens = readScreens(stateDir, lane.id);
  const at = laneAt({ stateDir, processes: deps.processes }, { parked: false, screens });
  const plan = comeBack(at, { names: [one.screen.name], inside });
  const others = screens.flatMap((screen, i) => {
    if (screen.name === one.screen.name) return [];
    if (plan[i]?.gets) return [{ ...one, screen }];
    progress(
      deps,
      `${screen.name} is put away or on its way back, so its logs are left out; ${CLI} evidence logs --on ${screen.name} gets them`,
    );
    return [];
  });
  const { called, done } = atWork(others, 'evidence logs');
  try {
    const both = [one];
    for (const other of called) both.push(await enterCallerLane(other, wakingOf(deps)));
    return await work(both);
  } finally {
    done();
  }
}

async function evidence(args: string[], deps: DriverCliDeps): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: {
      browser: { type: 'boolean', default: false },
      device: { type: 'boolean', default: false },
      since: { type: 'string', default: '10m' },
      ...WHICH,
      json: { type: 'boolean', default: false },
    },
  });
  if (values.browser && values.device) throw new UsageError('pass one of --browser and --device', evidenceFix(values));
  const [what = 'list', action, ...rest] = positionals;
  if (rest.length > 0) throw new UsageError(`unexpected ${rest.join(' ')}`, evidenceFix(values));
  const named = values.browser || values.device || values.on !== undefined;
  const caller = callerOf(deps, 'evidence', args, values, kindOf(values));
  if (what === 'list') {
    if (action !== undefined) throw new UsageError(`'evidence list' takes no ${action}`, evidenceFix(values));
    if (!named) return printEvidence(deps, laneOfCaller(caller), values.json);
    return onThose(deps, caller, { uses: false, json: values.json }, (resolved, to) =>
      Promise.resolve(printEvidence(to, resolved, values.json)),
    );
  }
  return onThose(deps, caller, { json: values.json }, (resolved, to) =>
    keepEvidence(to, resolved, { what, action, named, since: values.since, on: values.on, json: values.json }),
  );
}

interface EvidenceAsked {
  what: string;
  action: string | undefined;
  /** Whether the call says which phone or browser it is for. */
  named: boolean;
  since: string;
  on: string[] | undefined;
  json: boolean;
}

async function keepEvidence(
  deps: CallDeps,
  resolved: CallerLane,
  { what, action, named, since, on, json }: EvidenceAsked,
): Promise<number> {
  touch(deps, resolved, `evidence ${what}${action ? ` ${action}` : ''}`);
  const ctx = evidenceContext(deps, resolved);
  let kept: Kept;
  let said: string;
  switch (what) {
    case 'screenshot': {
      if (action !== undefined) throw new UsageError(`'evidence screenshot' takes no ${action}`, evidenceFix({ on }));
      kept = await keepScreenshot(ctx, evidenceTarget(resolved, named));
      said = `Saved ${kept.path}`;
      break;
    }
    case 'video':
    case 'trace': {
      if (action !== 'start' && action !== 'stop')
        throw new UsageError(`'evidence ${what}' takes start or stop`, evidenceFix({ on }));
      const target = evidenceTarget(resolved, named);
      const verb = { video: { start: startVideo, stop: stopVideo }, trace: { start: startTrace, stop: stopTrace } }[what][action];
      kept = await verb(ctx, target);
      const same = sameOn({ on }) || (named ? ` --${target}` : '');
      said =
        action === 'start'
          ? `Started the ${target} ${what === 'video' ? 'recording' : 'trace'}${what === 'video' ? ` into ${kept.path}` : ''}; ${CLI} evidence ${what} stop${same} keeps it.`
          : `Kept the ${target} ${what === 'video' ? 'recording' : 'trace'}: ${kept.path}`;
      break;
    }
    case 'logs': {
      if (action !== undefined) throw new UsageError(`'evidence logs' takes no ${action}`, evidenceFix({ on }));
      const keep = (from: readonly CallerLane[]) => {
        const rows = from.map(({ screen }) => ({ lane: screen.row, target: isPhone(screen) ? 'device' : 'browser' }) as const);
        return keepLogs(ctx, rows, parseSince(since));
      };
      kept = named ? await keep([resolved]) : await onBoth(deps, resolved, keep);
      said = `Kept the lane's logs in ${kept.path}: ${kept.files.map(f => path.relative(kept.path, f)).join(', ') || 'none were found'}`;
      break;
    }
    default:
      throw new UsageError(`'evidence ${what}' is not an evidence command`, evidenceFix({ on }));
  }
  if (json) printJson(deps, { ok: kept.problems.length === 0, ...kept });
  else {
    deps.stdout(`${fromIt([said, ...kept.notes.map(n => `  ${n}`)].join('\n'))}\n`);
    for (const problem of kept.problems) deps.stderr(`${TOOL}: ${problem}\n`);
  }
  return kept.problems.length === 0 ? 0 : EXIT_FAILED;
}

async function browserCommand(args: string[], deps: DriverCliDeps): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: {
      driver: { type: 'string', default: DEFAULT_BROWSER_DRIVER },
      from: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });
  const [action, ...rest] = positionals;
  const fix = `${CLI} browser install [--driver playwright|agent-browser] | ${CLI} browser status`;
  if (rest.length > 0) throw new UsageError(`unexpected ${rest.join(' ')}`, fix);
  if (!isBrowserDriver(values.driver))
    throw new UsageError(
      `--driver ${values.driver} is not a browser driver`,
      `pass --driver ${BROWSER_DRIVERS.join(' or --driver ')}`,
    );
  const tools = deps.browser ?? realBrowserTools;
  switch (action) {
    case 'install': {
      const started = Date.now();
      const installed = await (values.from === undefined
        ? tools.install(values.driver, deps.env, line => {
            deps.stderr(`${TOOL}: ${line}\n`);
          })
        : ensureBrowserDriver(values.driver, {
            env: deps.env,
            from: path.resolve(deps.cwd, values.from),
            log: line => {
              deps.stderr(`${TOOL}: ${line}\n`);
            },
          }));
      const seconds = (Date.now() - started) / 1000;
      if (values.json) deps.stdout(`${JSON.stringify({ ...installed, seconds }, null, 2)}\n`);
      else
        deps.stdout(
          `${installed.driver} ${installed.version} is installed: ${installed.cli.join(' ')}\n  browsers: ${installed.browsersPath}\n`,
        );
      return 0;
    }
    case 'status': {
      const states = BROWSER_DRIVERS.map(driver => ({ driver, state: tools.state(driver, deps.env) }));
      if (values.json) deps.stdout(`${JSON.stringify(states, null, 2)}\n`);
      else for (const { driver, state } of states) deps.stdout(`${driver}: ${describeInstallState(driver, state)}\n`);
      return states.every(s => s.state.kind === 'installed') ? 0 : EXIT_FAILED;
    }
    default:
      throw new UsageError(`'browser ${action ?? ''}' is not a browser command`, fix);
  }
}

function deviceCommand(): string {
  return `${CLI} device${onIt()}`;
}

function notAControl(positionals: readonly string[], fix: string): never {
  throw new UsageError(`'device ${positionals.join(' ')}' is not a device control`, fix);
}

/** Lists the names `--device-type` takes, on each platform this machine has or the one asked for. */
function deviceTypes(args: string[], deps: DriverCliDeps): number {
  const { values } = parseArgs({ args, strict: true, options: { platform: { type: 'string' } } });
  const backends = Object.values(deps.devices ?? {});
  const wanted = backends.filter(b => values.platform === undefined || b.platform === values.platform);
  if (wanted.length === 0) {
    throw new UsageError(
      `this machine has no ${values.platform ?? 'phones'} to list the types of`,
      backends.length === 0
        ? 'install Xcode or the Android SDK'
        : `pass --platform with one of ${backends.map(b => b.platform).join(', ')}`,
    );
  }
  const failed: unknown[] = [];
  for (const backend of wanted) {
    try {
      const names = backend.deviceTypes({});
      deps.stdout(`${[`${backend.platform}:`, ...names.map(name => `  ${name}`)].join('\n')}\n`);
    } catch (error) {
      failed.push(error);
      if (wanted.length > 1) deps.stderr(`${TOOL}: ${backend.platform}: ${(error as Error).message}\n`);
    }
  }
  if (failed.length === wanted.length) {
    const [first] = failed;
    throw first instanceof UsageError ? first : new DriverError((first as Error).message, `${CLI} doctor   (checks the tools)`);
  }
  deps.stdout(`to add one to this folder's lane: ${CLI} up --platform <platform> --on <name> --device-type '<type>'\n`);
  return 0;
}

async function device(args: string[], deps: DriverCliDeps): Promise<number> {
  if (args[0] === 'types') return deviceTypes(args.slice(1), deps);
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: WHICH,
  });
  let input: Promise<string> | undefined;
  const stdin = () => (input ??= readAll(deps.stdin));
  const doing = positionals[0] === undefined ? 'device' : `device ${positionals[0]}`;
  return onThose(deps, callerOf(deps, 'device', args, values, 'device'), { doing }, (resolved, to) =>
    controlDevice(to, resolved, positionals, stdin),
  );
}

async function controlDevice(
  deps: CallDeps,
  resolved: CallerLane,
  positionals: readonly string[],
  stdin: () => Promise<string>,
): Promise<number> {
  const [control, ...rest] = positionals;
  const { stateDir, lane, screen } = resolved;
  touch(deps, resolved, control === undefined ? 'device' : `device ${control}`);
  const claimed = screen.row.device;
  if (claimed?.platform === 'android') {
    if (!claimed.serial)
      throw new DriverError(`the lane's emulator ${claimed.name} is not running`, addCommand(stateDir, lane, screen.name));
    const adb = adbTools(deps, claimed.serial);
    await requireEmulatorBooted(adb);
    if (control === 'reset-app' && rest.length > 0) notAControl(positionals, `${deviceCommand()} reset-app`);
    const said =
      control === 'reset-app' ? await resetLaneAndroidApp(deps, resolved, adb) : await androidControl(adb, positionals);
    deps.stdout(`${fromIt(said)}\n`);
    return 0;
  }
  const sim = deps.sim ?? createXcrunTools();
  const controls = deps.controls ?? createXcrunControls();
  const udid = claimed?.id ?? '';
  await requireBooted(sim, udid);
  let said: string;
  switch (control) {
    case 'location': {
      const [where] = rest;
      if (rest.length !== 1 || where === undefined)
        notAControl(positionals, `${deviceCommand()} location 37.3349,-122.009 (or: clear)`);
      if (where === 'clear') {
        await controls.clearLocation(udid);
        said = 'Cleared the simulated location.';
        break;
      }
      const [latitude, longitude, ...more] = where.split(',').map(Number);
      if (
        latitude === undefined ||
        longitude === undefined ||
        more.length > 0 ||
        !(Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180)
      ) {
        notAControl(positionals, `${deviceCommand()} location 37.3349,-122.009`);
      }
      await sim.setLocation(udid, { latitude, longitude });
      said = `Location set to ${String(latitude)},${String(longitude)}.`;
      break;
    }
    case 'permission': {
      const [action, service, bundleId, ...extra] = rest;
      if (
        extra.length > 0 ||
        !(action === 'grant' || action === 'revoke' || action === 'reset') ||
        service === undefined ||
        !isPrivacyService(service)
      ) {
        notAControl(
          positionals,
          `${deviceCommand()} permission grant|revoke|reset <service> [<bundle id>]; services: ${PRIVACY_SERVICES.join(', ')}`,
        );
      }
      if (action !== 'reset' && bundleId === undefined)
        notAControl(positionals, `${deviceCommand()} permission ${action} ${service} <bundle id>`);
      await controls.privacy(udid, action, service, bundleId);
      said = `Permission ${service}: ${action}${bundleId === undefined ? ' for every app' : ` for ${bundleId}`}.`;
      break;
    }
    case 'appearance': {
      const [mode] = rest;
      if (rest.length !== 1 || (mode !== 'light' && mode !== 'dark'))
        notAControl(positionals, `${deviceCommand()} appearance light|dark`);
      await sim.setAppearance(udid, mode);
      const now = await sim.readAppearance(udid);
      if (now !== mode)
        throw new DriverError(
          `the appearance reads back as ${now ?? 'nothing'}, not ${mode}`,
          `retry; check 'xcrun simctl ui ${udid} appearance'`,
        );
      said = `Appearance is ${mode}.`;
      break;
    }
    case 'push': {
      const [bundleId, payloadFile] = rest;
      if (rest.length !== 2 || bundleId === undefined || payloadFile === undefined)
        notAControl(positionals, `${deviceCommand()} push <bundle id> <payload.json | ->`);
      const payload = payloadFile === '-' ? await stdin() : fs.readFileSync(path.resolve(deps.cwd, payloadFile), 'utf8');
      try {
        JSON.parse(payload);
      } catch {
        throw new UsageError('the push payload is not JSON', 'pass a JSON file with an "aps" key');
      }
      await controls.push(udid, bundleId, payload);
      said = `Sent a push to ${bundleId}.`;
      break;
    }
    case 'clipboard': {
      const [action, ...words] = rest;
      if (action === 'get' && words.length === 0) {
        deps.stdout(fromIt(await controls.readClipboard(udid)));
        return 0;
      }
      if (action !== 'set' || words.length === 0) notAControl(positionals, `${deviceCommand()} clipboard set <text> | get`);
      const text = words.join(' ');
      await controls.writeClipboard(udid, text);
      const back = await controls.readClipboard(udid);
      if (back !== text) throw new DriverError('the clipboard reads back differently', `check 'xcrun simctl pbpaste ${udid}'`);
      said = 'Clipboard set.';
      break;
    }
    case 'open': {
      const [url] = rest;
      if (rest.length !== 1 || url === undefined || !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(url))
        notAControl(positionals, `${deviceCommand()} open https://example.com`);
      await sim.openUrl(udid, url);
      said = `Opened ${url}.`;
      break;
    }
    case 'reset-app': {
      if (rest.length > 0) notAControl(positionals, `${deviceCommand()} reset-app`);
      said = await resetLaneApp(deps, resolved, sim, udid);
      break;
    }
    default:
      notAControl(positionals, `${deviceCommand()} location|permission|appearance|push|clipboard|open|reset-app ...`);
  }
  deps.stdout(`${fromIt(said)}\n`);
  return 0;
}

async function refuseWhileFlowsRun({ stateDir, lane, screen }: CallerLane, underIt: string): Promise<void> {
  const flows = await engineFlows(stateDir, screen.row);
  if (flows.length === 0) return;
  throw new Refusal(
    'lane-busy',
    `lane ${lane.id}'s driver is running ${flows.length === 1 ? 'a flow' : `${String(flows.length)} flows`}, and reset-app would ${underIt} under it`,
    flows.map(f => ({ who: `the lane's driver, running ${f.flow}`, folder: lane.worktree, since: formatTime(f.since) })),
    [
      `${deviceCommand()} reset-app   (again, once the flow has ended)`,
      `${CLI} driver stop${onIt()}   (ends the flow now; the next look or run starts the driver again)`,
    ],
  );
}

function laneAppConfig(
  { stateDir, lane, screen }: CallerLane,
  platform: Platform,
): { config: MobileConfig; record: UpRecord | OnRecord } {
  const name = PLATFORM_NAME[platform];
  const up = upIt();
  const record = readRowRecord(laneDir(stateDir, screen.row.id));
  if (!record || !upPlatforms(record).includes(platform)) {
    throw new DriverError(
      `up has not brought lane ${lane.id} up for ${name}, so it has no app that reset-app could put back`,
      `${up}   (it installs and launches the app; reset-app starts it clean after that)`,
    );
  }
  const file = configOf(record, platform);
  if (!fs.existsSync(file)) {
    throw new DriverError(`${file}, which up read for lane ${lane.id}, is gone`, up);
  }
  const gone = goneFrom(loadProjectConfig(file), screen);
  if (gone) throw new DriverError(`${gone.problem}, so reset-app has no app to put back`, gone.fix);
  const config = asMobile(loadLaneConfig(file, platform, 'appName' in record ? record.appName : null));
  if (config?.platform !== platform) throw new DriverError(`${file} no longer declares an ${name} app`, up);
  if (config.app.bundleId !== record.bundleId) {
    throw new DriverError(
      `${file} now names the app ${config.app.bundleId}, and up brought lane ${lane.id} up with ${record.bundleId ?? 'no app'}, so reset-app would reset an app the lane didn't install`,
      `${upInstallsFix(config, config.app.bundleId)}; reset-app starts it clean after that`,
    );
  }
  return { config, record };
}

interface LaneApp {
  config: MobileConfig;
  upBuild: () => UpBuild;
  launch: () => Promise<string>;
  signIn?: () => Promise<string>;
  /** Whether the phone is for another user than the signin hook's, who signs in there by hand. */
  leavesSignedOut: boolean;
}

/** The lane's app and up's way of launching it and signing in, once no flow of the lane's driver is running. */
async function laneApp(deps: DriverCliDeps, resolved: CallerLane, platform: Platform, underIt: string): Promise<LaneApp> {
  const { row } = resolved.screen;
  await refuseWhileFlowsRun(resolved, underIt);
  const { relaunch, signIn } = deps;
  const { config, record } = laneAppConfig(resolved, platform);
  if (!relaunch || (config.hooks.signin && !signIn)) {
    throw new DriverError(
      "this agentlane process can't launch the lane's app and sign in, so it can't reset it",
      `run ${deviceCommand()} reset-app from a shell`,
    );
  }
  const leavesSignedOut = startsSignedOut(record, platform) && record.hookSignsIn !== true;
  return {
    config,
    leavesSignedOut,
    upBuild: () => {
      const build = upAppFile(record, row, config);
      return 'file' in build ? build : { why: build.why, fix: build.fix ?? upInstallsFix(config, 'it') };
    },
    launch: () => relaunch(row, config),
    ...(config.hooks.signin && signIn
      ? {
          signIn: async () => {
            if (leavesSignedOut) {
              const again = `${upIt()} --signin`;
              return `left it signed out, as up does on a second phone for the same app: ${again}   (runs the signin hook here)`;
            }
            const run = await signIn(row, config);
            return run ? `ran the signin hook (log: ${run.log})` : 'no signin hook to run';
          },
        }
      : {}),
  };
}

function installedMissing(file: string): string {
  return `it was not installed, so installed the build up had installed, ${file}`;
}

function resetTook(pkg: string, device: string, ms: number): string {
  return `Reset ${pkg} on ${device} in ${(ms / 1000).toFixed(1)} s:`;
}

async function resetLaneApp(deps: DriverCliDeps, resolved: CallerLane, sim: SimTools, udid: string): Promise<string> {
  const app = await laneApp(deps, resolved, 'ios', 'stop the app and restart SpringBoard');
  const { bundleId } = app.config.app;
  const report = await resetApp(sim, {
    udid,
    bundleId,
    upBuild: app.upBuild,
    hygiene: app.config.hygiene,
    scratch: laneDir(resolved.stateDir, resolved.screen.row.id),
    launch: app.launch,
    leavesSignedOut: app.leavesSignedOut,
    ...(app.signIn ? { signIn: app.signIn } : {}),
  });
  const location = report.location.unconfirmed
    ? `set the location to ${report.location.wanted} again (unconfirmed: ${report.location.unconfirmed})`
    : `set the location to ${report.location.wanted} again`;
  const killed =
    report.exitSignal !== undefined && report.exitSignal !== 'SIGTERM'
      ? [
          `  SpringBoard ended by ${report.exitSignal}, not SIGTERM, which ends every app on the simulator: the driver's next call starts Maestro's runner again`,
        ]
      : [];
  return [
    resetTook(bundleId, resolved.screen.row.device?.name ?? udid, report.ms),
    report.installedMissing === undefined
      ? `  stopped it, removed it and installed its build (${report.build}) again; reset the simulator's keychain`
      : `  ${installedMissing(report.installedMissing)}; reset the simulator's keychain`,
    `  restarted SpringBoard, which could launch apps ${(report.readyMs / 1000).toFixed(1)} s later`,
    ...killed,
    `  ${location}`,
    `  ${report.launched}`,
    ...(report.signedIn === undefined ? [] : [`  ${report.signedIn}`]),
  ].join('\n');
}

async function resetLaneAndroidApp(deps: DriverCliDeps, resolved: CallerLane, adb: AdbTools): Promise<string> {
  const app = await laneApp(deps, resolved, 'android', 'stop the app and clear its data');
  const { bundleId } = app.config.app;
  const report = await resetAndroidApp(adb, {
    pkg: bundleId,
    upBuild: app.upBuild,
    launch: app.launch,
    ...(app.signIn ? { signIn: app.signIn } : {}),
  });
  return [
    resetTook(bundleId, resolved.screen.row.device?.name ?? adb.serial, report.ms),
    report.installedMissing === undefined
      ? '  stopped it and cleared its data with pm clear, which also took back its runtime permissions (up grants none)'
      : `  ${installedMissing(report.installedMissing)}`,
    `  ${report.launched}`,
    ...(report.signedIn === undefined ? [] : [`  ${report.signedIn}`]),
  ].join('\n');
}

function parseLocation(where: string | undefined): { latitude: number; longitude: number } | undefined {
  const [latitude, longitude, ...more] = (where ?? '').split(',').map(Number);
  if (latitude === undefined || longitude === undefined || more.length > 0) return undefined;
  return Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180 ? { latitude, longitude } : undefined;
}

async function androidPermission(adb: AdbTools, words: readonly string[], positionals: readonly string[]): Promise<string> {
  const [action, service, pkg, ...extra] = words;
  const permissions = service === undefined ? undefined : androidPermissionsOf(service);
  if (extra.length > 0 || !(action === 'grant' || action === 'revoke' || action === 'reset') || !permissions) {
    notAControl(
      positionals,
      `${deviceCommand()} permission grant|revoke|reset <service> [<package>]; services on Android: ${ANDROID_SERVICES.join(', ')}`,
    );
  }
  if (action === 'reset' && pkg === undefined) {
    await adb.resetPermissions();
    return 'Reset the runtime permissions of every app.';
  }
  if (pkg === undefined) notAControl(positionals, `${deviceCommand()} permission ${action} ${service ?? ''} <package>`);
  const skipped: string[] = [];
  for (const permission of permissions) {
    try {
      if (action === 'reset') {
        await adb.permission('revoke', pkg, permission);
        await adb.clearPermissionFlags(pkg, permission);
      } else {
        await adb.permission(action, pkg, permission);
      }
    } catch (error) {
      if (service === 'all' || /has not requested permission|Unknown permission/i.test((error as Error).message)) {
        skipped.push(permission.replace('android.permission.', ''));
        continue;
      }
      throw error;
    }
  }
  const done = permissions.length - skipped.length;
  if (done === 0) {
    throw new DriverError(
      `${pkg} requests none of ${permissions.join(', ')}`,
      'grant a permission the app declares in its manifest',
    );
  }
  const note = skipped.length > 0 ? ` (${pkg} doesn't request ${skipped.join(', ')})` : '';
  return `Permission ${service ?? ''}: ${action} for ${pkg}${note}.`;
}

async function androidControl(adb: AdbTools, positionals: readonly string[]): Promise<string> {
  const [control, ...rest] = positionals;
  switch (control) {
    case 'location': {
      if (rest[0] === 'clear') {
        throw new UsageError(
          "an emulator's GPS always has a fix, so it can't be cleared",
          `set another one: ${deviceCommand()} location 37.3349,-122.009`,
        );
      }
      const at = rest.length === 1 ? parseLocation(rest[0]) : undefined;
      if (!at) notAControl(positionals, `${deviceCommand()} location 37.3349,-122.009`);
      await adb.setLocation(at);
      return `Location set to ${String(at.latitude)},${String(at.longitude)}.`;
    }
    case 'permission':
      return androidPermission(adb, rest, positionals);
    case 'appearance': {
      const [mode] = rest;
      if (rest.length !== 1 || (mode !== 'light' && mode !== 'dark'))
        notAControl(positionals, `${deviceCommand()} appearance light|dark`);
      await adb.setNightMode(mode);
      const now = await adb.nightMode();
      if (now !== mode)
        throw new DriverError(
          `the appearance reads back as ${now ?? 'nothing'}, not ${mode}`,
          `retry; check 'adb -s ${adb.serial} shell cmd uimode night'`,
        );
      return `Appearance is ${mode}.`;
    }
    case 'push':
      throw new UsageError(
        'an emulator has no local push: Firebase Cloud Messaging delivers pushes through Google, and no adb command hands one to an app',
        'test push handling on a simulator, or send a real message through FCM',
      );
    case 'clipboard':
      throw new UsageError(
        'an emulator has no shell command for the clipboard: Android lets only the focused app or the keyboard read or write it',
        `type the text with ${CLI} run${onIt()} (inputText), or use a simulator`,
      );
    case 'open': {
      const [url] = rest;
      if (rest.length !== 1 || url === undefined || !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(url))
        notAControl(positionals, `${deviceCommand()} open https://example.com`);
      await adb.start(['-a', 'android.intent.action.VIEW', '-d', url]);
      return `Opened ${url}.`;
    }
    default:
      notAControl(positionals, `${deviceCommand()} location|permission|appearance|open ...`);
  }
}

function touch(deps: DriverCliDeps, resolved: CallerLane, action: string): void {
  touchLane({ dir: resolved.stateDir, processes: deps.processes }, { id: resolved.lane.id, token: resolved.lane.token }, action);
}

async function mcp(args: string[], deps: DriverCliDeps): Promise<number> {
  if (args.length > 0) throw new UsageError(`'mcp' takes no arguments`, `${CLI} mcp`);
  await serveMcp({
    input: deps.stdin,
    output: deps.output,
    info: { name: TOOL, version: packageVersion() },
    tools: TOOLS,
    call: createToolHandler({
      env: deps.env,
      cwd: deps.cwd,
      processes: deps.processes,
      ...(deps.wake ? { wake: deps.wake } : {}),
    }),
    ...(deps.sweep ? { every: { ms: SWEEP_INTERVAL_MS, ...deps.sweep } } : {}),
  });
  return 0;
}

export function runDriverCommand(command: string, args: string[], deps: DriverCliDeps): Promise<number> {
  return oneCall(() => dispatch(command, args, deps));
}

async function dispatch(command: string, args: string[], deps: DriverCliDeps): Promise<number> {
  try {
    switch (command) {
      case 'look':
        return await look(args, deps);
      case 'run':
        return await run(args, deps);
      case 'screenshot':
        return await screenshot(args, deps);
      case 'record':
        return await record(args, deps);
      case 'evidence':
        return await evidence(args, deps);
      case 'driver':
        return await driver(args, deps);
      case 'browser':
        return await browserCommand(args, deps);
      case 'device':
        return await device(args, deps);
      case 'mcp':
        return await mcp(args, deps);
      default:
        throw new UsageError(`'${command}' is not a driving command`, `run ${CLI} --help`);
    }
  } catch (error) {
    if (error instanceof TypeError && (error as NodeJS.ErrnoException).code?.startsWith('ERR_PARSE_ARGS')) {
      deps.stderr(`${TOOL} ${command}: ${error.message}\n\n${helpOf(DRIVER_HELP, command) ?? DRIVER_USAGE}`);
      return EXIT_USAGE;
    }
    const code = codeOf(error);
    if (code === null) throw error;
    deps.stderr(`${aimedOn() ?? TOOL}: ${messageOf(error)}\n`);
    return code;
  }
}

/** The code a command exits with for an error that says what to do; null for any other. */
function codeOf(error: unknown): number | null {
  if (error instanceof UsageError || error instanceof ProjectConfigError) return EXIT_USAGE;
  if (error instanceof NotClaimed || error instanceof Refusal) return EXIT_REFUSED;
  if (error instanceof DriverError || error instanceof DeviceStateError || error instanceof DeviceCommandError)
    return EXIT_FAILED;
  return null;
}
