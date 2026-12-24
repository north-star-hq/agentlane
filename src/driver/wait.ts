import type { BrowserLookOptions } from '../browser/aria.ts';
import { lookAtBrowser, type BrowserScreenTarget, type PageLook } from '../browser/screen.ts';
import { systemClock, type Clock } from '../clock.ts';
import { CLI } from '../name.ts';
import { onIt } from '../printed.ts';
import { UsageError } from '../registry/refusal.ts';
import { callEngine, type EngineTarget } from './client.ts';
import type { EngineResponse } from './engine.ts';
import { DriverError } from './errors.ts';
import type { LookArgs } from './session.ts';

/** How long `look` waits for a text or an id when the call sets no limit, and the most it may set. */
export const WAIT_SECONDS = 30;
export const MAX_WAIT_SECONDS = 3600;

const POLL_MS = 500;
/** How long past the limit a read that has begun may still answer. */
const LAST_READ_MS = 10_000;

/** What a `look` waits for before it answers. */
export interface Wait {
  text: string;
  limitMs: number;
}

/** The wait a call asks for: `option` and `limit` are what it calls the text and the limit. */
export function waitOf(text: string, seconds: number, { option, limit }: { option: string; limit: string }): Wait {
  if (text.trim() === '') throw new UsageError(`${option} names nothing to wait for`, `pass ${option} "Order received"`);
  if (!(seconds >= 0 && seconds <= MAX_WAIT_SECONDS)) {
    throw new UsageError(
      `${limit} is not a number of seconds from 0 to ${String(MAX_WAIT_SECONDS)}`,
      `leave it out for ${String(WAIT_SECONDS)}, or pass 60`,
    );
  }
  return { text, limitMs: seconds * 1000 };
}

interface Reading<T> {
  /** False when the screen couldn't be read, which `answer` says. */
  ok: boolean;
  /** What on the screen has the text or id, in words; null while nothing has. */
  found: string | null;
  answer: T;
}

interface Waited<T> extends Reading<T> {
  /** From the first read, which may have had to start the driver first. */
  waitedMs: number;
  /** Whether it was there at the first read. */
  atOnce: boolean;
}

/**
 * Reads the screen until it shows what `wait` is for, or its limit has passed: then one `last` read gives the screen as it
 * is. A read that fails after the first is tried again until then. `still` throws once the phone or browser is no longer
 * the lane's.
 */
export async function waitFor<T>(
  wait: Wait,
  read: (last: boolean, answerWithinMs?: number) => Promise<Reading<T>>,
  still: () => void,
  clock: Clock = systemClock,
): Promise<Waited<T>> {
  let seen = await read(wait.limitMs === 0);
  const started = clock.now();
  const deadline = started + wait.limitMs;
  const waited = (atOnce: boolean) => ({ ...seen, waitedMs: clock.now() - started, atOnce });
  if (!seen.ok || seen.found !== null || wait.limitMs === 0) return waited(true);
  for (;;) {
    await clock.sleep(Math.min(POLL_MS, Math.max(deadline - clock.now(), 0)));
    still();
    const left = Math.max(deadline - clock.now(), 0);
    const last = left === 0;
    try {
      seen = await read(last, left + LAST_READ_MS);
    } catch (error) {
      if (!(error instanceof DriverError)) throw error;
      if (last) {
        const why = error.message.replace(`\nto fix: ${error.fix}`, '');
        throw new DriverError(`${notShown(wait)}, and the screen couldn't be read any more: ${why}`, error.fix);
      }
      continue;
    }
    if (last || seen.found !== null) return waited(false);
  }
}

function notShown({ text, limitMs }: Wait): string {
  return `${JSON.stringify(text)} didn't appear within ${String(limitMs / 1000)} s`;
}

/** What a wait came to, for the line above the screen it ended with. */
function outcome(wait: Wait, { ok, found, waitedMs, atOnce }: Waited<unknown>): string {
  if (found !== null) {
    const when = atOnce ? 'is there already' : `appeared after ${(waitedMs / 1000).toFixed(1)} s`;
    return `${JSON.stringify(wait.text)} ${when}: ${found}`;
  }
  return ok ? `${notShown(wait)}. The screen now:` : `${notShown(wait)}.`;
}

function told(
  wait: Wait,
  waited: Waited<{ text?: string | undefined }>,
): { text: string; found: boolean; waitedSeconds: number } {
  return {
    text: [outcome(wait, waited), waited.answer.text ?? ''].filter(line => line !== '').join('\n'),
    found: waited.found !== null,
    waitedSeconds: Number((waited.waitedMs / 1000).toFixed(1)),
  };
}

/** Looks at a phone's screen, once `wait` is met or has run out when there is one. */
export async function lookAtPhone(
  target: EngineTarget,
  args: LookArgs,
  wait: Wait | null,
  still: () => void,
): Promise<EngineResponse> {
  if (!wait) return callEngine(target, { op: 'look', args });
  const waited = await waitFor(
    wait,
    async (last, answerWithinMs) => {
      const response = await callEngine(
        { ...target, ...(answerWithinMs === undefined ? {} : { answerWithinMs }) },
        { op: 'look', args: { ...args, waitFor: { text: wait.text, last } } },
      );
      const found = response.data?.found;
      if (response.ok && found === undefined) {
        throw new DriverError(
          "this phone's driver was started by an older agentlane, which can't wait for a text",
          `${CLI} driver stop${onIt()}   (it ends any flow the driver is running; the next look starts a current driver), then call again`,
        );
      }
      return { ok: response.ok, found: typeof found === 'string' ? found : null, answer: response };
    },
    still,
  );
  const { answer, ok } = waited;
  if (!ok && waited.atOnce) return answer;
  const { text, found, waitedSeconds } = told(wait, { ...waited, answer: { text: answer.text ?? answer.error } });
  return { ...answer, ok: found, text, data: { ...answer.data, found, waitedSeconds } };
}

export interface PageAnswer extends Omit<PageLook, 'found'> {
  ok: boolean;
  /** Whether what the call waited for was there, and how long that took; absent from a call that waits for nothing. */
  found?: boolean;
  waitedSeconds?: number;
}

/** Looks at the page in a browser, once `wait` is met or has run out when there is one. */
export async function lookAtPage(
  target: BrowserScreenTarget,
  options: BrowserLookOptions,
  wait: Wait | null,
  still: () => void,
): Promise<PageAnswer> {
  if (!wait) {
    const { text, lines, shown, interactive, url, title, driver } = await lookAtBrowser(target, options);
    return { ok: true, text, lines, shown, interactive, url, title, driver };
  }
  const waited = await waitFor(
    wait,
    async () => {
      const answer = await lookAtBrowser(target, options, wait.text);
      return { ok: true, found: answer.found, answer };
    },
    still,
  );
  const { text, found, waitedSeconds } = told(wait, waited);
  return { ...waited.answer, ok: found, text, found, waitedSeconds };
}
