import type { Clock } from './clock.ts';
import { TIMER_MAX } from './delay.ts';
import { milliseconds } from './milliseconds.ts';
import type { RateLimiter } from './rate-limiter.ts';
import type { AcquireOptions } from './semaphore-slim.ts';
import { untilAborted } from './until-aborted.ts';

export interface TokenBucketRateLimiterOptions {
  /** The most tokens the bucket holds. The bucket starts full. */
  tokenLimit: number;
  /** The tokens that each period adds, up to `tokenLimit`. */
  tokensPerPeriod: number;
  /** The length of a period in milliseconds. */
  replenishmentPeriod: number;
  /** The clock that the periods run on: `globalThis` in production, a fake clock in a test. */
  clock: Clock;
}

// A token is spent, never given back, so its dispose does nothing, as the
// lease of .NET's TokenBucketRateLimiter.
const spent: Disposable = Object.freeze({ [Symbol.dispose]: () => {} });

/**
 * Lets callers through at a rate: a bucket of at most `tokenLimit` tokens,
 * to which each `replenishmentPeriod` adds `tokensPerPeriod`. Each acquire
 * spends one token. A caller that finds no token waits in a line, and the
 * tokens go to the line in the order in which the callers came.
 */
export class TokenBucketRateLimiter implements RateLimiter {
  readonly #limit: number;
  readonly #perPeriod: number;
  readonly #period: number;
  readonly #clock: Clock;
  #tokens: number;
  /** The `clock.performance.now()` time of the last period boundary that the tokens count. */
  #counted: number;
  /** The turns of the waiters, first in line first. */
  readonly #line: (() => void)[] = [];
  /** The timer for the next period boundary, set only while callers wait. */
  #timer: unknown;

  constructor({
    tokenLimit,
    tokensPerPeriod,
    replenishmentPeriod,
    clock,
  }: TokenBucketRateLimiterOptions) {
    if (!(Number.isInteger(tokenLimit) && tokenLimit > 0))
      throw new RangeError(
        `tokenLimit must be a positive integer, not ${tokenLimit}`,
      );
    if (!(Number.isInteger(tokensPerPeriod) && tokensPerPeriod > 0))
      throw new RangeError(
        `tokensPerPeriod must be a positive integer, not ${tokensPerPeriod}`,
      );
    this.#period = milliseconds('replenishmentPeriod', replenishmentPeriod);
    this.#limit = tokenLimit;
    this.#perPeriod = tokensPerPeriod;
    this.#clock = clock;
    this.#tokens = tokenLimit;
    this.#counted = clock.performance.now();
  }

  /**
   * Spends a token when one is free, or waits in the line for one: `using
   * _token = await limiter.acquire(…)`. The token is not given back, so its
   * dispose does nothing. When the signal aborts, also before the call, the
   * caller leaves the line and takes no token.
   */
  async acquire({ signal }: AcquireOptions): Promise<Disposable> {
    signal?.throwIfAborted();
    const free = this.tryAcquire();
    if (free) return free;
    const turn = Promise.withResolvers<void>();
    this.#line.push(turn.resolve);
    this.#schedule();
    try {
      await untilAborted(turn.promise, signal);
    } catch (error) {
      const place = this.#line.indexOf(turn.resolve);
      if (place === -1) {
        // The turn came in the same step as the cancel: the token passes on.
        this.#tokens++;
        this.#grant();
      } else {
        this.#line.splice(place, 1);
        this.#schedule();
      }
      throw error;
    }
    return spent;
  }

  /** Spends a token only when one is free, which is never while callers wait in the line. */
  tryAcquire(): Disposable | undefined {
    if (this.#line.length > 0) return undefined;
    this.#replenish();
    if (this.#tokens === 0) return undefined;
    this.#tokens--;
    return spent;
  }

  // Adds the tokens of the whole periods since the last counted boundary.
  #replenish(): void {
    const periods = Math.floor(
      (this.#clock.performance.now() - this.#counted) / this.#period,
    );
    if (periods <= 0) return;
    this.#tokens = Math.min(
      this.#limit,
      this.#tokens + periods * this.#perPeriod,
    );
    this.#counted += periods * this.#period;
  }

  #grant(): void {
    this.#replenish();
    while (this.#tokens > 0) {
      const next = this.#line.shift();
      if (!next) break;
      this.#tokens--;
      next();
    }
    this.#schedule();
  }

  // Keeps one timer for the next boundary while the line has a waiter, and
  // none once it is empty. A period longer than one timer can hold runs as a
  // chain of timers (ADR 0009): an early timer adds no period and sets the next.
  #schedule(): void {
    if (this.#line.length === 0) {
      if (this.#timer !== undefined) this.#clock.clearTimeout(this.#timer);
      this.#timer = undefined;
      return;
    }
    if (this.#timer !== undefined) return;
    const left = this.#counted + this.#period - this.#clock.performance.now();
    this.#timer = this.#clock.setTimeout(
      () => {
        this.#timer = undefined;
        this.#grant();
      },
      Math.min(Math.max(left, 0), TIMER_MAX),
    );
  }
}
