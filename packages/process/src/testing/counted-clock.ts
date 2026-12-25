import { createClock } from '@sinonjs/fake-timers';

import type { Clock } from '@zukhruf/async';

/**
 * A clock that stands still until the test moves it, and that counts the waits
 * that began on it. The first wait of a stop is the grace before the SIGKILL.
 * The second one is the limit for the outputs, and it begins once the program
 * has exited and no member of the group can run on. The number of armed timers
 * does not tell them apart: the stop clears the first one and sets the second
 * one in the same turn.
 */
export class CountedClock implements Clock {
  readonly #time = createClock();
  readonly #clock: Clock = this.#time;
  readonly performance = this.#clock.performance;
  #waits = 0;

  /** The waits that began, those that are over too. */
  get waits(): number {
    return this.#waits;
  }

  setTimeout(callback: () => void, ms: number): unknown {
    this.#waits++;
    return this.#clock.setTimeout(callback, ms);
  }

  clearTimeout(timer: unknown): void {
    this.#clock.clearTimeout(timer);
  }

  async tickAsync(ms: number): Promise<void> {
    await this.#time.tickAsync(ms);
  }
}
