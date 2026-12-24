import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseScreens, needsNames, unchosen, type Asked } from '../../src/driver/choose.ts';
import type { LaneScreen } from '../../src/registry/screens.ts';

const IOS = { name: 'ios', platform: 'ios' };
const ANDROID = { name: 'android', platform: 'android' };
const WEB = { name: 'web', platform: 'web' };
const SMALL = { name: 'small', platform: 'ios' };
const LARGE = { name: 'large', platform: 'ios' };
const SELLER = { name: 'seller', platform: 'web' };
const AWAY = { ...ANDROID, state: 'put away' };
const LOST = { ...IOS, state: 'lost' };

type Case = [has: object[], need: Asked['need'], on: string[], means: string];

const CASES: Case[] = [
  [[IOS], 'either', [], 'ios'],
  [[WEB], 'either', [], 'web'],
  [[IOS, WEB], 'either', [], 'ios'],
  [[WEB, ANDROID], 'either', [], 'android'],
  [[IOS, WEB], 'browser', [], 'web'],
  [[WEB], 'device', [], 'nothing fits'],
  [[IOS, ANDROID], 'either', [], 'ios or android?'],
  [[IOS, ANDROID], 'device', [], 'ios or android?'],
  [[IOS, AWAY], 'device', [], 'ios or android?'],
  [[LOST, ANDROID], 'device', [], 'ios or android?'],
  [[LOST, ANDROID], 'device', ['android'], 'android'],
  [[LOST, ANDROID], 'device', ['ios'], 'ios is not up'],
  [[IOS, WEB, SELLER], 'device', [], 'ios'],
  [[IOS, WEB, SELLER], 'either', [], 'ios or web or seller?'],
  [[IOS, WEB, SELLER], 'browser', [], 'web or seller?'],
  [[IOS, WEB, ANDROID], 'browser', [], 'web'],
  [[IOS, ANDROID], 'device', ['android'], 'android'],
  [[IOS], 'device', ['ios'], 'ios'],
  [[SMALL, ANDROID], 'device', ['ios'], 'small'],
  [[SMALL, LARGE], 'device', ['ios'], 'ios: small or large?'],
  [[IOS, SMALL], 'device', ['ios'], 'ios'],
  [[IOS], 'device', ['android'], 'no android'],
  [[IOS, ANDROID], 'either', ['andriod'], 'no andriod'],
  [[IOS, WEB], 'device', ['web'], 'not web'],
  [[IOS, WEB], 'browser', ['ios'], 'not ios'],
  [[IOS, ANDROID, WEB], 'device', ['android', 'ios', 'android'], 'android, ios'],
  [[IOS, ANDROID], 'device', ['ios', 'androd'], 'no androd'],
  [[IOS, ANDROID, WEB], 'either', ['all'], 'ios, android, web'],
  [[IOS, ANDROID, WEB], 'device', ['all'], 'ios, android'],
];

function meant(has: object[], asked: Asked): string {
  const names = (screens: readonly LaneScreen[], by: string) => screens.map(screen => screen.name).join(by);
  const choice = chooseScreens(has as LaneScreen[], asked);
  switch (choice.kind) {
    case 'chosen':
      return names(choice.screens, ', ');
    case 'unnamed':
      return `${names(choice.fit, ' or ')}?`;
    case 'several':
      return `${choice.name}: ${names(choice.fit, ' or ')}?`;
    case 'unknown':
      return `no ${choice.name}`;
    case 'unfit':
      return `not ${choice.screen.name}`;
    case 'lost':
      return `${choice.screen.name} is not up`;
    case 'none':
      return 'nothing fits';
  }
}

test('a call means the phone or browser it names, or the only one that fits, and never one of several it left open', () => {
  const words = ([has, need, on]: Case) =>
    `${need} --on ${on.join(',') || '(nothing)'} of ${has.map(s => (s as LaneScreen).name).join(', ')}`;
  assert.deepEqual(
    CASES.map(c => `${words(c)}: ${meant(c[0], { need: c[1], on: c[2] })}`),
    CASES.map(c => `${words(c)}: ${c[3]}`),
  );
});

test('one phone beside one browser needs no names; a second of either does', () => {
  const named = [[IOS], [WEB], [IOS, WEB], [IOS, ANDROID], [IOS, AWAY], [WEB, SELLER], [IOS, WEB, SELLER]];
  assert.deepEqual(
    named.map(has => needsNames(has as LaneScreen[])),
    [false, false, false, true, true, true, true],
  );
});

test('two phones of one name are told apart by the names the pool gave them, not by the name they share', () => {
  const phone = (name: string) => ({ ...IOS, state: 'running', park: null, row: { device: { name } } });
  const screens = [phone('pool-aaa'), phone('pool-bbb')] as unknown as LaneScreen[];
  const choice = chooseScreens(screens, { on: [], need: 'device' });
  assert.ok(choice.kind === 'unnamed');
  const again = (names: readonly string[]) => `look --on ${names.join(',')}`;
  const { message } = unchosen(
    choice,
    { id: '1a2b3c4d', screens, need: 'device', takesAll: false },
    { what: 'look', again },
    () => 'up',
    () => false,
  );
  assert.match(message, /release --on pool-aaa, or .*release --on pool-bbb/);
  assert.doesNotMatch(message, /look --on/);
});
