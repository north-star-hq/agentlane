import { execFile, execFileSync } from 'node:child_process';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { UsageError } from '../registry/refusal.ts';
import { templateSetupName } from '../registry/paths.ts';
import type { BackendDevice, DeviceBackend, DeviceSpec, SpecRequest, TemplateMaker, TemplateTurn } from './backend.ts';
import { DeviceBackendError, DeviceRunningError } from './backend.ts';
import { takeServicesOffBack, writeServicesOff } from './services-off.ts';
import { planSlim, SLIMMABLE } from './slim.ts';
import { copyTemplate, fillTemplate, hostSettings, isSetUp, photosIn, type TemplateRecord } from './template.ts';

export interface SimDeviceType {
  identifier: string;
  name: string;
  productFamily?: string;
}

export interface SimRuntime {
  identifier: string;
  name: string;
  version: string;
  buildversion?: string;
  isAvailable: boolean;
  platform?: string;
  supportedDeviceTypes?: SimDeviceType[];
}

interface SimDevice {
  udid: string;
  name: string;
  state: string;
  deviceTypeIdentifier?: string;
  isAvailable?: boolean;
  dataPath?: string;
  dataPathSize?: number;
}

const UDID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/;
const execFileAsync = promisify(execFile);

// On a GitHub macos-26 runner, listing the runtimes in up's preflight took longer than 60 s (run 44985632277).
const RUNTIMES_TIMEOUT_MS = 180_000;

export class SimctlTimeout extends DeviceBackendError {
  constructor(args: readonly string[], timeoutMs: number) {
    super(`xcrun simctl ${args.join(' ')} didn't finish within ${String(Math.round(timeoutMs / 1000))} s`);
    this.name = 'SimctlTimeout';
  }
}

function failure(args: readonly string[], error: unknown, timeoutMs: number, timedOut: boolean): DeviceBackendError {
  if (timedOut) return new SimctlTimeout(args, timeoutMs);
  const e = error as Error & { stderr?: string; status?: number | null; code?: unknown; signal?: string | null };
  const command = `xcrun simctl ${args.join(' ')}`;
  const stderr = e.stderr?.trim() ?? '';
  if (stderr !== '') return new DeviceBackendError(`${command} failed: ${stderr}`);
  const status = e.status ?? (typeof e.code === 'number' ? e.code : undefined);
  const ending = e.signal ? `signal ${e.signal}` : status != null ? `exit status ${String(status)}` : undefined;
  return new DeviceBackendError(
    ending === undefined ? `${command} failed: ${e.message.trim()}` : `${command} failed (${ending}) with nothing on stderr`,
  );
}

export function simctl(args: string[], timeoutMs = 60_000): string {
  try {
    return execFileSync('xcrun', ['simctl', ...args], {
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const e = error as NodeJS.ErrnoException;
    if (e.code === 'ENOENT') {
      throw new UsageError(
        'xcrun is not on PATH, so iOS simulators are unavailable',
        'install Xcode, or claim without a device (--no-device)',
      );
    }
    throw failure(args, error, timeoutMs, e.code === 'ETIMEDOUT');
  }
}

function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

export function newestIphone(types: readonly SimDeviceType[]): SimDeviceType | undefined {
  const iphones = types.filter(t => t.productFamily === 'iPhone' || t.name.startsWith('iPhone'));
  const generation = (t: SimDeviceType) => Number(/^iPhone (\d+)/.exec(t.name)?.[1] ?? -1);
  const newest = Math.max(...iphones.map(generation));
  const candidates = iphones.filter(t => generation(t) === newest);
  return candidates.find(t => t.name === `iPhone ${String(newest)}`) ?? candidates[0];
}

function matches(wanted: string, ...names: string[]): boolean {
  const w = wanted.trim().toLowerCase();
  return names.some(n => n.toLowerCase() === w);
}

function simRuntime(runtimes: readonly SimRuntime[], request: Pick<SpecRequest, 'runtime'>): SimRuntime {
  const ios = runtimes.filter(r => r.isAvailable && (r.platform === 'iOS' || r.identifier.includes('SimRuntime.iOS-')));
  if (ios.length === 0) {
    throw new UsageError('no iOS simulator runtime is installed', 'install one with: xcodebuild -downloadPlatform iOS');
  }
  const runtime = request.runtime
    ? ios.find(r => matches(request.runtime ?? '', r.identifier, r.name, r.version))
    : [...ios].sort((a, b) => compareVersions(b.version, a.version))[0];
  if (!runtime) {
    throw new UsageError(
      `no installed iOS runtime matches '${request.runtime ?? ''}'`,
      `pass --runtime with one of: ${ios.map(r => r.name).join(', ')}`,
    );
  }
  return runtime;
}

/** The iPhones and iPads the runtime asked for can run as, by the names simctl gives them. */
export function simDeviceTypes(runtimes: readonly SimRuntime[], request: Pick<SpecRequest, 'runtime'>): string[] {
  return (simRuntime(runtimes, request).supportedDeviceTypes ?? [])
    .filter(t => t.productFamily === 'iPhone' || t.productFamily === 'iPad')
    .map(t => t.name);
}

export function resolveSimSpec(runtimes: readonly SimRuntime[], request: SpecRequest): DeviceSpec {
  const runtime = simRuntime(runtimes, request);
  const types = runtime.supportedDeviceTypes ?? [];
  const deviceType = request.deviceType
    ? types.find(t => matches(request.deviceType ?? '', t.identifier, t.name))
    : newestIphone(types);
  if (!deviceType) {
    const iphones = types.filter(t => t.productFamily === 'iPhone').map(t => t.name);
    throw new UsageError(
      `${runtime.name} has no device type '${request.deviceType ?? 'iPhone'}'`,
      `pass --device-type with one of: ${iphones.join(', ') || '(none listed)'}`,
    );
  }
  return {
    deviceType: deviceType.identifier,
    deviceTypeName: deviceType.name,
    runtime: runtime.identifier,
    runtimeName: runtime.name,
    ...(runtime.buildversion === undefined ? {} : { build: runtime.buildversion }),
  };
}

export function parseDeviceList(json: string): BackendDevice[] {
  const parsed = JSON.parse(json) as { devices?: Record<string, SimDevice[]> };
  const devices: BackendDevice[] = [];
  for (const [runtime, list] of Object.entries(parsed.devices ?? {})) {
    if (!runtime.includes('SimRuntime.iOS-')) continue;
    for (const d of list) {
      devices.push({
        id: d.udid,
        name: d.name,
        deviceType: d.deviceTypeIdentifier ?? '',
        runtime,
        booted: d.state === 'Booted',
        stopped: d.state === 'Shutdown',
        ...(d.dataPath ? { disk: { paths: [path.dirname(d.dataPath)], bytes: d.dataPathSize ?? null } } : {}),
      });
    }
  }
  return devices;
}

/** Clears a list of services to leave off that a claim, up or exec wrote and ended before the boot it was for. */
function turnServicesOn(id: string): void {
  try {
    writeServicesOff(id, new Set(), SLIMMABLE);
  } catch {
    return;
  }
}

async function bootStep(args: string[]): Promise<void> {
  const timeoutMs = 300_000;
  try {
    await execFileAsync('xcrun', ['simctl', ...args], { timeout: timeoutMs });
  } catch (error) {
    throw failure(args, error, timeoutMs, (error as { killed?: boolean }).killed === true);
  }
}

/** The version of the simulator software every Xcode on the Mac runs on, which an Xcode update brings; null when it can't be read. */
function simulatorSoftware(): string | null {
  const info = '/Library/Developer/PrivateFrameworks/CoreSimulator.framework/Resources/Info.plist';
  try {
    const version = execFileSync('plutil', ['-extract', 'CFBundleVersion', 'raw', info], {
      encoding: 'utf8',
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return version === '' ? null : version;
  } catch {
    return null;
  }
}

function dataFolder(udid: string): string {
  const { devices = {} } = JSON.parse(simctl(['list', '-j', 'devices'])) as { devices?: Record<string, SimDevice[]> };
  const data = Object.values(devices)
    .flat()
    .find(d => d.udid === udid)?.dataPath;
  if (data === undefined) throw new DeviceBackendError(`xcrun simctl list names no data folder for ${udid}`);
  return data;
}

function installedRuntimes(): SimRuntime[] {
  const parsed = JSON.parse(simctl(['list', '-j', 'runtimes'], RUNTIMES_TIMEOUT_MS)) as { runtimes?: SimRuntime[] };
  return parsed.runtimes ?? [];
}

const simulators: DeviceBackend = {
  platform: 'ios',

  resolveSpec(request) {
    const { build, ...spec } = resolveSimSpec(installedRuntimes(), request);
    if (build === undefined || planSlim(spec.runtime, [], []).full !== null) return spec;
    const software = simulatorSoftware();
    return software === null ? spec : { ...spec, build: `${build} ${software}` };
  },

  deviceTypes(request) {
    return simDeviceTypes(installedRuntimes(), request);
  },

  list() {
    return parseDeviceList(simctl(['list', '-j', 'devices']));
  },

  create(name, spec) {
    const udid = simctl(['create', name, spec.deviceType, spec.runtime], 120_000).trim();
    if (!UDID.test(udid)) throw new DeviceBackendError(`xcrun simctl create printed '${udid}', not a UDID`);
    return udid;
  },

  delete(id, whenRunning) {
    if (whenRunning === 'refuse' && parseDeviceList(simctl(['list', '-j', 'devices'])).some(d => d.id === id && !d.stopped)) {
      throw new DeviceRunningError(id);
    }
    simctl(['delete', id], 120_000);
  },

  shutdown(id) {
    try {
      simctl(['shutdown', id], 120_000);
    } catch (error) {
      if (!(error instanceof DeviceBackendError && error.message.includes('current state: Shutdown'))) throw error;
    }
    turnServicesOn(id);
  },

  async boot(id) {
    try {
      await bootStep(['boot', id]);
    } catch (error) {
      if (!(error instanceof DeviceBackendError && /current state: Boot(?:ed|ing)/.test(error.message))) throw error;
    } finally {
      takeServicesOffBack(id);
    }
    await bootStep(['bootstatus', id, '-b']);
  },
};

const SET_UP_WAIT_MS = 120_000;

/** `booting`, or a throw as soon as `turn` no longer goes on, whichever comes first. */
async function whileWanted(booting: Promise<void>, turn: TemplateTurn): Promise<void> {
  let booted = false;
  const done = booting.finally(() => {
    booted = true;
  });
  const watched = async () => {
    while (!booted) {
      requireTurn(turn);
      await sleep(500);
    }
  };
  await Promise.race([done, watched().then(() => done)]);
}

function requireTurn(turn: TemplateTurn): void {
  if (!turn.goesOn()) throw new DeviceBackendError('it is no longer wanted');
}

const simctlTemplates: TemplateMaker = {
  async make(name, spec, turn) {
    const setup = simulators.create(templateSetupName(name), spec);
    const made = dataFolder(setup);
    const asCreated = { settings: hostSettings(made), photos: photosIn(made) };
    writeServicesOff(setup, planSlim(spec.runtime, [], []).off, SLIMMABLE);
    requireTurn(turn);
    await whileWanted(simulators.boot(setup), turn);
    const until = Date.now() + SET_UP_WAIT_MS;
    while (!isSetUp(made)) {
      requireTurn(turn);
      if (Date.now() > until) throw new DeviceBackendError('iOS had not finished setting it up 2 minutes after it booted');
      await sleep(500);
    }
    simulators.shutdown(setup);
    turn.shutDown();
    const id = simulators.create(name, spec);
    const record = fillTemplate({ udid: setup, data: made, ...asCreated }, dataFolder(id));
    simulators.delete(setup);
    return { name, id, record: JSON.stringify(record) };
  },

  copy(template, id, isCurrent) {
    copyTemplate(JSON.parse(template.record) as TemplateRecord, id, isCurrent);
  },
};

export const simctlBackend: DeviceBackend = { ...simulators, templates: simctlTemplates };

/** Whether templates are made and copied: not in CI, where the Mac is often new for each run, which would only wait on one. */
export function makesTemplates(env: NodeJS.ProcessEnv): boolean {
  return !env.CI || env.CI === 'false';
}

export function simctlBackendFor(env: NodeJS.ProcessEnv): DeviceBackend {
  return makesTemplates(env) ? simctlBackend : simulators;
}
