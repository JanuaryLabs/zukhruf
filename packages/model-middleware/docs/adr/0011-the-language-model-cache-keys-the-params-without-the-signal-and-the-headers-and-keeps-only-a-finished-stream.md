# The language-model cache keys the params without the signal and the headers, and keeps only a finished stream

Status: Accepted 2026-12-13 (backlog #8012).

Status: amended 2026-12-14 (backlog #8205). `languageModelCacheMiddleware` is `cacheMiddleware`, as the AI SDK names a middleware of a language model with no kind (`defaultSettingsMiddleware`, `extractReasoningMiddleware`) and only one of another model with its kind (`defaultEmbeddingSettingsMiddleware`). No alias keeps the old name. `LanguageModelCacheHit` keeps its name: the AI SDK has no type of a hit to follow.

Status: amended 2026-12-14 (backlog #8315). The rule lives in one function, `keyInput` of `src/key.ts`, which gives a kind's call options without `abortSignal` and `headers` and which every cache and coalescing key calls.

Decision-makers: Ezz gave his go on the API paper of #8012 on 2026-12-13, with its section "Decided here without a question": structured clone, not JSON, and `onHit` on the language cache only. The zukhruf session that built #8012 chose the tests.

offers-evals keeps its own language-model cache (`packages/provider/src/cache.ts`, #4241). Its key hashes every call param except the signal, and so the `user-agent` header of `ai` too (ADR 0008). Its value is JSON.

A probe on Node 26.14.0 (2026-12-13) encoded a generate result that holds a `Date` (`response.timestamp`), a `Uint8Array` (a file part) and fields set to `undefined`:

| Encoding       | Round trip deep-equal | `response.timestamp` | file `data`           | Size      |
| -------------- | --------------------- | -------------------- | --------------------- | --------- |
| JSON           | no                    | a string             | `{"0":1,"1":2,"2":3}` | 529 bytes |
| `v8.serialize` | yes                   | a `Date`             | a `Uint8Array`        | 520 bytes |

Node's docs say that the format of `v8.serialize` "is backward-compatible (i.e. safe to store to disk)". .NET's `DistributedCachingChatClient` uses JSON and warns that its objects do not "roundtrip through JSON serialization with full fidelity".

## Decision

- `languageModelCacheMiddleware({ store, onHit? })` is a middleware for `wrapLanguageModel` of the AI SDK.
- `wrapGenerate` reads one key. A hit decodes the stored answer, calls `onHit({ type: 'generate', result })` and returns it: the model and every middleware between the cache and the model do not run. A miss calls `doGenerate()`, writes the result without `request` (it holds the whole prompt, which the key covers), and returns the result as the model gave it.
- `wrapStream` uses the kind `stream`, so a generate answer never answers a stream, as .NET keeps a streaming flag in its key. A hit returns `{ stream: ReadableStream.from(parts), response }` and calls `onHit({ type: 'stream', parts })`. A miss pipes the stream of the model through a `TransformStream` that keeps each part. Its `flush` writes `{ parts, response }` only when the stream gave a `finish` part and no `error` part, and it waits for `store.set`, so an error of the store reaches the reader at the end of the stream. A stream that the reader cancels, or that fails, writes nothing.
- The value is `v8.serialize` of the answer (format 1). An answer that it cannot copy (a function) fails the call with the error of `v8.serialize`, and reaches no store.

## Considered Options

- **JSON.** It breaks the rule of ADR 0004 for a language answer: a hit gives a string where the model gave a `Date`.
- **JSON with a revive of `Date` and `Uint8Array`.** The package would own a codec that Node already has.
- **Keep a stream that ended with an error.** A replay would give the error of a run that is gone.
- **A hit flag on every middleware.** Only the language cache has a caller that needs one (promptfoo's `cached` in offers-evals).

## Consequences

- A value that a newer Node wrote can fail to decode on an older Node. That is an `Error` that names the key, never a wrong answer.
- Every answer in the cache of offers-evals is a miss once, when it moves to this middleware.

## Confirmation

- `src/language-model.test.ts`: a second generate call calls no model and gives the answer without its request exactly, with its `Date` and its bytes, and reports the hit once; `generateText` with other headers and another signal hits, and another prompt or temperature misses; a hit runs no inner middleware; a second stream replays the parts and the response exactly and reports the hit once; `streamText` over a hit gives the text of the first stream; a generate answer does not answer a stream; a stream with an error part, with no finish part, or that the reader cancels is not kept; an error of `store.set` reaches the reader at the end of the stream; an answer that `v8.serialize` cannot copy fails the call and writes nothing.
- Measured on Node 26.14.0: `v8.serialize` of a function throws `Error` with the message "<value> could not be cloned." (not the `DataCloneError` of `structuredClone`).
- Leaders: .NET `DistributedCachingChatClient` (`_cacheVersion`, the streaming flag in the key), the caching guide of the AI SDK (`simulateReadableStream` of the stored parts).
