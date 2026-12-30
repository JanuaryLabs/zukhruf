# A fan-out rejects only when every search has settled

Superseded in part on 2026-12-30 (#12062) for the error that is no failure of a `FusionRetriever`: not a `RetrieverUnavailableError`, but an error of a class that the retriever which threw it lists in `unavailable` ([ADR 0037](./0037-a-retriever-declares-the-error-classes-that-mean-its-source-did-not-answer.md)).

Superseded in part on 2026-12-02 (#6968) for the composites and steps that call one part. `HydeRetriever`, `RerankRetriever`, `PostprocessingRetriever`, the model call of `MultiQueryRetriever` and the retriever call of `EmbeddingRerankRetriever` no longer reject at once through `untilAborted`: each awaits its work, and on the caller's abort rejects with `signal.reason` once the work has settled, so the package has one rule ([ADR 0030](./0030-a-call-settles-only-after-the-work-it-started-has-settled.md)).

Status: Accepted 2026-12-02 (backlog #6960).

Decision-makers: Ezz, on the one split that the evidence did not decide: in the paper of `@zukhruf/async` #6930, after a re-ask in plain words ("challenge me"), he chose that retrieval moves onto the error group and waits for every search also on the caller's cancel ([async ADR 0020](../../../async/docs/adr/0020-an-error-group-runs-inside-one-call-that-settles-only-when-every-work-has-settled.md)). On 2026-12-02 he gave the go for #6960: "on a child's failure AND on the caller's cancel the call waits until every search has stopped". A subagent of the zukhruf main session wrote the code from the error group's API and the tests below.

Three composites run their parts at once under one signal: `FusionRetriever` its retrievers, `MultiQueryRetriever` its searches, and `EmbeddingRerankRetriever` its two calls of the embedding model. They shared `fanOut` of `src/fan-out.ts`, written by hand at strike 3 (#5703): an `AbortController`, `AbortSignal.any` with the caller's signal, and `Promise.all`, wrapped in `untilAborted`. So the call rejected at once on the first failure and on the caller's abort, and a part went on after the call had settled ([ADR 0017](./0017-every-async-port-takes-an-optional-abort-signal-and-a-composite-rejects-at-once-when-it-aborts.md)). The six leaders with a group of works wait for every work before the group ends: Go `errgroup` (`errgroup.go:53-55`), .NET `Parallel.ForEachAsync` (`Parallel.ForEachAsync.cs:614-665`), Python `asyncio.TaskGroup` (`taskgroups.py:72`), Trio's nursery, Kotlin `coroutineScope` and Java `StructuredTaskScope` (JEP 505). `@zukhruf/async` 0.8.300 ships that rule as `ErrGroup` (#6930, commit f75f8320).

Supersedes in part:

- [ADR 0017](./0017-every-async-port-takes-an-optional-abort-signal-and-a-composite-rejects-at-once-when-it-aborts.md), for the fan-out of a composite: its "a composite rejects at once" and its rejected option "wait for the children".
- [ADR 0014](./0014-a-retrieve-call-answers-with-the-retrievers-that-answered-and-names-those-that-were-unavailable.md), for the place of the fan-out: `fanOut` of `src/fan-out.ts` is deleted.

## Decision

A fan-out of a composite runs in `ErrGroup.map(parts, { limit: Infinity, signal }, fn)` of `@zukhruf/async`, and the call settles only when every part has settled.

- **On the first failure**, the error group aborts the signal of every other part, with the failure as the reason. The call rejects with that failure, as it is, once every part has settled. A `RetrieverUnavailableError` of a `FusionRetriever`'s retriever is no failure: the retriever catches it and is named in `failures` ([ADR 0014](./0014-a-retrieve-call-answers-with-the-retrievers-that-answered-and-names-those-that-were-unavailable.md)).
- **On the caller's abort**, the signal of every part aborts with the caller's reason. The call rejects with `signal.reason` once every part has settled. An abort is never a failure: the error that a part gives on its abort is dropped.
- **A part that ignores its signal keeps the call pending** until it ends. A host makes its parts honour the signal ([recipe](../recipes/make-your-own-retriever-store-or-session-stop-when-the-signal-aborts.md)). A caller that must not wait wraps its own call in `untilAborted` of `@zukhruf/async`.
- **After the abort, no part starts.** `ErrGroup.map` reads the next part only when a place is free, and it starts no work after the abort ([async ADR 0021](../../../async/docs/adr/0021-the-first-failure-of-an-error-group-aborts-one-shared-signal-and-the-run-rejects-with-that-failure-as-it-is.md)).
- The composites and steps that call one part, not a fan-out, stay as ADR 0017 has them and reject at once through `untilAborted`: the model call of `MultiQueryRetriever`, the retriever call of `EmbeddingRerankRetriever`, and the whole call of `HydeRetriever`, `RerankRetriever` and `PostprocessingRetriever`, until #6968 moves them onto the same rule.

## Considered Options

- **Keep `fanOut`, which rejects at once (ADR 0017).** It lost: none of the six leaders does it, and a part goes on in the background after the call failed. A wait for every part can be made to reject at once by the caller (`untilAborted`); the opposite cannot be built from outside.
- **Wait on a failure, and reject at once on the caller's abort.** This was the first rule of the paper of #6930. It lost: Ezz chose the structured rule for both ends, as .NET, Python, Trio, Kotlin and Java do.
- **Keep `fanOut` as a function over `ErrGroup.map`.** It lost: the function would only restate `ErrGroup.map` with `limit: Infinity`, so each composite calls the error group itself (coding:remove-code).

## Consequences

- A call over a part that never settles never settles. Before, it rejected at once on the abort. Go's `Wait` and JEP 505 accept the same risk.
- Each built-in part honours its signal: the engine retrievers and stores pass it to their session, the AI SDK's model calls take it as `abortSignal`, and SQLite checks it before each statement ([ADR 0017](./0017-every-async-port-takes-an-optional-abort-signal-and-a-composite-rejects-at-once-when-it-aborts.md)). A host's part follows the recipe.
- The package imports `ErrGroup` of `@zukhruf/async` beside `untilAborted`, a base package ([ADR 0011](./0011-the-package-is-in-the-base-layer.md)).
- The composites and steps that call one part still reject at once. So a `FusionRetriever` inside a `PostprocessingRetriever`, `RerankRetriever` or `HydeRetriever` waits for its retrievers, but the outer call rejects at once on the caller's abort. On 2026-12-02 Ezz decided that they wait too, so the package has one rule: a call settles only after the work it started has settled. #6968 makes that change.

## Confirmation

Six tests went RED on `fanOut` and GREEN on `ErrGroup.map`. Each part honours its signal but stops only when the test releases it, and the test records the order of the events (`src/testing/stops-when-released.ts`). On `fanOut` each call settled before the release; now each settles after every part stopped:

- `src/fusion-retriever.test.ts`: a bug of one retriever (#5588) and the caller's abort.
- `src/multi-query-retriever.test.ts`: a search that throws and the caller's abort.
- `src/embedding-rerank-retriever.test.ts`: a failing embedding of the query and the caller's abort while the model runs.

`scripts/mutate.mjs` of the `coding:write-test` skill broke each composite in memory in two ways: `Promise.all` that aborts the siblings and rejects at once on a failure, and `untilAborted` around `ErrGroup.map`, which rejects at once on the caller's abort. The tests caught all six mutants. The three test files run 98 tests, all green. The recipe's programs ran against a local HTTP server, Postgres 19.0 and SQL Server 17.0.5065.9.
