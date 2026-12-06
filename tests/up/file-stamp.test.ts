import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileStamp } from '../../src/up/lane-files.ts';
import { tempDir } from '../support/fakes.ts';

test("a folder's stamp counts a link inside it as the link, to a folder outside it or to its own parent, without walking where it points", t => {
  const root = tempDir('file-stamp');
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'big.bin'), Buffer.alloc(4096));
  const app = path.join(root, 'Fake.app');
  fs.mkdirSync(path.join(app, 'Frameworks'), { recursive: true });
  fs.writeFileSync(path.join(app, 'Info.plist'), 'plist');
  fs.writeFileSync(path.join(app, 'Frameworks', 'lib.dylib'), 'dylib!');
  fs.symlinkSync(outside, path.join(app, 'Frameworks', 'out'));
  fs.symlinkSync('..', path.join(app, 'Frameworks', 'up'));
  const past = new Date(Date.now() - 60_000);
  for (const entry of ['Info.plist', 'Frameworks/lib.dylib', 'Frameworks', '.']) fs.utimesSync(path.join(app, entry), past, past);

  const stamp = fileStamp(app);
  assert.ok(stamp);
  assert.equal(stamp.size, 'plist'.length + 'dylib!'.length);

  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(outside, 'big.bin'), later, later);
  fs.utimesSync(outside, later, later);
  fs.writeFileSync(path.join(outside, 'more.bin'), 'more');
  assert.deepEqual(fileStamp(app), stamp);
});
