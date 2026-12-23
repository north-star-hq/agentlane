import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { TemplateUnfit } from '../../src/devices/backend.ts';
import {
  copyTemplate,
  fillTemplate,
  hostSettings,
  photosIn,
  type FolderCalls,
  type TemplateRecord,
} from '../../src/devices/template.ts';
import { tempDir } from '../support/fakes.ts';

const MADE_ON = 'ABCDEF01-2222-4333-8444-ABCDEF555555';
const TEMPLATE = 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE';
const COPY = 'FEDCBA98-7654-4321-8FED-CBA987654321';
const SETTINGS = 'Library/Preferences/.GlobalPreferences.plist';
const CLIPBOARD = 'Library/Caches/com.apple.Pasteboard/general/item';
const KEYCHAIN = 'Library/Keychains/keychain-2-debug.db';
const OWN = [
  CLIPBOARD,
  KEYCHAIN,
  'Containers/Shared/SystemGroup/0A1B/Library/Caches/com.apple.lsdidentifiers.plist',
  'Library/TCC/TCC.db',
  'Library/MediaRemote/DeviceInfo.plist',
  'Library/Preferences/com.apple.assistant.plist',
  'Library/DuetExpertCenter/com.apple.proactive.abGroupDeviceId.501.uuid',
];

const calls: FolderCalls = {
  clone: (from, to) => {
    fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true });
  },
  exchange: (a, b) => {
    fs.renameSync(b, `${b}.old`);
    fs.renameSync(a, b);
    fs.renameSync(`${b}.old`, a);
  },
};

/** CoreSimulator's record of a simulator, which gains a date when it is first booted. */
const deviceRecord = (udid: string, booted = false) =>
  `<plist version="1.0"><dict><key>UDID</key><string>${udid}</string>${booted ? '<key>lastBootedAt</key><date>2026-12-23T05:01:00Z</date>' : ''}</dict></plist>\n`;

interface Mac {
  data: (udid: string) => string;
  write: (udid: string, file: string, bytes: string | Buffer) => void;
  template: TemplateRecord;
}

/** A device set with a template made on a simulator that has booted, and a simulator just created. */
function mac(t: TestContext): Mac {
  const root = tempDir('template');
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  const data = (udid: string) => path.join(root, udid, 'data');
  const write = (udid: string, file: string, bytes: string | Buffer) => {
    const target = path.join(data(udid), file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
  };
  for (const udid of [MADE_ON, TEMPLATE, COPY]) {
    write(udid, SETTINGS, 'en_US');
    fs.writeFileSync(path.join(root, udid, 'device.plist'), deviceRecord(udid));
  }
  const settings = hostSettings(data(MADE_ON));
  write(MADE_ON, SETTINGS, 'en_US, booted');
  for (const file of OWN) write(MADE_ON, file, 'its own');
  write(MADE_ON, 'plain', `/Devices/${MADE_ON}/data and ${MADE_ON.toLowerCase()}`);
  write(MADE_ON, 'wide', Buffer.from(`/Devices/${MADE_ON}/data`, 'utf16le'));
  fs.symlinkSync(`/Logs/${MADE_ON}`, path.join(data(MADE_ON), 'Logs'));
  const db = new DatabaseSync(path.join(data(MADE_ON), 'paths.db'));
  db.exec(`PRAGMA journal_mode = WAL; CREATE TABLE paths (p TEXT); INSERT INTO paths VALUES ('/Devices/${MADE_ON}/data')`);
  const template = fillTemplate({ udid: MADE_ON, data: data(MADE_ON), settings, photos: [] }, data(TEMPLATE), calls);
  db.close();
  return { data, write, template };
}

test("a copy names itself wherever the template's data named the simulator it was made on, and has none of the clipboard, keychain, permissions or identifiers", t => {
  const { data, template } = mac(t);
  copyTemplate(template, COPY, () => true, calls);

  const read = (file: string) => fs.readFileSync(path.join(data(COPY), file));
  assert.equal(read(SETTINGS).toString(), 'en_US, booted', "the copy lacks what the template's boot left");
  assert.equal(read('plain').toString(), `/Devices/${COPY}/data and ${COPY.toLowerCase()}`);
  assert.equal(read('wide').toString('utf16le'), `/Devices/${COPY}/data`);
  assert.equal(fs.readlinkSync(path.join(data(COPY), 'Logs')), `/Logs/${COPY}`);
  const db = new DatabaseSync(path.join(data(COPY), 'paths.db'));
  assert.equal(db.prepare('SELECT p FROM paths').get()?.p, `/Devices/${COPY}/data`);
  db.close();
  for (const file of OWN) {
    assert.equal(fs.existsSync(path.join(data(TEMPLATE), file)), false, `the template has ${file}`);
    assert.equal(fs.existsSync(path.join(data(COPY), file)), false, `the copy has ${file}`);
  }
  assert.deepEqual(fs.readdirSync(path.dirname(data(COPY))).sort(), ['data', 'device.plist']);
});

test('a template that was booted, erased or deleted, or predates a change of the language, and a copy that stops partway, leave the new simulator as it was created', t => {
  const { data, write, template } = mac(t);
  const device = path.join(path.dirname(data(TEMPLATE)), 'device.plist');
  const refused = (why: string, error: object, how: Partial<FolderCalls> = {}, isCurrent = true) => {
    assert.throws(
      () => {
        copyTemplate(template, COPY, () => isCurrent, { ...calls, ...how });
      },
      error,
      why,
    );
    assert.deepEqual(fs.readdirSync(path.dirname(data(COPY))).sort(), ['data', 'device.plist'], why);
    assert.deepEqual(fs.readdirSync(data(COPY)), ['Library'], why);
  };

  refused('replaced meanwhile', { name: 'DeviceBackendError' }, {}, false);
  refused('the last step fails', { message: 'no such call' }, { exchange: () => assert.fail('no such call') });
  refused('booted while it is copied', TemplateUnfit, {
    clone: (from, to) => {
      calls.clone(from, to);
      fs.writeFileSync(device, deviceRecord(TEMPLATE, true));
    },
  });
  refused('booted before', TemplateUnfit);
  fs.rmSync(device);
  refused('deleted', TemplateUnfit);
  fs.mkdirSync(device);
  refused('its record could not be read', { code: 'EISDIR' });
  fs.rmdirSync(device);
  const whole = deviceRecord(TEMPLATE);
  for (const [why, record] of [
    ['its record is empty', ''],
    ['its record stops partway', whole.slice(0, whole.indexOf('</dict>'))],
    ["its record is another simulator's", deviceRecord(COPY)],
  ] as const) {
    fs.writeFileSync(device, record);
    refused(why, TemplateUnfit);
  }

  fs.writeFileSync(device, whole);
  write(COPY, SETTINGS, 'fr_FR');
  refused('the language changed', TemplateUnfit);
  write(COPY, SETTINGS, 'en_US');
  fs.rmSync(path.join(data(TEMPLATE), 'plain'));
  refused('erased', TemplateUnfit);
});

test('no template is made of a simulator that something was installed, imported or browsed on, nor of one whose record of the template it could not read', t => {
  const { data, write } = mac(t);
  const sample = 'Media/DCIM/100APPLE/IMG_0001.JPG';
  write(MADE_ON, sample, "Apple's");
  const photos = photosIn(data(MADE_ON));
  const fill = () => fillTemplate({ udid: MADE_ON, data: data(MADE_ON), settings: '', photos }, data(COPY), calls);
  for (const [file, why] of [
    ['Containers/Bundle/Application/0A1B/Fake.app/Fake', /installed an app/],
    ['Media/DCIM/100APPLE/IMG_0002.JPG', /changed the photos/],
    ['Library/Safari/History.db', /opened a web page/],
  ] as const) {
    write(MADE_ON, file, 'left by a person');
    assert.throws(fill, why);
    assert.deepEqual(fs.readdirSync(data(COPY)), ['Library'], file);
    fs.rmSync(path.join(data(MADE_ON), file.startsWith('Containers') ? 'Containers/Bundle' : file), { recursive: true });
  }
  fill();
  assert.equal(fs.existsSync(path.join(data(COPY), sample)), true);
  fs.writeFileSync(path.join(path.dirname(data(COPY)), 'device.plist'), '');
  assert.throws(fill, TemplateUnfit);
});
