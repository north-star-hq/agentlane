import { detectAgents, initCommand } from '../agents/detect.ts';
import { setupStatus, type PartStatus } from '../agents/setup-status.ts';
import { askFirst, setupFix } from '../agents/skills.ts';
import { agentHookChecks } from '../agents/hook-check.ts';
import { agentsSetUp, agentWiringChecks } from '../agents/wiring-check.ts';
import { browserChecks, hasBrowser } from '../browser/lane-browser.ts';
import { realBrowserTools, type BrowserTools } from '../browser/tools.ts';
import { stateDir } from '../registry/paths.ts';
import { adbTools, type AdbTools } from '../devices/adb.ts';
import { checkAndroidHygiene, describeReverse, REACT_NATIVE_DEVICE_PORT } from '../devices/android.ts';
import { bundlerLocation, readBundlerPin } from '../devices/bundler.ts';
import { readDialDefault } from '../devices/dial.ts';
import { checkHygiene } from '../devices/hygiene.ts';
import { MAESTRO_OVERRIDE_ENV, maestroBuild, type MaestroBuild } from '../driver/install.ts';
import { metroUrl } from '../devices/launch.ts';
import { hookEnvironment, LAUNCH_ARGS_ENV, webUrl } from '../hooks/env.ts';
import { runCheck } from '../hooks/run.ts';
import type { SimTools } from '../devices/tools.ts';
import {
  judgeAndroidVariant,
  judgeIosVariant,
  readIosBundle,
  type InstalledBuild,
  type VariantVerdict,
} from '../devices/variant.ts';
import { CLI } from '../name.ts';
import type { MobileConfig, ProjectConfig, ProjectPlatform, ServiceConfig, SharedServiceConfig } from '../project/config.ts';
import { asMobile, isOthersBundler } from '../project/config.ts';
import type { OwnerState } from '../registry/owner.ts';
import { AGENTS, describeOwner, describeState } from '../registry/owner.ts';
import { formatTime, listed } from '../registry/format.ts';
import { readLaneNeeds } from '../registry/registry.ts';
import { SHARED_READY_RUN_MAX_MS } from '../registry/shared.ts';
import { describeRestarts } from '../registry/parks.ts';
import type { ClaimedDevice, LaneInfo, ParkStatus } from '../registry/types.ts';
import {
  explainInspection,
  freshPort,
  inspectService,
  insteadOfLeaving,
  listenersElsewhere,
  runsInWorktree,
} from '../services/services.ts';
import type { EnvDeps } from './deps.ts';
import type { SpareBundler } from './idle-bundlers.ts';
import { laneDir, serviceLog } from './lane-files.ts';
import type { LaneNeeds } from './lane-services.ts';
import { toolchainFindings } from './preflight.ts';
import { appUses, describeMissing, describePackages, emulatorPlan, offNow, startNote } from './emulator.ts';
import { describeLacking, describeServices, readUses, slimPlan } from './simulator.ts';
import { upForParked } from './up-command.ts';

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
  fix: string;
  warning?: boolean;
}

export interface DoctorReport {
  ok: boolean;
  lane: string | null;
  checks: DoctorCheck[];
}

/** One of the lane's phones or browsers, to check beside what the whole lane runs. */
export interface Checked {
  /** The name `--on` takes. */
  name: string;
  platform: ProjectPlatform;
  /** The config it was brought up with, or why the config gives none any more, and what to do. */
  config: ProjectConfig | { problem: string; fix: string };
  /** The lane as it sees it: the lane's servers and data, and that phone or browser alone. */
  lane: LaneInfo;
  /** The id of the lane's row that holds it, by which its browser and the app's features are kept. */
  row: string;
  /** The iOS build `up` installed last, from its record. */
  installed?: InstalledBuild | undefined;
  /** Whether it was put away, to come back when it is next used by name. */
  away?: boolean;
  /** Whether a call tried in vain to bring it back since. */
  left?: boolean;
  /** The process of the `up` that still brings it up, while the rest of the lane is checked without it. */
  startedBy?: number;
  /** Whether it was only claimed: no `up` ran for it, so no app is due on it. */
  onlyClaimed?: boolean;
  /** Whether its last `up` left undone some of what it was for. */
  failed?: boolean;
  /** The services it alone needs and the lane doesn't run, since its `up` failed before it started them. */
  lacks?: readonly ServiceConfig[];
  /** The command that brings it up again. */
  up: string;
  /** The same for a phone the lane lacks, which names its platform. */
  claims: string;
}

export interface DoctorInput {
  config: ProjectConfig | null;
  configProblem: string | null;
  /** Whether the problem is that there is no config at all. */
  configMissing?: boolean | undefined;
  /** What fixes the problem, where it isn't the config's own. */
  configFix?: string | undefined;
  lane: LaneInfo | null;
  ownerState: OwnerState | null;
  folder: string;
  /** The phones and browsers to check; with more than one, each line about one starts with its name. */
  checked: readonly Checked[];
  /** The services the lane should run. */
  services: readonly ServiceConfig[];
  /** The bundlers it runs beside those, which no app of the lane loads from by its config. */
  spare?: readonly SpareBundler[] | undefined;
  /** The data the lane should have, and what it shares with others; absent, those are the config's. */
  needs?: Pick<LaneNeeds, 'shared' | 'resources'> & {
    /** The names of the resources and shared services that only phones and browsers left out of `checked` need. */
    others: readonly string[];
  };
  /** The platform `--platform` asked for when the lane has nothing of it to check. */
  lacking?: { asked: ProjectPlatform; has: readonly string[]; up: string } | undefined;
  /** What the lane was brought up for and has given back since, when it has no phone or browser left. */
  givenBack?: readonly { name: string; up: string }[] | undefined;
  /** How the lane is parked; null or absent while it is awake. */
  park?: ParkStatus | null | undefined;
  /** The names of the phones and browsers beside its own that a parked lane brings back. */
  parkedBeside?: readonly string[] | undefined;
  /** Where each part of the project's setup stands, for a caller that needs it too. */
  setup?: readonly PartStatus[];
  /** Variables the shared services' ready checks get: the mark of the process running this doctor and its owner's pin. */
  readyEnv?: Readonly<Record<string, string>> | undefined;
}

function variantCheck(verdict: VariantVerdict, expected: string, up: string): DoctorCheck {
  return { name: 'app variant', ok: verdict.ok, detail: verdict.detail, fix: `${up} installs the ${expected} build again` };
}

const UP = `${CLI} up`;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function dialArguments(config: ProjectConfig, lane: LaneInfo): string[] {
  return config.services.flatMap(service => {
    const port = lane.ports.find(p => p.service === service.name)?.port;
    return service.dial && port !== undefined
      ? [service.dial.argument, service.dial.value.replaceAll('{port}', String(port))]
      : [];
  });
}

export function bundlerPort(config: MobileConfig, lane: LaneInfo): number | undefined {
  return config.app.bundler === null ? undefined : lane.ports.find(p => p.service === config.app.bundler)?.port;
}

/** The emulator ports `up` forwards to the Mac: the bundler, and every service the app dials, each on its own port. */
export function reversePorts(config: MobileConfig, lane: LaneInfo): Map<number, number> {
  const wanted = new Map<number, number>();
  const bundler = bundlerPort(config, lane);
  if (bundler !== undefined) wanted.set(config.app.launch === 'bundler-pin' ? REACT_NATIVE_DEVICE_PORT : bundler, bundler);
  for (const service of config.services) {
    const port = lane.ports.find(p => p.service === service.name)?.port;
    if (service.dial && port !== undefined) wanted.set(port, port);
  }
  return wanted;
}

async function androidAppChecks(adb: AdbTools, config: MobileConfig, { lane, up }: Checked): Promise<DoctorCheck[]> {
  const { bundleId } = config.app;
  const checks: DoctorCheck[] = [];
  const installed = await adb.appInstalled(bundleId);
  checks.push({ name: 'app installed', ok: installed, detail: `${bundleId} ${installed ? 'is' : 'is not'} installed`, fix: up });
  if (!installed) return checks;
  checks.push(
    variantCheck(judgeAndroidVariant(bundleId, await adb.debuggable(bundleId), config.app.variant), config.app.variant, up),
  );
  const running = await adb.appRunning(bundleId);
  checks.push({ name: 'app running', ok: running, detail: `${bundleId} ${running ? 'is' : 'is not'} running`, fix: up });
  const wanted = reversePorts(config, lane);
  if (wanted.size > 0) {
    const rules = await adb.reverses();
    const missing = [...wanted].filter(([devicePort, hostPort]) => rules.get(devicePort) !== hostPort);
    checks.push({
      name: 'device network',
      ok: missing.length === 0,
      detail:
        missing.length === 0
          ? `adb reverse forwards ${describeReverse(wanted)}`
          : `adb reverse lacks ${describeReverse(new Map(missing))}, so the app can't reach those servers`,
      fix: up,
    });
  }
  return checks;
}

async function preinstalledAppsCheck(
  deps: EnvDeps,
  adb: AdbTools,
  config: MobileConfig,
  { row, up }: Checked,
): Promise<DoctorCheck> {
  const name = 'background services';
  try {
    const [uses, states] = await Promise.all([appUses(adb, config.app.bundleId), adb.packages()]);
    const plan = emulatorPlan({ state: stateDir(deps.env), lane: row, config }, uses, deps.devices.android);
    const missing = describeMissing(plan, states);
    return {
      name,
      ok: missing === null,
      detail: [missing ?? describePackages(plan, offNow(states), up), ...startNote(deps.devices.android)].join('; '),
      fix: `${up} (it turns on what the emulator lacks)`,
    };
  } catch (error) {
    return { name, ok: false, detail: message(error), fix: up };
  }
}

async function emulatorCheck(deps: EnvDeps, { lane: { device }, up }: Checked): Promise<DoctorCheck> {
  if (!device?.serial) {
    return { name: 'device', ok: false, detail: `the lane's emulator ${device?.name ?? ''} is not running`, fix: up };
  }
  const booted = await adbTools(deps, device.serial).bootCompleted();
  return {
    name: 'device',
    ok: booted,
    detail: `${device.name} (${device.deviceTypeName}, ${device.runtimeName}, ${device.serial}) is ${booted ? 'booted' : 'not booted'}`,
    fix: up,
  };
}

async function androidDeviceChecks(deps: EnvDeps, config: MobileConfig, checked: Checked): Promise<DoctorCheck[]> {
  const { up } = checked;
  const checks = [await emulatorCheck(deps, checked)];
  const serial = checked.lane.device?.serial;
  if (!serial || !checks[0]?.ok) return checks;
  try {
    const adb = adbTools(deps, serial);
    checks.push(await preinstalledAppsCheck(deps, adb, config, checked));
    checks.push(...(await androidAppChecks(adb, config, checked)));
  } catch (error) {
    checks.push({ name: 'app', ok: false, detail: message(error), fix: up });
  }
  return checks;
}

async function androidHygieneCheck(deps: EnvDeps, config: MobileConfig, serial: string, up: string): Promise<DoctorCheck> {
  try {
    const hygiene = await checkAndroidHygiene(adbTools(deps, serial), config.hygiene);
    const off = hygiene.steps.filter(s => !s.ok);
    return {
      name: 'hygiene',
      ok: hygiene.ok,
      detail: hygiene.ok
        ? hygiene.steps.map(s => `${s.step} ${s.got}`).join('; ')
        : off.map(s => `${s.step} reads ${s.got}, not ${s.wanted}`).join('; '),
      fix: up,
    };
  } catch (error) {
    return { name: 'hygiene', ok: false, detail: message(error), fix: up };
  }
}

async function backgroundServicesCheck(
  deps: EnvDeps,
  sim: SimTools,
  config: MobileConfig,
  device: ClaimedDevice,
  { row, up }: Checked,
): Promise<DoctorCheck> {
  const name = 'background services';
  try {
    const [bundle, off] = await Promise.all([sim.appContainer(device.id, config.app.bundleId), sim.readServicesOff(device.id)]);
    const plan = slimPlan({ state: stateDir(deps.env), lane: row, config }, device.runtime, readUses(bundle));
    const lacking = describeLacking(plan, off);
    return {
      name,
      ok: lacking === null,
      detail: lacking ?? describeServices(plan, off, device.runtimeName, up),
      fix: `${up} (it restarts the simulator with what it lacks on)`,
    };
  } catch (error) {
    return { name, ok: false, detail: message(error), fix: up };
  }
}

async function appChecks(
  sim: SimTools,
  config: MobileConfig,
  udid: string,
  { lane, installed: built, up }: Checked,
): Promise<DoctorCheck[]> {
  const { bundleId } = config.app;
  const checks: DoctorCheck[] = [];
  const installed = await sim.appInstalled(udid, bundleId);
  checks.push({ name: 'app installed', ok: installed, detail: `${bundleId} ${installed ? 'is' : 'is not'} installed`, fix: up });
  if (!installed) return checks;
  const container = await sim.appContainer(udid, bundleId);
  if (container !== undefined) {
    checks.push(variantCheck(judgeIosVariant(readIosBundle(container), config.app.variant, built), config.app.variant, up));
  }
  const running = await sim.appRunning(udid, bundleId);
  checks.push({ name: 'app running', ok: running, detail: `${bundleId} ${running ? 'is' : 'is not'} running`, fix: up });
  if (!running) return checks;

  const commandLine = await sim.appCommandLine(udid, bundleId);
  const args = commandLine ?? '';
  const has = (words: string[]) => commandLine !== undefined && ` ${args} `.includes(` ${words.join(' ')} `);
  const port = bundlerPort(config, lane);
  if (config.app.launch === 'dev-client' && port !== undefined) {
    const wanted = ['--initialUrl', metroUrl(port)];
    checks.push({
      name: 'launch',
      ok: has(wanted),
      detail: has(wanted)
        ? `the dev client was launched with ${wanted.join(' ')}`
        : `the app's arguments are '${args}', without ${wanted.join(' ')}`,
      fix: up,
    });
  }
  if (config.app.launch === 'bundler-pin' && port !== undefined) {
    const wanted = bundlerLocation(port);
    const pin = await readBundlerPin(sim, udid, bundleId);
    checks.push({
      name: 'bundler pin',
      ok: pin === wanted,
      detail: pin === wanted ? `RCT_jsLocation reads back ${pin}` : `RCT_jsLocation reads '${pin ?? 'nothing'}', not ${wanted}`,
      fix: up,
    });
  }
  const dial = dialArguments(config, lane);
  for (let i = 0; i < dial.length; i += 2) {
    const pair = [dial[i] ?? '', dial[i + 1] ?? ''];
    const key = pair[0]?.replace(/^-+/, '') ?? '';
    const launched = has(pair);
    const kept =
      !launched && config.app.launch === 'bundler-pin' && (await readDialDefault(sim, udid, bundleId, key)) === pair[1];
    checks.push({
      name: `dials ${key}`,
      ok: launched || kept,
      detail: launched
        ? `the app was launched with ${pair.join(' ')}`
        : kept
          ? `the app was relaunched without arguments, and its defaults hold ${key} = ${pair[1] ?? ''}`
          : `the app's arguments are '${args}', without ${pair.join(' ')}`,
      fix: config.app.launch === 'hook' ? `pass $${LAUNCH_ARGS_ENV} to the app in the launch hook, then ${up}` : up,
    });
  }
  return checks;
}

export function describeMaestroBuild(build: MaestroBuild): string {
  switch (build.kind) {
    case 'release':
      return `the pinned release ${build.version} (sha256 ${build.sha256.slice(0, 12)}…), in ${build.home}`;
    case 'not-installed':
      return `the pinned release ${build.version}, not installed yet: the first look downloads it, or run ${CLI} driver install`;
    case 'override': {
      const from = `${MAESTRO_OVERRIDE_ENV}=${build.binary}`;
      if (build.version === undefined) return `NOT the release: ${from}, whose version can't be read`;
      if (build.local) return `NOT the release: a local build, ${build.version}, from ${from} (the release is ${build.release})`;
      if (build.version === build.release)
        return `NOT the pinned install: ${from} says ${build.version}, but nothing checked it against the release's sha256`;
      return `NOT the release: ${from} is ${build.version} (the release is ${build.release})`;
    }
  }
}

function setupChecks(setup: readonly PartStatus[]): DoctorCheck[] {
  return setup.map(({ name, status, detail, fix }) => ({
    name,
    ok: true,
    ...(status === 'open' || status === 'in doubt' ? { warning: true } : {}),
    detail: status === 'finished' ? detail : `${status}; ${detail}`,
    fix,
  }));
}

function wiringChecks(
  config: ProjectConfig | null,
  folder: string,
  env: NodeJS.ProcessEnv,
  setup: readonly PartStatus[],
): DoctorCheck[] {
  const root = config?.dir ?? folder;
  const wired = agentWiringChecks(root, env);
  if (wired.length > 0) return [...wired, ...agentHookChecks(root, agentsSetUp(root), env)];
  if (!config) return wired;
  const detail = "no agent's skills, MCP server or hooks are set up in this project";
  const has = (status: PartStatus['status']) => setup.some(part => part.status === status);
  if (has('put off') && !has('open')) return [{ name: 'wiring', ok: true, detail: `put off; ${detail}`, fix: '' }];
  const found = detectAgents(root, env);
  const others = found.length > 0 ? '' : `, or name only those you use: --agents with any of ${AGENTS.join(',')}`;
  return [
    {
      name: 'wiring',
      ok: true,
      warning: true,
      detail,
      fix: setupFix(askFirst(`run ${initCommand(found)}${others}`)),
    },
  ];
}

/** What the checks of one phone or browser found: before the lane's services are checked, and after. */
interface Found {
  before: DoctorCheck[];
  after: (services: readonly DoctorCheck[]) => Promise<DoctorCheck[]>;
}

const NOTHING_AFTER = () => Promise.resolve([]);

async function emulatorChecks(deps: EnvDeps, config: MobileConfig, checked: Checked): Promise<Found> {
  const before = await androidDeviceChecks(deps, config, checked);
  const serial = checked.lane.device?.serial;
  if (!serial || !before[0]?.ok) return { before, after: NOTHING_AFTER };
  return { before, after: async () => [await androidHygieneCheck(deps, config, serial, checked.up)] };
}

async function simulatorCheck({ sim }: EnvDeps, { lane: { device: held }, up, claims }: Checked): Promise<DoctorCheck> {
  if (!held || !sim) {
    const fix = `${claims} (it claims one and opens the app on it)`;
    return { name: 'device', ok: false, detail: 'the lane holds no simulator', fix };
  }
  const device = await sim.device(held.id);
  return {
    name: 'device',
    ok: device?.state === 'Booted',
    detail: device
      ? `${device.name} (${held.deviceTypeName}, ${held.runtimeName}, ${held.id}) is ${device.state}`
      : `simulator ${held.id} no longer exists`,
    fix: up,
  };
}

async function simulatorChecks(deps: EnvDeps, config: MobileConfig, checked: Checked): Promise<Found> {
  const { sim } = deps;
  const { up } = checked;
  const held = checked.lane.device;
  const before = [await simulatorCheck(deps, checked)];
  if (!held || !sim || !before[0]?.ok) return { before, after: NOTHING_AFTER };
  const udid = held.id;
  before.push(await backgroundServicesCheck(deps, sim, config, held, checked));
  try {
    before.push(...(await appChecks(sim, config, udid, checked)));
  } catch (error) {
    before.push({ name: 'app', ok: false, detail: message(error), fix: up });
  }
  return { before, after: async () => [await hygieneCheck(sim, udid, config, up)] };
}

async function hygieneCheck(sim: SimTools, udid: string, config: MobileConfig, up: string): Promise<DoctorCheck> {
  try {
    const hygiene = await checkHygiene(sim, udid, config.hygiene);
    const off = hygiene.steps.filter(s => !s.ok);
    return {
      name: 'hygiene',
      ok: hygiene.ok,
      detail: hygiene.ok
        ? hygiene.steps.map(s => (s.unconfirmed ? `${s.step} unconfirmed: ${s.unconfirmed}` : `${s.step} ${s.got}`)).join('; ')
        : off.map(s => `${s.step} reads ${s.got}, not ${s.wanted}`).join('; '),
      fix: up,
      ...(hygiene.ok && hygiene.steps.some(s => s.unconfirmed) ? { warning: true } : {}),
    };
  } catch (error) {
    return { name: 'hygiene', ok: false, detail: message(error), fix: up };
  }
}

async function webChecks(deps: EnvDeps, config: ProjectConfig, checked: Checked): Promise<Found> {
  const tools = deps.browser ?? realBrowserTools;
  const { lane, row, up } = checked;
  const state = stateDir(deps.env);
  const claims = `${up} (it claims one and opens the web app in it)`;
  const before = hasBrowser(lane)
    ? await browserChecks(tools, state, { ...lane, id: row }, deps.env, up)
    : [{ name: 'browser', ok: false, detail: `lane ${lane.id} holds no browser`, fix: claims }];
  return { before, after: async services => [await webAppCheck(tools, config, lane, services, laneDir(state, lane.id), up)] };
}

async function checksOf(deps: EnvDeps, checked: Checked): Promise<Found> {
  const { config, name, platform, up } = checked;
  if (checked.startedBy !== undefined) {
    const by = `pid ${String(checked.startedBy)}`;
    const detail = `its up is still at work (${by}), so nothing on it is checked yet`;
    const fix = `wait for that up to end, then run ${CLI} doctor again`;
    return { before: [{ name: 'up', ok: true, warning: true, detail, fix }], after: NOTHING_AFTER };
  }
  if (checked.onlyClaimed) {
    const device = platform === 'android' ? await emulatorCheck(deps, checked) : await simulatorCheck(deps, checked);
    const detail = `${device.detail}; it was only claimed, and no up has put an app on it`;
    return { before: [{ ...device, ok: true, warning: true, detail }], after: NOTHING_AFTER };
  }
  if ('problem' in config) {
    return { before: [{ name: 'app', ok: false, detail: config.problem, fix: config.fix }], after: NOTHING_AFTER };
  }
  if (checked.away) {
    const detail = checked.left
      ? `the lane came back without ${name}, which is not up until its up has brought it back`
      : `${name} was put away to free its room, and comes back when it is next used by name`;
    return { before: [{ name: 'device', ok: true, warning: true, detail, fix: up }], after: NOTHING_AFTER };
  }
  const mobile = asMobile(config);
  if (!mobile) return webChecks(deps, config, checked);
  return platform === 'android' ? emulatorChecks(deps, mobile, checked) : simulatorChecks(deps, mobile, checked);
}

/** What the config says each checked phone or browser needs of this machine, each tool once. */
async function toolchainChecks(deps: EnvDeps, configs: readonly ProjectConfig[]): Promise<DoctorCheck[]> {
  const found = new Map<string, DoctorCheck>();
  let drives = false;
  for (const config of configs) {
    const mobile = asMobile(config);
    const preflight = await toolchainFindings(
      config,
      { env: deps.env, toolchain: deps.toolchain, backend: mobile ? deps.devices[mobile.platform] : undefined },
      false,
    );
    for (const finding of preflight.findings) if (!found.has(finding.name)) found.set(finding.name, finding);
    drives ||= config.driver !== null && mobile !== null;
  }
  const maestro = drives
    ? [{ name: 'Maestro', ok: true, detail: describeMaestroBuild(await maestroBuild(deps.env)), fix: '' }]
    : [];
  return [...found.values(), ...maestro];
}

function configCheck(input: DoctorInput): DoctorCheck {
  const { config } = input;
  if (!config) {
    return {
      name: 'config',
      ok: false,
      detail: input.configProblem ?? 'no config',
      fix:
        input.configFix ??
        setupFix(
          input.configMissing
            ? `${UP} (in a web or Expo project, it works one out), or write it by hand ('${CLI} schema' prints its JSON Schema)`
            : `fix it by hand ('${CLI} schema' prints its JSON Schema)`,
        ),
    };
  }
  const apps = [
    ...new Set(input.checked.flatMap(c => ('problem' in c.config || c.config.appName === null ? [] : [c.config.appName]))),
  ];
  const which = apps.length === 0 ? '' : `, for its ${apps.length === 1 ? 'app' : 'apps'} ${listed(apps)}`;
  return { name: 'config', ok: true, detail: `${config.file}${which}`, fix: '' };
}

function laneCheck({ lane, folder, lacking, ownerState }: DoctorInput): DoctorCheck {
  if (!lane) return { name: 'lane', ok: false, detail: `this session holds no lane in ${folder}`, fix: UP };
  if (lacking) {
    const { asked, has, up } = lacking;
    return {
      name: 'lane',
      ok: false,
      detail: `lane ${lane.id} has ${listed(has)}, and doctor is checking ${asked}`,
      fix: `${up}   (adds ${asked} to the lane, on the same servers and data); or run ${CLI} doctor, which checks what the lane has`,
    };
  }
  const alive = ownerState === 'alive';
  return {
    name: 'lane',
    ok: alive,
    detail: `lane ${lane.id} held by ${describeOwner(lane.owner)} in ${lane.worktree}${alive ? '' : `: ${describeState(ownerState ?? 'cant-tell')}`}`,
    fix: UP,
  };
}

function givenBackCheck(lane: LaneInfo, givenBack: NonNullable<DoctorInput['givenBack']>): DoctorCheck {
  const names = listed(givenBack.map(g => g.name));
  return {
    name: 'phones and browsers',
    ok: true,
    warning: true,
    detail: `lane ${lane.id} has none: it gave ${names} back, and keeps its servers and its data`,
    fix: givenBack.map(g => `${g.up}   (brings ${g.name} up again in this lane)`).join('; or '),
  };
}

/** The phone or browser whose app loads from `service`, whose own `up` starts it. */
function loadingFrom(checked: readonly Checked[], { name }: ServiceConfig): Checked | undefined {
  return checked.find(({ config }) => 'apps' in config && (config.app?.bundler === name || config.web?.service === name));
}

/** The phone or browser to start `service` with instead of the `usual` one: that has no such service, or not for its app. */
function startsWith(checked: readonly Checked[], usual: Checked | undefined, service: ServiceConfig): Checked | undefined {
  if (!usual || !('apps' in usual.config)) return undefined;
  if (isOthersBundler(usual.config, service.name)) return loadingFrom(checked, service);
  if (usual.config.allServices.some(s => s.name === service.name)) return undefined;
  return checked.find(({ config }) => 'apps' in config && config.services.some(s => s.name === service.name));
}

/** Why the lane still runs a bundler that its phones and browsers need no more by their configs, and what stops it. */
function spareCheck({ service, keptBy }: SpareBundler, checked: readonly Checked[], up: string): DoctorCheck {
  const check = { name: `service ${service}`, ok: true, warning: true };
  if (keptBy === null) {
    const detail = 'still runs, and no phone or browser of the lane was opened on it';
    return { ...check, detail, fix: `${up}   (it stops ${service})` };
  }
  const { name, opened } = keptBy;
  const one = checked.find(c => c.name === name);
  const gone = one !== undefined && 'problem' in one.config;
  const why = opened ? `${name} was opened on it` : `nothing says whether ${name} was opened on it`;
  return {
    ...check,
    detail: `still runs, since ${why}, though ${gone ? 'its app has left the config' : 'by the config it loads from elsewhere now'}`,
    fix:
      one && 'problem' in one.config
        ? one.config.fix
        : `${one?.up ?? up}   (opens ${name} by the config as it is now, and stops ${service})`,
  };
}

export async function diagnose(deps: EnvDeps, input: DoctorInput): Promise<DoctorReport> {
  const { config, lane, checked } = input;
  const checks: DoctorCheck[] = [configCheck(input)];
  const setup = config ? (input.setup ?? setupStatus(config, stateDir(deps.env))) : [];
  checks.push(...setupChecks(setup), ...wiringChecks(config, input.folder, deps.env, setup), laneCheck(input));
  if (config) {
    const views = checked.flatMap(c => ('problem' in c.config ? [] : [c.config]));
    checks.push(...(await toolchainChecks(deps, views.length > 0 ? views : [config])));
  }
  if (lane && !input.lacking && input.park) {
    checks.push(parkCheck(lane, input.park, input.parkedBeside ?? [], upForParked(stateDir(deps.env), lane)()));
    checks.push(...failedUpChecks(checked, checks));
    return finish(lane, checks);
  }
  if (!config || !lane || input.lacking) return finish(lane, checks);
  const usual =
    checked.find(c => 'apps' in c.config && c.config.file === config.file) ??
    checked.find(c => !('problem' in c.config)) ??
    checked[0];
  const up = usual?.up ?? UP;
  const needs = input.needs ?? { ...config, others: [] };
  checks.push(...resourceChecks(config, needs, lane, up));
  checks.push(...(await sharedChecks(deps, config, needs, lane, input.readyEnv ?? {}, up)));
  const several = checked.length > 1;
  const told = (name: string, some: readonly DoctorCheck[]) =>
    several ? some.map(c => ({ ...c, name: `${name}: ${c.name}` })) : some;
  const found: { name: string; found: Found }[] = [];
  for (const one of checked) found.push({ name: one.name, found: await checksOf(deps, one) });
  checks.push(...found.flatMap(f => told(f.name, f.found.before)));
  const isAlone = !several && (input.parkedBeside ?? []).length === 0;
  if (isAlone && checked.some(c => c.platform !== 'web' && c.lane.device === null)) return finish(lane, checks);
  const services: DoctorCheck[] = [];
  for (const service of input.services) {
    services.push(...(await serviceChecks(deps, [service], lane, startsWith(checked, usual, service)?.up ?? up)));
  }
  checks.push(...services, ...(input.spare ?? []).map(spare => spareCheck(spare, checked, up)));
  for (const { lacks = [], name, up: again } of checked) {
    const lacking = await serviceChecks(deps, lacks, lane, again);
    services.push(...lacking);
    checks.push(...told(name, lacking));
  }
  for (const f of found) checks.push(...told(f.name, await f.found.after(services)));
  checks.push(...failedUpChecks(checked, checks));
  if (checked.length === 0 && (input.givenBack ?? []).length > 0) checks.push(givenBackCheck(lane, input.givenBack ?? []));
  return finish(lane, checks);
}

/**
 * Of the phones and browsers whose last `up` failed, those that `checks` find nothing wrong with. They aren't ready all the
 * same: the app on one can be from before the change that didn't build.
 */
function failedUpChecks(checked: readonly Checked[], checks: readonly DoctorCheck[]): DoctorCheck[] {
  const several = checked.length > 1;
  return checked.flatMap(({ name, failed, up }) => {
    const itsOwn = several ? checks.filter(c => c.name.startsWith(`${name}: `)) : checks;
    if (!failed || itsOwn.some(c => !c.ok)) return [];
    const detail = 'its last up failed, so what is on it may not be what this folder has now';
    return [{ name: several ? `${name}: up` : 'up', ok: false, detail, fix: up }];
  });
}

async function serviceChecks(
  deps: EnvDeps,
  services: readonly ServiceConfig[],
  lane: LaneInfo,
  up: string,
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  for (const service of services) {
    const port = lane.ports.find(p => p.service === service.name)?.port;
    if (port === undefined) {
      checks.push({ name: `service ${service.name}`, ok: false, detail: 'the lane has no port for it', fix: up });
      continue;
    }
    const recorded = lane.processes.find(p => p.service === service.name) ?? null;
    const seen = await inspectService(deps.system, service, port, recorded);
    const foreign = seen.listeners?.filter(l => !l.ours) ?? [];
    const elsewhere = listenersElsewhere(deps.system, seen.listeners ?? [], lane.worktree);
    const own = foreign.every(l => runsInWorktree(deps.system, l, lane.worktree));
    const who = foreign.map(l => `pid ${String(l.pid)}`).join(', ');
    const clear = own ? `stop ${who}, then ${up}` : `if ${who} may be stopped, stop it, then ${up}; ${freshPort()}`;
    const code =
      elsewhere.length === 0
        ? ''
        : `; ${elsewhere.map(l => `the listener pid ${String(l.pid)} runs in ${l.cwd}`).join(', ')}, outside this worktree ${lane.worktree}, so ${String(port)} serves that folder's code`;
    checks.push({
      name: `service ${service.name}`,
      ok: seen.healthy && elsewhere.length === 0,
      detail: `${explainInspection(seen)}${code}`,
      fix:
        foreign.length > 0
          ? `${clear}${seen.leader === 'alive' ? '' : `; if ${service.name}'s start command left it there, ${insteadOfLeaving(service.name, foreign)}`}`
          : elsewhere.length > 0
            ? `make services.${service.name}.start run this worktree's code (its cwd and the paths it starts), then ${CLI} restart ${service.name}`
            : `${up} (it restarts the service)`,
    });
  }
  return checks;
}

async function sharedReady(
  deps: EnvDeps,
  spec: SharedServiceConfig,
  readyEnv: Readonly<Record<string, string>>,
  up: string,
): Promise<DoctorCheck> {
  const name = `shared ${spec.name}`;
  const fix = `${up} (it starts ${spec.name})`;
  const timeoutMs = Math.min(spec.timeoutMs, SHARED_READY_RUN_MAX_MS);
  try {
    const run = await runCheck(spec.ready, {
      cwd: spec.cwd,
      env: hookEnvironment(deps.env, readyEnv),
      timeoutMs,
      ownGroup: true,
    });
    if (run.code === 0) return { name, ok: true, detail: `running: its ready passes (${spec.ready})`, fix: '' };
    const how =
      run.code !== null
        ? `exited ${String(run.code)}`
        : run.ms >= timeoutMs
          ? `did not answer within ${String(timeoutMs / 1000)} s`
          : `was killed by ${run.signal ?? 'a signal'}`;
    const last = run.output.split('\n').at(-1) ?? '';
    return { name, ok: false, detail: `its ready ${how} (${spec.ready}): ${last === '' ? '(no output)' : last}`, fix };
  } catch (error) {
    return { name, ok: false, detail: `its ready could not run in ${spec.cwd}: ${message(error)}`, fix };
  }
}

type Needs = NonNullable<DoctorInput['needs']>;

async function sharedChecks(
  deps: EnvDeps,
  config: ProjectConfig,
  { shared, others }: Needs,
  lane: LaneInfo,
  readyEnv: Readonly<Record<string, string>>,
  up: string,
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  for (const name of readLaneNeeds(stateDir(deps.env), lane.id)) {
    if (others.includes(name)) continue;
    const spec = shared.find(s => s.name === name) ?? config.shared.find(s => s.name === name);
    checks.push(
      spec
        ? await sharedReady(deps, spec, readyEnv, up)
        : {
            name: `shared ${name}`,
            ok: false,
            detail: `lane ${lane.id} needs it, and ${config.file} declares no shared service ${name}`,
            fix: `${up} (it records what the lane needs now)`,
          },
    );
  }
  return checks;
}

function resourceChecks(config: ProjectConfig, { resources, others }: Needs, lane: LaneInfo, up: string): DoctorCheck[] {
  const declared = resources.map(r => r.name);
  const names = [...new Set([...declared, ...lane.resources.map(r => r.name).filter(name => !others.includes(name))])];
  return names.map(name => {
    const held = lane.resources.find(r => r.name === name);
    const exported = held?.exports ? Object.keys(held.exports) : [];
    if (!held) {
      return {
        name: `resource ${name}`,
        ok: false,
        detail: `lane ${lane.id} has no ${name}: ${config.file} declared it after up last ran`,
        fix: `${up} (it creates it)`,
      };
    }
    if (!held.exports) {
      return {
        name: `resource ${name}`,
        ok: false,
        detail: "its create failed or did not finish, so the lane's commands lack its values",
        fix: `${up} (it runs create again; the create log is in the lane's resources folder)`,
      };
    }
    const kept = declared.includes(name)
      ? ''
      : `; ${config.file} no longer declares it, and its teardown runs when the lane ends`;
    return {
      name: `resource ${name}`,
      ok: true,
      detail: `created for lane ${lane.id}${exported.length > 0 ? `, exports ${exported.join(', ')}` : ''}${kept}`,
      fix: '',
    };
  });
}

async function webAppCheck(
  tools: BrowserTools,
  config: ProjectConfig,
  lane: LaneInfo,
  checks: readonly DoctorCheck[],
  dir: string,
  up: string,
): Promise<DoctorCheck> {
  const url = webUrl(config, lane);
  const service = config.web?.service ?? '';
  const served = checks.find(c => c.name === `service ${service}`)?.ok === true;
  if (url === null) return { name: 'web app', ok: false, detail: `the lane has no port for ${service}`, fix: up };
  if (!served) return { name: 'web app', ok: false, detail: `${url}, but ${service} is not healthy`, fix: up };
  const answer = await tools.probe(url);
  return {
    name: 'web app',
    ok: answer !== null && answer.status < 500,
    detail:
      answer === null
        ? `${url} does not answer`
        : answer.status === 200
          ? url
          : `${url} answers HTTP ${String(answer.status)}${answer.status < 500 ? '' : `, a server error`}`,
    fix: answer === null ? up : `read what ${service} says about it in ${serviceLog(dir, service)}`,
  };
}

function parkCheck(lane: LaneInfo, park: ParkStatus, beside: readonly string[], up: string): DoctorCheck {
  const by = park.by === null ? '' : ` by pid ${String(park.by)}`;
  const problems = park.problems.length > 0 ? `; ${park.problems.join('; ')}` : '';
  const went =
    lane.device && beside.length > 0
      ? `it has ${lane.device.name} back`
      : 'its device went back to the pool and its services stopped';
  const detail =
    park.state === 'parked'
      ? `lane ${lane.id} has been parked since ${formatTime(park.parkedAt ?? park.since)}, after going unused: ${went}, and its next call brings back ${describeRestarts(park.restarts)}${beside.length > 0 ? `; and ${listed(beside)}, each if there is room` : ''}${problems}`
      : `lane ${lane.id} is being ${park.state === 'parking' ? 'parked' : 'brought back'}${by} since ${formatTime(park.since)}${problems}`;
  return {
    name: 'parked',
    ok: true,
    warning: true,
    detail,
    fix: `any call on the lane (${CLI} look, ${CLI} exec, ${CLI} restart) brings it back first, and so does ${up}`,
  };
}

export function withChecks(report: DoctorReport, more: readonly DoctorCheck[]): DoctorReport {
  return { ...report, ok: report.ok && more.every(c => c.ok), checks: [...report.checks, ...more] };
}

function finish(lane: LaneInfo | null, checks: DoctorCheck[]): DoctorReport {
  return { ok: checks.every(c => c.ok), lane: lane?.id ?? null, checks };
}

/** What the name of a warning about one of the project's package scripts starts with. */
export const SCRIPT_CHECK = 'script ';
const MOST_SCRIPTS = 5;

export function renderDoctor(report: DoctorReport): string {
  const scripts = report.checks.filter(c => c.name.startsWith(SCRIPT_CHECK));
  const left = scripts.slice(scripts.length > MOST_SCRIPTS + 1 ? MOST_SCRIPTS : scripts.length);
  const lines = report.checks
    .filter(c => !left.includes(c))
    .map(c => {
      const head = `${c.ok ? (c.warning ? 'warn' : 'ok  ') : 'FAIL'}  ${c.name}: ${c.detail}`;
      return c.ok && !c.warning ? head : `${head}\n        fix: ${c.fix}`;
    });
  if (left.length > 0) {
    const names = left.map(c => c.name.slice(SCRIPT_CHECK.length)).join(', ');
    lines.push(
      `warn  ${String(left.length)} more scripts go around the lane: ${names}\n        fix: ${CLI} doctor --json has each one's fix`,
    );
  }
  const failed = report.checks.filter(c => !c.ok);
  if (failed.length === 0) lines.push('ready');
  else {
    lines.push(`not ready: ${String(failed.length)} check${failed.length === 1 ? '' : 's'} failed. To fix:`);
    lines.push(...failed.map(c => `  ${c.name}: ${c.fix}`));
  }
  return `${lines.join('\n')}\n`;
}
