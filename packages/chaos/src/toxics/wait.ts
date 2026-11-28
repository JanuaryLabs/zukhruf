import { delay } from '@zukhruf/async';
import type { Clock } from '@zukhruf/async';

/**
 * Waits `ms` on `clock`: resolves `true` at its end, and `false` at once when
 * `signal` aborts, so a toxic gives what it holds with no more delay. A wait
 * of 0 sets no timer, as Go's `time.After(0)`.
 */
export async function wait(
  ms: number,
  { clock, signal }: { readonly clock: Clock; readonly signal: AbortSignal },
): Promise<boolean> {
  if (signal.aborted) return false;
  if (ms <= 0) return true;
  try {
    await delay(ms, { clock, signal });
    return true;
  } catch (error) {
    if (error === signal.reason) return false;
    throw error;
  }
}
