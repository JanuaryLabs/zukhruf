import type { Clock } from './clock.ts';
import { TIMER_MAX } from './delay.ts';
import { milliseconds } from './milliseconds.ts';
import type { RateLimiter } from './rate-limiter.ts';
import type { AcquireOptions } from './semaphore-slim.ts';
import { WaitLine } from './wait-line.ts';

export interface SlidingWindowRateLimiterOptions {
  /** The most acquires that any window lets through. */
  permitLimit: number;
  /** The length of the window in milliseconds. */
  window: number;
  /** The clock that the window runs on: `globalThis` in production, a fake clock in a test. */
  clock: Clock;
}

// A grant is spent, never given back, so its dispose does nothing, as the
// lease of .NET's SlidingWindowRateLimiter.
const spent: Disposable = Object.freeze({ [Symbol.dispose]: () => {} });

/**
 * Lets at most `permitLimit` acquires through in any `window` milliseconds,
 * wherever the window starts: an exact sliding log of the times of the last
 * `permitLimit` grants. A caller goes through when the oldest of them is at
 * least `window` old. Otherwise it waits in a line, and the places go to the
 * line in the order in which the callers came.
 */
export class SlidingWindowRateLimiter implements RateLimiter {
  readonly #window: number;
  readonly #clock: Clock;
  /**
   * The `clock.performance.now()` times of the last `permitLimit` grants, as a
   * ring that runs from the oldest, at `#oldest`, to the newest. A place that
   * no grant holds is `-Infinity`, which is older than any window.
   */
  readonly #grants: Float64Array;
  #oldest = 0;
  /** The callers that wait for a place, each given the time of its grant. */
  readonly #line = new WaitLine<number>();
  /** The timer for the moment the oldest grant leaves the window, set only while callers wait. */
  #timer: unknown;

  constructor({ permitLimit, window, clock }: SlidingWindowRateLimiterOptions) {
    if (!(Number.isInteger(permitLimit) && permitLimit > 0))
      throw new RangeError(
        `permitLimit must be a positive integer, not ${permitLimit}`,
      );
    this.#window = milliseconds('window', window);
    this.#clock = clock;
    this.#grants = new Float64Array(permitLimit).fill(-Infinity);
  }

  /**
   * Takes a place when one is free, or waits in the line for one: `using
   * _start = await limiter.acquire(…)`. The grant is not given back, so its
   * dispose does nothing. When the signal aborts, also before the call, the
   * caller leaves the line and takes no place.
   */
  async acquire({ signal }: AcquireOptions): Promise<Disposable> {
    signal?.throwIfAborted();
    const free = this.tryAcquire();
    if (free) return free;
    const turn = this.#line.wait(signal, (at) => {
      this.#forget(at);
      this.#grant();
    });
    this.#schedule();
    try {
      await turn;
    } catch (error) {
      // A caller that left may have emptied the line, which then needs no timer.
      this.#schedule();
      throw error;
    }
    return spent;
  }

  /** Takes a place only when one is free, which is never while callers wait in the line. */
  tryAcquire(): Disposable | undefined {
    if (this.#line.length > 0) return undefined;
    const now = this.#clock.performance.now();
    if (!this.#free(now)) return undefined;
    this.#record(now);
    return spent;
  }

  #free(now: number): boolean {
    return now - this.#time(this.#oldest) >= this.#window;
  }

  // Every place below the size of the ring holds a time, so the `??` never
  // runs; it only tells the index type so.
  #time(place: number): number {
    return this.#grants[place] ?? -Infinity;
  }

  // Writes the grant over the oldest one, which has already left the window.
  #record(now: number): void {
    this.#grants[this.#oldest] = now;
    this.#oldest = (this.#oldest + 1) % this.#grants.length;
  }

  // Removes one grant at `at`: the grants older than it move up one place, so
  // the ring stays in order, and the oldest place becomes free. A grant that
  // is no longer in the ring has already left the window.
  #forget(at: number): void {
    const size = this.#grants.length;
    for (let back = 1; back <= size; back++) {
      let place = (this.#oldest + size - back) % size;
      if (this.#time(place) !== at) continue;
      while (place !== this.#oldest) {
        const older = (place + size - 1) % size;
        this.#grants[place] = this.#time(older);
        place = older;
      }
      this.#grants[this.#oldest] = -Infinity;
      return;
    }
  }

  #grant(): void {
    const now = this.#clock.performance.now();
    while (this.#free(now) && this.#line.length > 0) {
      this.#record(now);
      this.#line.next(now);
    }
    this.#schedule();
  }

  // Keeps one timer for the moment the oldest grant leaves the window while
  // the line has a waiter, and none once it is empty. A window longer than
  // one timer can hold runs as a chain of timers (ADR 0009): an early timer
  // grants nothing and sets the next.
  #schedule(): void {
    if (this.#line.length === 0) {
      if (this.#timer !== undefined) this.#clock.clearTimeout(this.#timer);
      this.#timer = undefined;
      return;
    }
    if (this.#timer !== undefined) return;
    const left =
      this.#time(this.#oldest) + this.#window - this.#clock.performance.now();
    this.#timer = this.#clock.setTimeout(
      () => {
        this.#timer = undefined;
        this.#grant();
      },
      Math.min(Math.max(left, 0), TIMER_MAX),
    );
  }
}
