import { DeviceStateError, requireBooted } from './common.ts';
import type { Appearance, Coordinate, LocationSimulationEvent, SimTools, StatusBarFields } from './tools.ts';
import { formatCoordinate } from './xcrun.ts';

export const DEFAULT_FIXTURE_LOCATION: Coordinate = { latitude: 37.3349, longitude: -122.009 };
export const DEFAULT_APPEARANCE: Appearance = 'light';

export const STATUS_BAR_PIN_FLAGS: readonly string[] = [
  '--time',
  '09:41',
  '--dataNetwork',
  'wifi',
  '--wifiMode',
  'active',
  '--wifiBars',
  '3',
  '--cellularMode',
  'active',
  '--cellularBars',
  '4',
  '--batteryState',
  'charged',
  '--batteryLevel',
  '100',
];

export const STATUS_BAR_PIN_FIELDS: Readonly<StatusBarFields> = {
  Time: '09:41',
  DataNetworkType: '11',
  'WiFi Mode': '3',
  'WiFi Bars': '3',
  'Cell Mode': '3',
  'Cell Bars': '4',
  'Battery State': '2',
  'Battery Level': '100',
};

const LOCATION_FRESH_MS = 3000;
const LOCATION_UNHEARD = 'locationd reports a location only while an app is receiving one';
const LOCATION_HEARD_MS = 300_000;
const COORDINATE_TOLERANCE = 5e-8;
const SESSION_STOP_MS = 1000;

export type HygieneStepName = 'location' | 'keyboard' | 'keyboard-intro' | 'status-bar' | 'appearance' | 'animations';

export interface HygieneOptions {
  location?: Coordinate;
  appearance?: Appearance;
  locationReadAttempts?: number;
  locationPollMs?: number;
  locationSetAttempts?: number;
  /** How far back a location reading counts. locationd logs one only while an app is receiving updates. */
  locationLookbackMs?: number;
  /**
   * Runs a write to the settings of the Mac's Simulator app while nothing else writes them. `defaults write -dict-add`
   * reads those of every simulator and writes them all back with one added, so two at once can drop each other's.
   */
  settingsTurn?: (write: () => Promise<void>) => Promise<void>;
}

export interface HygieneStepCheck {
  step: HygieneStepName;
  wanted: string;
  got: string;
  ok: boolean;
  unconfirmed?: string;
}

export interface HygieneCheck {
  udid: string;
  ok: boolean;
  steps: HygieneStepCheck[];
}

export interface HygieneStepReport {
  step: HygieneStepName;
  wanted: string;
  before: string;
  after: string;
  changed: boolean;
  ok: boolean;
  tries?: string;
  error?: string;
  unconfirmed?: string;
}

export interface HygieneReport {
  udid: string;
  changed: boolean;
  steps: HygieneStepReport[];
}

export class HygieneError extends DeviceStateError {
  override name = 'HygieneError';
  readonly report: HygieneReport;

  constructor(report: HygieneReport) {
    const failed = report.steps.filter(step => !step.ok);
    super(
      `capture hygiene did not take on ${report.udid}: ${failed
        .map(
          step =>
            `${step.step} reads back ${step.after}, not ${step.wanted}${step.tries ? ` ${step.tries}` : ''}${step.error ? ` (${step.error})` : ''}`,
        )
        .join('; ')}`,
    );
    this.report = report;
  }
}

interface Step<T> {
  name: HygieneStepName;
  wanted: string;
  read(): Promise<T | undefined>;
  matches(value: T | undefined): boolean;
  format(value: T | undefined): string;
  apply(): Promise<void>;
  readBack(): Promise<T | undefined>;
  tries?(): string;
  unheard?: string;
}

export function sameCoordinate(a: Coordinate | undefined, b: Coordinate): boolean {
  return (
    a !== undefined &&
    Math.abs(a.latitude - b.latitude) <= COORDINATE_TOLERANCE &&
    Math.abs(a.longitude - b.longitude) <= COORDINATE_TOLERANCE
  );
}

/** simctl reads the pinned time back as `09:41` on some Macs and `9:41` on others. */
function sameField(key: string, got: string | undefined, wanted: string): boolean {
  if (key !== 'Time') return got === wanted;
  return got?.replace(/^0(?=\d:)/, '') === wanted.replace(/^0(?=\d:)/, '');
}

export function statusBarPinned(fields: StatusBarFields | undefined): boolean {
  return (
    fields !== undefined && Object.entries(STATUS_BAR_PIN_FIELDS).every(([key, value]) => sameField(key, fields[key], value))
  );
}

function formatStatusBar(fields: StatusBarFields | undefined): string {
  const entries = Object.entries(fields ?? {});
  return entries.length === 0 ? 'no overrides' : entries.map(([key, value]) => `${key} ${value}`).join(', ');
}

function formatWindow(ms: number): string {
  return ms % 60_000 === 0 ? `${String(ms / 60_000)} min` : `${String(Math.round(ms / 1000))} s`;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function readLocation(
  tools: SimTools,
  udid: string,
  lookbackMs = LOCATION_FRESH_MS,
): Promise<Coordinate | undefined> {
  return tools.readLocation(udid, new Date(tools.now().getTime() - lookbackMs));
}

function locationStep(tools: SimTools, udid: string, options: HygieneOptions): Step<Coordinate> {
  const location = options.location ?? DEFAULT_FIXTURE_LOCATION;
  const attempts = options.locationReadAttempts ?? 8;
  const pollMs = options.locationPollMs ?? 1000;
  const setAttempts = options.locationSetAttempts ?? 3;

  let locationSetAt = tools.now();
  let sets = 0;
  return {
    name: 'location',
    wanted: formatCoordinate(location),
    read: () => readLocation(tools, udid, options.locationLookbackMs),
    matches: value => sameCoordinate(value, location),
    format: value => (value ? formatCoordinate(value) : 'nothing'),
    async apply() {
      locationSetAt = tools.now();
      sets = 1;
      await tools.setLocation(udid, location);
    },
    async readBack() {
      let got: Coordinate | undefined;
      for (;;) {
        for (let attempt = 0; attempt < attempts; attempt += 1) {
          await tools.sleep(pollMs);
          got = await tools.readLocation(udid, locationSetAt);
          if (sameCoordinate(got, location)) return got;
        }
        if (sets >= setAttempts) return got;
        sets += 1;
        await tools.setLocation(udid, location);
      }
    },
    tries: () =>
      `after setting it ${String(sets)} time${sets === 1 ? '' : 's'} over ${String(Math.round((tools.now().getTime() - locationSetAt.getTime()) / 1000))} s`,
    unheard: LOCATION_UNHEARD,
  };
}

function steps(tools: SimTools, udid: string, options: HygieneOptions): Step<unknown>[] {
  const { appearance = DEFAULT_APPEARANCE, settingsTurn = write => write() } = options;

  const keyboardStep: Step<boolean> = {
    name: 'keyboard',
    wanted: 'hardware keyboard disconnected',
    read: () => tools.readHardwareKeyboard(udid),
    matches: value => value === false,
    format: value =>
      value === undefined
        ? 'no per-device setting (inherits the host)'
        : `hardware keyboard ${value ? 'connected' : 'disconnected'}`,
    apply: () => settingsTurn(() => tools.writeHardwareKeyboard(udid, false)),
    readBack: () => tools.readHardwareKeyboard(udid),
  };

  const keyboardIntroStep: Step<boolean> = {
    name: 'keyboard-intro',
    wanted: 'slide-to-type intro marked shown',
    read: () => tools.readKeyboardIntroShown(udid),
    matches: value => value === true,
    format: value => `slide-to-type intro ${value ? 'marked shown' : 'not shown yet'}`,
    apply: () => tools.writeKeyboardIntroShown(udid, true),
    readBack: () => tools.readKeyboardIntroShown(udid),
  };

  const statusBarStep: Step<StatusBarFields> = {
    name: 'status-bar',
    wanted: formatStatusBar(STATUS_BAR_PIN_FIELDS),
    read: () => tools.readStatusBar(udid),
    matches: statusBarPinned,
    format: formatStatusBar,
    apply: () => tools.overrideStatusBar(udid, STATUS_BAR_PIN_FLAGS),
    readBack: () => tools.readStatusBar(udid),
  };

  const appearanceStep: Step<string> = {
    name: 'appearance',
    wanted: appearance,
    read: () => tools.readAppearance(udid),
    matches: value => value === appearance,
    format: value => value ?? 'nothing',
    apply: () => tools.setAppearance(udid, appearance),
    readBack: () => tools.readAppearance(udid),
  };

  return [locationStep(tools, udid, options), keyboardStep, keyboardIntroStep, statusBarStep, appearanceStep] as Step<unknown>[];
}

export async function checkHygiene(tools: SimTools, udid: string, options: HygieneOptions = {}): Promise<HygieneCheck> {
  await requireBooted(tools, udid);
  const checks: HygieneStepCheck[] = [];
  const lookbackMs = options.locationLookbackMs ?? LOCATION_HEARD_MS;
  for (const step of steps(tools, udid, { ...options, locationLookbackMs: lookbackMs })) {
    try {
      const got = await step.read();
      const unheard = got === undefined ? step.unheard : undefined;
      checks.push({
        step: step.name,
        wanted: step.wanted,
        got: step.format(got),
        ok: step.matches(got) || unheard !== undefined,
        ...(unheard ? { unconfirmed: `nothing read back in the last ${formatWindow(lookbackMs)}; ${unheard}` } : {}),
      });
    } catch (error) {
      checks.push({ step: step.name, wanted: step.wanted, got: `unreadable (${message(error)})`, ok: false });
    }
  }
  return { udid, ok: checks.every(check => check.ok), steps: checks };
}

async function applyStep<T>(step: Step<T>, always: boolean): Promise<HygieneStepReport> {
  let before = 'unread';
  try {
    if (!always) {
      const current = await step.read();
      before = step.format(current);
      if (step.matches(current)) {
        return { step: step.name, wanted: step.wanted, before, after: before, changed: false, ok: true };
      }
    }
    await step.apply();
    const after = await step.readBack();
    const unheard = after === undefined ? step.unheard : undefined;
    const ok = step.matches(after) || unheard !== undefined;
    const tries = step.tries?.();
    return {
      step: step.name,
      wanted: step.wanted,
      before,
      after: step.format(after),
      changed: true,
      ok,
      ...(!ok && tries ? { tries } : {}),
      ...(unheard ? { unconfirmed: `nothing read back${tries ? ` ${tries}` : ''}; ${unheard}` } : {}),
    };
  } catch (error) {
    return { step: step.name, wanted: step.wanted, before, after: 'unread', changed: false, ok: false, error: message(error) };
  }
}

export async function applyHygiene(tools: SimTools, udid: string, options: HygieneOptions = {}): Promise<HygieneReport> {
  await requireBooted(tools, udid);
  const reports: HygieneStepReport[] = [];
  for (const step of steps(tools, udid, options)) reports.push(await applyStep(step, false));
  const report: HygieneReport = { udid, changed: reports.some(step => step.changed), steps: reports };
  if (reports.some(step => !step.ok)) throw new HygieneError(report);
  return report;
}

/** Sets the hygiene location and reads it back as `applyHygiene` does, whatever location the simulator reports now. */
export async function setHygieneLocation(
  tools: SimTools,
  udid: string,
  options: HygieneOptions = {},
): Promise<HygieneStepReport> {
  await requireBooted(tools, udid);
  const report = await applyStep(locationStep(tools, udid, options), true);
  if (!report.ok) throw new HygieneError({ udid, changed: report.changed, steps: [report] });
  return report;
}

/**
 * Whether the simulated location is off because an XCTest session ended: the last stop or start in `events` is a stop
 * logged within a second of a session's end. A stop with no session's end beside it, as `simctl location clear` makes, and
 * a stop followed by a start, as `simctl location set` makes, say no.
 */
export function stoppedByTestSession(events: readonly LocationSimulationEvent[]): boolean {
  const last = events.findLast(event => event.kind !== 'test-session-ended');
  if (last?.kind !== 'stopped') return false;
  return events.some(
    event => event.kind === 'test-session-ended' && Math.abs(event.at.getTime() - last.at.getTime()) <= SESSION_STOP_MS,
  );
}
