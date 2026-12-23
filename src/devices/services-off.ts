import fs from 'node:fs';
import path from 'node:path';

/**
 * CoreSimulator keeps a folder per simulator here, beside its launchd's log. The simulator's launchd reads the services it
 * leaves off from `disabled.plist` in it as it starts, before `simctl boot` returns, and writes its own copy back whenever
 * something in the simulator turns a service on or off, as nanoregistrylaunchd does within minutes of each boot (iOS 18.5
 * and later; an earlier one starts every service whatever the file says).
 */
const DEVICE_FOLDERS = '/var/tmp';

const ENTRY = /<key>([^<]*)<\/key>\s*<(true|false)\s*\/>/g;

function servicesFile(udid: string, folders: string): string {
  return path.join(folders, `com.apple.CoreSimulator.SimDevice.${udid}`, 'disabled.plist');
}

function readEntries(file: string): Map<string, boolean> {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (['ENOENT', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return new Map();
    throw error;
  }
  if (!text.includes('<dict')) throw new Error(`${file} is not the XML property list a simulator's launchd writes`);
  return new Map([...text.matchAll(ENTRY)].map(([, label = '', off]) => [label, off === 'true']));
}

function plist(entries: ReadonlyMap<string, boolean>): string {
  const lines = [...entries].map(([label, off]) => `\t<key>${label}</key>\n\t<${String(off)}/>\n`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n${lines.join('')}</dict>\n</plist>\n`;
}

/**
 * Turns off, of the services in `among`, exactly those in `off` from the next boot of a simulator that is shut down. Every
 * other entry stays as the simulator's own launchd wrote it. Returns whether that changed anything.
 */
export function writeServicesOff(
  udid: string,
  off: ReadonlySet<string>,
  among: ReadonlySet<string>,
  folders = DEVICE_FOLDERS,
): boolean {
  const file = servicesFile(udid, folders);
  const entries = readEntries(file);
  let changed = false;
  for (const label of among) {
    const wanted = off.has(label);
    if ((entries.get(label) ?? false) === wanted) continue;
    if (wanted) entries.set(label, true);
    else entries.delete(label);
    changed = true;
  }
  if (!changed) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const next = `${file}.${String(process.pid)}.tmp`;
  fs.writeFileSync(next, plist(entries));
  if (fs.statSync(file, { throwIfNoEntry: false })?.isDirectory()) fs.rmdirSync(file);
  fs.renameSync(next, file);
  return true;
}

/**
 * Takes the list away from a simulator that has started with it, so that its next boot starts every service unless
 * `writeServicesOff` is called again: that boot may be by an agentlane from before slim simulators, or by hand. A folder in
 * the file's place reads as no list, and keeps the running launchd from writing its copy back.
 */
export function takeServicesOffBack(udid: string, folders = DEVICE_FOLDERS): void {
  const file = servicesFile(udid, folders);
  try {
    if (![...readEntries(file).values()].includes(true)) return;
    fs.rmSync(file);
    fs.mkdirSync(file);
  } catch {
    return;
  }
}
