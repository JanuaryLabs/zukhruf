# A local batch shows what it sends, and a route keeps the type of its counter

Amended on 2026-12-26 (#11442): `LocalBatch` also has the readonly field `maxRetries`, the number of retries that it gives to each call of the AI SDK. A `Route` has no such field, because a provider's batch API waits for capacity itself.

Status: Accepted 2026-12-26 (backlog #10287, #10291).

Decision-makers: Ezz, on the public shape: that `LocalBatch` shows its model, provider options, counter and concurrency as readonly fields ("Yes, readonly", 2026-12-26, condition #5854), and that `Route` gets a type parameter for its counter ("Yes, with #10287", 2026-12-25). A subagent of the agent-backlog session b294ecac, from the probes below, on the rest: that the facts sit on the sender, the default of the type parameter, and that a sending keeps the type of its routes.

A caller that stores what a model answered also stores what was asked: capricious hashes the model and the provider options of the route that answered each grade. A `Route` shows both. A `LocalBatch` hid all of its options, so a caller could not store what it sent.

A caller can also need a send whose cost is known before it is paid: an evaluation of capricious with a budget requires a counter on every route. The field `counter` of a `Route` had the type `TokenCounter | undefined`, whatever the route was built with. So no evaluation with a budget compiled, also when each route had a counter.

## Decision

What was sent is a fact of the sender, and the type of a sender says whether it counts.

- **`LocalBatch` has the readonly fields `model`, `providerOptions`, `counter` and `concurrency`.** The first three have the names and the types that a `Route` has. A caller sends through one `LocalBatch`, so it knows which one gave a result. The provider object stays private.
- **`Route<C>` and `LocalBatch<C>` have the type of their counter.** `Route<TokenCounter>` is a route that counts. Only a `C` with `undefined` in it lets the counter be left out, so `new Route<TokenCounter>({ api, model })` does not compile.
- **`C` has the default `TokenCounter | undefined`.** The bare names `Route` and `LocalBatch` mean a sender that may count or not, which is what `Sending`, `RoutedResult` and `BatchProgress` take.
- **`WaitForEnd` and `Failover` keep the types of their routes.** A caller gives a sending, not a route, so a type that stops at the route is lost one step later. `Failover` keeps the type of the whole list, because the routes of two providers have counters of two classes.
- **`estimate` still gives `uncounted` for a sender with no counter** ([ADR 0010](./0010-a-batch-estimates-a-send-from-the-providers-own-token-count-and-its-price.md)). A caller with no budget may send without a count.

## Considered Options

- **The facts on each result.** A `RoutedResult` has its `route` because a failover has more than one sender for one send. A `LocalBatch` has one, so each result would carry the same object, and a send that gives no result would say nothing.
- **Only a check at run time.** The caller that needs a count must then ask each route, and a judge with a budget and no counter compiles.
- **A type parameter on `Route` alone.** `new WaitForEnd(route)` still had `readonly [Route]` as its routes, so an evaluation with a budget still did not compile.
- **One route type for all routes of a `Failover`.** Two counters of unrelated classes have no common type, so TypeScript refuses the second route.
- **`counter?: C` in the constructor.** `new Route<TokenCounter>({ api, model })` compiles, and its type says that it counts.
- **A second constructor signature for a counter that may be absent.** It accepts `{ counter?: TokenCounter }` with no type argument, but `@typescript-eslint/unified-signatures` refuses it, and no host has such a call.

## Consequences

- A type annotation that names `Route`, `LocalBatch`, `WaitForEnd` or `Failover` compiles as before.
- An object whose key `counter` may be absent is refused, because TypeScript finds the type of the counter and not its absence. The caller gives the key, with `undefined` for none, or writes `new Route<TokenCounter | undefined>(options)`.
- `model`, `providerOptions` and the counter's type parameter are now written in two classes, `Route` and `LocalBatch`. A third sender is the time to extract them.

## Confirmation

- `src/local-batch.test.ts` reads the four facts from a `LocalBatch`. It fails when any one of the four is not set.
- `src/route.test.ts` and `src/local-batch.test.ts` hold the claims on the types, with `@ts-expect-error` for each refused call. The type check fails with each of these mutants: the counter of `Route` or of `LocalBatch` is `TokenCounter | undefined`, the routes of `WaitForEnd` or of `Failover` are plain `Route`s, and the constructor takes `counter?: C`.
- A probe with the types of capricious (`@capricious/declarations`, on `@zukhruf/batch` 0.8.809): a `JudgeAndBudget` with a budget, whose judge sends with `new WaitForEnd(route)` or `new Failover([route, route], stall)` and whose routes have an `AnthropicTokenCounter`, is TS2322 before this change and compiles after it. With one uncounted route it is refused.
- The AI SDK (`ai` 7.1.5) also puts these facts on the sender: `ToolLoopAgent` has `settings`, "The settings that the agent was created with. Read-only." (`src/agent/tool-loop-agent.ts`, lines 79 to 86), and a language model has `provider` and `modelId` (`@ai-sdk/provider`, `src/language-model/v4/language-model-v4.ts`). Its result has only what the provider answered, `response.modelId`.
