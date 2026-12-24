import { stopEndedBrowsers } from './browser/lane-browser.ts';
import { letEnginesStart } from './driver/client.ts';
import type { EvidenceSystem } from './evidence/device.ts';
import { realBrowserTools, type BrowserTools } from './browser/tools.ts';
import { adbTools, type AdbFactory } from './devices/adb.ts';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { Clock } from './clock.ts';
import type { DeviceBackend, Platform } from './devices/backend.ts';
import { DeviceBackendError, PLATFORM_NAME } from './devices/backend.ts';
import { FEATURES, isFeature } from './devices/slim.ts';
import { ANDROID_FEATURES, isAndroidFeature, isKeepName, type KeepAny } from './devices/slim-android.ts';
import type { SimTools } from './devices/tools.ts';
import { laneVariables } from './hooks/env.ts';
import { CLI, TOOL } from './name.ts';
import { commandIn } from './printed.ts';
import { describeStart, type ProcessTable } from './processes.ts';
import { formatAge, formatTime, shellQuote } from './registry/format.ts';
import type { Owner } from './registry/owner.ts';
import { describeHostSession, describeOwner, describeState, isProven, ownerKey, resolveOwner } from './registry/owner.ts';
import { RETURN_WINDOW_MS } from './registry/owner-checks.ts';
import { databasePath, FORMER_STATE_DIR_ENV, STATE_DIR_ENV, stateDir } from './registry/paths.ts';
import type { PortProbe } from './registry/ports.ts';
import type { LeftoverResult, OrphanResult, PruneContext, PruneResult } from './registry/prune.ts';
import {
  deleteLeftovers,
  deleteOrphan,
  describeLeftoverResult,
  describeOrphanResult,
  describePruneResult,
  listPrunable,
  putBackAsideCopies,
  renderPruneReport,
  reportPrunable,
  requireHome,
} from './registry/prune.ts';
import { NotClaimed, Refusal, UsageError } from './registry/refusal.ts';
import type { Kept } from './registry/registry.ts';
import { describeWait, readRegistryStatus, Registry, type RegistryOptions } from './registry/registry.ts';
import type { LaneHold } from './registry/holds.ts';
import { DEFAULT_HOLD_MS, parseHoldTime } from './registry/holds.ts';
import { recordCall } from './registry/touch.ts';
import { couldNotCome, describeParked, describeRestarts } from './registry/parks.ts';
import { sameScreen, sharedName, sharingPhone, type LaneScreen } from './registry/screens.ts';
import { ALL_ON_NAME } from './on-names.ts';
import type { SharedServiceStatus } from './registry/shared.ts';
import { SHARED_IDLE_MS } from './registry/shared.ts';
import type {
  Lane,
  LaneGone,
  LaneOutcome,
  LaneStatus,
  EndedLane,
  GivenBack,
  ParkStatus,
  PoolDeviceStatus,
  ScreenStatus,
  ServiceRequest,
  StatusReport,
  TemplateStatus,
} from './registry/types.ts';
import type { ServiceSystem } from './services/system.ts';
import { realServiceSystem } from './services/system.ts';
import type { Teardown } from './up/release.ts';
import { laneDir, LANE_FILES_KEEP_MS, noteGivenBack, pruneEndedLaneFiles } from './up/lane-files.ts';
import { deadHolder } from './up/park.ts';
import { runPark } from './park-cli.ts';
import { stopLeftBundlers } from './up/idle-bundlers.ts';
import { tearDownLane, tearDownScreen } from './up/release.ts';
import { tearDownEndedResources } from './up/resources.ts';
import { slimEmulator } from './up/emulator.ts';
import { slimDevice } from './up/simulator.ts';
import { sharedLog } from './up/shared.ts';
import { runSweep, SWEEP_INTERVAL_MS } from './up/sweep.ts';
import { goneOf, upNamed } from './up/up-command.ts';
import { systemClock } from './clock.ts';
import { claudeSessionName } from './plugin/session-name.ts';
import { groupUsage, helpOf, type UsageGroup } from './usage.ts';

export interface CliDeps {
  env: NodeJS.ProcessEnv;
  cwd: string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  processes: ProcessTable;
  ports: PortProbe;
  devices: Partial<Record<Platform, DeviceBackend>>;
  clock?: Clock;
  pollMs?: number;
  selfPid?: number;
  onCancel?: (cancel: () => void) => () => void;
  sim?: SimTools | null;
  system?: ServiceSystem;
  adb?: AdbFactory;
  browser?: BrowserTools;
  evidence?: EvidenceSystem;
  /** Starts the sweep when it has work, as every command does at its start; a claim calls it when it finds work for it. */
  passBy?: () => void;
}

export const REGISTRY_COMMANDS = ['claim', 'release', 'park', 'keep', 'status', 'lanes', 'touch', 'reap', 'prune'] as const;

export const REGISTRY_HELP: UsageGroup<(typeof REGISTRY_COMMANDS)[number]> = {
  title: 'Lanes:',
  entries: {
    claim: `  claim      Claim a lane for this session and folder: ports, and a pool simulator or emulator.
             Prints shell exports on stdout: eval "$(${TOOL} claim)".
               --services <list>     comma-separated name[:type]; default metro,api,web; 'none' for no ports
               --no-device           claim ports only
               --platform <name>     ios (default) or android; an Android lane always boots its emulator
               --device-type <name>  default: the newest iPhone the runtime supports; on Android, pixel_8;
                                     device types lists the names
               --runtime <name>      default: the newest installed iOS runtime; on Android, the newest
                                     installed Google APIs system image for this Mac's CPU
               --strict              take only the exact device type and runtime; without it, a full pool
                                     hands over a free device of another type
               --keep <list>         the background features to leave on in the simulator or emulator, such
                                     as push,icloud on iOS or speech,calls on Android, or 'all'; a claim
                                     that boots its device names those it goes without
               --boot                boot the simulator and wait until it is ready
               --timeout <seconds>   how long to queue when the pool is full (default 600; 0 = don't wait)
               --worktree <dir>      the folder the lane is for (default: this git worktree)
               --json                print the lane as JSON instead of exports
`,
    release: `  release    Release this session's lane for this folder: stop the services up started
             (each verified by pid and start time), clear the bundler pin, run the teardown hook,
             then each resource's teardown. A teardown that fails is kept, and the next release
             or reap on this Mac tries it again.
             release <id> releases a lane by id: yours, or one whose owner is proven gone. For a
             lane that has ended, it runs the teardowns still pending for it.
               --on <name>           give back only this phone or browser of the lane, such as android,
                                     and keep the lane up with its servers and data
               --worktree <dir>      the folder whose lane to release (default: this git worktree)
               --lane <id>           the same as release <id>
               --force               with an id: release it even if its owner is alive or can't be judged;
                                     for an ended lane, drop the record of a teardown that fails again
`,
    park: `  park       Put an Android phone of this session's lane away between checks, to free its memory:
             ${TOOL} park --on android. The emulator saves what it is at and shuts down. The lane stays
             up with its servers, its data and its other phones and browsers, and still counts the
             phone as its own: a call that names it brings it back, on the same screen. When another
             lane used that emulator meanwhile, the phone comes back as up leaves it, and the answer
             says what was lost. Nothing on the phone goes on while it is away, a background job
             neither. Refused while a command, a wait, a recording or up uses the phone, or when
             that can't be read. An adb or maestro started without exec isn't seen, and is cut off.
             An iPhone and a browser can't be saved like this; for those there is release --on.
               --on <name>           the phone to put away; not needed for a lane's only phone
               --worktree <dir>      the folder whose lane to use (default: this git worktree)
               --json                print what it did as JSON
`,
    keep: `  keep       Hold this session's lane for this folder up while a person looks at the running
             app, so it is not parked until the hold ends, however long since its last call:
             ${TOOL} keep --for 2h --reason "the user is reviewing the checkout screen".
             Running keep again replaces the hold. The hold ends with the lane, at release or when
             the session ends, and status shows it with its reason and its end.
               --for <time>          how long: minutes or hours, such as 45m, 2h or 1h30m (default 1h,
                                     at most 24h)
               --reason <text>       who is looking at what; status shows it (required)
               --worktree <dir>      the folder whose lane to hold (default: this git worktree)
`,
    status: `  status     Every lane on this Mac: owner, folder, start, idle time, last action, and whether
             it is held or parked. Then every shared service ${TOOL} started: whether it runs, the
             lanes that need it, when it stops once none does, and why its last start or stop failed.
`,
    lanes: `  lanes      --json: the same as status, as JSON for tools.
`,
    touch: `  touch      Record activity on this session's lane (--action <text>).
`,
    reap: `  reap       Run the sweep now, for every lane on this Mac, and print what it did. Every ${TOOL}
             command runs it in the background as it starts, and each running MCP server every
             ${formatAge(SWEEP_INTERVAL_MS)}; reap is for running it on a schedule of your own, such as cron or
             launchd. It asks the process table about the owners no call or check has shown alive
             lately. A lane whose owner is gone is parked at once: its servers stop and its device goes
             back to the pool. ${formatAge(RETURN_WINDOW_MS)} later it ends with everything release does, unless
             the owner's Claude Code session or Codex thread calls on it from its folder first and takes
             it back with its ports and resources. It also parks the lanes unused for the park window.
             Last, when new simulators have no template to be copied from and nothing else boots
             devices, it makes one, which takes as long as a simulator's first boot.
               --json                print what it did as JSON
`,
    prune: `  prune      List what takes disk and nothing uses, each with its size; --yes deletes it:
             the pool simulators and emulators no lane holds, 0.2.x's included; the template
             simulators new ones are copied from, which are made again when wanted; devices named
             like either that no registry prune reads records and that are shut down;
             and, while no registry 0.2.x may use has a lane, the downloads 0.2.x left in
             ~/.local/share/agent-env and its build cache in .git/agent-env of this repository
             and of every folder a registry names. prune reads the registries in
             ${STATE_DIR_ENV} and ${FORMER_STATE_DIR_ENV} when they are set, and in the
             ${TOOL} and agent-env folders of $XDG_STATE_HOME and ~/.local/state. It
             can't see a lane whose registry is in any other folder, so run prune with
             the same variables that lane's ${TOOL} runs with. Each deletion locks those
             registries and checks again, so a device a lane of either version claimed
             meanwhile is kept.
               --yes                 delete them; without it, prune only lists
               --json                print the listing, and with --yes each result, as JSON
`,
  },
};

export const REGISTRY_USAGE = groupUsage(REGISTRY_HELP);

const EXIT_REFUSED = 3;
const EXIT_USAGE = 2;

interface Folder {
  worktree: string;
  projectRoot: string;
}

function git(dir: string, args: string[]): string | null {
  const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

export function resolveFolder(start: string): Folder {
  let dir: string;
  try {
    dir = fs.realpathSync(start);
  } catch {
    throw new UsageError(`${start} does not exist`, 'pass --worktree with an existing folder');
  }
  const top = git(dir, ['rev-parse', '--show-toplevel']);
  const worktree = top ? fs.realpathSync(top) : dir;
  const common = git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!common) return { worktree, projectRoot: worktree };
  const real = fs.realpathSync(common);
  return { worktree, projectRoot: path.basename(real) === '.git' ? path.dirname(real) : real };
}

function parseServices(raw: string): ServiceRequest[] {
  if (raw.trim() === 'none') return [];
  return raw
    .split(',')
    .map(s => s.trim())
    .filter(s => s !== '')
    .map(entry => {
      const [name = '', type = name] = entry.split(':');
      if (!/^[a-z][a-z0-9-]*$/.test(name) || !/^[a-z][a-z0-9-]*$/.test(type)) {
        throw new UsageError(`'${entry}' is not a service`, 'write services as name[:type], e.g. --services metro,api,admin:web');
      }
      return { name, type };
    });
}

function parseSeconds(raw: string, flag: string): number {
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0)
    throw new UsageError(`${flag} ${raw} is not a number of seconds`, `pass ${flag} 600`);
  return seconds * 1000;
}

export function laneEnv(lane: Lane): Record<string, string> {
  return laneVariables(lane, null, null);
}

function describeEnded(e: EndedLane, now: number): string {
  const where = `${e.owner} in ${e.worktree}`;
  switch (e.reason) {
    case 'taken-over':
      return `took over idle lane ${e.id} of ${where}: last used ${formatTime(e.lastUsedAt)} (${formatAge(now - e.lastUsedAt)} ago, ${e.lastAction})`;
    case 'released':
    case 'forced':
      return `${e.reason} lane ${e.id} of ${where}`;
    default:
      return `freed lane ${e.id} of ${where}: ${describeState(e.reason)}`;
  }
}

function describeLane(lane: Lane): string {
  const parts: string[] = [];
  if (lane.device)
    parts.push(
      `${lane.device.name} (${lane.device.deviceTypeName}, ${lane.device.runtimeName}, ${lane.device.serial ?? lane.device.id})`,
    );
  if (lane.browser) parts.push(`a ${lane.browser.driver} browser (session ${lane.browser.session})`);
  if (lane.ports.length > 0) parts.push(`ports ${lane.ports.map(p => `${p.service} ${String(p.port)}`).join(', ')}`);
  return parts.join('; ') || 'nothing';
}

function renderOutcome(outcome: LaneOutcome, now: number, deps: CliDeps, json: boolean): void {
  const { lane } = outcome;
  if (json) {
    deps.stdout(`${JSON.stringify({ ...outcome, env: laneEnv(lane) }, null, 2)}\n`);
    return;
  }
  for (const note of outcome.notes) deps.stderr(`${TOOL}: ${note}\n`);
  const verb = outcome.created ? 'claimed lane' : 'reusing lane';
  deps.stderr(`${TOOL}: ${verb} ${lane.id} for ${describeOwner(lane.owner)} in ${lane.worktree}: ${describeLane(lane)}\n`);
  for (const [key, value] of Object.entries(laneEnv(lane))) deps.stdout(`export ${key}=${shellQuote(value)}\n`);
}

function renderKept(kept: Kept, deps: CliDeps): void {
  const { lane, hold, replaced, park } = kept;
  deps.stderr(
    `${TOOL}: holding lane ${lane.id} until ${formatTime(hold.until)} (${formatAge(hold.until - hold.since)}): ${hold.reason}\n`,
  );
  if (replaced) deps.stderr(`${TOOL}: this replaces its hold until ${formatTime(replaced.until)}: ${replaced.reason}\n`);
  if (park?.state === 'parked') {
    deps.stderr(
      `${TOOL}: lane ${lane.id} is parked; its next call brings back ${describeRestarts(park.restarts)}, and the hold keeps it up from then\n`,
    );
  } else if (park?.state === 'parking') {
    deps.stderr(
      `${TOOL}: lane ${lane.id} is being parked by pid ${String(park.holder?.pid ?? 'unknown')}; if it parks, its next call brings it back, and the hold keeps it up from then\n`,
    );
  }
}

export type SessionNames = (lane: LaneStatus) => string | null;

function parkLines(park: ParkStatus, now: number, screens: readonly ScreenStatus[] = []): string[] {
  const at = park.parkedAt ?? park.since;
  const head =
    park.state === 'parked'
      ? `      parked       since ${formatTime(at)} (${formatAge(now - at)} ago); ${describeParked(park.restarts, awayByName(screens))}`
      : `      ${park.state.padEnd(13)}since ${formatTime(park.since)}, by pid ${String(park.by ?? 'unknown')}`;
  return [head, ...park.problems.map(p => `      problem      ${p}`)];
}

/** The names of the phones and browsers beside the lane's own that were put away with the lane. */
function awayByName(screens: readonly ScreenStatus[]): string[] {
  return screens.filter(s => !s.own && s.state === 'put away' && !s.alone).map(s => s.name);
}

function goneLine(gone: LaneGone, c: LaneStatus, now: number): string {
  const found = `      owner gone   ${describeState(gone.state)}, found ${formatTime(gone.foundAt)} (${formatAge(now - gone.foundAt)} ago)`;
  if (gone.by !== null) return `${found}; pid ${String(gone.by)} is ending the lane`;
  if (now >= gone.endsAt) return `${found}; the next sweep ends the lane`;
  const session = describeHostSession(c.owner);
  const ends = `the lane ends ${formatTime(gone.endsAt)} (in ${formatAge(gone.endsAt - now)})`;
  return session
    ? `${found}; ${ends} unless ${session} calls on it from its folder`
    : `${found}; ${ends}, and nothing can take it back`;
}

function holdLine(hold: LaneHold, now: number): string {
  return `      held         until ${formatTime(hold.until)} (${formatAge(hold.until - now)} left): ${hold.reason}`;
}

/** A phone or browser of a lane that has more than its own, by name; `parked` says whether the lane as a whole is. */
function screenLine(screen: ScreenStatus, now: number, { dir, lane }: { dir: string; lane: LaneStatus }): string {
  const { name, app, state, device, deviceState, browser, alone } = screen;
  const isLeft = state === 'lost' || (state === 'put away' && !alone && lane.park === null && couldNotCome(screen));
  const head = `      ${name.padEnd(12)} ${(isLeft ? 'not up' : state).padEnd(9)}${app === null ? '' : `  app ${app}`}`;
  if (isLeft) {
    const release = `${commandIn(lane.worktree)} release --on ${name}`;
    const up = goneOf(dir, lane, name) === null ? `${upNamed(dir, lane, name)} brings it up again, and ` : '';
    return `${head}  the lane came back without it; ${up}${release} goes on without it`;
  }
  if (browser) {
    const stream = browser.streamPort === null ? '' : `, stream port ${String(browser.streamPort)}`;
    return `${head}  ${browser.driver} browser, session ${browser.session}, debugging port ${String(browser.debugPort)}${stream}`;
  }
  if (!device) return head;
  const kind = `${device.name} (${device.deviceTypeName}, ${device.runtimeName})`;
  if (state === 'running') return `${head}  ${kind} ${device.serial ?? device.id}  ${deviceState ?? ''}`;
  if (alone?.state === 'parked') {
    const how = alone.used
      ? 'without the screen it had, since another lane or run used its emulator'
      : alone.known
        ? 'on the screen it had if its emulator saved that'
        : 'without the screen it had, which could not be read';
    return `${head}  ${kind} by park ${formatTime(alone.since)} (${formatAge(now - alone.since)} ago); the next use of ${name} brings it back, ${how}`;
  }
  return `${head}  ${kind} went back to the pool; the next use of ${name} brings a phone back`;
}

function laneLines(c: LaneStatus, sessionName: SessionNames, { now, stateDir: dir }: StatusReport): string[] {
  const state = c.ownerState === 'alive' ? 'alive' : describeState(c.ownerState).toUpperCase();
  const name = sessionName(c);
  const lines = [
    `  ${c.id}  ${describeOwner(c.owner)}${name ? ` "${name}"` : ''}  [${state}]`,
    `      folder       ${c.worktree}${c.projectRoot !== c.worktree ? `  (project ${c.projectRoot})` : ''}`,
    `      started      ${formatTime(c.createdAt)}   idle ${formatAge(c.idleMs)}   last action: ${c.lastAction}`,
    ...(c.ownerGone ? [goneLine(c.ownerGone, c, now)] : []),
    ...(c.hold ? [holdLine(c.hold, now)] : []),
    ...(c.park ? parkLines(c.park, now, c.phonesAndBrowsers) : []),
  ];
  if (c.phonesAndBrowsers) {
    lines.push(
      ...c.phonesAndBrowsers.flatMap(s => [
        screenLine(s, now, { dir, lane: c }),
        ...s.problems.map(p => `      problem      ${s.name}: ${p}`),
      ]),
    );
  } else if (c.device) {
    lines.push(
      `      device       ${c.device.name} (${c.device.deviceTypeName}, ${c.device.runtimeName}) ${c.device.serial ?? c.device.id}  ${c.deviceState ?? ''}`,
    );
  }
  if (c.browser && !c.phonesAndBrowsers) {
    lines.push(
      `      browser      ${c.browser.driver}, session ${c.browser.session}, debugging port ${String(c.browser.debugPort)}${c.browser.streamPort === null ? '' : `, stream port ${String(c.browser.streamPort)}`}`,
    );
  }
  if (c.ports.length > 0) lines.push(`      ports        ${c.ports.map(p => `${p.service} ${String(p.port)}`).join(', ')}`);
  if (c.resources.length > 0) {
    const shown = c.resources.map(r =>
      r.exports === null
        ? `${r.name} (create did not finish)`
        : `${r.name}${Object.keys(r.exports).length > 0 ? ` (${Object.keys(r.exports).join(', ')})` : ''}`,
    );
    lines.push(`      resources    ${shown.join(', ')}`);
  }
  for (const p of c.processes)
    lines.push(
      `      process      ${p.service} pid ${String(p.pid)} (started ${describeStart(p.start)})  ${p.state === 'unknown' ? "can't tell" : p.state}`,
    );
  if (c.ownerState === 'cant-tell')
    lines.push(`      left alone: its owner can't be judged; ${CLI} release --lane ${c.id} --force frees it`);
  return lines;
}

function laneCount(ids: readonly string[]): string {
  return `${String(ids.length)} lane${ids.length === 1 ? '' : 's'} (${ids.join(', ')})`;
}

function idleShared(s: SharedServiceStatus, now: number): string {
  const holding = [
    ...s.holding.map(h => `resource ${h.resource} of lane ${h.lane}`),
    ...s.sameServer.flatMap(p => p.holding.map(h => `resource ${h.resource} of lane ${h.lane} in ${p.repository}`)),
  ];
  if (holding.length > 0) return `held by ${holding.join(', ')}; it stops ${formatAge(SHARED_IDLE_MS)} after they let go`;
  if (s.stopsAt === null) return `it stops ${formatAge(SHARED_IDLE_MS)} after a sweep finds nothing needs it`;
  if (s.stopsAt <= now) return 'the next sweep stops it';
  return `stops ${formatTime(s.stopsAt)} (in ${formatAge(s.stopsAt - now)})`;
}

/** The lanes that need the server, this repository's and those of the repositories that record the same server; '' for none. */
function sharedUsers(s: SharedServiceStatus): string {
  const parts = [
    ...(s.lanes.length > 0 ? [laneCount(s.lanes)] : []),
    ...s.sameServer.filter(p => p.lanes.length > 0).map(p => `${laneCount(p.lanes)} in ${p.repository}`),
  ];
  return parts.join(', and ');
}

function sharedHead(s: SharedServiceStatus, now: number): string {
  const by = s.by === null ? '' : ` by pid ${String(s.by)}`;
  const users = sharedUsers(s);
  switch (s.state) {
    case 'running':
      return users ? `running, used by ${users}` : `running, used by no lane; ${idleShared(s, now)}`;
    case 'stopped':
      return users ? `stopped, needed by ${users}; ${CLI} up starts it` : 'stopped';
    default:
      return `${s.state}${by}${users ? `, used by ${users}` : ''}`;
  }
}

function sharedProblem(s: SharedServiceStatus): string {
  if (s.attempts === 0) return `      problem      ${s.problem ?? ''}; the next ${CLI} up that needs it starts it again`;
  const retry = s.stopsAt === null ? 'the sweep tries it again once nothing needs it' : 'the sweep tries it again then';
  return `      stop failed  ${String(s.attempts)} time${s.attempts === 1 ? '' : 's'}: ${s.problem ?? ''}; ${retry}`;
}

type SharedRecord = Pick<SharedServiceStatus, 'repository' | 'folderGone' | 'lanes' | 'holding'>;

function inUse(r: SharedRecord): boolean {
  return !r.folderGone || r.lanes.length > 0 || r.holding.length > 0;
}

/**
 * The repositories whose records of the server get a block of their own: those whose folder exists or that have a lane
 * or a held resource that needs it, or the first of them when none does.
 */
function shownRecords(s: SharedServiceStatus): Set<string> {
  const records: SharedRecord[] = [s, ...s.sameServer];
  const used = records.filter(inUse);
  const shown = used.length > 0 ? used : [records.reduce((a, b) => (b.repository < a.repository ? b : a))];
  return new Set(shown.map(r => r.repository));
}

function goneRecords(count: number): string {
  return count === 1
    ? '1 more record, in a folder that no longer exists'
    : `${String(count)} more records, in folders that no longer exist`;
}

function sharedLines(s: SharedServiceStatus, report: StatusReport): string[] {
  const shown = shownRecords(s);
  if (!shown.has(s.repository)) return [];
  const gone = s.sameServer.filter(p => !shown.has(p.repository)).length;
  const lines = [
    `shared service ${s.name}: ${sharedHead(s, report.now)}`,
    `      repository   ${path.basename(s.repository)}  (${s.repository})   ${s.state} since ${formatTime(s.since)}`,
    ...s.sameServer
      .filter(p => shown.has(p.repository))
      .map(
        p => `      same server  ${path.basename(p.repository)}  (${p.repository}), which records it with the same stop command`,
      ),
    ...(gone > 0 ? [`      same server  ${goneRecords(gone)}`] : []),
  ];
  if (s.problem !== null) {
    lines.push(sharedProblem(s), `      log          ${sharedLog(report.stateDir, s)}`);
  }
  return lines;
}

function poolLine(report: StatusReport): string {
  const { config } = report;
  const count = (platform: Platform) => report.pool.filter(d => d.platform === platform).length;
  const borrowed = report.pool.some(d => d.borrow !== null);
  const making = report.pool.some(d => d.template !== null);
  const used = report.pool
    .filter(d => d.laneId !== null || d.borrow !== null || d.template !== null)
    .reduce((sum, d) => sum + d.memoryMb, 0);
  const users = `${borrowed ? 'claimed and borrowed devices' : 'claimed devices'}${making ? ' and a template being made' : ''}`;
  return `${String(count('ios'))} of ${String(config.poolSize)} simulators, ${String(count('android'))} of ${String(config.emulatorPoolSize)} emulators; ${users} use ${String(used / 1000)} of ${String(config.memoryBudgetMb / 1000)} GB`;
}

function poolHolder(d: PoolDeviceStatus, report: StatusReport): string {
  if (d.laneId) {
    if (d.on === undefined) return `lane ${d.laneId}`;
    const left = report.lanes.some(c => c.id === d.laneId) ? '' : ', which has ended: the next sweep takes it back';
    return `lane ${d.laneId} (${d.on})${left}`;
  }
  if (d.template !== null) {
    return report.templates.some(t => t.name === d.template && t.state === 'making')
      ? `used to make template ${d.template}, until a lane needs its place`
      : `left from making template ${d.template}; the sweep deletes it`;
  }
  if (!d.borrow) return 'free';
  const lane = report.lanes.some(c => c.id === d.borrow?.lane) ? d.borrow.lane : `${d.borrow.lane} (ended)`;
  const gone =
    d.borrow.holder === 'gone'
      ? ', which has ended: the next claim, borrow or release on this Mac, or the sweep, takes it back'
      : '';
  const serial = d.borrow.serial === null ? '' : `, adb serial ${d.borrow.serial}`;
  return `borrowed for lane ${lane} by pid ${String(d.borrow.pid)}${serial}${gone}`;
}

function templateLine(t: TemplateStatus): string[] {
  const kind = `${t.deviceTypeName}, ${t.runtimeName}`;
  if (t.state === 'ready') return [`  ${t.name ?? ''}  ${kind}  ${t.id ?? ''}  made ${formatTime(t.since)}`];
  if (t.state === 'making') {
    const by = `pid ${String(t.by ?? 'unknown')}`;
    const how =
      t.maker === 'gone'
        ? `left half made when ${by} ended; the sweep deletes it`
        : `being made by ${by} since ${formatTime(t.since)}`;
    return [`  ${t.name ?? ''}  ${kind}  ${how}`];
  }
  if (t.problem === null) return [];
  return [
    `  none for ${kind}: not made at ${formatTime(t.since)}: ${t.problem}; the sweep may try again from ${formatTime(t.retryAt ?? t.since)}`,
  ];
}

export function renderStatus(report: StatusReport, sessionName: SessionNames = () => null): string {
  const { config } = report;
  const lines = [
    `${TOOL} registry: ${report.stateDir}`,
    `pool: ${poolLine(report)}; a lane is parked ${formatAge(config.parkMs)} after its last call, giving its device back, unless a hold keeps it up; a lane whose owner is gone is parked at once and ends ${formatAge(RETURN_WINDOW_MS)} later`,
    `ports: ${Object.entries(config.blocks)
      .map(([type, b]) => `${type} ${String(b.first)}-${String(b.last)}`)
      .join(', ')}`,
    '',
  ];
  if (report.lanes.length === 0) lines.push('no lanes');
  else {
    lines.push(`lanes (${String(report.lanes.length)}):`);
    for (const c of report.lanes) lines.push(...laneLines(c, sessionName, report));
  }
  const shared = report.shared.flatMap(s => sharedLines(s, report));
  if (shared.length > 0) lines.push('', ...shared);
  if (report.queue.length > 0) {
    lines.push('', 'queue:');
    for (const q of report.queue)
      lines.push(
        `  ${String(q.ticket)}  ${q.owner} in ${q.worktree}, waiting since ${formatTime(q.enqueuedAt)} (pid ${String(q.waiterPid)})`,
      );
  }
  if (report.pool.length > 0) {
    lines.push('', 'pool devices:');
    for (const d of report.pool) {
      lines.push(`  ${d.name}  ${d.deviceTypeName}, ${d.runtimeName}  ${d.id ?? ''}  ${poolHolder(d, report)}  ${d.state}`);
    }
  }
  const templates = report.templates.flatMap(templateLine);
  if (templates.length > 0) lines.push('', 'templates, which new simulators are copied from:', ...templates);
  if (report.teardowns.length > 0) {
    lines.push('', `teardowns pending (${CLI} release <id> runs them now):`);
    for (const t of report.teardowns) {
      const tried =
        t.attempts === 0
          ? 'not tried yet'
          : `failed ${String(t.attempts)} time${t.attempts === 1 ? '' : 's'}, last at ${formatTime(t.lastAttemptAt ?? 0)}: ${t.problem ?? ''}`;
      lines.push(`  ${t.lane}  resource ${t.name} of ${t.worktree}, created ${formatTime(t.createdAt)}; ${tried}`);
    }
  }
  if (report.recent.length > 0) {
    lines.push('', 'ended in the last day:');
    for (const e of report.recent) {
      lines.push(`  ${formatTime(e.endedAt)}  ${describeEnded(e, report.now)}${e.by === e.owner ? '' : ` (by ${e.by})`}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function reportError(error: unknown, deps: CliDeps): number {
  if (error instanceof Refusal || error instanceof NotClaimed) {
    deps.stderr(`${TOOL}: ${error.message}\n`);
    return EXIT_REFUSED;
  }
  if (error instanceof UsageError) {
    deps.stderr(`${TOOL}: ${error.message}\n`);
    return EXIT_USAGE;
  }
  if (error instanceof DeviceBackendError) {
    deps.stderr(`${TOOL}: ${error.message}\n`);
    return 1;
  }
  throw error;
}

export async function runRegistryCommand(command: string, args: string[], deps: CliDeps): Promise<number> {
  try {
    return await dispatch(command, args, deps);
  } catch (error) {
    if (error instanceof TypeError && (error as NodeJS.ErrnoException).code?.startsWith('ERR_PARSE_ARGS')) {
      deps.stderr(`${TOOL} ${command}: ${error.message}\n\n${helpOf(REGISTRY_HELP, command) ?? REGISTRY_USAGE}`);
      return EXIT_USAGE;
    }
    return reportError(error, deps);
  }
}

function open(deps: CliDeps): Registry {
  return Registry.open({
    dir: stateDir(deps.env),
    processes: deps.processes,
    ports: deps.ports,
    devices: deps.devices,
    ...(deps.clock ? { clock: deps.clock } : {}),
    ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
    ...(deps.passBy ? { sweepSoon: deps.passBy } : {}),
    onWait: saysWait(deps),
  });
}

function saysWait(deps: CliDeps): NonNullable<RegistryOptions['onWait']> {
  return wait => {
    deps.stderr(`${TOOL}: ${describeWait(wait)}\n`);
  };
}

function teardownDeps(deps: CliDeps) {
  return {
    onWait: saysWait(deps),
    env: deps.env,
    sim: deps.sim ?? null,
    system: deps.system ?? realServiceSystem,
    clock: deps.clock ?? systemClock,
    processes: deps.processes,
    browser: deps.browser ?? realBrowserTools,
    ...(deps.evidence ? { evidence: deps.evidence } : {}),
    ...(deps.adb ? { adb: deps.adb } : {}),
  };
}

interface ReleaseTarget {
  id: string | null;
  force: boolean;
  folder: string | null;
}

async function tearDownTargets(deps: CliDeps, who: Owner, target: ReleaseTarget): Promise<Teardown[]> {
  const dir = stateDir(deps.env);
  const report = readRegistryStatus({
    dir,
    processes: deps.processes,
    devices: deps.devices,
    ...(deps.clock ? { clock: deps.clock } : {}),
  });
  const key = ownerKey(who);
  const targets = report.lanes.filter(c => {
    if (target.id !== null) return c.id === target.id && (c.ownerKey === key || isProven(c.ownerState) || target.force);
    return c.ownerKey === key && (target.folder === null || c.worktree === target.folder);
  });
  const teardowns: Teardown[] = [];
  for (const lane of targets) teardowns.push(await tearDownLane(teardownDeps(deps), dir, lane));
  return teardowns;
}

function merged(teardowns: readonly Teardown[]): Teardown[] {
  const byLane = new Map<string, Teardown>();
  for (const t of teardowns) {
    const into = byLane.get(t.lane) ?? { lane: t.lane, notes: [], problems: [] };
    into.notes.push(...t.notes);
    into.problems.push(...t.problems);
    byLane.set(t.lane, into);
  }
  return [...byLane.values()];
}

/** Prints what the teardowns did, then what `outcome` prints, and last what went wrong. */
function printTeardowns(
  deps: CliDeps,
  teardowns: readonly Teardown[],
  own: (lane: string) => boolean,
  outcome: () => void = () => undefined,
): void {
  const which = (t: Teardown) => (own(t.lane) ? `lane ${t.lane}` : `ended lane ${t.lane}`);
  for (const t of teardowns) for (const line of t.notes) deps.stderr(`${TOOL}: ${which(t)}: ${line}\n`);
  outcome();
  for (const t of teardowns) for (const line of t.problems) deps.stderr(`${TOOL}: ${which(t)}: PROBLEM: ${line}\n`);
}

async function pendingRelease(deps: CliDeps, registry: Registry, target: ReleaseTarget, json: boolean): Promise<number> {
  const teardowns = await tearDownEndedResources(teardownDeps(deps), registry, stateDir(deps.env), {
    ...(target.id !== null ? { lane: target.id } : {}),
    force: target.force,
  });
  if (json) deps.stdout(`${JSON.stringify({ released: [], notes: [], teardowns }, null, 2)}\n`);
  else {
    printTeardowns(deps, teardowns, () => true);
    if (teardowns.length === 0) {
      deps.stderr(`${TOOL}: lane ${target.id ?? ''} has ended, and another ${TOOL} run is tearing down its resources now\n`);
    }
  }
  return teardowns.some(t => t.problems.length > 0 && !target.force) ? 1 : 0;
}

function takeBackIn(deps: CliDeps, who: Owner, worktree: string): void {
  if (!fs.existsSync(databasePath(stateDir(deps.env)))) return;
  const registry = open(deps);
  try {
    registry.takeBack(who, worktree);
  } finally {
    registry.close();
  }
}

async function releaseLanes(deps: CliDeps, who: Owner, target: ReleaseTarget, json: boolean): Promise<number> {
  if (target.folder !== null) takeBackIn(deps, who, target.folder);
  const teardowns = await tearDownTargets(deps, who, target);
  const registry = open(deps);
  const notes: string[] = [];
  try {
    if (target.id !== null && registry.pendingTeardowns().some(t => t.lane === target.id)) {
      return await pendingRelease(deps, registry, target, json);
    }
    const ended =
      target.id !== null
        ? [registry.releaseById(target.id, who, target.force, notes)]
        : registry.releaseOwn(who, target.folder, notes);
    const at = now(deps);
    const released = new Set(ended.map(e => e.id));
    const own = (lane: string) => released.has(lane);
    const all = merged([
      ...teardowns,
      ...(await stopEndedBrowsers(teardownDeps(deps).browser, registry, stateDir(deps.env), teardownDeps(deps).clock)),
      ...(await tearDownEndedResources(teardownDeps(deps), registry, stateDir(deps.env))),
    ]);
    const problems = all.filter(t => own(t.lane)).flatMap(t => t.problems);
    if (json) deps.stdout(`${JSON.stringify({ released: ended, notes, teardowns: all }, null, 2)}\n`);
    else {
      printTeardowns(deps, all, own, () => {
        for (const note of notes) deps.stderr(`${TOOL}: ${note}\n`);
        if (ended.length === 0) deps.stderr(`${TOOL}: ${describeOwner(who)} holds no lane here; nothing to release\n`);
        for (const e of ended) deps.stderr(`${TOOL}: ${describeEnded(e, at)}\n`);
      });
    }
    return problems.length > 0 ? 1 : 0;
  } finally {
    registry.close();
  }
}

/**
 * The phone or browser of the lane called exactly `name`, or a refusal that says what the lane has: a platform's name
 * doesn't find one called something else, so the same command again never gives back another. Of two that share a name,
 * the pool's name of the phone tells which, as `sharingPhone` says.
 */
function screenNamed(screens: readonly LaneScreen[], name: string, lane: string): LaneScreen {
  const shared = sharedName(lane, screens, name);
  if (shared) throw shared;
  const found = screens.find(s => s.name === name) ?? sharingPhone(screens, name);
  if (found) return found;
  const [first] = screens;
  throw new UsageError(
    `lane ${lane} has ${name === ALL_ON_NAME ? 'nothing' : 'no phone or browser'} called '${name}'; nothing was released`,
    first
      ? `name one it has (${screens.map(s => s.name).join(', ')}): ${CLI} release --on ${first.name}   (or ${CLI} release, which ends the lane with all of them)`
      : `the lane has no phone or browser; ${CLI} release ends the lane`,
  );
}

/** Gives back one phone or browser of the caller's lane in `folder`; the lane keeps its servers, data and the others. */
async function releaseOne(deps: CliDeps, who: Owner, folder: string, name: string, json: boolean): Promise<number> {
  const dir = stateDir(deps.env);
  const none = () =>
    new NotClaimed(`${describeOwner(who)} holds no lane in ${folder}, so there is nothing to release`, `${CLI} status`);
  if (!fs.existsSync(databasePath(dir))) throw none();
  const registry = open(deps);
  try {
    const lane = registry.takeBack(who, folder);
    if (!lane) throw none();
    const ref = { id: lane.id, token: lane.token };
    const named = () => screenNamed(registry.screens(lane.id), name, lane.id);
    const chosen = named();
    return await registry.inTurn(lane.id, chosen.name, async () => {
      const screen = named();
      if (!sameScreen(screen, chosen)) {
        if (json) deps.stdout(`${JSON.stringify({ released: [], givenBack: null, notes: [], teardowns: [] }, null, 2)}\n`);
        else deps.stderr(`${TOOL}: ${givenBackLine(registry.screens(lane.id), chosen, lane.id, null)}\n`);
        return 0;
      }
      const dead = deadHolder(screen.park, deps.processes);
      registry.touch(ref, `release --on ${screen.name}`);
      registry.refuseBusy(ref, screen, dead);
      const tools = teardownDeps(deps);
      const notes: string[] = [];
      let given: GivenBack | null = null;
      let undone: Teardown;
      try {
        undone = await tearDownScreen(tools, dir, lane.id, screen);
        if (!undone.browserLeft) {
          given = registry.releaseScreen(ref, screen, who, dead, notes, () => {
            if (screen.own) noteGivenBack(laneDir(dir, lane.id), screen.platform, now(deps));
          });
        }
      } finally {
        letEnginesStart(dir, screen.row.id, deps.processes);
      }
      const left = given ? [await stopLeftBundlers(tools, registry, ref)] : [];
      const all = merged([undone, ...left, ...(await stopEndedBrowsers(tools.browser, registry, dir, tools.clock))]);
      const problems = all.filter(t => t.lane === lane.id).flatMap(t => t.problems);
      if (json) deps.stdout(`${JSON.stringify({ released: [], givenBack: given, notes, teardowns: all }, null, 2)}\n`);
      else {
        printTeardowns(
          deps,
          all,
          id => id === lane.id,
          () => {
            for (const note of notes) deps.stderr(`${TOOL}: ${note}\n`);
            deps.stderr(`${TOOL}: ${givenBackLine(registry.screens(lane.id), screen, lane.id, given, undone.browserLeft)}\n`);
          },
        );
      }
      return problems.length > 0 ? 1 : 0;
    });
  } finally {
    registry.close();
  }
}

function givenBackLine(
  left: readonly LaneScreen[],
  { name }: LaneScreen,
  lane: string,
  given: GivenBack | null,
  browserLeft = false,
): string {
  if (browserLeft) {
    return `${name} may still run, so lane ${lane} keeps it; ${CLI} release --on ${name} tries again, and ${CLI} release ends the lane`;
  }
  const names = left.map(s => s.name);
  const keeps = names.length > 0 ? `${names.join(', ')}, its servers and its data` : 'its servers and its data';
  if (!given) return `lane ${lane} no longer has that ${name}, so nothing was given back; it keeps ${keeps}`;
  return `gave back ${name}${given.device === null ? '' : `, ${given.device}`}; lane ${lane} keeps ${keeps}`;
}

export function releaseEveryLaneOf(deps: CliDeps, who: Owner): Promise<number> {
  return releaseLanes(deps, who, { id: null, force: false, folder: null }, false);
}

function releaseId(positionals: readonly string[], flag: string | undefined): string | null {
  const [bare, ...extra] = positionals;
  if (extra.length > 0) throw new UsageError(`unexpected ${extra.join(' ')}`, `pass one lane id: ${CLI} release <id>`);
  if (bare !== undefined && flag !== undefined && bare !== flag)
    throw new UsageError(`release ${bare} and --lane ${flag} name two lanes`, `pass one: ${CLI} release <id>`);
  return bare ?? flag ?? null;
}

const PRUNE_LOCK_WAIT_MS = 30_000;

function prune(deps: CliDeps, yes: boolean, json: boolean): number {
  requireHome(deps.env);
  const dir = stateDir(deps.env);
  const ctx: PruneContext = { env: deps.env, cwd: deps.cwd, lockWaitMs: PRUNE_LOCK_WAIT_MS };
  const registry = fs.existsSync(databasePath(dir)) ? open(deps) : null;
  try {
    const report = reportPrunable(registry ? registry.prunable() : listPrunable(null, dir, deps.devices), ctx);
    if (!json) deps.stdout(renderPruneReport(report, yes));
    const tell = (outcome: string, line: string) => {
      if (json) return;
      if (outcome === 'failed') deps.stderr(`${TOOL}: ${line}\n`);
      else deps.stdout(`${line}\n`);
    };
    const results: PruneResult[] = [];
    const orphanResults: OrphanResult[] = [];
    let leftoverResults: LeftoverResult[] = [];
    if (yes) {
      if (registry) {
        for (const device of report.free) {
          const result = registry.pruneDevice(device);
          results.push(result);
          tell(result.outcome, describePruneResult(result));
        }
        for (const template of report.templates) {
          const result = registry.pruneTemplate(template);
          results.push(result);
          tell(result.outcome, describePruneResult(result));
        }
      }
      for (const device of report.orphans) {
        const result = deleteOrphan(ctx, deps.devices[device.platform], device);
        orphanResults.push(result);
        tell(result.outcome, describeOrphanResult(result));
      }
      leftoverResults =
        report.leftoversKept === null ? deleteLeftovers(ctx, report.leftovers) : putBackAsideCopies(ctx, report.leftovers);
      for (const result of leftoverResults) tell(result.outcome, describeLeftoverResult(result));
    }
    if (json) {
      const done = yes ? { results, orphanResults, leftoverResults } : {};
      deps.stdout(`${JSON.stringify({ ...report, ...done }, null, 2)}\n`);
    }
    return [...results, ...orphanResults, ...leftoverResults].some(r => r.outcome === 'failed') ? 1 : 0;
  } finally {
    registry?.close();
  }
}

async function reap(deps: CliDeps, json: boolean): Promise<number> {
  const said: string[] = [];
  const report = await runSweep({
    dir: stateDir(deps.env),
    env: deps.env,
    processes: deps.processes,
    system: deps.system ?? realServiceSystem,
    clock: deps.clock ?? systemClock,
    devices: deps.devices,
    ports: deps.ports,
    browser: deps.browser ?? realBrowserTools,
    sim: deps.sim ?? null,
    ...(deps.adb ? { adb: deps.adb } : {}),
    ...(deps.evidence ? { evidence: deps.evidence } : {}),
    log: line => said.push(line),
  });
  if (json) deps.stdout(`${JSON.stringify(report, null, 2)}\n`);
  else {
    for (const line of said) deps.stderr(`${TOOL}: ${line}\n`);
    if (said.length === 0) {
      const asked =
        report.checked.length === 0 ? 'no owner was due a check' : `the owners of ${report.checked.join(', ')} are not gone`;
      deps.stderr(`${TOOL}: nothing to park or end: ${asked}\n`);
    }
  }
  return report.problems.length > 0 ? 1 : 0;
}

function now(deps: CliDeps): number {
  return deps.clock ? deps.clock.now() : Date.now();
}

function parseKeep(raw: string | undefined, platform: Platform | null): KeepAny | undefined {
  if (raw === undefined) return undefined;
  if (platform === null) {
    throw new UsageError('--keep names features of a simulator or emulator', 'pass it without --no-device, or leave it out');
  }
  if (raw === 'all') return raw;
  const names = raw.split(',').map(name => name.trim());
  const [known, features] = platform === 'ios' ? [isFeature, FEATURES] : [isAndroidFeature, ANDROID_FEATURES];
  const unknown = names.filter(name => !known(name));
  if (unknown.length > 0) {
    throw new UsageError(
      `--keep names no ${PLATFORM_NAME[platform]} feature '${unknown.join("', '")}'`,
      `use 'all', or any of: ${features.join(', ')}`,
    );
  }
  return names.filter(isKeepName);
}

async function dispatch(command: string, args: string[], deps: CliDeps): Promise<number> {
  const owner = (): Owner => resolveOwner(deps.env, deps.processes, deps.selfPid);
  switch (command) {
    case 'claim': {
      const { values } = parseArgs({
        args,
        strict: true,
        options: {
          services: { type: 'string', default: 'metro,api,web' },
          'no-device': { type: 'boolean', default: false },
          platform: { type: 'string', default: 'ios' },
          'device-type': { type: 'string' },
          runtime: { type: 'string' },
          strict: { type: 'boolean', default: false },
          keep: { type: 'string' },
          boot: { type: 'boolean', default: false },
          timeout: { type: 'string', default: '600' },
          worktree: { type: 'string' },
          json: { type: 'boolean', default: false },
        },
      });
      if (values.platform !== 'ios' && values.platform !== 'android') {
        throw new UsageError(`--platform ${values.platform} is not a platform`, 'pass --platform ios or --platform android');
      }
      const start = values.worktree ?? deps.cwd;
      const folder = resolveFolder(start);
      const keep = parseKeep(values.keep, values['no-device'] ? null : values.platform);
      const who = owner();
      const registry = open(deps);
      const stop = deps.onCancel?.(() => registry.cancelPending());
      try {
        const outcome = await registry.claim({
          owner: who,
          worktree: folder.worktree,
          projectRoot: folder.projectRoot,
          services: parseServices(values.services),
          device: values['no-device']
            ? null
            : {
                platform: values.platform,
                deviceType: values['device-type'],
                runtime: values.runtime,
                strict: values.strict,
                ...(values.platform === 'ios' && deps.sim
                  ? slimDevice(deps.sim, { state: stateDir(deps.env), folder: start, keep, boots: values.boot })
                  : {}),
                ...(values.platform === 'android'
                  ? slimEmulator(deps.devices.android, serial => adbTools(deps, serial), {
                      state: stateDir(deps.env),
                      folder: start,
                      keep,
                    })
                  : {}),
              },
          waitMs: parseSeconds(values.timeout, '--timeout'),
          boot: values.boot,
        });
        renderOutcome(outcome, now(deps), deps, values.json);
        const state = stateDir(deps.env);
        const stopped = [
          ...(await stopEndedBrowsers(teardownDeps(deps).browser, registry, state, teardownDeps(deps).clock)),
          ...(await tearDownEndedResources(teardownDeps(deps), registry, state)),
        ];
        for (const t of stopped)
          for (const line of [...t.notes, ...t.problems]) deps.stderr(`${TOOL}: lane ${t.lane}: ${line}\n`);
        pruneEndedLaneFiles(state, registry.keptLaneIds(now(deps) - LANE_FILES_KEEP_MS), now(deps), deps.env);
        return 0;
      } finally {
        stop?.();
        registry.close();
      }
    }
    case 'release': {
      const { values, positionals } = parseArgs({
        args,
        strict: true,
        allowPositionals: true,
        options: {
          lane: { type: 'string' },
          on: { type: 'string' },
          force: { type: 'boolean', default: false },
          worktree: { type: 'string' },
          json: { type: 'boolean', default: false },
        },
      });
      const id = releaseId(positionals, values.lane);
      if (values.on !== undefined && (id !== null || values.force)) {
        throw new UsageError(
          "--on gives back a phone or browser of this session's own lane, which no lane id or --force goes with",
          `${CLI} release --on ${values.on}, run by the session that holds the lane`,
        );
      }
      if (values.force && id === null) throw new UsageError('--force needs a lane id', `pass ${CLI} release <id> --force`);
      const who = owner();
      const folder = id === null ? resolveFolder(values.worktree ?? deps.cwd).worktree : null;
      if (values.on !== undefined && folder !== null) return await releaseOne(deps, who, folder, values.on, values.json);
      return releaseLanes(deps, who, { id, force: values.force, folder }, values.json);
    }
    case 'park':
      return runPark(args, deps);
    case 'status':
    case 'lanes': {
      const { values } = parseArgs({ args, strict: true, options: { json: { type: 'boolean', default: false } } });
      if (command === 'lanes' && !values.json) {
        throw new UsageError(`'${CLI} lanes' is for tools`, `run '${CLI} lanes --json', or '${CLI} status' for people`);
      }
      const report = readRegistryStatus({
        dir: stateDir(deps.env),
        processes: deps.processes,
        devices: deps.devices,
        ...(deps.clock ? { clock: deps.clock } : {}),
      });
      const names: SessionNames = c => claudeSessionName(c.owner, deps.env);
      deps.stdout(
        values.json
          ? `${JSON.stringify({ version: 2, ...report, lanes: report.lanes.map(c => ({ ...c, sessionName: names(c) })) }, null, 2)}\n`
          : renderStatus(report, names),
      );
      return 0;
    }
    case 'keep': {
      const { values } = parseArgs({
        args,
        strict: true,
        options: { for: { type: 'string' }, reason: { type: 'string' }, worktree: { type: 'string' } },
      });
      const forMs = values.for === undefined ? DEFAULT_HOLD_MS : parseHoldTime(values.for);
      const reason = values.reason?.trim() ?? '';
      if (reason === '') {
        throw new UsageError(
          'keep needs --reason',
          `say who is looking at what: ${CLI} keep --reason "the user is reviewing the checkout screen"`,
        );
      }
      const who = owner();
      const worktree = resolveFolder(values.worktree ?? deps.cwd).worktree;
      const registry = open(deps);
      try {
        const lane = registry.takeBack(who, worktree);
        if (!lane) {
          throw new NotClaimed(
            `${describeOwner(who)} holds no lane in ${worktree}`,
            `${commandIn(worktree)} up   (keep holds a lane that is up)`,
          );
        }
        const ref = { id: lane.id, token: lane.token };
        recordCall(stateDir(deps.env), ref, now(deps));
        renderKept(registry.keep(ref, reason, forMs), deps);
        return 0;
      } finally {
        registry.close();
      }
    }
    case 'touch': {
      const { values } = parseArgs({
        args,
        strict: true,
        options: { action: { type: 'string', default: 'touch' }, worktree: { type: 'string' } },
      });
      const who = owner();
      const registry = open(deps);
      try {
        const lane = registry.touchOwn(who, resolveFolder(values.worktree ?? deps.cwd).worktree, values.action);
        deps.stderr(`${TOOL}: touched lane ${lane.id} (${lane.lastAction})\n`);
        return 0;
      } finally {
        registry.close();
      }
    }
    case 'reap': {
      const { values } = parseArgs({ args, strict: true, options: { json: { type: 'boolean', default: false } } });
      return reap(deps, values.json);
    }
    case 'prune': {
      const { values } = parseArgs({
        args,
        strict: true,
        options: { yes: { type: 'boolean', default: false }, json: { type: 'boolean', default: false } },
      });
      return prune(deps, values.yes, values.json);
    }
    default:
      throw new UsageError(`'${command}' is not a lanes command`, `run ${CLI} --help`);
  }
}
