import fs from 'node:fs';
import path from 'node:path';

/** What a built iOS app's files show about the system features it can use. */
export interface AppFacts {
  /** The entitlements it was built with, by key, such as aps-environment. */
  entitlements: ReadonlySet<string>;
  /** The system frameworks its code links, by name, such as StoreKit. */
  frameworks: ReadonlySet<string>;
  /** Whether its Info.plist holds this key. */
  infoHas: (key: string) => boolean;
  /** Whether its bundle holds this file. */
  holds: (file: string) => boolean;
}

const MH_MAGIC_64 = 0xfeedfacf;
const FAT_MAGIC = 0xcafebabe;
const MACH_HEADER_BYTES = 32;
const FAT_HEADER_BYTES = 8;
const FAT_ARCH_BYTES = 20;
/** More slices than any universal binary has: a Java class file starts with the same four bytes. */
const MAX_FAT_ARCHS = 16;
const SEGMENT_BYTES = 72;
const SECTION_BYTES = 80;
const LC_SEGMENT_64 = 0x19;
/** LC_LOAD_DYLIB, LC_LAZY_LOAD_DYLIB, LC_LOAD_WEAK_DYLIB and LC_REEXPORT_DYLIB. */
const DYLIB_COMMANDS: ReadonlySet<number> = new Set([0xc, 0x20, 0x80000018, 0x8000001f]);
const SYSTEM_FRAMEWORK = /^\/System\/Library\/(?:Sub)?Frameworks\/([^/]+)\.framework\//;
const PLIST_KEY = /<key>([^<]+)<\/key>/g;

type Found = Pick<AppFacts, 'entitlements' | 'frameworks'> & { entitlements: Set<string>; frameworks: Set<string> };

function read(fd: number, at: number, bytes: number): Buffer {
  const buffer = Buffer.alloc(bytes);
  return buffer.subarray(0, fs.readSync(fd, buffer, 0, bytes, at));
}

function cString(bytes: Buffer): string {
  const end = bytes.indexOf(0);
  return bytes.toString('utf8', 0, end === -1 ? bytes.length : end);
}

/** Xcode puts a simulator build's entitlements in its executable, as an XML property list in this section. */
const ENTITLEMENTS_SECTION = '__entitlements';

function readImage(fd: number, start: number, found: Found): void {
  const header = read(fd, start, MACH_HEADER_BYTES);
  if (header.length < MACH_HEADER_BYTES || header.readUInt32LE(0) !== MH_MAGIC_64) return;
  const commands = read(fd, start + MACH_HEADER_BYTES, header.readUInt32LE(20));
  for (let at = 0; at + 8 <= commands.length;) {
    const command = commands.readUInt32LE(at);
    const size = commands.readUInt32LE(at + 4);
    if (size < 8 || at + size > commands.length) return;
    const body = commands.subarray(at, at + size);
    if (DYLIB_COMMANDS.has(command)) {
      const name = SYSTEM_FRAMEWORK.exec(cString(body.subarray(body.readUInt32LE(8))))?.[1];
      if (name !== undefined) found.frameworks.add(name);
    } else if (command === LC_SEGMENT_64) {
      for (let s = SEGMENT_BYTES; s + SECTION_BYTES <= size; s += SECTION_BYTES) {
        const section = body.subarray(s, s + SECTION_BYTES);
        if (cString(section.subarray(0, 16)) !== ENTITLEMENTS_SECTION) continue;
        const xml = read(fd, start + section.readUInt32LE(48), Number(section.readBigUInt64LE(40))).toString('utf8');
        for (const [, key] of xml.matchAll(PLIST_KEY)) if (key !== undefined) found.entitlements.add(key);
      }
    }
    at += size;
  }
}

function readCode(file: string, found: Found): void {
  const fd = fs.openSync(file, 'r');
  try {
    const head = read(fd, 0, FAT_HEADER_BYTES);
    if (head.length < FAT_HEADER_BYTES) return;
    if (head.readUInt32BE(0) !== FAT_MAGIC) {
      readImage(fd, 0, found);
      return;
    }
    const archs = read(fd, FAT_HEADER_BYTES, Math.min(head.readUInt32BE(4), MAX_FAT_ARCHS) * FAT_ARCH_BYTES);
    for (let at = 0; at + FAT_ARCH_BYTES <= archs.length; at += FAT_ARCH_BYTES) readImage(fd, archs.readUInt32BE(at + 8), found);
  } finally {
    fs.closeSync(fd);
  }
}

const NESTED = ['Frameworks', 'PlugIns', 'Extensions'];

function readBundle(bundle: string, found: Found): void {
  for (const entry of fs.readdirSync(bundle, { withFileTypes: true })) {
    const file = path.join(bundle, entry.name);
    if (entry.isFile()) readCode(file, found);
    else if (NESTED.includes(entry.name)) readBundle(file, found);
    else if (/\.(framework|appex)$/.test(entry.name)) readBundle(file, found);
  }
}

/** Reads the facts from the app's own code, its frameworks' and its extensions'. */
export function readAppFacts(app: string): AppFacts {
  const found: Found = { entitlements: new Set(), frameworks: new Set() };
  readBundle(app, found);
  const plist = path.join(app, 'Info.plist');
  const info = fs.existsSync(plist) ? fs.readFileSync(plist) : Buffer.alloc(0);
  return { ...found, infoHas: key => info.includes(key), holds: file => fs.existsSync(path.join(app, file)) };
}
