# A call settles only after the work it started has settled

Status: Accepted 2026-12-02 (backlog #6968).

Decision-makers: Ezz, who answered "All wait" in AskUserQuestion on 2026-12-02: one rule for the package, a call settles only after the work it started has settled, as Go's `errgroup`, Python's `TaskGroup` and Java's `StructuredTaskScope` do. A subagent of the zukhruf main session wrote the code and the tests below.

[ADR 0029](./0029-a-fan-out-rejects-only-when-every-search-has-settled.md) moved the fan-outs onto `ErrGroup.map` of `@zukhruf/async`, so `FusionRetriever`, the searches of `MultiQueryRetriever` and the two embedding calls of `EmbeddingRerankRetriever` wait for every part before they reject. The composites and steps that call one part kept `untilAborted` of [ADR 0017](./0017-every-async-port-takes-an-optional-abort-signal-and-a-composite-rejects-at-once-when-it-aborts.md) and rejected at once on the caller's abort: the whole call of `HydeRetriever`, `RerankRetriever` and `PostprocessingRetriever`, the model call of `MultiQueryRetriever` and the retriever call of `EmbeddingRerankRetriever`. So the package had two rules, and a `FusionRetriever` inside a `RerankRetriever` waited for its retrievers while the outer call had already rejected.

Supersedes in part:

- [ADR 0029](./0029-a-fan-out-rejects-only-when-every-search-has-settled.md), for the composites and steps that call one part: they no longer reject at once.
- [ADR 0017](./0017-every-async-port-takes-an-optional-abort-signal-and-a-composite-rejects-at-once-when-it-aborts.md), for `PostprocessingRetriever`, `HydeRetriever`, `RerankRetriever` and the model call of `MultiQueryRetriever`: no composite rejects at once.

## Decision

Every composite awaits the work it started and settles only after that work has settled. No source file of the package calls `untilAborted`.

- **The work gets the signal.** `HydeRetriever` and `MultiQueryRetriever` pass it to the AI SDK's `generateText` as `abortSignal`, `RerankRetriever` to `rerank`, each composite to its retriever in the options of the call, and `PostprocessingRetriever` to each postprocessor.
- **On the caller's abort, the call rejects with `signal.reason` once the work has settled.** An abort is never a failure, as in an error group ([ADR 0029](./0029-a-fan-out-rejects-only-when-every-search-has-settled.md)): the error that the work gives on its abort is dropped, and a work that ignored the signal and answered gives nothing. `untilSettled` of `src/until-settled.ts` holds that rule for the five places: it awaits the work, then calls `signal.throwIfAborted()`.
- **After an abort, no next step starts.** A retriever that ignored the signal and answered starts no model call in `RerankRetriever` and `EmbeddingRerankRetriever`, and no postprocessor in `PostprocessingRetriever`; a model call of `MultiQueryRetriever` starts no search. These checks were there before and stay.
- **A failure of the work passes up as it is**, as before.

## Considered Options

- **Keep `untilAborted` at the five places (ADR 0017).** It lost: Ezz chose one rule for the package, and a work went on in the background after the call rejected.
- **Await the work and reject with the error it gives on the abort.** It lost: a fan-out rejects with `signal.reason` (ADR 0029), so a caller would get one error from a `FusionRetriever` and another from the `RerankRetriever` over it. A work that ignored the signal and answered would also answer an aborted call.
- **Run the one work in `ErrGroup.map` of `@zukhruf/async`.** It lost: a group of one item restates a `try`/`finally` and passes a derived signal instead of the caller's.

## Consequences

- A call over a work that never settles never settles, as a fan-out's call since ADR 0029. A host makes its parts honour the signal ([recipe](../recipes/make-your-own-retriever-store-or-session-stop-when-the-signal-aborts.md)). A caller that must not wait wraps its own call in `untilAborted` of `@zukhruf/async`.
- The package imports only `ErrGroup` of `@zukhruf/async`.
- `untilSettled` is the counterpart of `untilAborted` and lives in the package, five places in one package. A second package with the same need makes it a candidate for `@zukhruf/async`.

## Confirmation

Seven tests went RED on `untilAborted` and GREEN on `untilSettled`. Each part honours its signal but stops only when the test releases it, and the test records the order of the events (`src/testing/stops-when-released.ts`). On `untilAborted` each call rejected before the release; now each rejects with the reason after the part stopped:

- `src/hyde-retriever.test.ts`: the caller's abort while the model writes, and while the retriever searches.
- `src/multi-query-retriever.test.ts`: the caller's abort while the model writes the versions; no search starts.
- `src/postprocessing-retriever.test.ts`: the caller's abort while a postprocessor runs, and while the retriever searches.
- `src/rerank-retriever.test.ts` and `src/embedding-rerank-retriever.test.ts`: the caller's abort while the retriever searches.

`scripts/mutate.mjs` of the `coding:write-test` skill broke the code in memory in two ways: `untilAborted` back at each of the five places, and `untilSettled` without its check of the signal, so the work's own `AbortError` passes up. The tests caught all ten mutants. The five test files run 129 tests, all green.
