import { untilAborted } from './until-aborted.ts';

/**
 * The callers that wait for a turn, first come first (ADR 0013). A caller
 * that cancels leaves the line, so the next one moves up. `SemaphoreSlim`
 * and the rate limiters each keep one and give its turns: a permit, a token
 * or a place in the window, with the value that the turn carries.
 */
export class WaitLine<T> {
  /** The turns of the waiters, first in line first. */
  readonly #turns: ((value: T) => void)[] = [];

  /** How many callers wait. */
  get length(): number {
    return this.#turns.length;
  }

  /**
   * Waits at the end of the line and returns the value of the turn. When the
   * signal aborts, also before the call, the caller leaves the line and the
   * wait rejects with `signal.reason`. When the turn came in the same step as
   * the cancel, the cancel wins and `passOn` gets the value of the turn, to
   * give it to the next waiter.
   */
  async wait(
    signal: AbortSignal | undefined,
    passOn: (value: T) => void,
  ): Promise<T> {
    const turn = Promise.withResolvers<T>();
    let given: { value: T } | undefined;
    const waiter = (value: T) => {
      given = { value };
      turn.resolve(value);
    };
    this.#turns.push(waiter);
    try {
      return await untilAborted(turn.promise, signal);
    } catch (error) {
      if (given) passOn(given.value);
      else this.#turns.splice(this.#turns.indexOf(waiter), 1);
      throw error;
    }
  }

  /** Gives the turn to the first waiter with `value`. Returns `false` when nobody waits. */
  next(value: T): boolean {
    const first = this.#turns.shift();
    if (!first) return false;
    first(value);
    return true;
  }
}
