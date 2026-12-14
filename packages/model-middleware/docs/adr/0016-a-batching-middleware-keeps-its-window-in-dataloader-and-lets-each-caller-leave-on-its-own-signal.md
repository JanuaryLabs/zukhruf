# A batching middleware keeps its window in dataloader, and lets each caller leave on its own signal

Status: Accepted 2026-12-14 (backlog #8256). Supersedes [ADR 0013](./0013-the-package-wraps-the-models-that-the-ai-sdk-cannot-wrap-and-gives-each-model-type-its-default-settings.md) in part, for the name and the window of the decision middleware that merges calls.

Status: amended 2026-12-14 (backlog #8205 W4). Of the six kinds this ADR names, only the embedding and reranking models batch on `src/batching.ts` ([ADR 0022](./0022-the-embedding-and-reranking-models-batch-the-calls-of-one-window-into-one-model-call.md)): their calls merge different inputs into one model call. The language, image, speech and transcription models do not batch. Their equal calls share one call, which is request coalescing in its common meaning, on `@zukhruf/single-flight`'s in-process store (backlog #8285).

Decision-makers: Ezz decided on 2026-12-14 that `decisionCoalescingMiddleware` becomes `decisionBatchingMiddleware`, that the glossary term is request batching, the word of Facebook's DataLoader, that request coalescing keeps its common meaning (the callers of the same key joined to one outcome, as `@zukhruf/single-flight` uses it), and that the package may depend on npm `dataloader` if a probe shows that it fits. The zukhruf session that built it chose the module layout and the tests.

`decisionCoalescingMiddleware` kept its own window: a map of the open calls by model and key, one `setImmediate` for each window, and the resolve and reject of each caller. That is DataLoader's batching, by DataLoader's own words: "Batching is not an advanced feature, it's DataLoader's primary feature", and "DataLoader will coalesce all individual loads which occur within a single frame of execution (a single tick of the event loop) and then call your batch function with all requested keys". #8205 W4 plans the same window for six more model kinds (language, embedding, reranking, image, speech and transcription).

The probe of #8256 (2026-12-14) ran every rule of the middleware on `dataloader` 2.2.3, the latest release, which has no dependencies. Its batch function gets only the keys and `load(key)` takes only a key: it has no signal (`index.d.ts:27`, `:83-85`). A `batchScheduleFn` of `setImmediate` gives the window of the middleware (`index.js:254`, `:267`). `cacheKeyFn` is a cache key only, and does not split a batch. A rejected batch rejects every load with the same value, an `Error` at an index rejects only that load, and any other value at an index resolves it (`index.js:312-320`). No leader lets one caller leave a batch:

- graphql/dataloader 2.2.3 (JavaScript) and java-dataloader 6.0.0 have no cancellation. A Java caller can cancel its own future, and the batch is not told.
- GreenDonut 16.8.2 (.NET, HotChocolate) keeps the token of the load that opens a batch, and that token cancels the whole batch (`DataLoaderBase.cs:417`, `Batch.cs:74`).
- graph-gophers/dataloader 7.2.0 (Go) gives the first context of a window to the batch function, and a caller cannot leave (`dataloader.go:226-228`, `:278`).

## Decision

- `decisionBatchingMiddleware()` replaces `decisionCoalescingMiddleware()`, with no alias and the behavior of ADR 0013.
- `dataloader` carries the window and settles each caller by its index. Each model and key has its own `DataLoader`, with `cache: false`, so two equal calls are two calls, and a `batchScheduleFn` of `setImmediate` that takes the loader out of the open window before the batch goes, so a later call opens the next window.
- The rule for a caller's signal is the package's own, because no leader has it. `untilAborted` of `@zukhruf/async` races each load with its caller's signal, so a caller that aborts rejects at once with its reason. The batch function leaves out the callers that aborted, sends a lone live call unchanged with its own signal, and gives a merged call a signal that aborts when every live caller has aborted. Its listeners leave when the merged call settles.
- A failure of the call rejects every caller with the value of the failure, an `Error` or not: the batch function throws it, and dataloader rejects every load with it. The slot of a caller that left is an `Error`, because dataloader would resolve any other value. That caller already rejected through its signal, so nobody reads it.
- The part that knows no decisions, `requestBatching(send)` in `src/batching.ts`, holds the loaders of the window, the race with each signal and the signal of the merged call. The package does not export it. `src/decision-batching.ts` keeps the decision rules: the text state, the key of the state and the options, the merge of the questions under ids that start with the index of their caller, the split of the answers, and the usage for the first caller.

## Considered Options

- **Keep our own window code.** Each of the six W4 kinds would copy the map, the schedule and the settling of each caller, or the package would extract its own copy of what `dataloader` maintains (13.4k stars, a release with no dependencies).
- **`@zukhruf/single-flight`.** Another concept: it joins the callers of the same key to one shared outcome while a flight runs, across processes, with a directory, a lease, fencing and a codec. A batch merges the different questions of many callers into one call, and each caller gets its own answers.
- **A `BatchLoader` in `@zukhruf/async`.** `@zukhruf/model-middleware` is its only consumer, and a third-party dependency would enter `@zukhruf/async`, or `@zukhruf/async` would copy `dataloader`.
- **One `DataLoader` for each model, with the batch function grouping the calls by key.** The batch function gives one array, so the callers of a fast text wait for the slowest text of the window (probed: a caller of a 5 ms call settled at about 100 ms, with the slow call).
- **`cacheKeyFn` to split the batches, or the default cache.** `cacheKeyFn` only keys the cache, and the cache joins equal calls to one answer, which is same-key joining, not batching.

## Consequences

- `dataloader` is a new runtime dependency of the root.
- #8205 W4 builds its six kinds on `src/batching.ts`, and each kind adds only its merge and its split.
- The groups of one window now go in the order of the first call of each group, one `setImmediate` each. Before, one callback sent them by model, then by key. No caller depends on that order.
- context-compiler moves from `decisionCoalescingMiddleware` to `decisionBatchingMiddleware` after the release, with an item in its own backlog.

## Confirmation

- `src/decision-batching.test.ts`: the tests of ADR 0013, with only the name changed, and three more: two texts of one window go as two merged calls, and the callers of the fast one settle before the slow one answers; a failure with a value that is not an `Error` rejects each caller of a merged call and a lone caller with that value; a merged call that answered keeps its signal live when its callers abort later. The fifteen tests also pass on the window code that this ADR replaces.
- `src/package.test.ts`: the root exports `decisionBatchingMiddleware`, and the built files import `dataloader`.
- Mutations: 13 mutants of `src/batching.ts`, run with `mutate.mjs` of the write-test skill on 2026-12-14: 10 CAUGHT. Three SURVIVED and are equivalent: `cache: true` (each call is a new key object, so the cache never hits), keeping a loader in the map after its batch goes (dataloader opens a new batch for a later call, so only the memory differs), and a slot of a caller that left that is not an `Error` (that caller already rejected).
- Sources: `dataloader` 2.2.3 `index.d.ts`, `index.js`; java-dataloader 6.0.0 `DataLoader.java`, `DataLoaderHelper.java`; GreenDonut 16.8.2 `DataLoaderBase.cs`, `Batch.cs`; graph-gophers/dataloader 7.2.0 `dataloader.go`; Netflix Hystrix, "automated batching through request collapsing".
