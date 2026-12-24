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
import { DEVICE_NOUN } from '../devices/backend.ts';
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
import type { MobileConfig, ProjectConfig, ProjectPlatform, SharedServiceConfig } from '../project/config.ts';
import { asMobile } from '../project/config.ts';
import type { OwnerState } from '../registry/owner.ts';
import { AGENTS, describeOwner, describeState } from '../registry/owner.ts';
import { formatTime } from '../registry/format.ts';
import { readLaneNeeds } from '../registry/registry.ts';
import { SHARED_READY_RUN_MAX_MS } from '../registry/shared.ts';
import { describeRestarts } from '../registry/parks.ts';
import type { ClaimedDevice, LaneInfo, ParkStatus } from '../registry/types.ts';
import { explainInspection, inspectService, insteadOfLeaving, listenersElsewhere, runsInWorktree } from '../services/services.ts';
import type { EnvDeps } from './deps.ts';
import { laneDir, serviceLog } from './lane-files.ts';
import { toolchainFindings } from './preflight.ts';
import { describeLacking, describeServices, readUses, slimPlan } from './simulator.ts';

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
  /** The platform `--platform` asked to check; without it, the lane's device decides. */
  platform?: ProjectPlatform | undefined;
  /** The iOS build `up` installed last, from the lane's up record. */
  installed?: InstalledBuild | undefined;
  /** How the lane is parked; null or absent while it is awake. */
  park?: ParkStatus | null | undefined;
  /** Where each part of the project's setup stands, for a caller that needs it too. */
  setup?: readonly PartStatus[];
  /** Variables the shared services' ready checks get: the mark of the process running this doctor and its owner's pin. */
  readyEnv?: Readonly<Record<string, string>> | undefined;
}

function variantCheck(verdict: VariantVerdict, expected: string): DoctorCheck {
  return { name: 'app variant', ok: verdict.ok, detail: verdict.detail, fix: `${UP} installs the ${expected} build again` };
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

async function androidAppChecks(adb: AdbTools, config: MobileConfig, lane: LaneInfo): Promise<DoctorCheck[]> {
  const { bundleId } = config.app;
  const checks: DoctorCheck[] = [];
  const installed = await adb.appInstalled(bundleId);
  checks.push({ name: 'app installed', ok: installed, detail: `${bundleId} ${installed ? 'is' : 'is not'} installed`, fix: UP });
  if (!installed) return checks;
  checks.push(
    variantCheck(judgeAndroidVariant(bundleId, await adb.debuggable(bundleId), config.app.variant), config.app.variant),
  );
  const running = await adb.appRunning(bundleId);
  checks.push({ name: 'app running', ok: running, detail: `${bundleId} ${running ? 'is' : 'is not'} running`, fix: UP });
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
      fix: UP,
    });
  }
  return checks;
}

async function androidDeviceChecks(deps: EnvDeps, config: MobileConfig, lane: LaneInfo): Promise<DoctorCheck[]> {
  const device = lane.device;
  if (!device?.serial) {
    return [
      {
        name: 'device',
        ok: false,
        detail: `the lane's emulator ${device?.name ?? ''} is not running`,
        fix: `${CLI} release, then ${UP}`,
      },
    ];
  }
  const adb = adbTools(deps, device.serial);
  const booted = await adb.bootCompleted();
  const checks: DoctorCheck[] = [
    {
      name: 'device',
      ok: booted,
      detail: `${device.name} (${device.deviceTypeName}, ${device.runtimeName}, ${device.serial}) is ${booted ? 'booted' : 'not booted'}`,
      fix: UP,
    },
  ];
  if (!booted) return checks;
  try {
    checks.push(...(await androidAppChecks(adb, config, lane)));
  } catch (error) {
    checks.push({ name: 'app', ok: false, detail: message(error), fix: UP });
  }
  return checks;
}

async function androidHygieneCheck(deps: EnvDeps, config: MobileConfig, serial: string): Promise<DoctorCheck> {
  try {
    const hygiene = await checkAndroidHygiene(adbTools(deps, serial), config.hygiene);
    const off = hygiene.steps.filter(s => !s.ok);
    return {
      name: 'hygiene',
      ok: hygiene.ok,
      detail: hygiene.ok
        ? hygiene.steps.map(s => `${s.step} ${s.got}`).join('; ')
        : off.map(s => `${s.step} reads ${s.got}, not ${s.wanted}`).join('; '),
      fix: UP,
    };
  } catch (error) {
    return { name: 'hygiene', ok: false, detail: message(error), fix: UP };
  }
}

async function backgroundServicesCheck(
  deps: EnvDeps,
  sim: SimTools,
  config: MobileConfig,
  lane: LaneInfo & { device: ClaimedDevice },
): Promise<DoctorCheck> {
  const name = 'background services';
  const { device } = lane;
  try {
    const [bundle, off] = await Promise.all([sim.appContainer(device.id, config.app.bundleId), sim.readServicesOff(device.id)]);
    const plan = slimPlan({ state: stateDir(deps.env), lane: lane.id, config }, device.runtime, readUses(bundle));
    const lacking = describeLacking(plan, off);
    return {
      name,
      ok: lacking === null,
      detail: lacking ?? describeServices(plan, off, device.runtimeName),
      fix: `${UP} (it restarts the simulator with what it lacks on)`,
    };
  } catch (error) {
    return { name, ok: false, detail: message(error), fix: UP };
  }
}

async function appChecks(
  sim: SimTools,
  config: MobileConfig,
  lane: LaneInfo,
  udid: string,
  built: InstalledBuild | undefined,
): Promise<DoctorCheck[]> {
  const { bundleId } = config.app;
  const checks: DoctorCheck[] = [];
  const installed = await sim.appInstalled(udid, bundleId);
  checks.push({ name: 'app installed', ok: installed, detail: `${bundleId} ${installed ? 'is' : 'is not'} installed`, fix: UP });
  if (!installed) return checks;
  const container = await sim.appContainer(udid, bundleId);
  if (container !== undefined) {
    checks.push(variantCheck(judgeIosVariant(readIosBundle(container), config.app.variant, built), config.app.variant));
  }
  const running = await sim.appRunning(udid, bundleId);
  checks.push({ name: 'app running', ok: running, detail: `${bundleId} ${running ? 'is' : 'is not'} running`, fix: UP });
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
      fix: UP,
    });
  }
  if (config.app.launch === 'bundler-pin' && port !== undefined) {
    const wanted = bundlerLocation(port);
    const pin = await readBundlerPin(sim, udid, bundleId);
    checks.push({
      name: 'bundler pin',
      ok: pin === wanted,
      detail: pin === wanted ? `RCT_jsLocation reads back ${pin}` : `RCT_jsLocation reads '${pin ?? 'nothing'}', not ${wanted}`,
      fix: UP,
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
      fix: config.app.launch === 'hook' ? `pass $${LAUNCH_ARGS_ENV} to the app in the launch hook, then ${UP}` : UP,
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

export async function diagnose(deps: EnvDeps, input: DoctorInput): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const { config, lane } = input;
  checks.push(
    config
      ? {
          name: 'config',
          ok: true,
          detail: `${config.file}${config.appName === null ? '' : `, for its app ${config.appName}`}`,
          fix: '',
        }
      : {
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
        },
  );
  const setup = config ? (input.setup ?? setupStatus(config, stateDir(deps.env))) : [];
  checks.push(...setupChecks(setup), ...wiringChecks(config, input.folder, deps.env, setup));
  const asked = input.platform;
  const held = lane?.device;
  const mismatch = asked !== undefined && asked !== 'web' && held && held.platform !== asked ? { asked, held } : undefined;
  if (!lane) {
    checks.push({ name: 'lane', ok: false, detail: `this session holds no lane in ${input.folder}`, fix: UP });
  } else if (mismatch) {
    checks.push({
      name: 'lane',
      ok: false,
      detail: `this folder's lane ${lane.id} holds ${mismatch.held.name}, ${DEVICE_NOUN[mismatch.held.platform]}, and doctor is checking ${mismatch.asked}`,
      fix: `${CLI} release here, then ${UP} --platform ${mismatch.asked}; or run ${CLI} doctor --platform ${mismatch.held.platform}`,
    });
  } else {
    const alive = input.ownerState === 'alive';
    checks.push({
      name: 'lane',
      ok: alive,
      detail: `lane ${lane.id} held by ${describeOwner(lane.owner)} in ${lane.worktree}${alive ? '' : `: ${describeState(input.ownerState ?? 'cant-tell')}`}`,
      fix: UP,
    });
  }
  const mobile = config && asMobile(config);
  if (config) {
    const preflight = await toolchainFindings(
      config,
      { env: deps.env, toolchain: deps.toolchain, backend: mobile ? deps.devices[mobile.platform] : undefined },
      false,
    );
    checks.push(...preflight.findings);
    if (config.driver && mobile) {
      checks.push({ name: 'Maestro', ok: true, detail: describeMaestroBuild(await maestroBuild(deps.env)), fix: '' });
    }
  }
  if (lane && !mismatch && input.park) {
    checks.push(parkCheck(lane, input.park));
    return finish(lane, checks);
  }
  if (!config || !lane || mismatch) return finish(lane, checks);
  checks.push(...resourceChecks(config, lane));
  checks.push(...(await sharedChecks(deps, config, lane, input.readyEnv ?? {})));
  if (config.platform === null) return finish(lane, checks);
  const tools = deps.browser ?? realBrowserTools;
  if (config.web && hasBrowser(lane)) {
    const open = mobile ? `${UP} --platform web` : UP;
    checks.push(...(await browserChecks(tools, stateDir(deps.env), lane, deps.env, open)));
  } else if (!mobile && config.web) {
    checks.push({
      name: 'browser',
      ok: false,
      detail: `lane ${lane.id} holds no browser`,
      fix: `${UP} (it claims one and opens the web app in it)`,
    });
  }

  if (!mobile) {
    checks.push(...(await serviceChecks(deps, config, lane)));
    checks.push(await webAppCheck(tools, config, lane, checks, laneDir(stateDir(deps.env), lane.id)));
    return finish(lane, checks);
  }

  if (lane.device?.platform === 'android') {
    const deviceChecks = await androidDeviceChecks(deps, mobile, lane);
    checks.push(...deviceChecks);
    checks.push(...(await serviceChecks(deps, config, lane)));
    const serial = lane.device.serial;
    if (serial && deviceChecks[0]?.ok) checks.push(await androidHygieneCheck(deps, mobile, serial));
    return finish(lane, checks);
  }

  const udid = lane.device?.id;
  const sim = deps.sim;
  if (!udid || !sim) {
    checks.push({
      name: 'device',
      ok: false,
      detail: 'the lane holds no simulator',
      fix: `${UP} --platform ios (it claims one and opens the app on it)`,
    });
    return finish(lane, checks);
  }
  const device = await sim.device(udid);
  const booted = device?.state === 'Booted';
  checks.push({
    name: 'device',
    ok: booted,
    detail: device
      ? `${device.name} (${lane.device?.deviceTypeName ?? ''}, ${lane.device?.runtimeName ?? ''}, ${udid}) is ${device.state}`
      : `simulator ${udid} no longer exists`,
    fix: UP,
  });

  if (booted) {
    if (lane.device) checks.push(await backgroundServicesCheck(deps, sim, mobile, { ...lane, device: lane.device }));
    try {
      checks.push(...(await appChecks(sim, mobile, lane, udid, input.installed)));
    } catch (error) {
      checks.push({ name: 'app', ok: false, detail: message(error), fix: UP });
    }
  }

  checks.push(...(await serviceChecks(deps, config, lane)));

  if (booted) {
    try {
      const hygiene = await checkHygiene(sim, udid, config.hygiene);
      const off = hygiene.steps.filter(s => !s.ok);
      checks.push({
        name: 'hygiene',
        ok: hygiene.ok,
        detail: hygiene.ok
          ? hygiene.steps.map(s => (s.unconfirmed ? `${s.step} unconfirmed: ${s.unconfirmed}` : `${s.step} ${s.got}`)).join('; ')
          : off.map(s => `${s.step} reads ${s.got}, not ${s.wanted}`).join('; '),
        fix: UP,
        ...(hygiene.ok && hygiene.steps.some(s => s.unconfirmed) ? { warning: true } : {}),
      });
    } catch (error) {
      checks.push({ name: 'hygiene', ok: false, detail: message(error), fix: UP });
    }
  }
  return finish(lane, checks);
}

async function serviceChecks(deps: EnvDeps, config: ProjectConfig, lane: LaneInfo): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  for (const service of config.services) {
    const port = lane.ports.find(p => p.service === service.name)?.port;
    if (port === undefined) {
      checks.push({ name: `service ${service.name}`, ok: false, detail: 'the lane has no port for it', fix: UP });
      continue;
    }
    const recorded = lane.processes.find(p => p.service === service.name) ?? null;
    const seen = await inspectService(deps.system, service, port, recorded);
    const foreign = seen.listeners?.filter(l => !l.ours) ?? [];
    const elsewhere = listenersElsewhere(deps.system, seen.listeners ?? [], lane.worktree);
    const own = foreign.every(l => runsInWorktree(deps.system, l, lane.worktree));
    const clear = own
      ? `stop ${foreign.map(l => `pid ${String(l.pid)}`).join(', ')}, then ${UP}`
      : `${CLI} release, then ${UP} for a fresh port`;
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
            : `${UP} (it restarts the service)`,
    });
  }
  return checks;
}

async function sharedReady(
  deps: EnvDeps,
  spec: SharedServiceConfig,
  readyEnv: Readonly<Record<string, string>>,
): Promise<DoctorCheck> {
  const name = `shared ${spec.name}`;
  const fix = `${UP} (it starts ${spec.name})`;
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

async function sharedChecks(
  deps: EnvDeps,
  config: ProjectConfig,
  lane: LaneInfo,
  readyEnv: Readonly<Record<string, string>>,
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  for (const name of readLaneNeeds(stateDir(deps.env), lane.id)) {
    const spec = config.shared.find(s => s.name === name);
    checks.push(
      spec
        ? await sharedReady(deps, spec, readyEnv)
        : {
            name: `shared ${name}`,
            ok: false,
            detail: `lane ${lane.id} needs it, and ${config.file} declares no shared service ${name}`,
            fix: `${UP} (it records what the lane needs now)`,
          },
    );
  }
  return checks;
}

function resourceChecks(config: ProjectConfig, lane: LaneInfo): DoctorCheck[] {
  const declared = config.resources.map(r => r.name);
  const names = [...new Set([...declared, ...lane.resources.map(r => r.name)])];
  return names.map(name => {
    const held = lane.resources.find(r => r.name === name);
    const exported = held?.exports ? Object.keys(held.exports) : [];
    if (!held) {
      return {
        name: `resource ${name}`,
        ok: false,
        detail: `lane ${lane.id} has no ${name}: ${config.file} declared it after up last ran`,
        fix: `${UP} (it creates it)`,
      };
    }
    if (!held.exports) {
      return {
        name: `resource ${name}`,
        ok: false,
        detail: "its create failed or did not finish, so the lane's commands lack its values",
        fix: `${UP} (it runs create again; the create log is in the lane's resources folder)`,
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
): Promise<DoctorCheck> {
  const url = webUrl(config, lane);
  const service = config.web?.service ?? '';
  const served = checks.find(c => c.name === `service ${service}`)?.ok === true;
  if (url === null) return { name: 'web app', ok: false, detail: `the lane has no port for ${service}`, fix: UP };
  if (!served) return { name: 'web app', ok: false, detail: `${url}, but ${service} is not healthy`, fix: UP };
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
    fix: answer === null ? UP : `read what ${service} says about it in ${serviceLog(dir, service)}`,
  };
}

function parkCheck(lane: LaneInfo, park: ParkStatus): DoctorCheck {
  const by = park.by === null ? '' : ` by pid ${String(park.by)}`;
  const problems = park.problems.length > 0 ? `; ${park.problems.join('; ')}` : '';
  const detail =
    park.state === 'parked'
      ? `lane ${lane.id} has been parked since ${formatTime(park.parkedAt ?? park.since)}, after going unused: its device went back to the pool and its services stopped, and its next call brings back ${describeRestarts(park.restarts)}${problems}`
      : `lane ${lane.id} is being ${park.state === 'parking' ? 'parked' : 'brought back'}${by} since ${formatTime(park.since)}${problems}`;
  return {
    name: 'parked',
    ok: true,
    warning: true,
    detail,
    fix: `any call on the lane (${CLI} look, ${CLI} exec, ${CLI} restart) brings it back first, and so does ${UP}`,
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
