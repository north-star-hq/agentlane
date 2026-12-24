import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  comeBack,
  hasFailed,
  staysParked,
  type At,
  type CallFor,
  type End,
  type LaneAt,
  type Standing,
} from '../../src/up/coming-back.ts';

const HAS_IT: readonly At[] = ['run', 'failed', 'leaving', 'coming'];

function screen(name: string, at: At = 'run', about: Partial<Standing> = {}): Standing {
  const platform = name === 'ios' ? 'ios' : name.startsWith('web') ? 'web' : 'android';
  return { name, platform, at, own: name === 'ios' || name === 'web', there: HAS_IT.includes(at), ...about };
}

function lane(screens: Standing[], parked = false): LaneAt {
  const phones = screens.filter(s => s.platform !== 'web').length;
  return { parked, several: phones > 1 || screens.length - phones > 1, screens };
}

/** What a call does about `name`, in the words of the table below. */
function about(at: LaneAt, call: CallFor, name = 'android'): string {
  const found = comeBack(at, call).find(verdict => verdict.name === name);
  assert.ok(found, `nothing is said of ${name}`);
  const { step, waits, without, says, gets } = found;
  return [
    step,
    ...(waits && step !== 'go on' ? ['waited for'] : []),
    ...(without === 'goes on' || step === 'go on' ? [] : [without]),
    ...(says ? [`says ${says}`] : []),
    ...(gets ? [] : ['no serial']),
  ].join(', ');
}

const NAMED = { names: ['android'] };
const FOR_OTHERS = { names: ['ios'] };

/** What a call does about the phone `android` of a lane that has `ios` too, by what `android` is at. */
const TABLE: Record<At, { named: string; others: string }> = {
  run: { named: 'go on', others: 'go on' },
  failed: { named: 'bring up again, waited for, fails', others: 'go on' },
  parked: { named: 'bring back, waited for, fails', others: 'go on, no serial' },
  away: { named: 'bring back, waited for, fails', others: 'go on, no serial' },
  leaving: { named: 'wait, waited for, fails', others: 'go on, no serial' },
  coming: { named: 'wait, waited for, fails', others: 'go on, no serial' },
  roomless: { named: 'refuse, waited for, fails, no serial', others: 'go on, no serial' },
  'no app': { named: 'bring back, waited for, fails, says its app is gone', others: 'go on, no serial' },
  claimed: { named: 'bring back, waited for, fails', others: 'go on, no serial' },
};

/** The same while the whole lane is parked, where it is not as in a lane that is up. */
const PARKED: Partial<typeof TABLE> = {
  parked: { named: 'bring back, waited for, fails', others: 'bring back, says if it is missing, no serial' },
  'no app': {
    named: 'bring back, waited for, fails, says its app is gone',
    others: 'go on, says its app is gone, no serial',
  },
  claimed: { named: 'bring back, waited for, fails', others: 'bring back, says if it is missing, no serial' },
};

for (const [state, { named, others }] of Object.entries(TABLE)) {
  test(`a phone that is ${state}: a call that names it, and one for another`, () => {
    const at = state as At;
    const up = lane([screen('ios'), screen('android', at)]);
    assert.equal(about(up, NAMED), named);
    assert.equal(about(up, FOR_OTHERS), others);
    assert.equal(about(up, { names: null, takes: true }), others, 'a command that names none of two phones');

    const parked = lane([screen('ios', 'parked'), screen('android', at)], true);
    assert.equal(about(parked, NAMED), PARKED[at]?.named ?? named);
    assert.equal(about(parked, FOR_OTHERS), PARKED[at]?.others ?? others);
  });
}

test('a phone whose app has left the config and one that was only claimed are taken as they are while they are up', () => {
  const at = (state: At) => lane([screen('ios'), screen('android', state, { there: true })]);
  assert.equal(about(at('no app'), NAMED), 'go on, says its app is gone');
  assert.equal(about(at('claimed'), NAMED), 'go on');
});

test('the only phone or browser of a lane counts as named for a command that names none, and for no other call', () => {
  const only = (at: At) => lane([screen('android', at)]);
  assert.equal(about(only('away'), { names: null, takes: true }), TABLE.away.named);
  assert.equal(about(only('coming'), { names: null, takes: true }), TABLE.coming.named);
  assert.equal(about(only('away'), { names: null }), TABLE.away.others);
  const beside = lane([screen('android', 'away'), screen('web')]);
  assert.equal(
    about(beside, { names: null, takes: true }),
    TABLE.away.others,
    'a command beside a browser goes without the phone',
  );
});

test('a call that names several treats each as named', () => {
  const at = lane([screen('ios', 'roomless'), screen('android', 'away'), screen('rider', 'failed')]);
  const call = { names: ['ios', 'android'] };
  assert.equal(about(at, call, 'ios'), TABLE.roomless.named);
  assert.equal(about(at, call), TABLE.away.named);
  assert.equal(about(at, call, 'rider'), TABLE.failed.others);
});

test('what an up or a wake runs waits for nothing and takes each phone as it is', () => {
  for (const at of Object.keys(TABLE) as At[]) {
    for (const parked of [false, true]) {
      const there = HAS_IT.includes(at);
      const call = { ...NAMED, inside: true };
      assert.equal(about(lane([screen('ios'), screen('android', at)], parked), call), there ? 'go on' : 'go on, no serial', at);
    }
  }
});

test('a call that names nothing wakes a lane for room for its first phone and first browser, without those that are out', () => {
  const unnamed = { names: null, takes: true };
  const at = (first: At) =>
    lane([screen('ios', first), screen('web', 'parked'), screen('android', 'parked'), screen('web-admin', 'parked')], true);
  const needs = (first: At) => comeBack(at(first), unnamed).map(({ without }) => without);
  assert.deepEqual(needs('parked'), ['fails without room', 'fails without room', 'goes on', 'goes on']);
  assert.deepEqual(needs('claimed'), needs('parked'));
  for (const out of ['away', 'roomless', 'no app', 'coming'] as const) {
    assert.deepEqual(needs(out), ['goes on', 'fails without room', 'goes on', 'goes on'], out);
  }
});

test('a lane with one phone and one browser is not brought back by halves for a call that names neither', () => {
  const both = lane([screen('ios', 'parked'), screen('web', 'parked')], true);
  const needs = (call: CallFor) => comeBack(both, call).map(({ without }) => without);
  assert.deepEqual(needs({ names: null }), ['fails', 'fails']);
  assert.deepEqual(needs({ names: ['web'] }), ['goes on', 'fails']);
});

test('a call that looks or drives by hand takes a phone whose last up failed as it is, while it is there', () => {
  const at = (about: Partial<Standing>) => lane([screen('ios'), screen('android', 'failed', about)]);
  const looks = { ...NAMED, asItIs: true };
  assert.equal(about(at({}), looks), 'go on, says its last up failed');
  assert.equal(about(at({ there: false }), looks), TABLE.failed.named);
  assert.equal(about(at({}), { ...FOR_OTHERS, asItIs: true }), TABLE.failed.others);
  for (const state of (Object.keys(TABLE) as At[]).filter(state => state !== 'failed')) {
    assert.equal(about(lane([screen('ios'), screen('android', state)]), looks), TABLE[state].named, state);
  }
});

test('a wake fails the call when none it names came or its first phone has no room, and leaves the lane parked when nothing of it came', () => {
  const at = lane([screen('ios', 'parked'), screen('android', 'parked'), screen('rider', 'parked')], true);
  const after = (call: CallFor, ends: Record<string, End>, servers = false) => {
    const ended = new Map(Object.entries(ends));
    return { failed: hasFailed(at, call, ended), parked: staysParked(at, call, { ended, servers }) };
  };
  const both = { names: ['ios', 'android'] };
  const wakes = { failed: false, parked: false };
  assert.deepEqual(after(NAMED, { android: 'no room' }), { failed: true, parked: true });
  assert.deepEqual(after(NAMED, { android: 'failed', ios: 'came' }), { failed: true, parked: false });
  assert.deepEqual(after(NAMED, { android: 'failed', ios: 'failed' }), { failed: true, parked: true });
  assert.deepEqual(after(NAMED, { android: 'failed', ios: 'failed' }, true), { failed: true, parked: false }, 'its servers run');
  assert.deepEqual(after(NAMED, { android: 'came', ios: 'no room', rider: 'failed' }), wakes);
  assert.deepEqual(after(both, { ios: 'no room', android: 'came' }), wakes);
  assert.deepEqual(after(both, { ios: 'no room', android: 'failed', rider: 'came' }), { failed: true, parked: false });
  assert.deepEqual(after({ names: null }, { ios: 'no room', android: 'came' }), { failed: true, parked: false });
  assert.deepEqual(after({ names: null }, { ios: 'failed', android: 'came' }), wakes);
  assert.deepEqual(after({ names: null }, { ios: 'failed', android: 'failed' }), { failed: false, parked: true });
});

test('a lane with one phone and one browser stays parked with both when what a call needs of it does not come', () => {
  const at = lane([screen('ios', 'parked'), screen('web', 'parked')], true);
  const parked = (call: CallFor, ends: Record<string, End>) =>
    staysParked(at, call, { ended: new Map(Object.entries(ends)), servers: false });
  assert.equal(parked({ names: null }, { ios: 'failed', web: 'came' }), true);
  assert.equal(parked({ names: ['ios', 'web'] }, { ios: 'no room' }), true);
  assert.equal(parked({ names: ['ios', 'web'] }, { ios: 'came', web: 'came' }), false);
});
