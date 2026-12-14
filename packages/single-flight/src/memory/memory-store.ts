import { Future, untilAborted } from '@zukhruf/async';
import { CounterTokenSource, type FencingToken } from '@zukhruf/fencing';
import { LeaseController } from '@zukhruf/lease';

import type {
  FlightLead,
  FlightStore,
  Joined,
  RunOptions,
} from '../flight-store.ts';

/** The outcome of a flight in progress, boxed because a future refuses a type that can be a promise. A failure that no joiner waits for leaves no unhandled rejection. */
type Flight<T> = Future<{ readonly value: T }>;

/**
 * The callers of a key share a flight only through this instance, in one
 * process, as Go's `singleflight.Group` does. A joiner gets the leader's own
 * value object, or the leader's own error. A caller that leaves stops only
 * its own wait: the work runs on, also when every caller has left.
 */
export class MemoryStore<T> implements FlightStore<T> {
  readonly #flights = new Map<string, Flight<T>>();
  readonly #tokens = new CounterTokenSource();

  async join(key: string, { signal, onJoin }: RunOptions): Promise<Joined<T>> {
    signal?.throwIfAborted();
    const inProgress = this.#flights.get(key);
    if (inProgress) {
      onJoin?.();
      return await untilAborted(inProgress.wait(), signal);
    }
    // The flight is in the map before the first await, so a caller that comes while the token is minted joins it.
    const flight: Flight<T> = new Future();
    this.#flights.set(key, flight);
    return { led: this.#lead(key, flight, await this.#tokens.next(key)) };
  }

  /** A future settles once, so the first of `land` and `fail` ends the flight and a later call does nothing. */
  #lead(key: string, flight: Flight<T>, token: FencingToken): FlightLead<T> {
    const lease = new LeaseController(key);
    const end = () => {
      if (this.#flights.get(key) === flight) this.#flights.delete(key);
    };
    return {
      token,
      signal: lease.signal,
      land: (value) => {
        end();
        flight.resolve({ value });
        return value;
      },
      fail: (error) => {
        end();
        flight.reject(error);
      },
      [Symbol.dispose]: () => lease.end(),
    };
  }
}
