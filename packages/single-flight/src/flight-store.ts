import type { FencedLease } from '@zukhruf/fencing';

export interface RunOptions {
  /** Called once, when this caller joins a flight that another caller leads. A throw from it fails this caller only. */
  onJoin?: (() => void) | undefined;
  /** Stops the wait of this caller only, which then rejects with `signal.reason`. The flight runs on. */
  signal?: AbortSignal | undefined;
}

/** How a caller met its key: it leads a new flight, or it joined the flight in progress and that flight landed with `value`. */
export type Joined<T> = { readonly led: FlightLead<T> } | { readonly value: T };

/**
 * The lease of a flight that this caller leads, and its landing. Dispose it
 * on every path once the work settled. The first of `land` and `fail` ends
 * the flight for its joiners, and a later call does nothing.
 */
export interface FlightLead<T> extends FencedLease, Disposable {
  /**
   * Ends the flight with `value` for every joiner, and gives the value that
   * the leader's caller gets. Throws when the store cannot carry the value,
   * and throws the reason of `signal` when the flight is no longer this
   * leader's.
   */
  land(value: T): T;
  /** Ends the flight with the work's error for every joiner. */
  fail(error: unknown): void;
}

/**
 * Where the callers of a key meet; each store decides who can meet there.
 * Only `SingleFlight` calls a store.
 */
export interface FlightStore<T> {
  /**
   * Leads a new flight of `key`, or joins the flight of `key` in progress, in
   * one step. A joiner whose flight failed rejects.
   */
  join(key: string, options: RunOptions): Promise<Joined<T>>;
}
