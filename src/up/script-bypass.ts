import path from 'node:path';
import { packageManagerOf } from '../agents/package.ts';
import type { Platform } from '../devices/backend.ts';
import { DEVICE_NOUN } from '../devices/backend.ts';
import { laneVariables, portVariable } from '../hooks/env.ts';
import { CLI, CONFIG_FILE, envName, TOOL } from '../name.ts';
import { aimsOfCommand } from '../plugin/aims.ts';
import { splitCommands, type Word } from '../plugin/shell.ts';
import type { ProjectConfig } from '../project/config.ts';
import { shellQuote } from '../registry/format.ts';
import type { LaneInfo } from '../registry/types.ts';
import { SCRIPT_CHECK, type DoctorCheck } from './doctor.ts';
import { splitExecArgs } from './exec-args.ts';
import { inside, lanePackages, type LanePackage, type PackageScript } from './lane-packages.ts';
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

const DEVICE = `"$${envName('DEVICE')}"`;
const MAX_DEPTH = 8;

/** An address on this machine with its port written out, alone, after `--option=` or in a list. */
const ADDRESS =
  /^(?:[^\s$:]*[=,])?((?:(https?(?:-get)?|wss?):\/\/|tcp:(?:\/\/)?)?(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]):(\d{2,5}))(?![\d.])/i;
/** Programs that open the addresses they are given. */
const CLIENTS = new Set([
  ...['curl', 'wget', 'http', 'https', 'xh', 'open', 'xdg-open', 'open-cli', 'wait-on', 'start-server-and-test', 'start-test'],
  ...['server-test', 'lighthouse', 'lhci', 'unlighthouse', 'pa11y', 'pa11y-ci', 'autocannon', 'artillery', 'ab', 'wrk', 'hey'],
  ...['oha', 'k6', 'newman', 'hurl', 'stripe', 'playwright', 'playwright-cli', 'agent-browser', 'cypress'],
]);
/** Programs that only print, compare or search for the addresses they are given. */
const PRINTERS = new Set(['echo', 'printf', 'test', '[', '[[', ':', 'grep', 'rg', 'sed', 'awk', 'set', 'cat', 'git', 'true']);
/** Programs whose arguments run in a container or on another machine, where localhost is not this one. */
const AWAY = new Set(['docker', 'docker-compose', 'podman', 'podman-compose', 'kubectl', 'ssh']);
/** `expo start`'s options that open the app on a device. */
const EXPO_OPENS: Record<string, Platform> = { '-i': 'ios', '--ios': 'ios', '-a': 'android', '--android': 'android' };
const TEST_NAME = /(^|[^a-z])(e2e|tests?|specs?|smoke|integration|acceptance|verify)([^a-z]|$)/i;
const INTERPRETERS = /^(node|tsx|ts-node|bun|deno|python3?|ruby)$/;
const MAESTRO_ON_DEVICE = new Set(['test', 'hierarchy', 'record', 'studio']);

/** A script's words that go around the lane: where, what they reach, and what to do about it. */
interface Bypass {
  file: string;
  line: number;
  reaches: string;
  /** What to write instead; null when the script needs no change. */
  change: string | null;
  /** What to run then, or in the script's place. */
  run: string;
  /** Whether the script does right as it stands once `exec` runs it. */
  needsExec: boolean;
}

interface Place {
  file: string;
  line: number;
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

/** What the scripts are judged against. */
interface Site {
  config: ProjectConfig;
  lane: LaneInfo;
  vars: Readonly<Record<string, string>>;
  usualPorts: ReadonlyMap<number, string>;
}

function childOf(scope: Scope): Scope {
  return { ...scope, env: new Map(scope.env), set: new Map(scope.set), exported: new Set(scope.exported) };
}

/** Whether what a script opens on `port` is a server it starts there itself. */
function startsOwnServer(texts: readonly string[], port: string): boolean {
  const given = new RegExp(`(--?[\\w-]*port[ =]|(^|\\s)-p[ =]?|\\b\\w*PORT=)["']?${port}\\b`);
  return texts.some(text => given.test(text));
}

/** Whether a command runs its own shell script again under `agentlane exec`, as one does when it finds itself outside a lane. */
function startsAgainInLane(words: readonly Word[]): boolean {
  const texts = words.map(w => w.text);
  const at = texts.findIndex(text => programName(text) === TOOL);
  return at >= 0 && texts[at + 1] === 'exec' && texts.includes('$0');
}

class ScriptReading {
  readonly found: Bypass[] = [];
  /** The package's scripts this one runs under `agentlane exec`. */
  readonly runsInLane = new Set<string>();
  private readonly site: Site;
  private readonly pkg: LanePackage;
  private readonly script: PackageScript;
  private readonly texts: string[] = [];
  private readonly files = new Set<string>();

  constructor(site: Site, pkg: LanePackage, script: PackageScript) {
    this.site = site;
    this.pkg = pkg;
    this.script = script;
    const scope: Scope = {
      cwd: pkg.dir,
      env: new Map(Object.entries(site.vars)),
      set: new Map(),
      exported: new Set(),
      inLane: false,
    };
    const { text, line } = script;
    this.text({ file: this.relative(pkg.file), line, text, conditional: false, oneLine: true }, scope, 0);
  }

  private relative(file: string): string {
    return path.relative(this.site.lane.worktree, file);
  }

  private text(source: Source, scope: Scope, depth: number): void {
    if (depth > MAX_DEPTH) return;
    this.texts.push(source.text);
    const commands = splitCommands(source.text);
    if (commands.some(c => startsAgainInLane(c.words))) scope.inLane = true;
    for (const { words, line, conditional } of commands) {
      const at = { file: source.file, line: source.oneLine ? source.line : source.line + line };
      this.command(words, at, source.conditional || conditional, scope, depth);
    }
    this.texts.pop();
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

  private command(raw: readonly Word[], at: Place, conditional: boolean, outer: Scope, depth: number): void {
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
    const texts = words.map(w => w.text);
    const [first = '', ...args] = texts;
    const program = programName(first);
    const next = (start: number, into: Scope) => {
      this.command(words.slice(start), at, conditional, into, depth + 1);
    };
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
    if (program === TOOL && args[0] === 'exec') {
      const { command } = splitExecArgs(args.slice(1));
      next(words.length - command.length, { ...scope, inLane: true });
      return;
    }
    const wrapped = wrappedAt(program, args);
    if (wrapped !== null) {
      for (const word of words.slice(1, wrapped + 1)) this.assign(word, at, conditional, true, scope);
      next(wrapped + 1, scope);
      return;
    }
    if (SHELLS.has(program)) {
      const c = args.findIndex(arg => /^-\w*c$/.test(arg));
      const file = args.find(arg => !arg.startsWith('-'));
      if (c >= 0) inline(args[c + 1] ?? '');
      else if (file !== undefined) this.file(file, true, conditional, scope, depth);
      if (!conditional) this.addresses(program, words, at, scope);
      return;
    }
    if (COMBINERS.has(program)) for (const arg of args) if (/\s/.test(arg)) inline(arg);
    if (PACKAGE_MANAGERS.has(program)) {
      const inner = this.packageCommand(program, args, scope);
      if (inner !== null) {
        next(inner + 1, scope);
        return;
      }
    }
    if (/[./]/.test(first) && !first.includes('node_modules')) this.file(first, false, conditional, scope, depth);
    if (conditional || (scope.cwd !== null && !inside(scope.cwd, this.site.lane.worktree))) return;
    this.maestro(first, args, at, scope);
    this.ownDevice(program, args, at);
    this.deviceTools(words, args, at, scope);
    this.addresses(program, words, at, scope);
  }

  /** Where the program a package manager runs starts in its arguments; null when it runs a script, which is read on its own. */
  private packageCommand(program: string, args: readonly string[], scope: Scope): number | null {
    const { at, verb } = packageCall(args);
    const name = args[at] ?? '';
    const known = verb !== 'exec' && this.pkg.scripts.some(s => s.name === name);
    if (scope.inLane && known) this.runsInLane.add(name);
    if (verb === 'exec') return at;
    return verb === 'run' || known || program === 'npm' || name === '' ? null : at;
  }

  private add(at: Place, reaches: string, change: string | null, run: string, needsExec = false): void {
    if (this.found.some(f => f.file === at.file && f.line === at.line && f.reaches === reaches)) return;
    this.found.push({ file: at.file, line: at.line, reaches, change, run, needsExec });
  }

  /** The command that runs this script in the lane, on a device of `platform` where it needs one. */
  private inLane(platform: Platform | null): string {
    const { lane, config } = this.site;
    const held = lane.device?.platform ?? null;
    const other = platform !== null && held !== platform;
    if (other && !config.baseApp) return `${this.addApp(platform)}, then run ${this.execCommand(platform)}`;
    return `run ${other && held !== null ? `${CLI} release, then ` : ''}${this.execCommand(other ? platform : null)}`;
  }

  private addApp(platform: Platform): string {
    return `add the ${platform === 'ios' ? 'iOS' : 'Android'} app to ${CONFIG_FILE}`;
  }

  private execCommand(platform: Platform | null): string {
    const { manager } = packageManagerOf(this.pkg.dir, this.site.lane.worktree, {});
    const command = `${CLI} exec ${platform === null ? '' : `--platform ${platform} `}-- ${manager} run ${shellQuote(this.script.name)}`;
    return this.pkg.dir === this.site.config.dir ? command : `${command} in ${this.relative(this.pkg.dir) || 'the top folder'}`;
  }

  private maestro(first: string, args: readonly string[], at: Place, scope: Scope): void {
    const { config, lane } = this.site;
    const platform = lane.device?.platform ?? config.baseApp?.platform;
    if (path.basename(first) !== 'maestro' || platform === undefined) return;
    let sub = 0;
    while (args[sub]?.startsWith('-')) sub += MAESTRO_VALUE_OPTIONS.includes(args[sub] ?? '') ? 2 : 1;
    if (!MAESTRO_ON_DEVICE.has(args[sub] ?? '') || optionValue(args, ['-p', '--platform']) === 'web') return;
    const named = optionValue(args, ['--device', '--udid']);
    if (named === null && first.includes('/') && !first.includes('node_modules')) {
      const reaches = `runs ${first}, which is not the lane's maestro and drives whichever device it finds`;
      this.add(at, reaches, 'call it as plain maestro', this.inLane(platform));
    } else if (named === null) {
      if (!scope.inLane)
        this.add(at, 'runs maestro on whichever device it finds, unless exec runs it', null, this.inLane(platform), true);
    } else if (!named.includes('$') && named !== '' && named !== (lane.device?.serial ?? lane.device?.id)) {
      this.add(at, `aims maestro at ${named}, not at this lane's device`, 'drop its --device', this.inLane(platform));
    }
  }

  /** `expo run:ios` and the commands like it, which build the app and pick a simulator or emulator themselves. */
  private ownDevice(program: string, args: readonly string[], at: Place): void {
    let picks: { platform: Platform; words: string; named: string | null } | null = null;
    if (program === 'expo') {
      const [, run] = /^run:(ios|android)$/.exec(args[0] ?? '') ?? [];
      const starts = args[0] === 'start' || args[0]?.startsWith('-') === true;
      const opened = args.find(arg => arg in EXPO_OPENS);
      if (run !== undefined) {
        const named = optionValue(args, ['-d', '--device']);
        picks = { platform: run as Platform, words: `expo run:${run}`, named };
      } else if (starts && opened !== undefined) {
        picks = { platform: EXPO_OPENS[opened] ?? 'ios', words: `expo start ${opened}`, named: null };
      }
    } else if (program === 'react-native' || program === 'rnc-cli') {
      const [, run] = /^run-(ios|android)$/.exec(args[0] ?? '') ?? [];
      if (run === undefined || args.some(arg => ['--list-devices', '--interactive', '-i'].includes(arg))) return;
      if (run === 'ios' && optionValue(args, ['--device', '--destination']) !== null) return;
      const named = optionValue(args, run === 'ios' ? ['--udid', '--simulator'] : ['--device', '--deviceId']);
      picks = { platform: run as Platform, words: `react-native run-${run}`, named };
    } else if (program === 'xcodebuild') {
      if (args.includes('test') || args.includes('test-without-building')) this.xcodebuild(args, at);
      return;
    }
    if (picks === null) return;
    const { platform, words, named } = picks;
    const { config, lane } = this.site;
    const own = lane.device;
    if (named !== null && (named.includes('$') || named === 'generic')) return;
    if (own && named !== null && [own.id, own.serial, own.name].includes(named)) return;
    const noun = DEVICE_NOUN[platform];
    const which = named === null || named === '' ? `picks ${noun} of its own` : `picks ${named}, not this lane's device`;
    const swap = own !== null && own.platform !== platform ? `${CLI} release, then ` : '';
    const asked = config.baseApp?.platform === platform ? '' : ` --platform ${platform}`;
    const up = `${swap}${CLI} up${asked}`;
    const run = config.baseApp ? `run ${up}` : `${this.addApp(platform)}, then run ${up}`;
    this.add(at, `runs ${words}, which ${which}`, null, `${run} instead, which opens the app on this lane's device`);
  }

  private xcodebuild(args: readonly string[], at: Place): void {
    const to = optionValue(args, ['-destination']) ?? '';
    const named = /(?:^|,)\s*(?:name|id)=([^,]+)/.exec(to)?.[1];
    if (!/simulator/i.test(to) || named === undefined || to.includes('$') || named === this.site.lane.device?.id) return;
    const reaches = `runs xcodebuild's tests on the simulator ${named}, not on this lane's`;
    this.add(at, reaches, `pass -destination "platform=iOS Simulator,id=$${envName('DEVICE')}"`, this.inLane('ios'));
  }

  /** `simctl ... booted`, and `adb` with no device or an emulator's serial written out. */
  private deviceTools(words: readonly Word[], args: readonly string[], at: Place, scope: Scope): void {
    if (scope.env.get('ANDROID_SERIAL') === null) return;
    const { lane } = this.site;
    const env = Object.fromEntries([...scope.env].filter((entry): entry is [string, string] => entry[1] !== null));
    for (const { aim } of aimsOfCommand(words, env, scope.cwd)) {
      if (aim.kind === 'booted') {
        const reaches = 'aims simctl at "booted", whichever simulator that is';
        this.add(at, reaches, `write ${DEVICE} in place of booted`, this.inLane('ios'));
      } else if (aim.kind === 'unselected') {
        const picks = ['-e', '-t'].find(option => args[0] === option);
        const reaches = 'runs adb with no device named, so on whichever one it finds';
        if (picks !== undefined)
          this.add(at, `runs adb ${picks}, which passes over the lane's device`, `drop ${picks}`, this.inLane('android'));
        else if (!scope.inLane && this.site.config.baseApp)
          this.add(at, `${reaches}, unless exec runs it`, null, this.inLane('android'), true);
      } else if (aim.kind === 'device' && /^emulator-\d+$/.test(aim.ref) && aim.ref !== lane.device?.serial) {
        this.add(
          at,
          `aims adb at ${aim.ref}, not at this lane's emulator`,
          `write ${DEVICE} in its place`,
          this.inLane('android'),
        );
      }
    }
  }

  private addresses(program: string, words: readonly (Word & { set?: Place })[], at: Place, scope: Scope): void {
    if (PRINTERS.has(program) || AWAY.has(program)) return;
    const args = words.slice(1);
    const given = args.flatMap((word, i) => {
      const address = this.fixedAddress(word.text);
      const bare =
        address !== null && word.text.startsWith(address.text) && address.web && args[i - 1]?.text.startsWith('-') !== true;
      return address === null ? [] : [{ ...address, bare, name: null, at: word.set ?? at }];
    });
    const exported = [...scope.exported].flatMap(name => {
      const address = this.fixedAddress(scope.env.get(name) ?? '');
      return address === null ? [] : [{ ...address, bare: false, name, at: scope.set.get(name) ?? at }];
    });
    const all = [...given, ...exported];
    if (all.length === 0) return;
    const opens = CLIENTS.has(program) || this.runsTests(program, words, scope);
    for (const address of all) {
      if (!opens && !address.bare) continue;
      const what = address.name === null ? `opens ${address.text}` : `sets ${address.name} to ${address.text}`;
      const change = `write \${${portVariable(address.service)}:-${address.port}} in place of ${address.port}`;
      this.add(address.at, `${what}, a fixed address that isn't this lane's`, change, this.inLane(null));
    }
  }

  private runsTests(program: string, words: readonly Word[], scope: Scope): boolean {
    if (INTERPRETERS.test(program) && TEST_NAME.test(this.script.name)) return true;
    const command = words.map(w => w.text);
    const { playwright, unreadable, opaque } = readCommand(command, scope.cwd ?? this.pkg.dir);
    return playwright || unreadable.length > 0 || (opaque !== null && TEST_NAME.test(opaque));
  }

  /**
   * An address with its port written out, when that port is where one of the lane's services listens outside a lane. Any
   * other may be a server the lanes share, a tool, or another project's, which a script is right to open.
   */
  private fixedAddress(text: string): { text: string; port: string; web: boolean; service: string } | null {
    const [, address, scheme, port] = ADDRESS.exec(text) ?? [];
    if (address === undefined || port === undefined) return null;
    const { config, lane, usualPorts } = this.site;
    const service = usualPorts.get(Number(port));
    if (service === undefined || lane.ports.some(p => p.port === Number(port))) return null;
    const shared = config.shared.some(s => [s.start, s.stop, s.ready].some(run => new RegExp(`\\b${port}\\b`).test(run)));
    if (shared || startsOwnServer(this.texts, port)) return null;
    return { text: address, port, web: scheme !== undefined, service };
  }
}

/** The places of a script's bypasses in a few words: `scripts/e2e.sh:4, 9`. */
function placesOf(found: readonly Bypass[]): string {
  const files = [...new Set(found.map(f => f.file))];
  return files.map(file => `${file}:${found.flatMap(f => (f.file === file ? [String(f.line)] : [])).join(', ')}`).join(' and ');
}

function onlyNeedsExec(found: readonly Bypass[]): boolean {
  return found.every(f => f.needsExec);
}

function checkOf(name: string, found: readonly Bypass[], also: readonly string[]): DoctorCheck {
  const reached = [...new Set(found.map(f => f.reaches))];
  const parts = reached.map(reaches => `${placesOf(found.filter(f => f.reaches === reaches))} ${reaches}`);
  const others = also.length === 0 ? '' : `; ${also.join(', ')} ${also.length === 1 ? 'runs' : 'run'} it too`;
  const steps = [...new Set(found.flatMap(f => f.change ?? []))];
  const runs = [...new Set(found.map(f => f.run))];
  const fix = `${steps.length === 0 ? '' : `${steps.join(', and ')}, then `}${runs.join('; and ')}`;
  const check = { name: `${SCRIPT_CHECK}${name}`, ok: true, detail: `${parts.join('; ')}${others}`, fix };
  return onlyNeedsExec(found) ? { ...check, script: 'needs-exec' } : { ...check, warning: true, script: 'goes-around' };
}

/**
 * A check for each package script that reaches a server or device outside the lane, for the project's package and the
 * workspace packages the lane's services run: first a warning for each that does so even under `exec`, then those that
 * are right once `exec` runs them.
 */
export function scriptChecks(env: NodeJS.ProcessEnv, config: ProjectConfig, lane: LaneInfo): DoctorCheck[] {
  if (config.platform === null) return [];
  const { HOME } = env;
  const vars = { ...laneVariables(lane, config, null), ...(HOME === undefined ? {} : { HOME }) };
  const { packages, usualPorts } = lanePackages(config, lane.worktree);
  const site: Site = { config, lane, vars, usualPorts };
  const checks: { name: string; found: Bypass[]; also: string[]; key: string }[] = [];
  for (const pkg of packages) {
    const read = pkg.scripts.map(script => ({ name: script.name, reading: new ScriptReading(site, pkg, script) }));
    const inLane = new Set(read.flatMap(r => [...r.reading.runsInLane]));
    for (const { name, reading } of read) {
      const found = reading.found.filter(f => !f.needsExec || !inLane.has(name));
      if (found.length === 0) continue;
      const key = JSON.stringify(found.map(f => [f.file, f.line, f.reaches]));
      const same = onlyNeedsExec(found) ? undefined : checks.find(c => c.key === key);
      if (same) same.also.push(name);
      else checks.push({ name, found, also: [], key });
    }
  }
  const order = (c: { found: Bypass[] }) => (onlyNeedsExec(c.found) ? 1 : 0);
  return checks.sort((a, b) => order(a) - order(b)).map(c => checkOf(c.name, c.found, c.also));
}
