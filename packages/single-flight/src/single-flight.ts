import { untilAborted } from '@zukhruf/async';
import type { FencedLease } from '@zukhruf/fencing';
import { LeaseLostError } from '@zukhruf/lease';

import type { FlightLead, FlightStore, RunOptions } from './flight-store.ts';

/** What a caller gets: the value of the flight, and whether the caller joined a flight that another caller led. */
export interface FlightValue<T> {
  readonly value: T;
  readonly joined: boolean;
}

/** How the leader's own flight ended for the leader's caller. */
type Settled<T> = { value: T } | { error: unknown };

/**
 * Callers of one key share the flight in progress. Each call asks the store,
 * in one step, to lead a new flight of the key or to join the flight in
 * progress. The leader runs the work and lands its outcome, and the store
 * gives it to every joiner. The store decides who can meet: one process
 * (`MemoryStore`) or every process that uses one directory (`SocketStore`).
 */
export class SingleFlight<T> {
  readonly #store: FlightStore<T>;

  constructor(store: FlightStore<T>) {
    this.#store = store;
  }

  /**
   * Runs `work` for `key` as the leader of a new flight, or joins the flight
   * of `key` in progress. `work` gets the flight's lease: its token, and a
   * signal that aborts with `LeaseLostError` once the flight is no longer this
   * leader's. After that loss, the leader's call rejects with `LeaseLostError`,
   * also when the work throws its own error. A joiner gets what the store
   * gives it.
   */
  async run(
    key: string,
    work: (lease: FencedLease) => Promise<T>,
    { onJoin, signal }: RunOptions = {},
  ): Promise<FlightValue<T>> {
    const joined = await this.#store.join(key, { signal, onJoin });
    if (!('led' in joined)) return { value: joined.value, joined: true };
    // The signal stops only this caller's wait. The flight runs on for its joiners.
    const settled = await untilAborted(
      this.#fly(key, work, joined.led),
      signal,
    );
    if ('error' in settled) throw settled.error;
    return { value: settled.value, joined: false };
  }

  /** Runs the work and lands its outcome. Never rejects, so a caller that stopped waiting leaves no rejection behind. */
  async #fly(
    key: string,
    work: (lease: FencedLease) => Promise<T>,
    lead: FlightLead<T>,
  ): Promise<Settled<T>> {
    using flight = lead;
    const { token, signal: lost } = flight;
    try {
      return { value: flight.land(await work({ token, signal: lost })) };
    } catch (error) {
      flight.fail(error);
      // After a loss, every failure rejects with LeaseLostError: the outcome reaches no joiner (ADR 0007, as ADR 0010 amends it).
      if (!lost.aborted || error === lost.reason) return { error };
      return { error: new LeaseLostError(key, { cause: error }) };
    }
  }
}
