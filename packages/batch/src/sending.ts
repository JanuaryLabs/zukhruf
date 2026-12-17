import type { Running } from './attempt.ts';
import type { Route } from './route.ts';

// Whether a running attempt stalled (Strategy): its successor then starts on
// the next route. now is a clock.performance.now() time.
export interface StallRule {
  stalled(attempt: Running, now: number): boolean;
}

// An attempt stalls when its completed count has not risen for ms (ADR 0012).
// No default: ms prices paying twice against waiting, which only the caller
// knows.
export class NoNewCompletedFor implements StallRule {
  readonly ms: number;

  constructor(ms: number) {
    this.ms = ms;
  }

  stalled(attempt: Running, now: number): boolean {
    return now - attempt.progressedAt >= this.ms;
  }
}

// How a provider batch sends its requests (Strategy): the routes it may run
// them on, in order, and when a running attempt gives way to the next route.
export interface Sending {
  readonly routes: readonly [Route, ...Route[]];
  stalled(attempt: Running, now: number): boolean;
}

// One route, and the provider's own end: within its window, the provider
// ends every batch (ADR 0005). No second batch ever starts.
export class WaitForEnd implements Sending {
  readonly routes: readonly [Route];

  constructor(route: Route) {
    this.routes = [route];
  }

  stalled(): boolean {
    return false;
  }
}

// Two or more routes in order. An attempt that stall finds stalled gives the
// requests that have no answer yet to the next route, and keeps running
// beside it (ADR 0012). ProviderBatch asks only while a route follows the
// attempt, so one on the last route waits for its end.
export class Failover implements Sending {
  readonly routes: readonly [Route, Route, ...Route[]];
  readonly #stall: StallRule;

  constructor(routes: readonly [Route, Route, ...Route[]], stall: StallRule) {
    this.routes = routes;
    this.#stall = stall;
  }

  stalled(attempt: Running, now: number): boolean {
    return this.#stall.stalled(attempt, now);
  }
}
