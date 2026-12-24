import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Clock } from '../../src/clock.ts';
import { DriverError } from '../../src/driver/errors.ts';
import { waitFor } from '../../src/driver/wait.ts';

test('a wait on a screen that stops answering ends once its limit has passed, and says so', async () => {
  let now = 0;
  const clock: Clock = {
    now: () => now,
    sleep: ms => {
      now += ms;
      return Promise.resolve();
    },
  };
  const reads: number[] = [];
  const read = (_last: boolean, answerWithinMs?: number) => {
    reads.push(answerWithinMs ?? 0);
    assert.ok(reads.length < 100, 'the wait never ends');
    if (answerWithinMs === undefined) return Promise.resolve({ ok: true, found: null, answer: '' });
    now += answerWithinMs;
    return Promise.reject(new DriverError("the driver didn't answer look", 'read its log'));
  };
  await assert.rejects(
    waitFor({ text: 'Order received', limitMs: 30_000 }, read, () => undefined, clock),
    {
      message:
        "\"Order received\" didn't appear within 30 s, and the screen couldn't be read any more: the driver didn't answer look\nto fix: read its log",
    },
  );
  assert.ok(now <= 60_000, `it ended after ${String(now)} ms`);
});
