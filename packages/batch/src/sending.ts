import type { Running } from './attempt.ts';
import { NoRouteStartedError } from './no-route-started-error.ts';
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

// A route whose batch start failed with an error that proves that no batch
// exists on it, so nothing was paid (#9138, ADR 0013). error is what leaves
// the package, such as a ModelCallError for a failed model call (ADR 0015).
export type Refusal = {
  readonly route: Route;
  readonly error: Error;
};

// How a provider batch sends its requests (Strategy): the routes it may run
// them on, in order, when a running attempt gives way to the next route, and
// what a send rejects with once its last route refused to start a batch
// and no attempt of it still runs, given that refusal and the send's
// refusals before it, in route order.
export interface Sending {
  readonly routes: readonly [Route, ...Route[]];
  stalled(attempt: Running, now: number): boolean;
  refused(last: Refusal, earlier: readonly Refusal[]): Error;
}

// One route, and the provider's own end: within its window, the provider
// ends every batch (ADR 0005). No second batch ever starts, and a refused
// start rejects the send with the route's own error. It keeps the type of its
// route, so a caller can require a sending whose route counts (ADR 0018).
export class WaitForEnd<R extends Route = Route> implements Sending {
  readonly routes: readonly [R];

  constructor(route: R) {
    this.routes = [route];
  }

  stalled(): boolean {
    return false;
  }

  refused({ error }: Refusal): Error {
    return error;
  }
}

// Two or more routes in order. An attempt that stall finds stalled gives the
// requests that have no answer yet to the next route, and keeps running
// beside it (ADR 0012). ProviderBatch asks only while a route follows the
// attempt, so one on the last route waits for its end. A route that refuses
// to start a batch passes the same requests to the next route at once; once
// the last route refused too, the send waits for its attempts that still
// run, or, with none, rejects with every refusal (#9138). It keeps the type of
// each route, because routes of two providers have counters of two types (ADR
// 0018).
export class Failover<
  Routes extends readonly [Route, Route, ...Route[]] = readonly [
    Route,
    Route,
    ...Route[],
  ],
> implements Sending {
  readonly routes: Readonly<Routes>;
  readonly #stall: StallRule;

  constructor(routes: Routes, stall: StallRule) {
    this.routes = routes;
    this.#stall = stall;
  }

  stalled(attempt: Running, now: number): boolean {
    return this.#stall.stalled(attempt, now);
  }

  refused(last: Refusal, earlier: readonly Refusal[]): Error {
    return new NoRouteStartedError([...earlier, last]);
  }
}
