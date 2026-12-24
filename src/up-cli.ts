import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { setupFix } from './agents/skills.ts';
import { SignInFailed } from './browser/signin.ts';
import type { CacheMode } from './cache/build.ts';
import { DeviceBackendError } from './devices/backend.ts';
import { DeviceStateError } from './devices/common.ts';
import { DeviceCommandError } from './devices/xcrun.ts';
import { DriverError, messageOf } from './driver/errors.ts';
import { blindDoctorLine, machineFailure, sandboxLine, type Attempt } from './failure.ts';
import { APP_ENV, APP_NAME_ENV, DEVICES_ENV, EVIDENCE_ENV, laneVariables, LOGS_ENV, ON_ENV, ONE_APPS } from './hooks/env.ts';
import { HookFailed } from './hooks/run.ts';
import { CLI, CONFIG_FILE, envName, TOOL } from './name.ts';
import { identityOf } from './processes.ts';
import type { PlatformConfig, ProjectConfig, ProjectPlatform } from './project/config.ts';
import {
  findProjectConfig,
  forPlatform,
  loadProjectConfig,
  NoSuchApp,
  ProjectConfigError,
  withoutApp,
} from './project/config.ts';
import { CantWorkOut, isExpo, readProject, workOutIos, workOutWeb } from './project/detect.ts';
import { PROJECT_PLATFORMS, schemaText, WEB_PLATFORM } from './project/schema.ts';
import { namesIn } from './on-names.ts';
import { lookAgain, upAgain } from './printed.ts';
import { listed, shellQuote } from './registry/format.ts';
import { ownerKey, resolveOwner } from './registry/owner.ts';
import { stateDir } from './registry/paths.ts';
import { NotClaimed, Refusal, UsageError } from './registry/refusal.ts';
import { readLaneNeeds, readRegistryStatus, readScreens } from './registry/registry.ts';
import { findScreen } from './registry/screens.ts';
import type { ParkStatus } from './registry/types.ts';
import { touchOwnLane } from './registry/touch.ts';
import { resolveFolder } from './registry-cli.ts';
import { ServiceFailed } from './services/services.ts';
import { checkedOf, givenBackOf, laneChecked, type LaneView } from './up/checked.ts';
import {
  configPlatform,
  endOfLastUp,
  laneConfigFile,
  laneDir,
  laneUpFor,
  laneUps,
  readRowRecord,
  readUpRecord,
  type LaneUp,
  type UpRecord,
} from './up/lane-files.ts';
import { laneConfig, laneHas, laneNeeds, laneServices, NOT_SERVICES, type LaneHas } from './up/lane-services.ts';
import type { EnvDeps } from './up/deps.ts';
import { spareOf } from './up/idle-bundlers.ts';
import { upTogether, type UpTarget } from './up/together.ts';
import { diagnose, renderDoctor, withChecks, type Checked, type DoctorInput } from './up/doctor.ts';
import { testChecks } from './up/doctor-tests.ts';
import { upToAdd } from './up/up-command.ts';
import { scriptChecks } from './up/script-bypass.ts';
import { execInLane } from './up/exec.ts';
import { parseOn } from './up/exec-aim.ts';
import { EXEC_OPTIONS, splitExecArgs } from './up/exec-args.ts';
import { parseDevices } from './up/exec-devices.ts';
import { checkVariables, type BringUpEnd } from './up/exec-up.ts';
import { FirstUpFailed } from './up/first-up.ts';
import { describeNext } from './up/next.ts';
import { Unmet } from './up/preflight.ts';
import { ResourceFailed } from './up/resources.ts';
import { restart } from './up/restart.ts';
import { SharedServiceFailed } from './up/shared.ts';
import { runSetup } from './up/setup.ts';
import { failedBeside, up, UP_WAIT_MS, type UpResult } from './up/up.ts';
import { groupUsage, helpOf, type UsageGroup } from './usage.ts';

export const UP_COMMANDS = ['up', 'restart', 'setup', 'exec', 'doctor', 'schema'] as const;

export const UP_HELP: UsageGroup<(typeof UP_COMMANDS)[number]> = {
  title: `Environment (reads ${CONFIG_FILE} from this folder or the ones above it):`,
  entries: {
    up: `  up         Take this worktree from bare to the running app on its own simulator or emulator,
             or to its web app's services: preflight, claim, setup, build preconditions, shared
             services, resources, build (through the build cache), services, hygiene, launch,
             signin, doctor; a web app skips the device steps. Prints shell exports on stdout:
             eval "$(${TOOL} up)".
             In a web or Expo project with no ${CONFIG_FILE}, up works out how to start it from
             package.json and writes the file once the app answers. An Expo app runs on iOS, or in
             the browser where this machine can't build that or --platform web asks for it.
             When it can't tell, it says what it found
             and what to do, and leaves no lane and no file.
               --platform <name>     ios, android or web (default: the config's app.platform, or
                                     web when it declares only a web app). In a config with apps,
                                     the only app that can run there (default: the first listed);
                                     with several, name one with --on or --app
                                     Several with commas, as in ios,android, come up side by side
                                     in one lane, its setup, servers and data once. One that fails
                                     leaves the others up, and up says which are ready
                                     In a lane that has another phone or browser, it brings this
                                     one up beside it, on the same servers and data
               --on <name>           the phone or browser to bring up, by its name: ios, android or
                                     web, an app of the config's apps, or a name of your own with
                                     --platform, as in up --platform ios --on tablet. The lane's
                                     others stay as they are; release --on <name> gives one back
               --app <name>          which of the config's apps it is for, when --on gives it a name
                                     of your own: up --on seller --app shop opens a second browser
                                     on the shop
               --device-type <name>  the phone or tablet to make, such as 'iPhone SE (3rd generation)' or
                                     small_phone. The names there are:
                                     ${CLI} device types
                                     A phone keeps its type for as long as the lane has its name.
                                     Default: what app.device in the config asks for
               --signin              run the signin hook on a second phone for the same app and
                                     platform, or a second browser for the same website, which
                                     otherwise start signed out, for another user. The hook sees
                                     its name in ${ON_ENV}
               --no-app              bring up the project's data alone, for commands that need
                                     only its resources (tests, say): preflight, setup, the shared
                                     services the resources need, and the resources. No device,
                                     browser or port, and nothing built or started; run the
                                     commands under exec. A later up here adds the app
               --no-setup            skip the setup hook (it already ran in this worktree)
               --no-cache            build without the build cache
               --refresh-cache       build, and replace the cached build
               --timeout <seconds>   how long to queue for a simulator (default ${String(UP_WAIT_MS / 1000)})
               --worktree <dir>      the folder to bring up (default: this one)
               --json                print the result as JSON instead of exports
`,
    restart: `  restart    Stop one of this lane's services and start it again on the same port, with this
             call's environment: KEY=value ${TOOL} restart api. This is how to change a service's
             environment (a feature switch, an admin toggle, a client gate) without release and up.
             The service gets the lane's variables plus this call's environment, as up gives it;
             a variable passed to up and not to restart is gone. Returns once its ready check
             passes; the lane, the device, the app and every other service stay as they are.
               --worktree <dir>      the folder whose lane to use (default: this one)
               --json                print the result as JSON
`,
    setup: `  setup      Run the project's setup hook in this worktree, without claiming anything
             (it gets ${envName('WORKTREE')} and the hook locale only).
               --worktree <dir>      the folder to set up (default: this one)
`,
    exec: `  exec       Run one command with this lane's environment: ${TOOL} exec -- <command> [args...]
             With no lane here, exec brings one up first, as up does with its defaults, and runs the
             command once doctor passes; up's steps and doctor go to stderr, so stdout is the
             command's own. When up fails, exec exits as up would and runs nothing. The lane stays
             up after the command. Two calls at once from one agent or session bring up one lane;
             both run in it, or, when that up fails, neither does. An exec that the up's own hooks or
             resources run, or that a command under exec runs, goes straight into the lane. When an
             exec is killed during its up, the next exec finishes that up before its command runs.
               --on <name>           the phone or browser of the lane the command is for, in a lane
                                     with several: 'maestro' and 'adb', the browser drivers and the
                                     lane's variables are that one's, and ${ON_ENV} is its name.
                                     --on ios,android runs the command once for each, at the same
                                     time: each line starts with a name, and the exit code is 0 only
                                     when every one's is. It adds nothing to the lane. Without a
                                     name, in a lane with several, ${envName('DEVICE')} holds no
                                     phone's id but how to name one, and 'maestro', 'adb' and the
                                     browser drivers refuse unless given the id of a phone it holds
               --platform <name>     ios, android or web: with no lane, a lane not up for that
                                     platform yet, or one whose last up for it failed or ended not
                                     ready, exec first does what up --platform does there, and
                                     refuses where up would; on a lane up and ready for it, the
                                     command runs at once with that platform's variables
               --no-app              with no lane here, bring up the project's data alone, as
                                     up --no-app, for a command that needs only its resources (tests,
                                     say): no device, browser or build. A lane already up here runs
                                     the command as it is, its resources included
               --devices <n>         give the command n simulators, or n emulators on an Android
                                     lane: the lane's own and up to n - 1 more of its type borrowed
                                     from the pool while it runs, each booted with the lane's
                                     hygiene and no app. exec takes what is free at once and never
                                     waits for more, sets ${DEVICES_ENV} to their UDIDs or adb
                                     serials, the lane's own first, and ${APP_ENV} to the .app
                                     or .apk up installed on the lane's own, to install on the
                                     borrowed ones, and says on stderr how many it got and why not
                                     more. When the command ends, however it ends, exec shuts
                                     them down and puts them back in the pool
             When another worktree's code answers on one of the lane's ports, exec runs nothing and
             exits 3, and exits 3 too when that happens while tests run. It stops Playwright before
             its first test when the config points at another worktree's server, and names the line to
             change. Tests it can't follow, such as Cypress or a shell script, keep their exit code and
             get one stderr line that says why they are unverified.
             With a driver block, 'maestro' there is the toolkit's build on this lane's device,
             with JDK 17 and the lane's runner token: ${TOOL} exec -- maestro test <flow.yaml>
             Without one, or with an invalid config or no running device, 'maestro' says why and
             runs nothing. If the process that ran exec, or any process above it, exits, exec
             stops the command and every process under it (SIGTERM, then SIGKILL 5 s later) and
             exits 129. Under Codex, its shared daemon and the processes above it don't count.
`,
    doctor: `  doctor     Is this worktree's instance worth driving? Checks the lane, toolchain, device,
             app, launch, services and hygiene, read-only, and that the project's Playwright
             configs send their tests to this lane; exit 1 names each fix. A lane up --no-app
             made gets the lane, its resources and its shared services checked.
             It covers every phone and browser of the lane, and says which one a problem is on.
               --on <name>           check one of them alone, with the lane's servers and data
               --platform <name>     check ios, android or web alone, as up --platform builds it;
                                     a lane without a phone of that platform fails the lane check
               --json                print the checks as JSON
`,
    schema: `  schema     Print the JSON Schema of ${CONFIG_FILE}.
`,
  },
};

export const UP_USAGE = groupUsage(UP_HELP);

const EXIT_FAILED = 1;
const EXIT_USAGE = 2;
const EXIT_REFUSED = 3;

function cacheMode(noCache: boolean, refresh: boolean): CacheMode {
  if (noCache && refresh) throw new UsageError('--no-cache and --refresh-cache are exclusive', 'pass one of them');
  if (noCache) return 'no-cache';
  return refresh ? 'refresh' : 'use';
}

function parseSeconds(raw: string, flag: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new UsageError(`${flag} ${raw} is not a number of seconds`, `pass ${flag} 600`);
  return value * 1000;
}

function parsePlatform(raw: string | undefined): ProjectPlatform | undefined {
  if (raw === undefined) return undefined;
  const known = PROJECT_PLATFORMS.find(p => p === raw);
  if (known) return known;
  throw new UsageError(`--platform ${raw} is not a platform`, `pass --platform with one of ${PROJECT_PLATFORMS.join(', ')}`);
}

function excludedByNoApp(given: readonly (readonly [string, boolean])[]): void {
  const clash = given.find(([, on]) => on)?.[0];
  if (clash) throw new UsageError(`--no-app and ${clash} are exclusive`, 'pass one of them');
}

/** Says what `error` ended a command with, and gives the code to exit with. */
async function report(error: unknown, command: string, attempt: Attempt, deps: Pick<EnvDeps, 'log'>): Promise<number> {
  lookAgain();
  const say = (text: string) => {
    deps.log(text.startsWith(TOOL) ? text : `${TOOL}: ${text}`);
  };
  const saySandbox = async () => {
    const line = await sandboxLine(error, attempt);
    if (line !== null) say(line);
  };
  if (error instanceof Unmet) {
    say(error.message);
    if (command === 'up') say(`then run ${upAgain()} again`);
    await saySandbox();
    return EXIT_REFUSED;
  }
  if (error instanceof Refusal || error instanceof NotClaimed) {
    say(error.message);
    return EXIT_REFUSED;
  }
  if (error instanceof ProjectConfigError) {
    say(`${error.message}\nto fix: ${setupFix(`correct those fields ('${CLI} schema' prints the JSON Schema)`)}`);
    return EXIT_USAGE;
  }
  if (error instanceof UsageError) {
    say(error.message);
    return EXIT_USAGE;
  }
  if (error instanceof FirstUpFailed) {
    say(error.message);
    await saySandbox();
    return EXIT_FAILED;
  }
  if (
    error instanceof HookFailed ||
    error instanceof SignInFailed ||
    error instanceof ResourceFailed ||
    error instanceof SharedServiceFailed ||
    error instanceof ServiceFailed ||
    error instanceof DeviceStateError ||
    error instanceof DeviceBackendError ||
    error instanceof DeviceCommandError ||
    error instanceof DriverError
  ) {
    say(error.message);
    const beside = command === 'up' ? failedBeside(error) : null;
    if (beside) {
      const back = beside.there ? `, or give ${beside.name} back with ${CLI} release --on ${beside.name}` : '';
      say(
        `the lane's servers, its data and its other phones and browsers stay as they are: fix this and run ${upAgain()} again${back}`,
      );
    } else if (command === 'up') say(`the lane stays: fix this and run ${upAgain()} again, or ${CLI} release`);
    await saySandbox();
    return EXIT_FAILED;
  }
  const failed = await machineFailure(error, attempt);
  if (failed === null) throw error;
  say(failed.text);
  return failed.code;
}

async function runUp(args: string[], deps: EnvDeps, stdout: (text: string) => void): Promise<number> {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      'no-app': { type: 'boolean', default: false },
      'no-setup': { type: 'boolean', default: false },
      'no-cache': { type: 'boolean', default: false },
      'refresh-cache': { type: 'boolean', default: false },
      timeout: { type: 'string' },
      worktree: { type: 'string' },
      platform: { type: 'string' },
      on: { type: 'string' },
      app: { type: 'string' },
      'device-type': { type: 'string' },
      signin: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  });
  const targets = targetsOf(values);
  const [{ platform, on, app }] = targets;
  if (values['no-app']) {
    excludedByNoApp([
      ['--platform', platform !== undefined],
      ['--on', values.on !== undefined],
      ['--app', app !== undefined],
      ['--device-type', values['device-type'] !== undefined],
      ['--signin', values.signin],
      ['--no-cache', values['no-cache']],
      ['--refresh-cache', values['refresh-cache']],
      ['--timeout', values.timeout !== undefined],
    ]);
  }
  if (values.worktree !== undefined) resolveFolder(values.worktree);
  const options = {
    deviceType: values['device-type'],
    signin: values.signin,
    setup: !values['no-setup'],
    cacheMode: cacheMode(values['no-cache'], values['refresh-cache']),
    waitMs: values.timeout === undefined ? UP_WAIT_MS : parseSeconds(values.timeout, '--timeout'),
    worktree: values.worktree,
  };
  if (targets.length > 1) {
    const ends = await upTogether(deps, options, targets, (target, run) => endOf(target, run, args, deps));
    return printEnds(ends, values.json, deps, stdout);
  }
  const result = await up(deps, { ...options, platform, on, app: values['no-app'] ? false : app });
  const { ok } = result.doctor;
  const summary = upSummary(result);
  if (values.json) stdout(`${JSON.stringify(shownOf(result, summary), null, 2)}\n`);
  else for (const [key, value] of Object.entries(result.env)) stdout(`export ${key}=${shellQuote(value)}\n`);
  if (!values.json || !ok) for (const line of summary) deps.log(line);
  return ok ? 0 : EXIT_FAILED;
}

/** The phones and browsers an `up` names: one of each platform listed, or one of each name, all for `--app` where it is given. */
function targetsOf(values: Partial<Record<'platform' | 'on' | 'app', string>>): [UpTarget, ...UpTarget[]] {
  const { app } = values;
  const [platform, ...platforms] = [...new Set(values.platform?.split(',').map(p => p.trim()))].map(parsePlatform);
  const [on, ...names] = [...new Set(values.on === undefined ? [] : namesIn(values.on))];
  if (platforms.length > 0 && on !== undefined) {
    throw new UsageError(
      `--on ${values.on ?? ''} names one thing, and --platform ${values.platform ?? ''} asks for several`,
      `bring up each by itself, as in ${CLI} up --platform ${platform ?? ''} --on ${on}`,
    );
  }
  return [
    { platform, on, app },
    ...platforms.map(p => ({ platform: p, app })),
    ...names.map(name => ({ platform, on: name, app })),
  ];
}

/** How the `up` of one phone or browser ended, among those of one call. */
interface UpEnd {
  name: string;
  code: number;
  said: string[];
  result: UpResult | null;
}

async function endOf(
  target: UpTarget & { name?: string | undefined },
  run: () => Promise<UpResult>,
  args: string[],
  { env }: EnvDeps,
): Promise<UpEnd> {
  const name = target.name ?? target.on ?? target.platform ?? '';
  try {
    const result = await run();
    const { ok } = result.doctor;
    return { name: result.on ?? name, code: ok ? 0 : EXIT_FAILED, said: readiness(result), result };
  } catch (error) {
    const said: string[] = [];
    const attempt = { command: 'up', args, env };
    const code = await report(error, 'up', attempt, { log: line => said.push(line) }).catch((unknown: unknown) => {
      said.push(`${TOOL}: ${messageOf(unknown)}`);
      return EXIT_FAILED;
    });
    return { name: target.name ?? failedBeside(error)?.name ?? name, code, said, result: null };
  }
}

/**
 * The variables all `ends` have the same value for: those of one phone alone would aim a shell at it. Where one has no
 * result to compare with, those the lane has whatever its phones and browsers are.
 */
function sharedVariables(ends: readonly UpEnd[]): [string, string][] {
  const results = ends.flatMap(({ result }) => result ?? []);
  const every = results.map(({ env }) => env);
  const [first] = results;
  if (first && results.length < ends.length) every.push(lanesVariables(first));
  return Object.entries(every[0] ?? {}).filter(([key, value]) => every.every(env => env[key] === value));
}

/** What an `up` exports of the lane itself: its id, folder and logs, its services' ports and its resources' values. */
function lanesVariables({ lane, env }: UpResult): Record<string, string> {
  const ports = lane.ports.filter(p => !NOT_SERVICES.includes(p.service));
  const vars = laneVariables({ ...lane, device: null, browser: null, ports }, null, env[LOGS_ENV] ?? null);
  const ofOneApp = APP_NAME_ENV in env ? ONE_APPS : [];
  return Object.fromEntries(Object.entries(vars).filter(([key]) => key !== EVIDENCE_ENV && !ofOneApp.includes(key)));
}

function printEnds(ends: readonly UpEnd[], json: boolean, deps: EnvDeps, stdout: (text: string) => void): number {
  const failed = ends.filter(({ code }) => code !== 0);
  const ready = ends.filter(({ code }) => code === 0).map(({ name }) => name);
  if (json) {
    const answers = ends.map(({ name, code, said, result }) => ({
      on: name,
      ok: code === 0,
      ...(result ? shownOf(result, said) : { error: said.join('\n') }),
    }));
    stdout(`${JSON.stringify({ ok: failed.length === 0, failed: failed.map(({ name }) => name), answers }, null, 2)}\n`);
  } else for (const [key, value] of sharedVariables(ends)) stdout(`export ${key}=${shellQuote(value)}\n`);
  const [first] = failed;
  if (json && !first) return 0;
  for (const { name, said } of ends) for (const line of ['', `${name}:`, ...said]) deps.log(line);
  const are = (names: readonly string[]) => `${listed(names)} ${names.length === 1 ? 'is' : 'are'}`;
  const not = first ? `${are(failed.map(({ name }) => name))} NOT ready` : '';
  deps.log('');
  deps.log(`${TOOL} up: ${[...(ready.length > 0 ? [`${are(ready)} ready`] : []), ...(first ? [not] : [])].join(', and ')}`);
  const last = ends.findLast(({ code }) => code === 0)?.result;
  if (last) for (const line of whatNow(last)) deps.log(line);
  if (!first) return 0;
  return failed.every(({ code }) => code === first.code) ? first.code : EXIT_FAILED;
}

/** An `up`'s result as `--json` prints it. */
function shownOf(result: UpResult, summary: readonly string[]): object {
  const { ok } = result.doctor;
  return { ...result, lane: { ...result.lane, token: undefined }, ...(ok ? {} : { error: summary.join('\n') }) };
}

function upSummary(result: UpResult): string[] {
  return [...readiness(result), ...(result.doctor.ok ? whatNow(result) : [])];
}

/** How one phone or browser came up. */
function readiness({ doctor, totalMs, logs, url, on, signedOut }: UpResult): string[] {
  const time = `in ${(totalMs / 1000).toFixed(1)} s; logs in ${logs}`;
  const which = on === undefined ? '' : `${on}: `;
  const report = renderDoctor(doctor).trimEnd();
  if (!doctor.ok) return [report, `${TOOL} up: ${which}NOT ready ${time}`];
  const at = url === null ? [] : [`${TOOL} up: the web app is at ${url}`];
  const out = (signedOut?.split('\n') ?? []).map(line => `${TOOL} up: ${line}`);
  return [report, `${TOOL} up: ${which}ready ${time}`, ...at, ...out];
}

/** What to do in the lane from here on. */
function whatNow({ next }: UpResult): string[] {
  const end = `when your task is done, end this lane: ${CLI} release   (${TOOL} also ends it once your session ends)`;
  return [...(next === null ? [] : describeNext(next)), end].map(line => `${TOOL} up: ${line}`);
}

async function runExec(args: string[], deps: EnvDeps, stdout: (text: string) => void): Promise<number> {
  const { own, command } = splitExecArgs(args);
  const { values } = parseArgs({ args: own, strict: true, options: EXEC_OPTIONS });
  const platform = parsePlatform(values.platform);
  const on = parseOn(values.on);
  if (on.length > 0 && platform !== undefined) throw new UsageError('--on and --platform are exclusive', 'pass one of them');
  const devices = values.devices === undefined ? undefined : parseDevices(values.devices);
  const app = !values['no-app'];
  if (!app) {
    excludedByNoApp([
      ['--on', on.length > 0],
      ['--platform', platform !== undefined],
      ['--devices', devices !== undefined],
    ]);
  }
  const bringUp = async (upDeps: EnvDeps): Promise<BringUpEnd> => {
    const said: string[] = [];
    const telling: EnvDeps = {
      ...upDeps,
      log: line => {
        said.push(line);
        upDeps.log(line);
      },
    };
    let result: UpResult;
    try {
      result = await up(upDeps, { platform, app, setup: true, cacheMode: 'use', waitMs: UP_WAIT_MS });
    } catch (error) {
      return { code: await report(error, 'up', { command: 'exec', args, env: deps.env }, telling), said };
    }
    const summary = upSummary(result);
    for (const line of summary) upDeps.log(line);
    return result.doctor.ok ? { code: null, said: [] } : { code: EXIT_FAILED, said: summary };
  };
  const cantWorkOut = () => {
    if (!app || platform === 'android') {
      return {
        found: `up works a config out only for a web app or an Expo app on iOS`,
        fix: setupFix(`write ${CONFIG_FILE} ('${CLI} schema' prints its JSON Schema)`),
      };
    }
    try {
      const project = readProject(deps.cwd, deps.env, stateDir(deps.env));
      if (platform === 'ios') workOutIos(project);
      else if (platform === WEB_PLATFORM || !isExpo(project)) workOutWeb(project);
      return null;
    } catch (error) {
      if (error instanceof CantWorkOut) return { found: error.found, fix: error.fix };
      throw error;
    }
  };
  const refused = (error: unknown, own: EnvDeps) => report(error, 'exec', { command: 'exec', args, env: deps.env }, own);
  const door = { platform, bringUp, cantWorkOut };
  return execInLane(deps, command, { on, door, refused, stdout, ...(devices === undefined ? {} : { devices }) });
}

async function runRestart(args: string[], deps: EnvDeps, stdout: (text: string) => void): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: { worktree: { type: 'string' }, json: { type: 'boolean', default: false } },
  });
  const result = await restart(deps, positionals, values.worktree);
  if (values.json) stdout(`${JSON.stringify(result, null, 2)}\n`);
  else {
    for (const s of result.services) {
      deps.log(`${TOOL} restart: ${s.service}: ${s.stopped}; ${s.started} (${(s.ms / 1000).toFixed(1)} s)`);
    }
  }
  return 0;
}

type Looked = Pick<
  DoctorInput,
  'config' | 'configProblem' | 'configFix' | 'checked' | 'services' | 'spare' | 'needs' | 'lacking' | 'givenBack'
>;

/** The config `doctor` checks where there is no lane, or one `up` never ran for: the project's usual app, or `platform`'s. */
function withoutRecord(located: PlatformConfig, platform: ProjectPlatform | undefined, view: LaneView | null): Looked {
  const config = platform === undefined ? located : forPlatform(located, platform);
  const { services } = config;
  if (!view) return { config, configProblem: null, checked: [], services };
  const row = { ...view.lane, token: '' };
  const screen = { name: config.platform, platform: config.platform, app: null, own: true, row, state: 'running' as const };
  return { config, configProblem: null, checked: [checkedOf(view, screen, config)], services };
}

/** The process of the `up` that still brings up one of the lane's phones or browsers; null when none does. */
function broughtUpBy(view: LaneView, { row, platform }: Pick<Checked, 'row' | 'platform'>): number | undefined {
  return readRowRecord(laneDir(view.stateDir, row))?.unready?.find(u => u.platform === platform)?.by?.pid;
}

/**
 * The lane's phones and browsers as `doctor` checks all of them: one whose `up` still runs isn't checked yet, and one whose
 * `up` failed answers itself for the services it alone needs, so neither makes the lane or the others look not ready.
 */
function checkedTogether(view: LaneView, all: readonly Checked[], ups: readonly LaneUp[], has: LaneHas): Checked[] {
  const runs = laneServices(view.located, ups, has).map(s => s.name);
  return all.map(one => {
    const up = ups.find(u => u.name === one.name);
    if (up?.standing === 'under way') return { ...one, startedBy: broughtUpBy(view, one) ?? 0 };
    if (up?.standing !== 'failed') return one;
    return { ...one, lacks: laneServices(view.located, [up]).filter(s => !runs.includes(s.name)) };
  });
}

/**
 * Whether `doctor` tells of `one` that its last `up` failed, which it does in a lane that has more than its own phone and
 * browser: also of one it can't look at, as while the lane is parked, whose `up` ended not ready, and of the lane's own phone
 * when a parked lane had no room for it. One beside it that had none is only put away.
 */
function failedLast({ stateDir: state, screens }: LaneView, one: Checked, { system, park }: AsOfNow): boolean {
  if (screens.every(s => s.own)) return false;
  const known = readRowRecord(laneDir(state, one.row));
  const ended = known && endOfLastUp(known, one.platform, system);
  if (ended === 'failed') return true;
  const away = one.away === true;
  return (ended === 'not ready' && (away || park !== null)) || (ended === 'refused' && !away && park !== null);
}

/** What `doctor` goes by of how things are now: the processes that run, and how the lane is parked. */
type AsOfNow = Pick<EnvDeps, 'system'> & { park: ParkStatus | null };

/**
 * What `doctor` looks at in the lane: all its phones and browsers with everything the lane runs, or with `asked` the phone
 * or browser of that name or platform alone, with what it needs.
 */
function lookedAt(
  located: PlatformConfig,
  asked: { on: string | undefined; platform: ProjectPlatform | undefined },
  view: LaneView | null,
  record: UpRecord | null,
  now: AsOfNow,
): Looked {
  const { on, platform } = asked;
  if (!view) return withoutRecord(located, platform, null);
  const { stateDir: state, screens, lane } = view;
  const names = screens.map(s => s.name);
  const all = (record || screens.some(s => !s.own) ? laneChecked(view, record) : []).map(one =>
    failedLast(view, one, now) ? { ...one, failed: true } : one,
  );
  const name = on ?? platform;
  const found = name === undefined ? null : findScreen(screens, name);
  if (on !== undefined && found?.kind === 'none' && !all.some(c => c.name === on)) {
    throw new UsageError(
      `lane ${lane.id} has no phone or browser called '${on}'${names.length === 0 ? '' : `, only ${listed(names)}`}`,
      `${CLI} doctor   (checks all it has)`,
    );
  }
  if (found?.kind === 'several') {
    const several = found.screens.map(s => s.name);
    throw new UsageError(
      `lane ${lane.id} has several for ${on ?? platform ?? ''}: ${listed(several)}`,
      `${CLI} doctor --on ${several[0] ?? ''}`,
    );
  }
  if (all.length === 0 && !record) return withoutRecord(located, platform ?? configPlatform(record, lane) ?? undefined, view);
  const phones = screens.filter(s => s.platform !== WEB_PLATFORM);
  if (platform !== undefined && platform !== WEB_PLATFORM && found?.kind === 'none' && phones.length > 0) {
    return {
      ...withoutRecord(located, platform, null),
      lacking: { asked: platform, has: phones.map(s => s.name), up: upToAdd(state, lane, platform) },
    };
  }
  const ups = laneUps(state, record, screens, now.system);
  const has = laneHas(lane, readLaneNeeds(state, lane.id), null, ups.length === 1 ? ups[0]?.name : undefined);
  const which = found?.kind === 'found' ? found.screen.name : name;
  const one = which === undefined ? null : all.find(c => c.name === which);
  if (which !== undefined && !one) return withoutRecord(located, platform, view);
  const [only] = one ? [one] : all.length === 1 ? all : [];
  if (only && all.length === 1 && 'problem' in only.config) {
    return { config: null, configProblem: only.config.problem, configFix: only.config.fix, checked: [], services: [] };
  }
  const lanes = laneNeeds(located, ups, has);
  if (one && all.length > 1) {
    const config = 'problem' in one.config ? withoutApp(located) : one.config;
    const own = laneNeeds(
      config,
      ups.filter(up => up.name === one.name),
      { ...has, about: one.name },
    );
    const others = [...lanes.resources, ...lanes.shared]
      .map(need => need.name)
      .filter(need => ![...own.resources, ...own.shared].some(o => o.name === need));
    const checked = [{ ...one, onlyClaimed: false }];
    return { config, configProblem: null, checked, services: own.services, needs: { ...own, others } };
  }
  return {
    config: only && !('problem' in only.config) ? only.config : laneConfig(located, record),
    configProblem: null,
    checked: all.length > 1 ? checkedTogether(view, all, ups, has) : all.map(c => (one ? { ...c, onlyClaimed: false } : c)),
    services: lanes.services,
    spare: one ? [] : spareOf(state, lane, now.system),
    needs: { ...lanes, others: [] },
    givenBack: givenBackOf(view, record),
  };
}

function isBeside(laneId: string): (checked: Checked) => checked is Checked & { config: ProjectConfig } {
  return (checked): checked is Checked & { config: ProjectConfig } => checked.row !== laneId && !('problem' in checked.config);
}

async function runDoctor(args: string[], deps: EnvDeps, stdout: (text: string) => void): Promise<number> {
  const { values } = parseArgs({
    args,
    strict: true,
    options: { json: { type: 'boolean', default: false }, platform: { type: 'string' }, on: { type: 'string' } },
  });
  const platform = parsePlatform(values.platform);
  if (values.on !== undefined && platform !== undefined) {
    throw new UsageError('--on and --platform are exclusive', 'pass one of them');
  }
  const folder = resolveFolder(deps.cwd);
  const owner = resolveOwner(deps.env, deps.processes, deps.selfPid);
  const key = ownerKey(owner);
  const state = stateDir(deps.env);
  const status = readRegistryStatus({ dir: state, processes: deps.processes, devices: deps.devices, clock: deps.clock });
  const lane = status.lanes.find(c => c.ownerKey === key && c.worktree === folder.worktree) ?? null;
  if (lane) touchOwnLane({ dir: state, processes: deps.processes, clock: deps.clock }, owner, folder.worktree, 'doctor');
  const record = lane ? readUpRecord(laneDir(state, lane.id)) : null;
  const screens = lane ? readScreens(state, lane.id) : [];
  const given = laneUpFor(record).find(up => up.name === platform && !screens.some(s => s.name === up.name));
  const file =
    record && !record.unwritten
      ? given && fs.existsSync(given.config)
        ? given.config
        : laneConfigFile(state, record, screens)
      : findProjectConfig(deps.cwd);
  const none = { config: null, checked: [], services: [] };
  let looked: Looked = { ...none, configProblem: `no ${CONFIG_FILE} in ${deps.cwd} or above it` };
  if (file) {
    try {
      const located = loadProjectConfig(file);
      const view = lane ? { stateDir: state, located, lane, screens } : null;
      looked = lookedAt(located, { on: values.on, platform }, view, record, { system: deps.system, park: lane?.park ?? null });
    } catch (error) {
      if (error instanceof UsageError && !(error instanceof NoSuchApp)) throw error;
      looked =
        error instanceof NoSuchApp
          ? { ...none, configProblem: error.problem, configFix: error.fix }
          : { ...none, configProblem: (error as Error).message };
    }
  }
  const awake = lane && !lane.park ? lane : null;
  const beside = awake ? looked.checked.filter(isBeside(awake.id)) : [];
  const site = beside.find(c => c.platform === WEB_PLATFORM);
  const tested = site ?? { config: looked.config, lane: awake, row: undefined };
  const tests = tested.config && tested.lane ? testChecks(deps, tested.config, tested.lane, tested.row) : Promise.resolve([]);
  tests.catch(() => undefined);
  const lanes = await diagnose(deps, {
    ...looked,
    configMissing: file === null,
    lane,
    ownerState: lane?.ownerState ?? null,
    folder: folder.worktree,
    park: lane?.park ?? null,
    parkedBeside: screens.filter(s => !s.own).map(s => s.name),
    readyEnv: checkVariables({ state, owner, worktree: folder.worktree }, identityOf(deps.processes, process.pid)),
  });
  const driven = looked.config?.platform === null && beside[0] ? beside[0] : { config: looked.config, lane: awake };
  const scripts = driven.config && driven.lane ? scriptChecks(deps.env, deps.cwd, driven.config, driven.lane, screens) : [];
  const result = withChecks(lanes, [...(await tests), ...scripts]);
  const onLane = lane !== null && lanes.checks.some(c => !c.ok && c.name !== 'config');
  const blind = !onLane ? null : await blindDoctorLine({ command: 'doctor', args, env: deps.env });
  if (values.json) stdout(`${JSON.stringify(blind === null ? result : { ...result, sandbox: blind }, null, 2)}\n`);
  else stdout(`${renderDoctor(result)}${blind === null ? '' : `${blind}\n`}`);
  return result.ok ? 0 : EXIT_FAILED;
}

export async function runUpCommand(
  command: string,
  args: string[],
  deps: EnvDeps,
  stdout: (text: string) => void,
): Promise<number> {
  try {
    switch (command) {
      case 'up':
        return await runUp(args, deps, stdout);
      case 'restart':
        return await runRestart(args, deps, stdout);
      case 'doctor':
        return await runDoctor(args, deps, stdout);
      case 'setup': {
        const { values } = parseArgs({ args, strict: true, options: { worktree: { type: 'string' } } });
        const result = await runSetup(deps, values.worktree);
        return result.code === 0 ? 0 : EXIT_FAILED;
      }
      case 'exec':
        return await runExec(args, deps, stdout);
      case 'schema':
        parseArgs({ args, strict: true, options: {} });
        stdout(schemaText());
        return 0;
      default:
        throw new UsageError(`'${command}' is not an environment command`, `run ${CLI} --help`);
    }
  } catch (error) {
    const said: string[] = [];
    const telling: EnvDeps = {
      ...deps,
      log: line => {
        said.push(line);
        deps.log(line);
      },
    };
    let code = EXIT_USAGE;
    if (error instanceof TypeError && (error as NodeJS.ErrnoException).code?.startsWith('ERR_PARSE_ARGS'))
      telling.log(`${TOOL} ${command}: ${error.message}\n\n${helpOf(UP_HELP, command) ?? UP_USAGE}`);
    else code = await report(error, command, { command, args, env: deps.env }, telling);
    if (command === 'up' && args.includes('--json')) stdout(`${JSON.stringify({ error: said.join('\n') }, null, 2)}\n`);
    return code;
  }
}
