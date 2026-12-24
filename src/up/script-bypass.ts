import fs from 'node:fs';
import path from 'node:path';
import { packageManagerOf } from '../agents/package.ts';
import type { Platform } from '../devices/backend.ts';
import { DEVICE_NOUN } from '../devices/backend.ts';
import { laneVariables, ONE_APPS, portVariable, servicePortVariable } from '../hooks/env.ts';
import { CLI, CONFIG_FILE, envName, TOOL } from '../name.ts';
import { aimsOfCommand } from '../plugin/aims.ts';
import { splitCommands, type Word } from '../plugin/shell.ts';
import type { ProjectConfig } from '../project/config.ts';
import { hasPhoneApp } from '../project/config.ts';
import { WEB_PLATFORM } from '../project/schema.ts';
import { shellQuote } from '../registry/format.ts';
import type { LaneScreen } from '../registry/screens.ts';
import type { LaneInfo } from '../registry/types.ts';
import { namedOption } from './aim.ts';
import { SCRIPT_CHECK, type DoctorCheck } from './doctor.ts';
import { inside, lanePackages, mayStartServer, type LanePackage, type PackageScript } from './lane-packages.ts';
import { MAESTRO_VALUE_OPTIONS } from './maestro-env.ts';
import {
  ASSIGNMENT,
  COMBINERS,
  optionValue,
  PACKAGE_MANAGERS,
  packageCall,
  programName,
  shellScript,
  SHELLS,
  wrappedAt,
} from './script-words.ts';
import { readCommand } from './test-command.ts';

const DEVICE = envName('DEVICE');
const MAX_DEPTH = 8;

/** An address on this machine with its port written out, and the option or variable name written before it. */
const ADDRESS = /^([^\s$:]*[=,])?((?:https?:\/\/)?(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]):(\d{2,5}))(?![\d.])/i;
/** The names under which a script hands Playwright, Cypress or WebdriverIO the app to open. */
const URL_VARIABLE = /^((PLAYWRIGHT|CYPRESS|WDIO|E2E|TEST)_)*(BASE_?)?URL$/i;
/** curl's options that take no value, so the word after one can be the address it opens. */
const CURL_FLAG = /^(-[fgiIkLNsSvO46]+|--(fail|silent|show-error|location|head|include|insecure|verbose|compressed|url))$/;
/** `expo start`'s options that open the app on a device. */
const EXPO_OPENS: Record<string, Platform> = { '-i': 'ios', '--ios': 'ios', '-a': 'android', '--android': 'android' };
const MAESTRO_ON_DEVICE = new Set(['test', 'hierarchy', 'record', 'studio']);
/** A simulator or emulator by name, serial or UDID. Any other name may be a phone's. */
const SIMULATED = /^(iPhone \d|emulator-\d|[\dA-F]{8}(-[\dA-F]{4}){3}-)/i;

interface Place {
  file: string;
  line: number;
}

/** Words of a script that go around the lane even under `exec`. */
interface Bypass extends Place {
  reaches: string;
  /** What to change in the script; null when something else runs in its place. */
  change: string | null;
  run: string;
}

interface Source extends Place {
  text: string;
  conditional: boolean;
  /** Every command stands on `line`, as those of a script in package.json do. */
  oneLine: boolean;
}

interface Scope {
  /** Null once a `cd` went somewhere the script alone doesn't show. */
  cwd: string | null;
  /** The variables the script sets, null for a value it alone doesn't show, over the lane's. */
  env: Map<string, string | null>;
  /** Where the script set each variable. */
  set: Map<string, Place>;
  exported: Set<string>;
  /** Inside an `agentlane exec` the script starts. */
  inLane: boolean;
}

/** A phone of the lane: the name `--on` takes, and the ids a script can name it by. */
interface Phone {
  name: string;
  platform: Platform;
  ids: readonly string[];
}

/** What the scripts are judged against. */
interface Site {
  config: ProjectConfig;
  lane: LaneInfo;
  phones: readonly Phone[];
  vars: Readonly<Record<string, string>>;
  usualPorts: ReadonlyMap<number, string>;
  /** The folder doctor runs in, where the commands it prints run too. */
  cwd: string;
}

function childOf(scope: Scope): Scope {
  return { ...scope, env: new Map(scope.env), set: new Map(scope.set), exported: new Set(scope.exported) };
}

function keeping(use: string, old: string): string {
  return `use ${use} there, keeping ${old} as the default when it isn't set`;
}

class ScriptReading {
  readonly found: Bypass[] = [];
  /** The platform of the device it drives, when it needs only `exec` to drive the lane's. */
  needsExec: Platform | null = null;
  private readonly site: Site;
  private readonly pkg: LanePackage;
  private readonly script: PackageScript;
  private readonly files = new Set<string>();

  constructor(site: Site, pkg: LanePackage, script: PackageScript) {
    this.site = site;
    this.pkg = pkg;
    this.script = script;
    const env = new Map(Object.entries(site.vars));
    const scope: Scope = { cwd: pkg.dir, env, set: new Map(), exported: new Set(), inLane: false };
    const { text, line } = script;
    this.text({ file: this.relative(pkg.file), line, text, conditional: false, oneLine: true }, scope, 0);
  }

  /** The command that runs this script in the lane, on a device of `platform` where it needs one. */
  execCommand(platform: Platform | null): string {
    const { manager } = packageManagerOf(this.pkg.dir, this.site.lane.worktree, {});
    const run = `${manager} run ${shellQuote(this.script.name)}`;
    const to = path.relative(this.site.cwd, this.pkg.dir);
    return this.command(platform, 'exec', to === '' ? run : `sh -c ${shellQuote(`cd ${shellQuote(to)} && ${run}`)}`);
  }

  private command(platform: Platform | null, verb: 'up' | 'exec', run: string | null): string {
    const add = platform !== null && !hasPhoneApp(this.site.config) ? `add the app to ${CONFIG_FILE}, then ` : '';
    return `${add}run ${CLI} ${verb}${platform === null ? '' : this.aimedAt(platform, verb)}${run === null ? '' : ` -- ${run}`}`;
  }

  /** The option that aims a command at the lane's phone of `platform`: none where it needs none, and one that adds it where there is none. */
  private aimedAt(platform: Platform, verb: 'up' | 'exec'): string {
    const { phones } = this.site;
    const phone = phones.find(p => p.platform === platform);
    if (!phone) return ` --platform ${platform}`;
    if (phones.length === 1) return '';
    return verb === 'exec' ? ` --on ${phone.name}` : namedOption(phone);
  }

  private holds(device: string): boolean {
    return this.site.phones.some(({ ids }) => ids.includes(device));
  }

  private relative(file: string): string {
    return path.relative(this.site.lane.worktree, file);
  }

  private text(source: Source, scope: Scope, depth: number): void {
    if (depth > MAX_DEPTH) return;
    for (const { words, line, conditional } of splitCommands(source.text)) {
      const at = { file: source.file, line: source.oneLine ? source.line : source.line + line };
      this.words(words, at, source.conditional || conditional, scope, depth);
    }
  }

  private file(word: string, shell: boolean, conditional: boolean, scope: Scope, depth: number): void {
    if (scope.cwd === null || word.includes('$')) return;
    const file = path.resolve(scope.cwd, word);
    if (!inside(file, this.site.lane.worktree)) return;
    const text = this.files.has(file) ? null : shellScript(file, shell);
    if (text === null) return;
    this.files.add(file);
    this.text({ file: this.relative(file), line: 1, text, conditional, oneLine: false }, scope, depth + 1);
  }

  /** The word with the variables whose values are known written out, and where the script set the last of them. */
  private expand(word: Word, scope: Scope): Word & { set?: Place } {
    if (word.literal) return word;
    let set: Place | undefined;
    const text = word.text.replace(/\$(?:\{(\w+)\}|(\w+))/g, (whole, braced?: string, bare?: string) => {
      const name = braced ?? bare ?? '';
      const value = scope.env.get(name);
      if (typeof value !== 'string') return whole;
      set = scope.set.get(name) ?? set;
      return value;
    });
    return { text, literal: !text.includes('$'), ...(set === undefined ? {} : { set }) };
  }

  private assign(word: Word, at: Place, conditional: boolean, exported: boolean, scope: Scope): boolean {
    const [, name, value] = ASSIGNMENT.exec(word.text) ?? [];
    if (name === undefined || value === undefined) return false;
    scope.env.set(name, word.literal && !conditional ? value : null);
    scope.set.set(name, at);
    if (exported) scope.exported.add(name);
    return true;
  }

  private words(raw: readonly Word[], at: Place, conditional: boolean, outer: Scope, depth: number): void {
    if (depth > MAX_DEPTH) return;
    const all = raw.map(word => this.expand(word, outer));
    const from = all.findIndex(word => !ASSIGNMENT.test(word.text));
    if (from < 0) {
      for (const word of all) this.assign(word, at, conditional, false, outer);
      return;
    }
    const scope = childOf(outer);
    for (const word of all.slice(0, from)) this.assign(word, at, conditional, true, scope);
    const words = all.slice(from);
    const [first = '', ...args] = words.map(w => w.text);
    const program = programName(first);
    const inline = (text: string) => {
      this.text({ ...at, text, conditional, oneLine: true }, scope, depth + 1);
    };

    if (program === 'export') {
      for (const word of words.slice(1)) if (!this.assign(word, at, conditional, true, outer)) outer.exported.add(word.text);
      return;
    }
    if (program === 'cd') {
      const [, to] = words;
      outer.cwd = to?.literal && outer.cwd !== null && !to.text.startsWith('-') ? path.resolve(outer.cwd, to.text) : null;
      return;
    }
    if (program === '.' || program === 'source') {
      this.file(args[0] ?? '$', true, conditional, outer, depth);
      return;
    }
    const wrapped = wrappedAt(program, args) ?? this.packageProgram(program, args);
    if (wrapped !== null) {
      for (const word of words.slice(1, wrapped + 1)) this.assign(word, at, conditional, true, scope);
      this.words(words.slice(wrapped + 1), at, conditional, { ...scope, inLane: scope.inLane || program === TOOL }, depth + 1);
      return;
    }
    if (SHELLS.has(program)) {
      const c = args.findIndex(arg => /^-\w*c$/.test(arg));
      const file = args.find(arg => !arg.startsWith('-'));
      if (c >= 0) inline(args[c + 1] ?? '');
      else if (file !== undefined) this.file(file, true, conditional, scope, depth);
      return;
    }
    if (COMBINERS.has(program)) for (const arg of args) if (/\s/.test(arg)) inline(arg);
    if (/[./]/.test(first) && !first.includes('node_modules')) this.file(first, false, conditional, scope, depth);
    if (conditional || (scope.cwd !== null && !inside(scope.cwd, this.site.lane.worktree))) return;
    this.maestro(first, args, at, scope);
    this.ownDevice(program, args, at);
    this.deviceTools(words, at, scope);
    this.addresses(program, words, at, scope);
  }

  /** Where the program a package manager runs starts in its arguments; null when it runs a script, which is read on its own. */
  private packageProgram(program: string, args: readonly string[]): number | null {
    if (!PACKAGE_MANAGERS.has(program)) return null;
    const { at, verb } = packageCall(program, args);
    const script = verb === 'run' || program === 'npm' || this.pkg.scripts.some(s => s.name === args[at]);
    return at < args.length && (verb === 'exec' || !script) ? at : null;
  }

  private add({ file, line }: Place, reaches: string, change: string | null, run: string): void {
    if (this.found.some(f => f.file === file && f.line === line && f.reaches === reaches)) return;
    this.found.push({ file, line, reaches, change, run });
  }

  private maestro(first: string, args: readonly string[], at: Place, scope: Scope): void {
    const { config, lane } = this.site;
    const platform = lane.device?.platform ?? config.baseApp?.platform;
    if (path.basename(first) !== 'maestro' || platform === undefined || !config.driver) return;
    let sub = 0;
    while (args[sub]?.startsWith('-')) sub += MAESTRO_VALUE_OPTIONS.includes(args[sub] ?? '') ? 2 : 1;
    if (!MAESTRO_ON_DEVICE.has(args[sub] ?? '') || optionValue(args, ['-p', '--platform']) === 'web') return;
    const named = optionValue(args, ['--device', '--udid']);
    if (named !== null) {
      if (this.isAnother(named))
        this.add(at, `aims maestro at ${named}, not at this lane's device`, keeping(DEVICE, named), this.execCommand(platform));
    } else if (first.includes('/') && !first.includes('node_modules')) {
      const reaches = `runs ${first}, which is not the lane's maestro and drives whichever device it finds`;
      const change = `call plain maestro there when ${DEVICE} is set, keeping ${first} for when it isn't`;
      this.add(at, reaches, change, this.execCommand(platform));
    } else if (!scope.inLane) this.needsExec = platform;
  }

  /** Whether a device a script names is a simulator or emulator the lane doesn't hold. `simulated` when it can be no phone. */
  private isAnother(device: string, simulated = false): boolean {
    return (simulated ? /^[^$]+$/ : SIMULATED).test(device) && !this.holds(device);
  }

  /** `expo run:ios` and the commands like it, which build the app and pick a simulator or emulator themselves. */
  private ownDevice(program: string, args: readonly string[], at: Place): void {
    const [sub = ''] = args;
    if (program === 'xcodebuild' && args.some(arg => /^test(-without-building)?$/.test(arg))) {
      const [, named, name] = /Simulator.*,\s*((?:name|id)=([^,$]+))/.exec(optionValue(args, ['-destination']) ?? '') ?? [];
      if (named === undefined || (name !== undefined && this.holds(name))) return;
      const reaches = `runs xcodebuild's tests on the simulator ${named}, not on this lane's`;
      this.add(at, reaches, keeping(`id=${DEVICE}`, named), this.execCommand('ios'));
      return;
    }
    const runs = /^(?:expo run:|(?:react-native|rnc-cli) run-)(ios|android)$/.exec(`${program} ${sub}`)?.[1];
    const opens = program === 'expo' && /^(start$|-)/.test(sub) ? args.find(arg => arg in EXPO_OPENS) : undefined;
    const platform = opens === undefined ? (runs as Platform | undefined) : EXPO_OPENS[opens];
    if (platform === undefined || args.some(arg => ['--list-devices', '--interactive'].includes(arg))) return;
    const device = opens === undefined ? optionValue(args, ['-d', '--device', '--udid', '--deviceId']) : null;
    const simulator = opens === undefined ? optionValue(args, ['--simulator']) : null;
    const named = device ?? simulator;
    if (named !== null && !this.isAnother(named, device === null)) return;
    const which = named === null ? `picks ${DEVICE_NOUN[platform]} of its own` : `picks ${named}, not this lane's device`;
    const run = `${this.command(platform, 'up', null)} instead, which opens the app on this lane's device`;
    this.add(at, `runs ${program} ${sub}${opens === undefined || opens === sub ? '' : ` ${opens}`}, which ${which}`, null, run);
  }

  /** `simctl ... booted`, and `adb` with no device or an emulator's serial written out. */
  private deviceTools(words: readonly Word[], at: Place, scope: Scope): void {
    if (scope.env.get('ANDROID_SERIAL') === null) return;
    const env = Object.fromEntries([...scope.env].filter((entry): entry is [string, string] => entry[1] !== null));
    for (const { aim } of aimsOfCommand(words, env, scope.cwd)) {
      if (aim.kind === 'booted') {
        const reaches = 'aims simctl at "booted", whichever simulator that is';
        this.add(at, reaches, keeping(DEVICE, 'booted'), this.execCommand('ios'));
      } else if (aim.kind === 'unselected') {
        const picks = words[1]?.text ?? '';
        if (picks === '-e' || picks === '-t')
          this.add(
            at,
            `runs adb ${picks}, which passes over the lane's device`,
            keeping(`-s ${DEVICE}`, picks),
            this.execCommand('android'),
          );
        else if (!scope.inLane && hasPhoneApp(this.site.config)) this.needsExec = 'android';
      } else if (aim.kind === 'device' && aim.platform === 'android' && this.isAnother(aim.ref)) {
        const reaches = `aims adb at ${aim.ref}, not at this lane's emulator`;
        this.add(at, reaches, keeping(DEVICE, aim.ref), this.execCommand('android'));
      }
    }
  }

  /** The fixed addresses a command opens itself, or a test run it starts is given to open. */
  private addresses(program: string, words: readonly (Word & { set?: Place })[], at: Place, scope: Scope): void {
    const [sub = ''] = words.slice(1).map(w => w.text);
    const opensAny = program === 'curl' || (program === 'playwright' && /^(open|codegen|screenshot|pdf)$/.test(sub));
    const opensBase = program === 'wdio' || (program === 'cypress' && /^(run|open)$/.test(sub));
    for (const [i, word] of words.entries()) {
      const before = words[i - 1]?.text ?? '';
      const option = ADDRESS.exec(word.text)?.[1];
      const opened =
        option === undefined
          ? (opensAny && (!before.startsWith('-') || (program === 'curl' && CURL_FLAG.test(before)))) ||
            (opensBase && /^--?base-?url$/i.test(before))
          : opensBase && /(^|[-,=])base-?url=$/i.test(option);
      if (opened) this.address(word.text, 'opens', word.set ?? at);
    }
    const given = [...scope.exported].filter(name => URL_VARIABLE.test(name) && ADDRESS.test(scope.env.get(name) ?? ''));
    if (given.length === 0) return;
    const command = words.map(w => w.text);
    const { playwright, unreadable } = readCommand(command, scope.cwd ?? this.pkg.dir);
    if (!playwright && !unreadable.some(runner => runner === 'Cypress' || runner === 'WebdriverIO')) return;
    for (const name of given) this.address(scope.env.get(name) ?? '', `sets ${name} to`, scope.set.get(name) ?? at);
  }

  /**
   * Reports an address whose port is where one of the lane's services listens outside a lane, unless the script may have
   * started a server there itself. Any other port may be a server the lanes share, a tool's, or another project's.
   */
  private address(text: string, does: string, at: Place): void {
    const [, , address = '', port = ''] = ADDRESS.exec(text) ?? [];
    const { config, lane, usualPorts, vars } = this.site;
    const service = usualPorts.get(Number(port)) ?? '';
    const ofOneApp = config.apps.length > 0 && ONE_APPS.includes(portVariable(service));
    const variable = ofOneApp ? servicePortVariable(service) : portVariable(service);
    if (!(variable in vars) || lane.ports.some(p => p.port === Number(port))) return;
    if (config.shared.some(s => [s.start, s.stop, s.ready].some(run => new RegExp(`\\b${port}\\b`).test(run)))) return;
    if (mayStartServer(this.pkg.dir, this.script.name, lane.worktree)) return;
    const reaches = `${does} ${address}, a fixed address that isn't this lane's`;
    this.add(at, reaches, keeping(`${variable} for the port`, port), this.execCommand(null));
  }
}

/** The places of a script's bypasses in a few words: `scripts/e2e.sh:4, 9`. */
function placesOf(found: readonly Bypass[]): string {
  const files = [...new Set(found.map(f => f.file))];
  return files.map(file => `${file}:${found.flatMap(f => (f.file === file ? [String(f.line)] : [])).join(', ')}`).join(' and ');
}

function warning(name: string, found: readonly Bypass[], also: readonly string[]): DoctorCheck {
  const reached = [...new Set(found.map(f => f.reaches))];
  const parts = reached.map(reaches => `${placesOf(found.filter(f => f.reaches === reaches))} ${reaches}`);
  const others = also.length === 0 ? '' : `; ${also.join(', ')} ${also.length === 1 ? 'runs' : 'run'} it too`;
  const steps = [...new Set([...found.flatMap(f => f.change ?? []), ...found.map(f => f.run)])];
  return {
    name: `${SCRIPT_CHECK}${name}`,
    ok: true,
    warning: true,
    detail: `${parts.join('; ')}${others}`,
    fix: steps.join(', then '),
  };
}

/**
 * A warning for each package script that reaches a server or device outside the lane even under `exec`, for the project's
 * package and the workspace packages the lane's services run, and one line for those that only need `exec`. The commands
 * they print work from `from`, the folder doctor runs in. `screens` are the phones and browsers of the lane.
 */
export function scriptChecks(
  env: NodeJS.ProcessEnv,
  from: string,
  config: ProjectConfig,
  lane: LaneInfo,
  screens: readonly LaneScreen[],
): DoctorCheck[] {
  if (config.platform === null) return [];
  const { HOME } = env;
  const cwd = fs.realpathSync(from);
  const vars = { ...laneVariables(lane, config, null), ...(HOME === undefined ? {} : { HOME }) };
  const { packages, usualPorts } = lanePackages(config, lane.worktree);
  const phones = screens.flatMap(({ name, platform, row: { device } }): Phone[] =>
    platform === WEB_PLATFORM
      ? []
      : [{ name, platform, ids: device ? [device.id, device.name, device.serial ?? device.id] : [] }],
  );
  const site: Site = { config, lane, phones, vars, usualPorts, cwd };
  const around = new Map<string, { name: string; found: Bypass[]; also: string[] }>();
  const needExec = new Map<string, { run: string; also: string[] }>();
  for (const pkg of packages) {
    for (const script of pkg.scripts) {
      const { name } = script;
      const reading = new ScriptReading(site, pkg, script);
      const { found, needsExec } = reading;
      if (found.length > 0) {
        const key = JSON.stringify(found.map(f => [f.file, f.line, f.reaches]));
        const same = around.get(key);
        if (same) same.also.push(name);
        else around.set(key, { name, found, also: [] });
      } else if (needsExec !== null) {
        const key = `${pkg.dir} ${needsExec}`;
        const same = needExec.get(key);
        if (same) same.also.push(name);
        else needExec.set(key, { run: reading.execCommand(needsExec), also: [] });
      }
    }
  }
  const checks = [...around.values()].map(({ name, found, also }) => warning(name, found, also));
  if (needExec.size === 0) return checks;
  const runs = [...needExec.values()].map(({ run, also }) =>
    also.length === 0 ? run : `${run}, and ${also.join(', ')} the same way`,
  );
  const detail = `under exec they use this lane's: ${runs.join('; ')}`;
  return [...checks, { name: 'scripts that drive a device', ok: true, detail, fix: '' }];
}
