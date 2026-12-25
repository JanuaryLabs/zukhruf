import { type Clock, delay } from '@zukhruf/async';

import type { Eviction } from './eviction.ts';

// Evicts a worker that stays idle for after milliseconds, as the .NET thread
// pool retires a thread after 20 s and HikariCP closes a connection after its
// idleTimeout. A job that takes the worker first starts a new wait when it
// ends.
export class IdleTimeout implements Eviction {
  readonly #after: number;

  constructor(options: { after: number }) {
    if (!Number.isFinite(options.after) || options.after <= 0)
      throw new RangeError(
        `An idle timeout is a finite number of ms above 0, not ${options.after}`,
      );
    this.#after = options.after;
  }

  idle(busy: AbortSignal, evict: () => void, clock: Clock): void {
    // An abort stops the timer, also an abort before the call, as when the
    // owner disposed the pool while the worker became ready. The rejection of
    // the wait is the abort.
    delay(this.#after, { clock, signal: busy }).then(
      evict,
      (error: unknown) => {
        if (error !== busy.reason) throw error;
      },
    );
  }
}
