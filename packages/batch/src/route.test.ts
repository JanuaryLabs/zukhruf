import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  Failover,
  NoNewCompletedFor,
  Route,
  type TokenCounter,
  WaitForEnd,
} from './index.ts';
import { OpenRouterBatch } from './openrouter/openrouter-batch.ts';

// Building a batch API sends nothing; the route only holds it.
const api = new OpenRouterBatch({ apiKey: 'unused' });

void test('a route gives the provider options it was built with, so a caller reads them without sending a request', () => {
  // Arrange
  const providerOptions = { anthropic: { effort: 'low' } };

  // Act
  const route = new Route({ api, model: 'claude-haiku-5-5', providerOptions });

  // Assert
  assert.deepEqual(route.providerOptions, providerOptions);
});

void test('a route built without provider options gives none', () => {
  // Act
  const route = new Route({ api, model: 'claude-haiku-5-5' });

  // Assert
  assert.equal(route.providerOptions, undefined);
});

void test('a caller that requires a counted route takes a route with a counter, and one without does not compile', () => {
  // Arrange
  const counter: TokenCounter = { count: async () => new Map() };
  const counted = ({ counter }: Route<TokenCounter>): TokenCounter => counter;
  const maybe: { readonly counter: TokenCounter | undefined } = {
    counter: undefined,
  };

  // Act
  const given = counted(new Route({ api, model: 'm', counter }));
  // @ts-expect-error a route with no counter is not counted
  const none: unknown = counted(new Route({ api, model: 'm' }));
  // @ts-expect-error a route whose counter may be undefined is not counted
  const absent: unknown = counted(new Route({ api, model: 'm', ...maybe }));
  // @ts-expect-error a route that says it counts is given its counter
  const said = new Route<TokenCounter>({ api, model: 'm' });

  // Assert
  assert.equal(given, counter);
  assert.deepEqual(
    [none, absent, said.counter],
    [undefined, undefined, undefined],
  );
});

void test('a sending keeps the type of the counter of each route, so a caller can require that every route counts', () => {
  // Arrange
  class FirstCounter implements TokenCounter {
    readonly #counts = new Map<string, never>();
    async count() {
      return this.#counts;
    }
  }
  class SecondCounter implements TokenCounter {
    readonly #counts = new Map<string, never>();
    async count() {
      return this.#counts;
    }
  }
  type Counted = Route<TokenCounter>;
  const counters = ({
    routes,
  }: {
    readonly routes: readonly [Counted, ...Counted[]];
  }): readonly TokenCounter[] => routes.map(({ counter }) => counter);
  const first = new Route({ api, model: 'a', counter: new FirstCounter() });
  const second = new Route({ api, model: 'b', counter: new SecondCounter() });
  const uncounted = new Route({ api, model: 'c' });
  const stall = new NoNewCompletedFor(1_000);

  // Act
  const one = counters(new WaitForEnd(first));
  const two = counters(new Failover([first, second], stall));
  // @ts-expect-error the one route has no counter
  const none: unknown = counters(new WaitForEnd(uncounted));
  // @ts-expect-error the second route has no counter
  const half: unknown = counters(new Failover([first, uncounted], stall));

  // Assert
  assert.deepEqual(one, [first.counter]);
  assert.deepEqual(two, [first.counter, second.counter]);
  assert.deepEqual([none, half], [[undefined], [first.counter, undefined]]);
});

void test('a write to the routes of a Failover does not compile, so one whose routes count is never given a route without a counter', () => {
  // Arrange
  const counter: TokenCounter = { count: async () => new Map() };
  const first = new Route({ api, model: 'a', counter });
  const second = new Route({ api, model: 'b', counter });
  const uncounted = new Route({ api, model: 'c' });
  const stall = new NoNewCompletedFor(1_000);
  const failover = new Failover([first, second], stall);

  // Act
  // @ts-expect-error a route is not replaced, also not by one that counts
  failover.routes[0] = second;
  // @ts-expect-error a list that takes any route is not the list of the sending
  const writable: Route[] = failover.routes;
  writable[0] = uncounted;
  // @ts-expect-error the list has no pop, so a route is not removed
  const removable: { pop(): unknown } = failover.routes;
  const removed = removable.pop();

  // Assert
  assert.equal(removed, second);
  assert.deepEqual(failover.routes, [uncounted]);
});
