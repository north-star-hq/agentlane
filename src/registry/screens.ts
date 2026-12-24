import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { CLI, TOOL } from '../name.ts';
import { ALL_ON_NAME, ON_NAME_PATTERN, RESERVED_ON_NAMES } from '../on-names.ts';
import type { ProjectPlatform } from '../project/config.ts';
import type { LanePark } from './parks.ts';
import { readPark, readPhonePark } from './parks.ts';
import { LAST_CALL_FILE, lanesRoot, UP_FILE } from './paths.ts';
import { UsageError } from './refusal.ts';
import { loadLane } from './rows.ts';
import type { Row } from './store.ts';
import { optText, text } from './store.ts';
import type { Lane } from './types.ts';

/**
 * `put away`: it gave its phone back or stopped its browser, stays the lane's, and comes back when it is next used. `lost`: a
 * phone of the lane's own that the lane came back without, which counts as the lane's until it is brought up again or given
 * back.
 */
export type ScreenState = 'running' | 'put away' | 'lost';

/** A phone or browser of a lane, under the name `--on` takes. */
export interface LaneScreen {
  name: string;
  platform: ProjectPlatform;
  /** The app of the project's `apps` it was added for; null when none was named. */
  app: string | null;
  /** Whether the lane's own row holds it, with the lane's ports, services and data. */
  own: boolean;
  /**
   * The registry row that holds it, which its driver, logs, browser session and evidence go by: the lane's own, or a row
   * beside it with a phone or a browser and their ports, and none of the lane's services or resources.
   */
  row: Lane;
  state: ScreenState;
  /** How the row was parked, and what comes back; null while it is awake. */
  park: LanePark | null;
}

/** What ties a row beside a lane's own to its lane. */
export interface ScreenTie {
  lane: string;
  name: string;
  platform: ProjectPlatform;
  app: string | null;
}

const BESIDE = `SELECT c.*, s.lane_id, s.name AS on_name, s.platform AS on_platform, s.app AS on_app
  FROM lane_screens s JOIN claims c ON c.id = s.claim_id`;

/** The rows beside the lane's own, oldest first, each with the columns of `claims` and those `tieFrom` reads. */
export function besideRows(db: DatabaseSync, laneId: string): Row[] {
  return db.prepare(`${BESIDE} WHERE s.lane_id = ? ORDER BY c.created_at, s.name`).all(laneId);
}

/** The rows whose lane has ended without them, as when agentlane 0.8.0 or earlier ended it. */
export function leftRows(db: DatabaseSync): Row[] {
  return db.prepare(`${BESIDE} WHERE s.lane_id NOT IN (SELECT id FROM claims) ORDER BY c.created_at, s.name`).all();
}

export function tieFrom(row: Row): ScreenTie {
  return {
    lane: text(row, 'lane_id'),
    name: text(row, 'on_name'),
    platform: text(row, 'on_platform') as ProjectPlatform,
    app: optText(row, 'on_app'),
  };
}

/** What ties row `id` to its lane; null for a lane's own row. */
export function tieOf(db: DatabaseSync, id: string): ScreenTie | null {
  const row = db
    .prepare('SELECT lane_id, name AS on_name, platform AS on_platform, app AS on_app FROM lane_screens WHERE claim_id = ?')
    .get(id);
  return row ? tieFrom(row) : null;
}

/** A row in words: its lane, or its name and lane when it stands beside the lane's own. */
export function describeRow(id: string, tie: Pick<ScreenTie, 'lane' | 'name'> | null): string {
  return tie ? `${tie.name} of lane ${tie.lane}` : `lane ${id}`;
}

export function insertTie(db: DatabaseSync, id: string, tie: ScreenTie): void {
  db.prepare('INSERT INTO lane_screens (claim_id, lane_id, name, platform, app) VALUES (?, ?, ?, ?, ?)').run(
    id,
    tie.lane,
    tie.name,
    tie.platform,
    tie.app,
  );
}

/** Every phone and browser the lane has, its own row's first, those that were put away included. */
export function screensOf(db: DatabaseSync, laneId: string): LaneScreen[] {
  const own = loadLane(db, laneId);
  if (!own) return [];
  const park = readPark(db, laneId);
  const phonePark = readPhonePark(db, laneId);
  const screens: LaneScreen[] = [];
  const phone = own.device ?? phonePark?.restarts.device ?? park?.restarts.device;
  if (phone) {
    const { platform } = phone;
    const state = own.device ? 'running' : 'put away';
    screens.push({ name: platform, platform, app: null, own: true, row: own, state, park: phonePark ?? park });
  }
  if (own.browser) {
    const state = park?.state === 'parked' && park.restarts.browser !== null ? 'put away' : 'running';
    screens.push({ name: 'web', platform: 'web', app: null, own: true, row: own, state, park });
  }
  for (const found of besideRows(db, laneId)) {
    const row = loadLane(db, text(found, 'id'));
    if (!row) continue;
    const { name, platform, app } = tieFrom(found);
    const rowPark = readPhonePark(db, row.id) ?? readPark(db, row.id);
    const away = platform === 'web' ? rowPark?.state === 'parked' : row.device === null;
    screens.push({ name, platform, app, own: false, row, state: away ? 'put away' : 'running', park: rowPark });
  }
  return screens;
}

/** What `up` recorded of the lane's own row, as far as it says which phone the lane has there. */
interface OwnRecord {
  platform?: ProjectPlatform | null;
  platforms?: ProjectPlatform[];
  released?: ProjectPlatform[];
  lostClaim?: ProjectPlatform;
}

/** The platform of the phone on the lane's own row, by what `up` recorded: the one it brought up there and nobody gave back. */
function recordedPhone(stateDir: string, laneId: string): ProjectPlatform | null {
  try {
    const { platform, platforms, released, lostClaim } = JSON.parse(
      fs.readFileSync(path.join(lanesRoot(stateDir), laneId, UP_FILE), 'utf8'),
    ) as OwnRecord;
    const up = platforms ?? (platform ? [platform] : []);
    return up.findLast(p => p !== 'web' && !released?.includes(p)) ?? lostClaim ?? null;
  } catch {
    return null;
  }
}

/**
 * Every phone and browser that counts as the lane's: those it has, and in a lane that has another phone or several browsers
 * the phone of its own that it came back without, so that a call that names none doesn't go to the phone that is left.
 */
export function countedScreens(db: DatabaseSync, stateDir: string, laneId: string): LaneScreen[] {
  const screens = screensOf(db, laneId);
  const phones = screens.filter(s => s.platform !== 'web');
  if ((phones.length === 0 && screens.length < 2) || phones.some(s => s.own)) return screens;
  const row = loadLane(db, laneId);
  const lost = row && lostPhone(stateDir, row, screens);
  return lost ? [{ ...lost, park: readPark(db, laneId) }, ...screens] : screens;
}

/**
 * The phone of the lane's own that it came back without, by its own `row`, also in a lane with one browser, whose calls go on
 * as in one that never had a phone; null with none.
 */
export function lostPhone(stateDir: string, row: Lane, screens: readonly LaneScreen[]): LaneScreen | null {
  if (row.device || screens.some(s => s.own && s.platform !== 'web')) return null;
  const name = recordedPhone(stateDir, row.id);
  if (name === null || screens.some(s => s.name === name)) return null;
  return { name, platform: name, app: null, own: true, row, state: 'lost', park: null };
}

/**
 * What tells this phone or browser of a lane from another that takes its place, in the same row or under the same name:
 * the row, and the phone it runs on or gave back, or when its browser was made.
 */
export function heldAs({ row, park, platform }: Pick<LaneScreen, 'row' | 'park' | 'platform'>): string {
  if (platform === 'web') return `${row.id} web ${String(row.browser?.createdAt)}`;
  const away = park?.restarts.device;
  return `${row.id} ${platform} ${row.device?.id ?? (away ? `put away ${away.id}` : 'none')}`;
}

/** What the lane has now as `before`, by its row and name, also when that is on another emulator since. */
export function screenOnRow(now: readonly LaneScreen[], before: LaneScreen): LaneScreen | undefined {
  return now.find(s => s.row.id === before.row.id && s.name === before.name);
}

/** Whether a lane's phone or browser is still the one it was, also once it was put away or brought back since. */
export function sameScreen(now: LaneScreen, before: LaneScreen): boolean {
  if (now.row.id !== before.row.id || now.platform !== before.platform) return false;
  return now.platform === 'web'
    ? now.row.browser?.createdAt === before.row.browser?.createdAt
    : phoneName(now) === phoneName(before);
}

export type FoundScreen = { kind: 'found'; screen: LaneScreen } | { kind: 'none' } | { kind: 'several'; screens: LaneScreen[] };

/**
 * The phone or browser `name` means: the one called that, or for a platform's name the only one of that platform. Two of
 * one name, which only an older agentlane leaves, are `several`; `sharedName` says how to tell them apart.
 */
export function findScreen(screens: readonly LaneScreen[], name: string): FoundScreen {
  const named = screens.filter(s => s.name === name);
  if (named.length > 1) return { kind: 'several', screens: named };
  if (named[0]) return { kind: 'found', screen: named[0] };
  const ofPlatform = screens.filter(s => s.platform === name);
  const [only] = ofPlatform;
  if (!only) return { kind: 'none' };
  return ofPlatform.length === 1 ? { kind: 'found', screen: only } : { kind: 'several', screens: ofPlatform };
}

/** The pool's name of a phone, also of the one it gave back when it was put away; null for a browser. */
export function phoneName({ row, park, platform }: Pick<LaneScreen, 'row' | 'park' | 'platform'>): string | null {
  return platform === 'web' ? null : (row.device?.name ?? park?.restarts.device?.name ?? null);
}

/**
 * The refusal of a call by a name two phones of the lane have, so that it touches neither; null while `name` is not
 * shared. An older agentlane makes the second, when it claims a phone for a lane that gave its own back.
 */
export function sharedName(lane: string, screens: readonly LaneScreen[], name: string): UsageError | null {
  const both = screens.filter(s => s.name === name);
  if (both.length < 2) return null;
  const phones = [...new Set(both.map(s => phoneName(s) ?? 'a phone'))];
  const [only] = phones.length === 1 ? phones : [];
  const release = phones.map(p => `${CLI} release --on ${p}`).join(', or ');
  const which = both.some(s => s.state === 'running') ? 'the one that was put away' : 'one of them';
  return new UsageError(
    `lane ${lane} has two phones called ${name}, ${only ? `both on ${only}` : phones.join(' and ')}, since an older ${TOOL} gave it one more; neither was touched`,
    only
      ? `${release}   (gives back ${which}, and keeps the other, the lane and its data)`
      : `give one back by its own name, which keeps the lane and its data: ${release}`,
  );
}

/**
 * Of the phones that share a name with another, the one the pool calls `phone`. Two are when an older agentlane gave the
 * lane the very phone its other one had when it was put away: then it is the one that was put away, or with both put away
 * the one beside the lane's own.
 */
export function sharingPhone(screens: readonly LaneScreen[], phone: string): LaneScreen | undefined {
  const sharing = screens.filter(s => phoneName(s) === phone && screens.some(other => other !== s && other.name === s.name));
  const away = sharing.filter(s => s.state === 'put away');
  return away.find(s => !s.own) ?? away[0] ?? sharing[0];
}

/** Refuses a name a phone or browser of `platform` can't be given. */
export function checkName(name: string, platform: ProjectPlatform): void {
  if (name === platform) return;
  if (name === ALL_ON_NAME) {
    throw new UsageError(`nothing can be called '${name}', which means every phone and browser of the lane`, 'pick another name');
  }
  if (RESERVED_ON_NAMES.includes(name)) {
    throw new UsageError(
      `'${name}' is the name of the ${name} platform, so ${platform === 'web' ? 'a browser' : `an ${platform} phone`} can't be called that`,
      `pick another name, or ${platform}`,
    );
  }
  if (!new RegExp(ON_NAME_PATTERN).test(name)) {
    throw new UsageError(
      `'${name}' can't name a phone or browser`,
      'use lowercase letters, digits and dashes, starting with a letter',
    );
  }
}

/** What stands for a lane's token in a file: enough to tell the lane from a later one of the same id, and no way in. */
export function tagOf(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 16);
}

/**
 * The token that binds the iOS runner on a row's phone to that phone's own Maestro processes: the lane's for the phone in
 * the lane's own row, which every version uses, and another for each phone beside it, though its row has the lane's.
 */
export function runnerToken(stateDir: string, { id, token }: Pick<Lane, 'id' | 'token'>): string {
  return notedTie(stateDir, id) ? createHash('sha256').update(`${token}\0${id}`).digest('base64url') : token;
}

function tieFile(stateDir: string, id: string): string {
  return path.join(lanesRoot(stateDir), id, 'of.json');
}

/**
 * Notes in the folder of a new row beside a lane's own whose it is, which stays once the row has ended, and has it read
 * the lane's last call as its own: the row has the lane's token, so agentlane 0.8.0 and earlier, which judge it as a lane,
 * count every call on the lane for it.
 */
export function noteTie(stateDir: string, id: string, { lane, name }: Pick<ScreenTie, 'lane' | 'name'>): void {
  const file = tieFile(stateDir, id);
  const dir = path.dirname(file);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify({ version: 1, lane, name }), { mode: 0o600 });
    fs.symlinkSync(path.join('..', lane, LAST_CALL_FILE), path.join(dir, LAST_CALL_FILE));
  } catch {
    return;
  }
}

/** The lane and name of the row `id`, which may have ended, as noted in its folder; null for a lane's own row. */
export function notedTie(stateDir: string, id: string): Pick<ScreenTie, 'lane' | 'name'> | null {
  try {
    const { lane, name } = JSON.parse(fs.readFileSync(tieFile(stateDir, id), 'utf8')) as Partial<ScreenTie>;
    return typeof lane === 'string' && typeof name === 'string' ? { lane, name } : null;
  } catch {
    return null;
  }
}
