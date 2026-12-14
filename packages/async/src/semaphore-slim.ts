import { OutstandingDisposables } from './outstanding-disposables.ts';
import type { RateLimiter } from './rate-limiter.ts';
import { WaitLine } from './wait-line.ts';

export interface AcquireOptions {
  /** Cancels the wait: the caller leaves the line, and the acquire rejects with `signal.reason`. */
  signal: AbortSignal | undefined;
}

/**
 * Lets at most `permits` callers hold a permit at the same time. A caller
 * that finds no free permit waits in a line, and the permits go to the line
 * in the order in which the callers came. A dispose of a permit gives it to
 * the first waiter, so a later caller never takes it first.
 */
export class SemaphoreSlim implements RateLimiter {
  #free: number;
  /** The callers that wait for a permit. A dispose gives it to the first one. */
  readonly #line = new WaitLine<void>();
  /** The permits that holders have not disposed yet, so a second dispose of one permit frees nothing. */
  readonly #held = new OutstandingDisposables(() => this.#release());

  constructor(permits: number) {
    if (!(Number.isInteger(permits) && permits > 0))
      throw new RangeError(
        `permits must be a positive integer, not ${permits}`,
      );
    this.#free = permits;
  }

  /**
   * Gives a permit when one is free, or waits in the line for one. Dispose
   * the permit to give it back: `using permit = await semaphore.acquire(…)`.
   * When the signal aborts, also before the call, the caller takes no permit.
   */
  async acquire({ signal }: AcquireOptions): Promise<Disposable> {
    signal?.throwIfAborted();
    const free = this.tryAcquire();
    if (free) return free;
    await this.#line.wait(signal, () => this.#release());
    return this.#held.issue();
  }

  /** Gives a permit only when one is free, which is never while callers wait in the line. */
  tryAcquire(): Disposable | undefined {
    if (this.#free === 0) return undefined;
    this.#free--;
    return this.#held.issue();
  }

  #release(): void {
    if (!this.#line.next()) this.#free++;
  }
}
