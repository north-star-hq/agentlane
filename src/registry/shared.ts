import fs from 'node:fs';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { ProcessIdentity, ProcessTable } from '../processes.ts';
import { startMs } from '../processes.ts';
import { isProven, judgeProcess } from './owner.ts';
import type { LanePark } from './parks.ts';
import { readPark } from './parks.ts';
import { values } from './rows.ts';
import type { Row } from './store.ts';
import { int, optInt, optText, text } from './store.ts';
import type { ResourceValues } from './types.ts';

/** How long a running shared service is left up once no active lane, and no teardown, needs it. */
export const SHARED_IDLE_MS = 5 * 60_000;
/**
 * How long after a failed stop the sweep tries that stop again: the MCP servers' sweep interval, so the commands passing
 * by start a sweeper for it at most once a minute.
 */
export const SHARED_STOP_RETRY_MS = 60_000;
/** The longest one run of a shared service's ready may take. */
export const SHARED_READY_RUN_MAX_MS = 30_000;
/** What a start or stop may take beyond its commands: the registry writes and process launches around them. */
export const SHARED_HOLD_MARGIN_MS = 30_000;
/** `ps` gives a process's start to the second, so the start of a command read back may be up to a second early. */
const PS_START_SLACK_MS = 2_000;

/**
 * How long a live process may hold the start or stop of a shared service whose commands may take `timeoutMs` before the
 * lanes waiting on it, and the sweep, count it as hung: a start's worst case, which is its first ready run, its start,
 * then the window for ready to pass, plus SHARED_HOLD_MARGIN_MS. A stop takes at most its timeout.
 */
export function sharedHoldMs(timeoutMs: number): number {
  return 2 * timeoutMs + Math.min(timeoutMs, SHARED_READY_RUN_MAX_MS) + SHARED_HOLD_MARGIN_MS;
}

function holdMsSql(timeout: string): string {
  return `(2 * ${timeout} + MIN(${timeout}, ${String(SHARED_READY_RUN_MAX_MS)}) + ${String(SHARED_HOLD_MARGIN_MS)})`;
}

export type SharedState = 'stopped' | 'starting' | 'running' | 'stopping';

/** A shared service: the repository whose lanes share it, as the lanes record it, and its name under `shared`. */
export interface SharedKey {
  repository: string;
  name: string;
}

/** What a shared service's start, stop and ready run with, as recorded at its last start. */
export interface SharedCommands {
  start: string;
  stop: string;
  ready: string;
  cwd: string;
  timeoutMs: number;
  /**
   * The variables of its start's environment that choose the programs and the server its commands reach, such as PATH
   * and DOCKER_HOST, set on top of the environment of the process running a command.
   */
  env: ResourceValues;
}

/** Whom a start is for: an active lane, or a resource teardown this process holds. */
export type SharedNeed = { kind: 'lane'; repository: string; lane: string } | { kind: 'teardown'; repository: string };

/** A start or stop command whose holder died while its shell still runs. */
export interface OrphanCommand {
  /** Its shell, which leads the command's process group. */
  shell: ProcessIdentity;
  /** It has run past its timeout, when its holder would have ended it. */
  overdue: boolean;
}

export type SharedStartClaim =
  /** Recorded as running with no problem: the caller checks it answers. */
  | { kind: 'running'; key: SharedKey; commands: SharedCommands }
  | {
      kind: 'busy';
      key: SharedKey;
      state: 'starting' | 'stopping';
      holder: ProcessIdentity;
      since: number;
      timeoutMs: number;
      /** The command its holder, now dead, left running, while that command's shell runs; null while the holder lives. */
      orphan: OrphanCommand | null;
    }
  /** This process holds the start: it runs ready, and start unless ready passes. */
  | { kind: 'claimed'; key: SharedKey; commands: SharedCommands; took: { state: SharedState; pid: number } | null }
  /** No start of it was ever recorded in this repository, so its commands are unknown. */
  | { kind: 'unknown'; key: SharedKey };

export type SharedStopClaim =
  | {
      kind: 'claimed';
      key: SharedKey;
      commands: SharedCommands;
      /** The other records of the same server, which the claim holds too, with the commands each recorded. */
      others: { key: SharedKey; commands: SharedCommands }[];
      unneededSince: number;
      took: { state: SharedState; pid: number } | null;
    }
  /** Left as it is; with `orphan` when a dead holder's command still runs. */
  | { kind: 'left'; key: SharedKey; reason: string; orphan?: OrphanCommand };

export interface SharedTeardownNeed {
  lane: string;
  resource: string;
}

/**
 * Another repository's record of the same server: a shared service of the same name whose stop command, and whose
 * variables that choose the server, match. Its lanes and teardowns keep the server up as this repository's do.
 */
export interface SharedPeer {
  repository: string;
  /** Its repository's folder no longer exists, as when a scratch clone was deleted. */
  folderGone: boolean;
  /** Its active lanes that need it, by id. */
  lanes: string[];
  holding: SharedTeardownNeed[];
}

/**
 * A shared service as its repository's lanes see it. Its state, `since`, `by`, `problem` and `attempts` are the
 * server's: its own record's, unless that reads stopped while another record of the same server doesn't, which
 * `stopIdleRecords` leaves when the server runs for another repository's lanes. Then they are that record's.
 */
export interface SharedServiceStatus {
  repository: string;
  /** Its repository's folder no longer exists, as when a scratch clone was deleted. */
  folderGone: boolean;
  name: string;
  /** `running` also after a start that failed, which may have left the server partly up; `problem` says so. */
  state: SharedState;
  /** When it entered its state. */
  since: number;
  /** The active lanes that need it, by id. */
  lanes: string[];
  /** The resource rows that need it and are held: by a create or teardown running now, or by one whose process died. */
  holding: SharedTeardownNeed[];
  /** The other repositories' records of the same server, whose lanes and teardowns keep it up too. */
  sameServer: SharedPeer[];
  /**
   * Since when nothing has needed the server, in this repository or one in `sameServer`, as recorded at the transition
   * that left none; null while something does.
   */
  unneededSince: number | null;
  /**
   * When the sweep stops it unless something needs it again first; null while an active lane needs it or a resource
   * row that needs it was taken lately, here or in a repository in `sameServer`, while it is not running, and before a
   * sweep has marked one that nothing needed when it was first seen.
   */
  stopsAt: number | null;
  /** The pid starting or stopping it; null otherwise. */
  by: number | null;
  /** What went wrong at its last failed start or stop; null once one succeeds. */
  problem: string | null;
  /** Failed stops since it last stopped or started. */
  attempts: number;
  commands: SharedCommands;
}

/**
 * Whether a lane counts as active for shared services: neither parked nor ended. A lane being parked is active until its
 * park finishes, unless it was parked before, which a park retried by the sweep is.
 */
export function laneActive(park: LanePark | null): boolean {
  if (!park) return true;
  if (park.state === 'waking') return true;
  return park.state === 'parking' && park.parkedAt === null;
}

const ACTIVE_PARK = `(p.claim_id IS NULL OR p.state = 'waking' OR (p.state = 'parking' AND p.parked_at IS NULL))`;

const ACTIVE_NEEDERS = `SELECT n.claim_id AS id FROM shared_needs n JOIN claims c ON c.id = n.claim_id
  LEFT JOIN parks p ON p.claim_id = c.id
  WHERE c.project_root = ? AND n.name = ? AND ${ACTIVE_PARK}`;

const HELD_ROWS = `SELECT r.seq, r.claim_id, r.name, r.repository, r.holder_pid, r.holder_start FROM resources r
  WHERE r.holder_pid IS NOT NULL AND r.repository = ? AND EXISTS (SELECT 1 FROM json_each(r.needs) j WHERE j.value = ?)`;

/**
 * A held resource row needing shared service `s` whose hold, at `:now`, is younger than its teardown's timeout plus the
 * shared service's hold. The reads that ask no `ps` count it as needing the service; an older one's holder is left to
 * the stop's claim, which asks `ps` whether it lives.
 */
const RECENT_HOLD = `SELECT 1 FROM resources r WHERE r.holder_pid IS NOT NULL AND r.repository = s.repository
  AND EXISTS (SELECT 1 FROM json_each(r.needs) j WHERE j.value = s.name)
  AND r.holder_since > :now - (r.timeout_ms + ${holdMsSql('s.timeout_ms')})`;

function activeNeeders(db: DatabaseSync, key: SharedKey): string[] {
  return db
    .prepare(`${ACTIVE_NEEDERS} ORDER BY n.claim_id`)
    .all(key.repository, key.name)
    .map(r => text(r, 'id'));
}

function heldRows(db: DatabaseSync, key: SharedKey): Row[] {
  return db.prepare(`${HELD_ROWS} ORDER BY r.seq`).all(key.repository, key.name);
}

function commandsOf(row: Row): SharedCommands {
  return {
    start: text(row, 'start'),
    stop: text(row, 'stop'),
    ready: text(row, 'ready'),
    cwd: text(row, 'cwd'),
    timeoutMs: int(row, 'timeout_ms'),
    env: values(row, 'env'),
  };
}

function holderOf(row: Row): ProcessIdentity | null {
  const pid = optInt(row, 'holder_pid');
  const start = optText(row, 'holder_start');
  return pid !== null && start !== null ? { pid, start } : null;
}

function commandOf(row: Row): ProcessIdentity | null {
  const pid = optInt(row, 'command_pid');
  const start = optText(row, 'command_start');
  return pid !== null && start !== null ? { pid, start } : null;
}

function readRow(db: DatabaseSync, key: SharedKey): Row | undefined {
  return db.prepare('SELECT * FROM shared_services WHERE repository = ? AND name = ?').get(key.repository, key.name);
}

function keyOf(row: Row): SharedKey {
  return { repository: text(row, 'repository'), name: text(row, 'name') };
}

function stateOf(row: Row): SharedState {
  return text(row, 'state') as SharedState;
}

/**
 * What two records of a shared service of one name must share to be one server: the stop command, and the variables
 * recorded from the start's environment that choose the daemon, context and project it reaches. PATH only finds the
 * programs, and differs between checkouts that put their own `node_modules/.bin` on it.
 */
function serverOf(commands: Pick<SharedCommands, 'stop' | 'env'>): string {
  const chosen = Object.entries(commands.env)
    .filter(([variable]) => variable !== 'PATH')
    .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
  return JSON.stringify([commands.stop, chosen]);
}

/**
 * The records of the server shared service `key` is, when its commands are `commands`: its own record first, when it
 * has one, then every other repository's record of a service of its name that is the same server.
 */
function membersOf(db: DatabaseSync, key: SharedKey, commands: SharedCommands): Row[] {
  const server = serverOf(commands);
  const rows = db.prepare('SELECT * FROM shared_services WHERE name = ? ORDER BY repository').all(key.name);
  const own = rows.filter(r => text(r, 'repository') === key.repository);
  const others = rows.filter(r => text(r, 'repository') !== key.repository && serverOf(commandsOf(r)) === server);
  return [...own, ...others];
}

/** An active lane that needs a shared service, with the repository its record of the service is under. */
interface Needer {
  lane: string;
  repository: string;
}

/** The active lanes that need a shared service of `name`, by the repository of the record they need it through. */
function needersOf(db: DatabaseSync, name: string): Map<string, string[]> {
  const rows = db
    .prepare(
      `SELECT c.project_root AS repository, n.claim_id AS id FROM shared_needs n JOIN claims c ON c.id = n.claim_id
       LEFT JOIN parks p ON p.claim_id = c.id WHERE n.name = ? AND ${ACTIVE_PARK} ORDER BY n.claim_id`,
    )
    .all(name);
  const byRepository = new Map<string, string[]>();
  for (const row of rows) {
    const repository = text(row, 'repository');
    byRepository.set(repository, [...(byRepository.get(repository) ?? []), text(row, 'id')]);
  }
  return byRepository;
}

/** The active lanes that need the server through `members`, which are records of one name, in their order. */
function neededBy(db: DatabaseSync, members: readonly Row[]): Needer[] {
  const first = members[0];
  if (!first) return [];
  return neededAmong(members, needersOf(db, text(first, 'name')));
}

function neededAmong(members: readonly Row[], needers: ReadonlyMap<string, readonly string[]>): Needer[] {
  return members.flatMap(row => {
    const repository = text(row, 'repository');
    return (needers.get(repository) ?? []).map(lane => ({ lane, repository }));
  });
}

const STOPPED = "state = 'stopped', since = ?, problem = NULL, attempts = 0, last_attempt_at = NULL, unneeded_since = NULL";

/**
 * A record that runs, held by no start or stop, whose repository has no active lane needing the server, while another
 * record of it that isn't stopped has one; with those lanes.
 */
interface IdleRecord {
  key: SharedKey;
  neededBy: Needer[];
}

function idleRecords(db: DatabaseSync, members: readonly Row[]): IdleRecord[] {
  const first = members[0];
  if (!first || !members.some(m => stateOf(m) === 'running' && holderOf(m) === null)) return [];
  const needers = needersOf(db, text(first, 'name'));
  const elsewhere = neededAmong(
    members.filter(m => stateOf(m) !== 'stopped'),
    needers,
  );
  if (elsewhere.length === 0) return [];
  return members
    .filter(m => stateOf(m) === 'running' && holderOf(m) === null && !needers.has(text(m, 'repository')))
    .map(m => ({ key: keyOf(m), neededBy: elsewhere }));
}

/**
 * Writes each of `members`' idle records as stopped, leaving the server to the records whose lanes need it: 0.6.3 and
 * older read each record as its own repository's server, and stop one that runs with no lane of its repository 5
 * minutes after it was marked unneeded, or after they first find it so, whatever the lanes of another repository's
 * record need. A stopped record they leave alone.
 */
function stopIdleRecords(db: DatabaseSync, members: readonly Row[], now: number): IdleRecord[] {
  const stop = db.prepare(
    `UPDATE shared_services SET ${STOPPED} WHERE repository = ? AND name = ? AND state = 'running' AND holder_pid IS NULL`,
  );
  const idle = idleRecords(db, members);
  for (const record of idle) stop.run(now, record.key.repository, record.key.name);
  return idle;
}

function where(key: SharedKey, repository: string): string {
  return repository === key.repository ? '' : ` in ${repository}`;
}

function describeNeeders(key: SharedKey, needers: readonly Needer[]): string {
  const here = needers.filter(n => n.repository === key.repository).map(n => n.lane);
  const parts = here.length > 0 ? [`lanes ${here.join(', ')}`] : [];
  for (const repository of new Set(needers.map(n => n.repository))) {
    if (repository === key.repository) continue;
    const lanes = needers.filter(n => n.repository === repository).map(n => n.lane);
    parts.push(`${lanes.length === 1 ? 'lane' : 'lanes'} ${lanes.join(', ')} in ${repository}`);
  }
  const verb = here.length === 0 && needers.length === 1 ? 'needs' : 'need';
  const why = here.length < needers.length ? ' (the same server: same name and stop command)' : '';
  return `${parts.join(' and ')} ${verb} it${why}`;
}

/**
 * Since when nothing has needed the server whose records are `members`: the latest moment any of them was marked
 * unneeded; null while one that is not stopped was never marked.
 */
function unneededSinceOf(members: readonly Row[]): number | null {
  let latest: number | null = null;
  for (const row of members) {
    const since = optInt(row, 'unneeded_since');
    if (since === null) {
      if (stateOf(row) !== 'stopped') return null;
    } else latest = Math.max(latest ?? since, since);
  }
  return latest;
}

function lastAttemptOf(members: readonly Row[]): number | null {
  const attempts = members.flatMap(row => {
    const at = optInt(row, 'last_attempt_at');
    return at === null ? [] : [at];
  });
  return attempts.length === 0 ? null : Math.max(...attempts);
}

/**
 * The holders of shared services and of resource rows, and the shells of shared services' commands, as `ps` saw them
 * before the write lock.
 */
export interface SharedHolders {
  table: ReadonlyMap<number, string> | undefined;
  seen: ReadonlySet<string>;
  /** The wall clock at the snapshot, which a command's own timeout runs on. */
  wallNow: number;
}

function seenKey(pid: number, start: string): string {
  return `${String(pid)}:${start}`;
}

export function sharedHoldersBeforeLock(db: DatabaseSync, processes: ProcessTable): SharedHolders {
  const seen = new Set<string>();
  const pids = new Set<number>();
  const holders = [
    ...db.prepare('SELECT holder_pid AS pid, holder_start AS start FROM shared_services WHERE holder_pid IS NOT NULL').all(),
    ...db.prepare('SELECT holder_pid AS pid, holder_start AS start FROM resources WHERE holder_pid IS NOT NULL').all(),
  ];
  const commands = db
    .prepare('SELECT command_pid AS pid, command_start AS start FROM shared_services WHERE command_pid IS NOT NULL')
    .all();
  for (const row of [...holders, ...commands]) {
    const pid = int(row, 'pid');
    seen.add(seenKey(pid, text(row, 'start')));
    pids.add(pid);
  }
  const table = pids.size === 0 ? new Map<number, string>() : processes.startTimes([...pids]);
  return { table, seen, wallNow: Date.now() };
}

/** Whether `holder` was in the snapshot and the snapshot proves it gone; a holder taken on after the snapshot counts as alive. */
function provenGone(holder: ProcessIdentity, holders: SharedHolders): boolean {
  if (!holders.seen.has(seenKey(holder.pid, holder.start))) return false;
  return isProven(judgeProcess(holder, holders.table));
}

function sameHolder(row: Row, me: ProcessIdentity): boolean {
  const holder = holderOf(row);
  return holder !== null && holder.pid === me.pid && holder.start === me.start;
}

/**
 * The command a row's holder recorded and left running, unless the snapshot proves its shell gone. A command has ended
 * once its shell has exited, as it has for a live holder: what it left running then is the server it started. A command
 * recorded after the snapshot counts as running.
 */
function orphanOf(row: Row, holders: SharedHolders): OrphanCommand | null {
  const shell = commandOf(row);
  if (!shell) return null;
  if (provenGone(shell, holders)) return null;
  return { shell, overdue: holders.wallNow - startMs(shell.start) > int(row, 'timeout_ms') + PS_START_SLACK_MS };
}

function describeOrphan(state: SharedState, holder: ProcessIdentity, orphan: OrphanCommand): string {
  const what = state === 'starting' ? 'start' : 'stop';
  return `the ${what} that pid ${String(holder.pid)} left running when it died still runs as pid ${String(orphan.shell.pid)}`;
}

/**
 * Records what a lane needs: exactly `names`. A name it no longer needs is marked as unneeded from `now` when the lane
 * is active and was the last active lane needing it; one it needs again is no longer marked while the lane is active.
 */
export function recordLaneNeeds(
  db: DatabaseSync,
  laneId: string,
  repository: string,
  names: readonly string[],
  now: number,
): void {
  const before = new Set(
    db
      .prepare('SELECT name FROM shared_needs WHERE claim_id = ?')
      .all(laneId)
      .map(r => text(r, 'name')),
  );
  const wanted = new Set(names);
  const insert = db.prepare('INSERT OR IGNORE INTO shared_needs (claim_id, name) VALUES (?, ?)');
  for (const name of wanted) insert.run(laneId, name);
  const dropped = [...before].filter(n => !wanted.has(n));
  const remove = db.prepare('DELETE FROM shared_needs WHERE claim_id = ? AND name = ?');
  for (const name of dropped) remove.run(laneId, name);
  if (!laneActive(readPark(db, laneId))) return;
  markUnneeded(db, repository, dropped, now);
  const clear = db.prepare('UPDATE shared_services SET unneeded_since = NULL WHERE repository = ? AND name = ?');
  for (const name of wanted) clear.run(repository, name);
}

/** The shared services a lane needs and its repository, read before a transition that may end its need. */
export function laneNeeds(db: DatabaseSync, laneId: string): SharedKey[] {
  return db
    .prepare(
      'SELECT c.project_root AS repository, n.name FROM shared_needs n JOIN claims c ON c.id = n.claim_id WHERE n.claim_id = ?',
    )
    .all(laneId)
    .map(r => ({ repository: text(r, 'repository'), name: text(r, 'name') }));
}

/**
 * Marks each of `names` in `repository` as unneeded from `now` when no active lane needs it: the moment the last of
 * them parked or ended, or a resource row that needs it let go. A held resource row doesn't hold the mark back: the
 * stop's claim refuses while its holder lives, and its letting go marks the service again.
 *
 * A record that runs while an active lane needs the same server through another repository's record is written as
 * stopped instead, as `stopIdleRecords` says. A record that reads stopped is never marked, since 0.6.4 to 0.7.1 keep a
 * record's mark when their start writes it as running: the records of the same server that don't read stopped are
 * marked, unless a lane needs one of them.
 */
export function markUnneeded(db: DatabaseSync, repository: string, names: readonly string[], now: number): void {
  const mark = db.prepare('UPDATE shared_services SET unneeded_since = ? WHERE repository = ? AND name = ?');
  for (const name of new Set(names)) {
    const key = { repository, name };
    if (activeNeeders(db, key).length > 0) continue;
    const row = readRow(db, key);
    if (!row) continue;
    const members = membersOf(db, key, commandsOf(row));
    if (stateOf(row) !== 'stopped') {
      if (stopIdleRecords(db, members, now).every(r => r.key.repository !== repository)) mark.run(now, repository, name);
      continue;
    }
    const up = members.filter(m => stateOf(m) !== 'stopped');
    if (neededBy(db, up).length === 0) for (const m of up) mark.run(now, text(m, 'repository'), name);
  }
}

/** `markUnneeded` for what `needs` held, once a lane has stopped being active. */
export function markNeedsUnneeded(db: DatabaseSync, needs: readonly SharedKey[], now: number): void {
  for (const need of needs) markUnneeded(db, need.repository, [need.name], now);
}

/**
 * Writes `key`'s record as `state` with `commands`, held by `holder` when it is starting: a new record, or the one it
 * has. The command of a holder before it is forgotten.
 */
function writeOwn(
  db: DatabaseSync,
  key: SharedKey,
  exists: boolean,
  state: 'starting' | 'running',
  commands: SharedCommands,
  holder: ProcessIdentity | null,
  now: number,
): void {
  const fields = [
    now,
    commands.start,
    commands.stop,
    commands.ready,
    commands.cwd,
    commands.timeoutMs,
    JSON.stringify(commands.env),
    holder?.pid ?? null,
    holder?.start ?? null,
  ];
  if (!exists) {
    db.prepare(
      `INSERT INTO shared_services (repository, name, state, since, start, stop, ready, cwd, timeout_ms, env, holder_pid, holder_start)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(key.repository, key.name, state, ...fields);
    return;
  }
  db.prepare(
    `UPDATE shared_services SET state = ?, since = ?, start = ?, stop = ?, ready = ?, cwd = ?, timeout_ms = ?, env = ?,
       holder_pid = ?, holder_start = ?, command_pid = NULL, command_start = NULL WHERE repository = ? AND name = ?`,
  ).run(state, ...fields, key.repository, key.name);
}

/**
 * Takes the start of a shared service for `need`, or says why not: `running` when it is recorded as running with no
 * problem (unless `foundDown`, when the caller found it not answering), `busy` while a live process starts or stops it,
 * or while the shell of the command of one that died still runs. A start or stop whose holder the snapshot proves gone,
 * and whose command's shell it proves exited, is taken over. The commands recorded are `spec`, or for a teardown, those of its last start.
 * Either way it no longer counts as unneeded.
 *
 * Another repository's record of the same server counts as this one's: a start or stop it holds makes this one wait,
 * and a record with none that is stopped joins one recorded as running. A lane's join writes its record as running; a
 * teardown's leaves it as it is. Once a lane needs the server, the records no lane needs are written as stopped (see
 * `stopIdleRecords`). The start holds every record of the server, and `finishStart` or `failStart` lets go of them.
 */
export function beginStart(
  db: DatabaseSync,
  need: SharedNeed,
  name: string,
  spec: SharedCommands | null,
  foundDown: boolean,
  me: ProcessIdentity,
  holders: SharedHolders,
  now: number,
): SharedStartClaim {
  const key = { repository: need.repository, name };
  const row = readRow(db, key);
  if (need.kind === 'lane') db.prepare('INSERT OR IGNORE INTO shared_needs (claim_id, name) VALUES (?, ?)').run(need.lane, name);
  const commands = spec ?? (row ? commandsOf(row) : null);
  if (!commands) return { kind: 'unknown', key };
  if (row)
    db.prepare('UPDATE shared_services SET unneeded_since = NULL WHERE repository = ? AND name = ?').run(key.repository, name);
  const members = membersOf(db, key, commands);
  let took: { state: SharedState; pid: number } | null = null;
  for (const member of members) {
    const state = stateOf(member);
    const holder = holderOf(member);
    if ((state !== 'starting' && state !== 'stopping') || !holder) continue;
    const busy = { kind: 'busy', key, state, holder, since: int(member, 'since'), timeoutMs: int(member, 'timeout_ms') } as const;
    if (!provenGone(holder, holders)) return { ...busy, orphan: null };
    const orphan = orphanOf(member, holders);
    if (orphan) return { ...busy, orphan };
    took ??= { state, pid: holder.pid };
  }
  const answers = (r: Row) => stateOf(r) === 'running' && optText(r, 'problem') === null;
  if (!foundDown && took === null) {
    if (row && answers(row)) {
      if (need.kind === 'lane') stopIdleRecords(db, membersOf(db, key, commandsOf(row)), now);
      return { kind: 'running', key, commands: commandsOf(row) };
    }
    if ((!row || stateOf(row) === 'stopped') && members.some(answers)) {
      if (need.kind === 'lane') {
        writeOwn(db, key, row !== undefined, 'running', commands, null, now);
        stopIdleRecords(db, membersOf(db, key, commands), now);
      }
      return { kind: 'running', key, commands };
    }
  }
  writeOwn(db, key, row !== undefined, 'starting', commands, me, now);
  const hold = db.prepare(
    `UPDATE shared_services SET state = 'starting', since = ?, holder_pid = ?, holder_start = ?, command_pid = NULL,
       command_start = NULL WHERE repository = ? AND name = ?`,
  );
  for (const member of members) {
    const other = keyOf(member);
    if (other.repository !== key.repository) hold.run(now, me.pid, me.start, other.repository, name);
  }
  return { kind: 'claimed', key, commands, took };
}

function holds(db: DatabaseSync, key: SharedKey, state: SharedState, me: ProcessIdentity): boolean {
  const row = readRow(db, key);
  return row !== undefined && stateOf(row) === state && sameHolder(row, me);
}

/**
 * Sets `set` on each record of the server whose start or stop `me` holds through `key`'s record: that record, and the
 * same server's records in other repositories that `me` holds with it. Nothing when `me` doesn't hold `key`'s record.
 */
function updateHeld(db: DatabaseSync, key: SharedKey, me: ProcessIdentity, set: string, ...values: SQLInputValue[]): void {
  const row = readRow(db, key);
  if (!row || !sameHolder(row, me)) return;
  const update = db.prepare(
    `UPDATE shared_services SET ${set} WHERE repository = ? AND name = ? AND holder_pid = ? AND holder_start = ?`,
  );
  for (const member of membersOf(db, key, commandsOf(row))) {
    if (sameHolder(member, me)) update.run(...values, text(member, 'repository'), key.name, me.pid, me.start);
  }
}

/**
 * Records the shell of the start or stop command `me` runs for a shared service, which leads a process group of its
 * own, so a process taking over once `me` has died waits for that command. False when `me` no longer holds it.
 */
export function noteCommand(db: DatabaseSync, key: SharedKey, shell: ProcessIdentity, me: ProcessIdentity): boolean {
  const row = readRow(db, key);
  if (!row || !sameHolder(row, me)) return false;
  updateHeld(db, key, me, 'command_pid = ?, command_start = ?', shell.pid, shell.start);
  return true;
}

/** Forgets the command `me` recorded, once it has ended. */
export function endCommand(db: DatabaseSync, key: SharedKey, me: ProcessIdentity): void {
  updateHeld(db, key, me, 'command_pid = NULL, command_start = NULL');
}

const LET_GO = 'holder_pid = NULL, holder_start = NULL, command_pid = NULL, command_start = NULL';

/**
 * Lets go of the records of the server whose start or stop `me` holds through `key`'s record, leaving it recorded as
 * running: each record whose repository has an active lane that needs the server gets `running`, or `key`'s alone
 * when none has, and the others are written as stopped, as `stopIdleRecords` says. Nothing when `me` doesn't hold
 * `key`'s record.
 */
function letGoRunning(
  db: DatabaseSync,
  key: SharedKey,
  me: ProcessIdentity,
  now: number,
  running: string,
  ...values: SQLInputValue[]
): void {
  const row = readRow(db, key);
  if (!row || !sameHolder(row, me)) return;
  const held = membersOf(db, key, commandsOf(row)).filter(member => sameHolder(member, me));
  const needed = held.filter(member => activeNeeders(db, keyOf(member)).length > 0);
  const kept = new Set((needed.length > 0 ? needed : [row]).map(member => text(member, 'repository')));
  const mine = 'WHERE repository = ? AND name = ? AND holder_pid = ? AND holder_start = ?';
  const keep = db.prepare(`UPDATE shared_services SET ${running} ${mine}`);
  const stop = db.prepare(`UPDATE shared_services SET ${STOPPED}, ${LET_GO} ${mine}`);
  for (const member of held) {
    const repository = text(member, 'repository');
    if (kept.has(repository)) keep.run(...values, repository, key.name, me.pid, me.start);
    else stop.run(now, repository, key.name, me.pid, me.start);
  }
}

/** Records the start `me` holds as done: the shared service runs. False when `me` no longer holds it. */
export function finishStart(db: DatabaseSync, key: SharedKey, me: ProcessIdentity, now: number): boolean {
  if (!holds(db, key, 'starting', me)) return false;
  letGoRunning(
    db,
    key,
    me,
    now,
    `state = 'running', since = ?, ${LET_GO}, problem = NULL, attempts = 0, last_attempt_at = NULL`,
    now,
  );
  return true;
}

/**
 * Records the start `me` holds as failed. It may have left the server partly up, so the shared service stays recorded
 * as running, with the problem: the sweep stops it once nothing needs it, and a lane's next start runs its start again.
 */
export function failStart(db: DatabaseSync, key: SharedKey, problem: string, me: ProcessIdentity, now: number): void {
  if (!holds(db, key, 'starting', me)) return;
  letGoRunning(db, key, me, now, `state = 'running', since = ?, ${LET_GO}, problem = ?`, now, problem);
}

export interface StopWindows {
  /** A shared service unneeded at or before this moment is due to stop. */
  idleSince: number;
  /** A failed stop at or before this moment is due to be tried again. */
  retrySince: number;
}

/**
 * Takes the stop of a shared service once nothing needs it: no active lane, and no resource row held by a process the
 * snapshot doesn't prove gone. It must have been unneeded since `windows.idleSince`; one nothing needs that was never
 * marked is marked now. A start or stop whose holder the snapshot proves gone is taken over once its command's shell
 * has exited; until then it is left, with that command.
 *
 * The other repositories' records of the same server count as this one's: their holders, lanes and resource rows keep
 * it up, and it is unneeded since the latest of their marks. The stop holds every record of the server.
 */
export function beginStop(
  db: DatabaseSync,
  key: SharedKey,
  me: ProcessIdentity,
  holders: SharedHolders,
  now: number,
  windows: StopWindows,
): SharedStopClaim {
  const row = readRow(db, key);
  if (!row) return { kind: 'left', key, reason: 'it is not recorded' };
  const state = stateOf(row);
  if (state === 'stopped') return { kind: 'left', key, reason: 'it is stopped' };
  const members = membersOf(db, key, commandsOf(row));
  let took: { state: SharedState; pid: number } | null = null;
  const deadHeld: Row[] = [];
  for (const member of members) {
    const holder = holderOf(member);
    if (!holder) continue;
    const doing = stateOf(member);
    if (!provenGone(holder, holders)) {
      return { kind: 'left', key, reason: `pid ${String(holder.pid)} is ${doing} it${where(key, text(member, 'repository'))}` };
    }
    took ??= { state: doing, pid: holder.pid };
    deadHeld.push(member);
  }
  const lanes = neededBy(db, members);
  if (lanes.length > 0) return { kind: 'left', key, reason: describeNeeders(key, lanes) };
  const held = members
    .flatMap(member => heldRows(db, keyOf(member)))
    .find(r => {
      const h = holderOf(r);
      return h !== null && !provenGone(h, holders);
    });
  if (held) {
    const lane = `lane ${text(held, 'claim_id')}${where(key, text(held, 'repository'))}`;
    return {
      kind: 'left',
      key,
      reason: `resource ${text(held, 'name')} of ${lane}, which needs it, is being created or torn down`,
    };
  }
  const lastAttempt = lastAttemptOf(members);
  if (state === 'running' && lastAttempt !== null && lastAttempt > windows.retrySince) {
    return { kind: 'left', key, reason: 'its last stop failed lately' };
  }
  const unneededSince = unneededSinceOf(members);
  if (unneededSince === null) {
    const mark = db.prepare(
      "UPDATE shared_services SET unneeded_since = ? WHERE repository = ? AND name = ? AND unneeded_since IS NULL AND state != 'stopped'",
    );
    for (const member of members) mark.run(now, text(member, 'repository'), key.name);
    return { kind: 'left', key, reason: 'nothing needs it from now' };
  }
  if (unneededSince > windows.idleSince) return { kind: 'left', key, reason: 'it was needed lately' };
  for (const member of deadHeld) {
    const holder = holderOf(member);
    const orphan = orphanOf(member, holders);
    if (holder && orphan) return { kind: 'left', key, reason: describeOrphan(stateOf(member), holder, orphan), orphan };
  }
  const hold = db.prepare(
    `UPDATE shared_services SET state = 'stopping', since = ?, holder_pid = ?, holder_start = ?, command_pid = NULL,
       command_start = NULL WHERE repository = ? AND name = ?`,
  );
  for (const member of members) hold.run(now, me.pid, me.start, text(member, 'repository'), key.name);
  const others = members.slice(1).map(member => ({ key: keyOf(member), commands: commandsOf(member) }));
  return { kind: 'claimed', key, commands: commandsOf(row), others, unneededSince, took };
}

/** Records the stop `me` holds as done, for every record of the server it holds. */
export function finishStop(db: DatabaseSync, key: SharedKey, me: ProcessIdentity, now: number): void {
  if (!holds(db, key, 'stopping', me)) return;
  updateHeld(db, key, me, `${STOPPED}, ${LET_GO}`, now);
}

/** Records the stop `me` holds as failed: the shared service is still running, with the problem, until a later sweep's stop. */
export function failStop(db: DatabaseSync, key: SharedKey, problem: string, me: ProcessIdentity, now: number): void {
  if (!holds(db, key, 'stopping', me)) return;
  letGoRunning(
    db,
    key,
    me,
    now,
    `state = 'running', since = ?, ${LET_GO}, problem = ?, attempts = attempts + 1, last_attempt_at = ?`,
    now,
    problem,
    now,
  );
}

const NO_ACTIVE_LANE = `NOT EXISTS (SELECT 1 FROM shared_needs n JOIN claims c ON c.id = n.claim_id
    LEFT JOIN parks p ON p.claim_id = c.id
    WHERE c.project_root = s.repository AND n.name = s.name AND ${ACTIVE_PARK})`;

const UNNEEDED = `${NO_ACTIVE_LANE} AND NOT EXISTS (${RECENT_HOLD})`;

/**
 * The shared services the sweep may have to stop or mark, by one read: those no active lane of their repository needs,
 * unmarked or unneeded since `windows.idleSince`, that are running with no stop failed after `windows.retrySince`, or
 * that a start or stop has held for longer than `sharedHoldMs`. A held resource row counts as needing its services
 * while it was taken lately; an older one is left to the stop's claim, which asks `ps` whether its holder lives. The
 * sweep looks at each, and says why it leaves one another repository's record of the same server keeps up.
 */
export function stopCandidates(db: DatabaseSync, now: number, windows: StopWindows): SharedKey[] {
  return db
    .prepare(
      `SELECT s.repository, s.name FROM shared_services s
       WHERE (s.unneeded_since IS NULL OR s.unneeded_since <= :idleSince)
         AND ((s.state = 'running' AND (s.last_attempt_at IS NULL OR s.last_attempt_at <= :retrySince))
           OR (s.state IN ('starting', 'stopping') AND s.since <= :now - ${holdMsSql('s.timeout_ms')}))
         AND ${UNNEEDED}
       ORDER BY s.repository, s.name`,
    )
    .all({ idleSince: windows.idleSince, retrySince: windows.retrySince, now })
    .map(r => ({ repository: text(r, 'repository'), name: text(r, 'name') }));
}

function heldLately(db: DatabaseSync, key: SharedKey, now: number): boolean {
  return (
    db
      .prepare(`SELECT 1 FROM shared_services s WHERE s.repository = :repository AND s.name = :name AND EXISTS (${RECENT_HOLD})`)
      .get({ repository: key.repository, name: key.name, now }) !== undefined
  );
}

/** Every record, grouped into the servers they are: the records of one name that `membersOf` counts as one. */
function servers(db: DatabaseSync): Row[][] {
  const grouped = new Map<string, Row[]>();
  for (const row of db.prepare('SELECT * FROM shared_services ORDER BY name, repository').all()) {
    const server = JSON.stringify([text(row, 'name'), serverOf(commandsOf(row))]);
    grouped.set(server, [...(grouped.get(server) ?? []), row]);
  }
  return [...grouped.values()];
}

/** A record written as stopped while another record of the same server runs for its lanes, and those lanes. */
export interface StoppedRecord {
  key: SharedKey;
  reason: string;
}

/**
 * Writes as stopped every idle record, as `stopIdleRecords` says. Versions before this one leave such records: 0.6.4
 * to 0.7.1 write every record of the server as running at each start, and every version leaves a repository's record
 * running when its last lane leaves.
 */
export function stopIdleRecordsEverywhere(db: DatabaseSync, now: number): StoppedRecord[] {
  return servers(db).flatMap(members =>
    stopIdleRecords(db, members, now).map(r => ({ key: r.key, reason: describeNeeders(r.key, r.neededBy) })),
  );
}

/**
 * Whether the sweep has a shared service to stop or mark, or a record to write as stopped: an idle record (see
 * `stopIdleRecords`), or a stop candidate no lane or resource row of another repository's record of the same server
 * needs, whose server was unmarked or unneeded since `windows.idleSince` in each of them. Each server is read once.
 */
export function stopsDue(db: DatabaseSync, now: number, windows: StopWindows): boolean {
  const all = servers(db);
  if (all.some(members => idleRecords(db, members).length > 0)) return true;
  const candidates = new Set(stopCandidates(db, now, windows).map(key => JSON.stringify([key.repository, key.name])));
  return all.some(members => {
    if (!members.some(m => candidates.has(JSON.stringify([text(m, 'repository'), text(m, 'name')])))) return false;
    if (neededBy(db, members).length > 0 || members.some(m => heldLately(db, keyOf(m), now))) return false;
    const since = unneededSinceOf(members);
    return since === null || since <= windows.idleSince;
  });
}

function holdingOf(db: DatabaseSync, key: SharedKey): SharedTeardownNeed[] {
  return heldRows(db, key).map(r => ({ lane: text(r, 'claim_id'), resource: text(r, 'name') }));
}

function folderGone(dir: string): boolean {
  try {
    return !fs.statSync(dir).isDirectory();
  } catch {
    return true;
  }
}

/** Every shared service with what needs it, and when the sweep stops it as of `now`. */
export function readShared(db: DatabaseSync, now: number): SharedServiceStatus[] {
  return db
    .prepare('SELECT * FROM shared_services ORDER BY repository, name')
    .all()
    .map(row => {
      const key = keyOf(row);
      const members = membersOf(db, key, commandsOf(row));
      const server = stateOf(row) === 'stopped' ? (members.find(m => stateOf(m) !== 'stopped') ?? row) : row;
      const state = stateOf(server);
      const sameServer = members.slice(1).map(member => {
        const other = keyOf(member);
        return {
          repository: other.repository,
          folderGone: folderGone(other.repository),
          lanes: activeNeeders(db, other),
          holding: holdingOf(db, other),
        };
      });
      const unneededSince = unneededSinceOf(members);
      const lastAttempt = lastAttemptOf(members);
      const idle = state === 'running' && neededBy(db, members).length === 0 && !members.some(m => heldLately(db, keyOf(m), now));
      const stopsAt =
        idle && unneededSince !== null
          ? Math.max(unneededSince + SHARED_IDLE_MS, lastAttempt === null ? 0 : lastAttempt + SHARED_STOP_RETRY_MS)
          : null;
      return {
        ...key,
        folderGone: folderGone(key.repository),
        state,
        since: int(server, 'since'),
        lanes: activeNeeders(db, key),
        holding: holdingOf(db, key),
        sameServer,
        unneededSince,
        stopsAt,
        by: optInt(server, 'holder_pid'),
        problem: optText(server, 'problem'),
        attempts: int(server, 'attempts'),
        commands: commandsOf(row),
      };
    });
}
