import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sideBySide } from '../../src/up/turns.ts';

test('of phones coming up side by side each looks for a place once the one before has its own or has failed, so with room for one the first gets it', async () => {
  const steps: string[] = [];
  const { promise: secondBegun, resolve: begin } = Promise.withResolvers<undefined>();
  const ends = await sideBySide([
    async placed => {
      await new Promise(resolve => setTimeout(resolve, 20));
      steps.push('first placed');
      placed();
      await secondBegun;
      throw new Error('no app');
    },
    () => {
      steps.push('second begun');
      begin(undefined);
      return Promise.reject(new Error('no room'));
    },
    () => {
      steps.push('third begun');
      return Promise.resolve();
    },
  ]);
  assert.deepEqual(steps, ['first placed', 'second begun', 'third begun']);
  assert.deepEqual(
    ends.map(({ status }) => status),
    ['rejected', 'rejected', 'fulfilled'],
  );
});
