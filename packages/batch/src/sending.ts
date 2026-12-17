import type { APICallError } from 'ai';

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

// A route whose provider answered a batch start with an error, so no batch
// exists on it and nothing was paid (#9138).
export type Refusal = {
  readonly route: Route;
  readonly error: APICallError;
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
// start rejects the send with the route's own error.
export class WaitForEnd implements Sending {
  readonly routes: readonly [Route];

  constructor(route: Route) {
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
// run, or, with none, rejects with every refusal (#9138).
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

  refused(last: Refusal, earlier: readonly Refusal[]): Error {
    const refusals = [...earlier, last];
    return new AggregateError(
      refusals.map(({ error }) => error),
      `No route left started a batch: ${refusals
        .map(
          ({ route, error }) =>
            `${route.model} on ${route.api.provider}: ${error.message}`,
        )
        .join('; ')}`,
    );
  }
}
