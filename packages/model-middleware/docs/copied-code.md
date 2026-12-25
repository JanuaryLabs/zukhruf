# Code copied in this package

The Rule of Three counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. While copies exist, a fix in one copy goes into each copy, and the commit names each file.

## Test helpers in two places

**`model`, the mock embedding model that gives the vector the test names for each text.** Closed on 2026-12-17 (#9063): one copy, in `src/store.test.ts`, now that `src/sqlite.test.ts` and `src/sqlserver.test.ts` are gone.

- Places (before): `src/sqlite.test.ts` and `src/sqlserver.test.ts`.
- Same: the code. A text that the test names no vector for throws.
- Not counted: `model` in `src/embedding.test.ts` also takes a provider and a model id, and reports a usage; `reranker` in `src/reranking.test.ts` is a reranking model, and `model` in `src/decision-batching.test.ts` is a decision model.

**The test "the store gets the abort signal of the call on its get and its set": a subclass of `ModelCacheStore` over a SQLite database in memory that records the signal of each get and set.**

- Places: `src/language-model.test.ts` and `src/reranking.test.ts`; `src/embedding.test.ts` holds the same store inline in its middleware call.
- Same: the recording store and the assertion. Each file wraps its own kind of model, because each middleware passes the signal on its own.

**The test that a store rejects a get or a set with an aborted signal with its reason and keeps nothing.** Closed on 2026-12-17 (#9063): one test of the contract suite of `src/store.test.ts` runs it on each engine, and `src/sqlite.test.ts` and `src/sqlserver.test.ts` are gone.

## The request body of an error a middleware makes

**The fields of an `APICallError` that a middleware makes for a call: `requestBodyValues` is the call's params without `abortSignal` and `headers`, and `url` is `''`.**

- Places: `src/fallback.ts` (every model cools down) and `src/empty-response.ts` (`emptyResponse`).
- Same: the destructuring and the two comments. The message, the status and the headers of the response differ, because each error says its own failure.
- Not counted: `keyInput` of `src/key.ts` leaves out the same two fields for another reason, the key of a cache or a coalescing flight (#8315).
- Rule: a fix in one copy goes into the other, and the commit names both files. A third place extracts it (#8330).

## RFC 8785 canonical JSON in two packages

**`canonicalJson`: the JSON Canonicalization Scheme (object keys sorted by their UTF-16 code units at every depth, strings and numbers as `JSON.stringify` writes them).**

- Places: `src/key.ts` (the cache key and the batching key, #8207) and `packages/vector-decisions/src/service/canonical-json.ts` (the question handles, #4387).
- Same: the sort and the output for JSON values; a lone surrogate keeps the escape of `JSON.stringify` in both, which RFC 8785 refuses and the npm package `canonicalize` 5.1.0 throws on (probed 2026-12-14).
- Differs: `key.ts` reads the value through a `JSON.parse(JSON.stringify())` round trip first (so `toJSON` and undefined fields act as in JSON), and its replacer writes a byte value as `{"sha256": <hex>}` (docs/adr/0021), which is a rule of the cache key, not of RFC 8785, so it does not go into the other copy; `canonical-json.ts` leaves out an undefined property itself and writes a non-finite number as null.
- Rule: a fix in one copy goes into the other, and the commit names both files (#4387).

## Code copied from the AI SDK

**`mergeObjects`: the merge of the settings of a call over its defaults.**

- Source: `mergeObjects` of `ai` 7.1.5, `src/util/merge-objects.ts:14-84` (`dist/default-stop-condition-YABckTKR.js:1011`; the same code in 7.1.3). `ai` exports it only through `ai/internal`.
- Copy: `src/merge-objects.ts`, which the six `default…SettingsMiddleware` use (docs/adr/0013). Its `overrideObjects` runs the same rules with the sides swapped, the call under the settings, for the eight `override…SettingsMiddleware` (docs/adr/0029); `ai` has no such merge.
- Same: the rules. A value of the call wins, an undefined one keeps the default, two plain objects merge at every depth, an array, a `Date`, a `RegExp` or a `null` is replaced whole, and `__proto__`, `constructor` and `prototype` of the call are skipped. A probe on 2026-12-14 gave equal results, prototypes and key orders for twelve inputs.
- Differs: the copy takes two objects, never `undefined`, because each middleware has its settings and each call its params. It starts from the spread of both and corrects each key, so it needs no type assertion, which the lint of the repository refuses.
- Rule: a fix of `mergeObjects` in `ai` goes into the copy. The copy goes when `ai` exports the merge from its root; `ai` shipping default settings for each model type is no longer enough, as the overrides need the merge too.

**`groups`: the split of a call's inputs into groups within a count and a UTF-8 byte budget.**

- Source: `splitByEmbeddingLimits` of `ai`, `dist/index.js:9898` of 7.1.3 (in 7.1.5 too), which `embedMany` uses. `ai` does not export it, not even through `ai/internal`.
- Copy: `src/request-split.ts`, which `rerankingRequestSplitMiddleware` uses (docs/adr/0014).
- Same: the rule. The inputs stay in order, an input that would take a group past the count (`maxDocumentsPerCall`, as `maxEmbeddingsPerCall`) or over the budget starts the next group, so an input over the budget goes alone. A limit that is not set has no bound (`Infinity`), as `embedMany` passes it.
- Differs: the copy groups rerank documents, counts an object document by the bytes of its JSON, and starts the bytes of each group at the bytes of the query, which every call sends. Its type asks for at least one of the two limits. It does not throw on a limit of 0 or less, which gives each document its own call.
- Rule: a fix of `splitByEmbeddingLimits` in `ai` goes into the copy. The copy goes when `ai` splits a rerank call itself (vercel/ai #17811).
- Second copy: `src/embedding-batching.ts` (`groups`), which `embeddingBatchingMiddleware` uses to keep a merged call within the model's `maxEmbeddingsPerCall` and byte budget (docs/adr/0022). It groups text values, with no query. Rule: mirror every fix in both copies and name both files in the commit (strike 2, backlog #8291).

**The per-provider merge of the provider metadata of several calls.**

- Source: `embedMany` of `ai`, `dist/index.js:9836-9840` of 7.1.3, which merges the `providerMetadata` of its calls provider by provider.
- Copies: `src/request-split.ts` (`rerankingRequestSplitMiddleware`) and `src/embedding-batching.ts` (`embeddingBatchingMiddleware`).
- Same: for each provider, the later call's keys spread over the earlier ones.
- Rule: mirror every fix in both copies and name both files in the commit (strike 2, backlog #8291).

**`fold`: the content of a generate result from the parts of a stream.**

- Source: the step of `streamText` of `ai`, `dist/index.js:5745-5832` of 7.1.3, which records the content of a step from its stream. `ai` does not export it.
- Copy: `src/generate-from-stream.ts`, which `generateFromStreamMiddleware` uses (docs/adr/0014).
- Same: a text or a reasoning part starts empty with the provider metadata of its start, adds each delta, and takes the provider metadata of each later part that has one; a text takes the citations of its end; a tool call, a tool result that is not preliminary, a file, a source and a custom part go into the content as they come.
- Differs: the copy reads the parts of the model (`delta`), not the parts of `streamText` (`text`); it rejects with the error of an `error` part and on a delta of a part that did not start, where `streamText` gives an error part to its reader; it also keeps a tool approval request and a reasoning file.
- Rule: a fix of the step of `streamText` in `ai` goes into the copy. The copy goes when `ai` ships the fold (the inverse of `simulateStreamingMiddleware`).

**`providerName`: the OpenTelemetry `gen_ai.provider.name` of an AI SDK provider id.**

- Source: `mapProviderName` of `@ai-sdk/otel` 1.0.196, `dist/index.js:120-141`, which its spans use. `@ai-sdk/otel` does not export it.
- Copy: `src/opentelemetry/image-open-telemetry.ts`, which `imageOpenTelemetryMiddleware` uses (docs/adr/0026).
- Same: the prefix table and its matching, so an image span names the provider as the AI SDK's text spans do.
- Rule: when `@ai-sdk/otel` maps a new provider or changes a name, update the copy. The copy goes when `@ai-sdk/otel` exports the map or traces `generateImage` itself (vercel/ai #4704).

## Key shapes copied from LiteLLM

**`KEYS`: the shapes of a key that the message of a `ModelCallError` masks.**

- Source: `_build_secret_patterns` of LiteLLM, `litellm/litellm_core_utils/secret_redaction.py:23-94`, read on 2026-12-24 at commit 554af959. ADR 0030 names no version. It is Python, so there is nothing to import.
- Copy: `src/calls/model-call-error.ts`, which the constructor of `ModelCallError` uses (docs/adr/0030).
- Same: the shapes, not the text of the patterns: a value after an `api key` label, a key in a URL query, a `Bearer` token, the prefixes `sk-`, `AIza` and `dapi`, a Google `ya29.` token, an AWS access key id (`AKIA`, `ASIA`) and a JWT.
- Differs: the copy leaves out the labels for passwords, databases and private keys. It adds the prefixes of other providers, with 16 or more characters after each prefix, and a run of 32 or more letters and digits that holds a digit, except a request id. It keeps the label before a value, where LiteLLM replaces both, and it writes `[redacted]`, not `REDACTED`.
- Rule: a new shape or a fix in LiteLLM for a key that a provider's message can hold goes into the copy.

## Third-party text made safe for a terminal, in two repositories

**The text of a provider, safe on one line of a terminal.** Strike 2 (#10788), which waits for a third consumer.

- Source: `foreign` in `packages/cli/src/render.ts` of the capricious repository.
- Copy: `printable`, with its patterns `CONTROLS` and `KEYS`, in `src/calls/model-call-error.ts`, which the constructor of `ModelCallError` uses (docs/adr/0030).
- Same: only the first 10,000 characters are read, `stripVTControlCharacters` of `node:util` removes the sequences, then a pattern removes the explicit direction controls (U+202A to U+202E, U+2066 to U+2069). No other control character stays. The result is one line, and an `…` ends a text that is cut, but not always one that only the bound cuts. `foreign` has the bound and the direction controls since capricious #10790.
- Differs, by design: `printable` makes one space of each run of white space, and removes every other control character, because a space inside a key hides the key from its mask; `foreign` puts a space for a run of control characters and leaves other white space as it is. `printable` masks keys. `printable` folds the lines into one and cuts at 400 characters, and `foreign` ends at the first line break and cuts at 200.
- Rule: mirror every fix in both copies and name both files in the commit.

## Found when copy-check began to read shipped code (2026-12-16)

| Copy                                    | Source                                              | What changed                                                                                                                                                                                       |
| --------------------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `define` in `src/merge-objects.ts`      | The same in `packages/rpc/src/error/error-codec.ts` | `define` defines a writable property on any object, where the source defines one on an `Error` with `enumerable` as an argument.                                                                   |
| `groups` in `src/embedding-batching.ts` | The same in `src/request-split.ts`                  | `groups` splits strings by `maxEmbeddingsPerCall` and `maxInputBytesPerCall`, where the source splits documents by their bytes, the query bytes, `maxInputBytesPerCall` and `maxDocumentsPerCall`. |

## Server databases of the store tests

**The Postgres and SQL Server databases that `src/store.test.ts` builds for a store.** Strike 2 (#9097). Backlog #9159 extracts them at a third place.

- Places: the `engines` table and the `servers` table of `src/store.test.ts`.
- Same: each starts the engine of `@zukhruf/testing` (`Postgres` or `SqlServer`), builds a `NodePostgresQueryable` over its pool or a `MssqlDataSource` over its config, and gives a `PostgresDatabase` or `SqlServerDatabase` with the schema `app`.
- Different: `servers` keeps the queryable to lock the store's table from a second session and to count the statements that wait for a lock; `engines` gives the old table's shape and its rows.

## The guard of an object

`isRecord` in `src/through-cache.ts` is the same as in `packages/nx/src/e2e/generated-workspace.ts`, `packages/incremental/src/guards.ts` and `packages/docker/src/engine-answers.ts`. It stays a copy: one home would give this package a dependency that it does not have (root ADR 0001, rule 4).
