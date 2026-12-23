import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { netstatListeners } from '../../src/services/listening.ts';
import { runsElsewhere } from '../../src/services/services.ts';
import { tempDir } from '../support/fakes.ts';

const NETSTAT = `Active Internet connections (including servers)
Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)          rxbytes      txbytes  rhiwat  shiwat          process:pid    state  options           gencnt    flags   flags1 usecnt rtncnt fltrs
tcp4       0      0  127.0.0.1.57534        127.0.0.1.41301        ESTABLISHED          474          650  408192  146988 Google Chrome fo:48730  00102 00000008 0000000004830dc0 00000080 04000800      2      0 000000
tcp4       0      0  127.0.0.1.41301        *.*                    LISTEN                 0            0  131072  131072             node:47689  00100 00000106 000000000483061d 00000001 00000800      1      0 000000
tcp6       0      0  ::1.41301              *.*                    LISTEN                 0            0  131072  131072  Google Chrome fo:481  00100 00000106 000000000483061e 00000001 00000800      1      0 000000
tcp46      0      0  *.3000                 *.*                    LISTEN                 0            0  131072  131072             node:52  00100 00000106 000000000483061f 00000001 00000800      1      0 000000
`;

test("macOS's netstat gives every listener on a port, on either IP version, and nothing when it names no process", () => {
  const found = netstatListeners(NETSTAT, [41301, 3000, 9999]);
  assert.deepEqual(
    [...(found ?? [])],
    [
      [41301, [47689, 481]],
      [3000, [52]],
      [9999, []],
    ],
  );
  assert.equal(netstatListeners(NETSTAT.replace('process:pid', 'pid'), [41301]), undefined);
});

test('a git worktree kept inside another runs its own code, not the code of the one around it', () => {
  const root = fs.realpathSync(tempDir('nested'));
  const main = path.join(root, 'main');
  const git = (...args: string[]) => {
    const ran = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' });
    assert.equal(ran.status, 0, ran.stderr);
  };
  git('init', '-q', main);
  git('-C', main, 'commit', '-q', '--allow-empty', '-m', 'first');
  const nested = path.join(main, '.claude', 'worktrees', 'fix');
  git('-C', main, 'worktree', 'add', '-q', nested);
  fs.mkdirSync(path.join(nested, 'web'));
  fs.mkdirSync(path.join(main, 'web'));
  assert.equal(runsElsewhere(path.join(main, 'web'), main), false);
  assert.equal(runsElsewhere(path.join(nested, 'web'), main), true);
  assert.equal(runsElsewhere(path.join(nested, 'web'), nested), false);
  assert.equal(runsElsewhere(main, nested), true);
});
