import { Backoff, type Clock, delay } from '@zukhruf/async';

import { isErrno } from './errno.ts';

/**
 * How long to retry a file operation that is refused for a moment: by Windows,
 * by a deleter of a presence, or by a read of its file that stays open.
 */
export const PATIENCE = 1000;

export const PATIENCE_BACKOFF = new Backoff({
  initial: 5,
  multiplier: 2,
  max: 100,
  jitter: { kind: 'none' },
});

/**
 * Windows refuses a file for a moment while another program holds it open
 * with no sharing, as a virus scanner can, or while a delete of it is in
 * progress. The error code is the same as for a real permission denial, so a
 * refusal is retried only for a limited time.
 */
function isRefusedForNow(error: unknown): boolean {
  return (
    process.platform === 'win32' &&
    ['EPERM', 'EACCES', 'EBUSY'].some((code) => isErrno(error, code))
  );
}

/**
 * Runs `operation`, and runs it again while Windows refuses the file for a
 * moment; after that, the error reaches the caller. Each wait, and the time
 * that it allows, run on the clock.
 */
export async function patiently<T>(
  operation: () => Promise<T>,
  { clock }: { clock: Clock },
): Promise<T> {
  const started = clock.performance.now();
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (
        !isRefusedForNow(error) ||
        clock.performance.now() - started > PATIENCE
      )
        throw error;
      await delay(PATIENCE_BACKOFF.duration(attempt), {
        clock,
        signal: undefined,
      });
    }
  }
}
