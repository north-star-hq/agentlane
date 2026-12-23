import fs from 'node:fs';
import path from 'node:path';

const HEADER = 32;
const SEGMENT = 72;
const SECTION = 80;

function dylib(framework: string): Buffer {
  const name = Buffer.from(`/System/Library/Frameworks/${framework}.framework/${framework}\0`);
  const command = Buffer.alloc(24 + Math.ceil(name.length / 8) * 8);
  command.writeUInt32LE(0xc, 0);
  command.writeUInt32LE(command.length, 4);
  command.writeUInt32LE(24, 8);
  name.copy(command, 24);
  return command;
}

/** A 64-bit Mach-O file that links `frameworks` and holds `entitlements` where Xcode puts a simulator build's. */
export function machO(frameworks: readonly string[], entitlements: readonly string[] = []): Buffer {
  const xml = Buffer.from(`<plist><dict>${entitlements.map(e => `<key>${e}</key><true/>`).join('')}</dict></plist>`);
  const dylibs = frameworks.map(dylib);
  const commandBytes = SEGMENT + SECTION + dylibs.reduce((sum, d) => sum + d.length, 0);
  const segment = Buffer.alloc(SEGMENT + SECTION);
  segment.writeUInt32LE(0x19, 0);
  segment.writeUInt32LE(segment.length, 4);
  segment.write('__entitlements', SEGMENT);
  segment.writeBigUInt64LE(BigInt(xml.length), SEGMENT + 40);
  segment.writeUInt32LE(HEADER + commandBytes, SEGMENT + 48);
  const header = Buffer.alloc(HEADER);
  header.writeUInt32LE(0xfeedfacf, 0);
  header.writeUInt32LE(1 + dylibs.length, 16);
  header.writeUInt32LE(commandBytes, 20);
  return Buffer.concat([header, segment, ...dylibs, xml]);
}

export function writeBundle(bundle: string, name: string, code: Buffer): string {
  fs.mkdirSync(bundle, { recursive: true });
  fs.writeFileSync(path.join(bundle, name), code);
  return bundle;
}
