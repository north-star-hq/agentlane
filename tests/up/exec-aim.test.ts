import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LaneScreen } from '../../src/registry/screens.ts';
import type { Lane } from '../../src/registry/types.ts';
import { aimsOf, type Named } from '../../src/up/exec-aim.ts';

const LANE = { id: 'l1', worktree: '/repo' } as Lane;
const CALL = { start: 'agentlane exec', command: 'x' };

/** A phone or browser of the lane, whose phone or session is called `id`. */
function screen(name: string, platform: LaneScreen['platform'], id = `${name}-1`): LaneScreen {
  const row = platform === 'web' ? { device: null, browser: { session: id } } : { device: { platform, id, serial: null } };
  return {
    name,
    platform,
    own: false,
    app: null,
    state: 'running',
    park: null,
    row: { id: name, ...row },
  } as unknown as LaneScreen;
}

const ios = screen('ios', 'ios');
const tablet = screen('tablet', 'ios');
const android = screen('android', 'android');
const web = screen('web', 'web');
const seller = screen('seller', 'web');

/** What the `exec` for `one` gave the command that makes the call. */
function under(one: LaneScreen, name: string | null = one.name): Record<string, string> {
  const its =
    one.platform === 'web'
      ? { AGENTLANE_BROWSER_SESSION: one.row.browser?.session ?? '' }
      : { AGENTLANE_DEVICE: one.row.device?.id ?? '' };
  return { AGENTLANE_LANE: LANE.id, AGENTLANE_PLATFORM: one.platform, ...its, ...(name === null ? {} : { AGENTLANE_ON: name }) };
}

function aimed(screens: LaneScreen[], asked: Partial<Named>, env: Record<string, string>, underExec = true): string {
  const named = { on: [], platform: undefined, devices: undefined, ...asked };
  try {
    const at = { stateDir: '/nowhere', lane: LANE, screens, inside: false, underExec };
    return (
      aimsOf(at, named, env, CALL)
        .screens.map(s => s.name)
        .join() || 'none'
    );
  } catch (error) {
    return `refused: ${(error as Error).message}`;
  }
}

test('an exec that a command under exec runs is for exactly what that one is for, unless it names another', () => {
  const lanes = [
    [[web, seller], seller],
    [[ios, tablet], tablet],
    [[tablet, screen('phone', 'ios')], tablet],
  ] as const;
  for (const [screens, outer] of lanes) {
    for (const platform of [undefined, outer.platform]) assert.equal(aimed([...screens], { platform }, under(outer)), outer.name);
  }
  assert.equal(aimed([ios, android], { platform: 'android' }, under(ios)), 'android');
  assert.equal(aimed([ios, tablet], { on: ['ios'] }, under(tablet)), 'ios');
  assert.equal(
    aimed([ios, android], {}, under(ios, null)),
    'ios',
    'a phone that joined the lane left the command without its own',
  );
});

test('once the lane has given back what a command under exec is for, an exec it runs refuses and gets nothing else', () => {
  const gone = /^refused: this exec runs inside a command for (ios|the phone) of lane l1, which the lane has given back since;/;
  for (const now of [tablet, screen('ios', 'ios', 'ios-2')]) {
    for (const platform of [undefined, 'ios'] as const) {
      assert.match(aimed([now], { platform }, under(ios)), gone);
      assert.match(aimed([now], { platform }, under(ios, null)), gone);
    }
    assert.equal(aimed([now], { on: [now.name] }, under(ios)), now.name);
  }
});

test('what a shell has from an up or by hand names no phone by guesswork, and never every one', () => {
  assert.equal(aimed([tablet], {}, under(ios, null), false), 'none', 'the exports of an ended phone kept a command from running');
  assert.match(aimed([ios, android], {}, under(ios, 'all')), /takes their names and not 'all'; nothing was read or changed/);
  const open = { ...under(ios, null), AGENTLANE_DEVICE: 'none - name the phone with agentlane exec --on ios' };
  assert.equal(aimed([ios, android], {}, open), 'none');
  assert.equal(aimed([ios, android, web], {}, { ...open, AGENTLANE_BROWSER_SESSION: 'web-1' }), 'none');
  assert.equal(aimed([ios, web, seller], {}, under(ios, null)), 'none', 'a command that named none counts as aimed');
});
