import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { crc32 } from 'node:zlib';
import { DeviceBackendError, TemplateUnfit } from './backend.ts';

/**
 * What a simulator's first boot leaves that the next simulator must not have too: the text on the person's clipboard,
 * which Simulator.app puts into each simulator that boots, the keychain, the permissions, the identifiers iOS makes up once
 * per device, and the log. iOS makes each again when it is missing.
 */
const NOT_COPIED = [
  'Library/Caches/com.apple.Pasteboard',
  'Library/Keychains',
  'Containers/Shared/SystemGroup/*/Library/Caches/com.apple.lsdidentifiers.plist',
  'Library/DuetExpertCenter/com.apple.proactive.abGroupDeviceId.*.uuid',
  'Library/MediaRemote/DeviceInfo.plist',
  'Library/TCC',
  'Library/Preferences/com.apple.assistant.plist',
  'Library/Preferences/com.apple.parsecd.plist',
  'Containers/Data/InternalDaemon/*/InstanceUUID',
  'Containers/Data/System/*/AppProtectionBackup.plist',
  'Library/Caches/com.apple.feedbacklogger',
  'Library/Caches/com.apple.routined',
  'Library/Caches/locationd',
  'var/db/diagnostics',
];

/** Differs between versions that leave out different things, so neither copies a template the other made. */
export const TEMPLATE_KIND = createHash('sha256').update(NOT_COPIED.join('\n')).digest('hex').slice(0, 8);

export interface TemplateRecord {
  /** The simulator the data was made on, which some of the files name. */
  madeOn: string;
  /** The template's data folder. */
  data: string;
  /** The files and links in it that name `madeOn`, relative to it. */
  naming: string[];
  /** `hostSettings` of the simulator the data was made on. */
  settings: string;
}

/** How a folder is cloned, and how two are exchanged, each in one step that does all of it or nothing. */
export interface FolderCalls {
  clone: (from: string, to: string) => void;
  exchange: (a: string, b: string) => void;
}

function systemCall(call: string, a: string, b: string): void {
  try {
    execFileSync('/usr/bin/perl', ['-e', `syscall(${call}) == 0 or die "$!\\n"`, a, b], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60_000,
    });
  } catch (error) {
    const e = error as Error & { stderr?: string };
    throw new DeviceBackendError((e.stderr ?? '').trim() || e.message);
  }
}

/** Node has neither call; macOS's perl can make both. 462 is clonefileat, 488 is renameatx_np, whose 2 is RENAME_SWAP, and -2 is AT_FDCWD. */
export const macFolderCalls: FolderCalls = {
  clone: (from, to) => {
    systemCall('462, -2, $ARGV[0], -2, $ARGV[1], 0', from, to);
  },
  exchange: (a, b) => {
    systemCall('488, -2, $ARGV[0], -2, $ARGV[1], 2', a, b);
  },
};

function* filesIn(dir: string): Generator<fs.Dirent> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) yield* filesIn(path.join(dir, entry.name));
    else yield entry;
  }
}

/** The ways a simulator's files spell its UDID: either case, in ASCII or in UTF-16 of either byte order. */
function spellings(udid: string): Buffer[] {
  return [udid.toUpperCase(), udid.toLowerCase()].flatMap(text => {
    const wide = Buffer.from(text, 'utf16le');
    return [Buffer.from(text), wide, Buffer.from(wide).swap16()];
  });
}

function namingFiles(data: string, udid: string): string[] {
  const spelt = spellings(udid);
  const names = (bytes: Buffer) => spelt.some(s => bytes.includes(s));
  const found: string[] = [];
  for (const entry of filesIn(data)) {
    const file = path.join(entry.parentPath, entry.name);
    if (entry.isSymbolicLink() ? names(Buffer.from(fs.readlinkSync(file))) : entry.isFile() && names(fs.readFileSync(file))) {
      found.push(path.relative(data, file));
    }
  }
  return found.sort();
}

/** iOS's database of installed apps holds a checksum of itself, and iOS spends most of a first boot building one that lacks it. */
const APP_DATABASE = { magic: 'bdsl', header: 100, checksum: 6, length: 12, seed: 0x6e797267 } as const;

function isAppDatabase(bytes: Buffer): boolean {
  return bytes.length >= APP_DATABASE.header && bytes.toString('latin1', 0, 4) === APP_DATABASE.magic;
}

function appDatabaseChecksum(bytes: Buffer): number {
  const low = crc32(bytes.subarray(APP_DATABASE.header, bytes.readUInt32LE(APP_DATABASE.length)), APP_DATABASE.seed) & 0xffff;
  return low <= 2 ? low | 0xe000 : low;
}

function respell(bytes: Buffer, from: string, to: string): Buffer {
  const next = spellings(to);
  spellings(from).forEach((spelt, i) => {
    for (let at = bytes.indexOf(spelt); at >= 0; at = bytes.indexOf(spelt, at + spelt.length)) next[i]?.copy(bytes, at);
  });
  return bytes;
}

/** Has a file or link name `to` wherever it names `from`. An app database whose checksum isn't the known kind is removed. */
function rename(file: string, from: string, to: string): void {
  if (fs.lstatSync(file).isSymbolicLink()) {
    const target = respell(Buffer.from(fs.readlinkSync(file)), from, to).toString();
    fs.unlinkSync(file);
    fs.symlinkSync(target, file);
    return;
  }
  const bytes = fs.readFileSync(file);
  const apps = isAppDatabase(bytes);
  if (apps && bytes.readUInt16LE(APP_DATABASE.checksum) !== appDatabaseChecksum(bytes)) {
    fs.rmSync(file);
    return;
  }
  respell(bytes, from, to);
  if (apps) bytes.writeUInt16LE(appDatabaseChecksum(bytes), APP_DATABASE.checksum);
  fs.writeFileSync(file, bytes, { flag: 'r+' });
}

/** Folds each database's write-ahead log into it: the log's pages are checksummed, so a UDID in one can't be replaced. */
function foldLogs(data: string): void {
  const logs = [...filesIn(data)].filter(f => f.isFile() && f.name.endsWith('-wal')).map(f => path.join(f.parentPath, f.name));
  for (const log of logs) {
    if (fs.statSync(log).size === 0) continue;
    const db = new DatabaseSync(log.slice(0, -'-wal'.length));
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      db.close();
    }
  }
}

/** The photos and videos of `data`'s simulator. Apple's samples are there from its creation, and each one added is a file. */
export function photosIn(data: string): string[] {
  const folder = path.join(data, 'Media', 'DCIM');
  if (!fs.existsSync(folder)) return [];
  return [...filesIn(folder)].map(f => path.relative(folder, path.join(f.parentPath, f.name))).sort();
}

/**
 * Refuses the data of a simulator that something else used while it was up, as a command aimed at "booted" can, by what
 * iOS itself never leaves there. `photos` are those it was created with.
 */
function requireUnused(data: string, photos: readonly string[]): void {
  const apps = path.join(data, 'Containers', 'Bundle', 'Application');
  const signs: [string, boolean][] = [
    ['installed an app', fs.existsSync(apps) && fs.readdirSync(apps).length > 0],
    ['changed the photos', photosIn(data).join('\n') !== photos.join('\n')],
    ['opened a web page', fs.existsSync(path.join(data, 'Library', 'Safari', 'History.db'))],
  ];
  const used = signs.find(([, found]) => found);
  if (used) throw new DeviceBackendError(`something ${used[0]} on the simulator it was being made on`);
}

/** Puts a clone of `from`, once `adapt` has changed it, in place of the folder `to`; when anything fails, `to` is as it was. */
function replaceFolder(calls: FolderCalls, from: string, to: string, adapt: (clone: string) => void): void {
  const clone = `${to}.next`;
  try {
    calls.clone(from, clone);
    adapt(clone);
    calls.exchange(clone, to);
  } finally {
    fs.rmSync(clone, { recursive: true, force: true, maxRetries: 3 });
  }
}

function readPreference(data: string, file: string): Buffer {
  try {
    return fs.readFileSync(path.join(data, 'Library', 'Preferences', file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Buffer.alloc(0);
    throw error;
  }
}

/** The Mac's language, region and clock settings when `data`'s simulator, which hasn't booted, was created with them. */
export function hostSettings(data: string): string {
  return readPreference(data, '.GlobalPreferences.plist').toString('base64');
}

/**
 * Whether iOS has recorded that it finished setting `data`'s simulator up. It can do so after the boot has ended, and one
 * that is shut down before then goes through it all again at its next boot.
 */
export function isSetUp(data: string): boolean {
  return readPreference(data, 'com.apple.migration.plist').includes('LastSystemVersion');
}

/** Gives a template, which has never booted, what one boot left in the simulator it is made on, which is shut down. */
export function fillTemplate(
  madeOn: { udid: string; data: string; settings: string; photos: readonly string[] },
  data: string,
  calls: FolderCalls = macFolderCalls,
): TemplateRecord {
  let naming: string[] = [];
  replaceFolder(calls, madeOn.data, data, clone => {
    requireUnused(clone, madeOn.photos);
    for (const left of fs.globSync(NOT_COPIED, { cwd: clone })) {
      fs.rmSync(path.join(clone, left), { recursive: true, force: true });
    }
    foldLogs(clone);
    naming = namingFiles(clone, madeOn.udid);
  });
  const template = { madeOn: madeOn.udid, data, naming, settings: madeOn.settings };
  requireUnbooted(template);
  return template;
}

/** Refuses a template unless CoreSimulator's whole record of its simulator, under its own UDID, has no date it was booted on. */
function requireUnbooted(template: TemplateRecord): void {
  const folder = path.dirname(template.data);
  let device: string;
  try {
    device = fs.readFileSync(path.join(folder, 'device.plist'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    throw new TemplateUnfit('it has been deleted');
  }
  const whole = /<plist\b.*<\/plist>\s*$/s.test(device);
  if (!whole || /<key>UDID<\/key>\s*<string>([^<]*)<\/string>/.exec(device)?.[1] !== path.basename(folder)) {
    throw new TemplateUnfit("the record Xcode keeps of it can't be read");
  }
  if (device.includes('lastBootedAt')) throw new TemplateUnfit('it has been booted');
}

/** Gives simulator `udid`, which was just created in the template's device set, the template's data under its own UDID. */
export function copyTemplate(
  template: TemplateRecord,
  udid: string,
  isCurrent: () => boolean,
  calls: FolderCalls = macFolderCalls,
): void {
  const data = path.join(path.dirname(path.dirname(template.data)), udid, 'data');
  requireUnbooted(template);
  if (hostSettings(data) !== template.settings) {
    throw new TemplateUnfit("it was made before this Mac's language, region or clock settings changed");
  }
  replaceFolder(calls, template.data, data, clone => {
    requireUnbooted(template);
    if (!isCurrent()) throw new DeviceBackendError('it was replaced or deleted meanwhile');
    const files = template.naming.map(file => path.join(clone, file));
    if (files.some(file => fs.lstatSync(file, { throwIfNoEntry: false }) === undefined)) {
      throw new TemplateUnfit('it has been erased');
    }
    for (const file of files) rename(file, template.madeOn, udid);
  });
}
