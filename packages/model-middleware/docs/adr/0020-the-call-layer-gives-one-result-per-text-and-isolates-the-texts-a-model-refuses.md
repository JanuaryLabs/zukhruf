# The call layer gives one result per text, and isolates the texts that a model refuses

Amended on 2026-12-25 (#10836): the built `/calls` imports only Node built-ins (`node:util`, since 18ea63147), `ai`, `@ai-sdk/provider`, `@ai-sdk/gateway` and `@zukhruf/errors` (ADR 0030), and its own files. The Confirmation below names the list of 2026-12-14.

Status: Accepted 2026-12-14 (backlog #8205, wave W3e; closes #5415).

Decision-makers: Ezz ruled on 2026-11-23 on #5415, "The call layer (B)", after the probe below. On 2026-12-14 he chose `ai` as a plain dependency of the package, for the subpath `/calls` ([ADR 0007](./0007-the-package-holds-every-decorator-of-an-ai-sdk-model-and-is-zukhruf-model-middleware.md)). The zukhruf session that built W3e chose the split and the tests. The review of W3e on 2026-12-14 replaced its first rule, which refused a value it never asked alone, with the rule below.

A provider refuses a whole call with an HTTP 400 when one text of it is too long, empty or flagged. `embedMany` of `ai` then rejects, and the vectors of every other text of the call are lost, those of the calls that already finished too. elt's `Embedding` (`packages/embedding/src/embedding.ts:104-146`) halves a call that fails with a 400 until the refused text fails alone, and keeps a status for each row. Three zukhruf callers have no such isolation (#5415).

An embedding middleware cannot give one result per text: `EmbeddingModelV4Result` of `@ai-sdk/provider` is `{ embeddings, usage?, providerMetadata?, response?, warnings }`, with no slot for the error of one value, so a middleware gives a vector for every value or throws for all of them. A reranking model's result has the same shape for its documents.

The probe of #5415 (2026-11-23, ai 7.0.179, a model that refuses `t5` with a 400, `maxEmbeddingsPerCall` 4, ten texts) tried both places:

- (A) A middleware that halves and throws a `RefusedTextsError`: `embedMany` rejected with the refused index 1 of the batch `t4`-`t7` that the middleware saw, not 5; the vectors of batch 1 were lost and batch 3 never ran; and beside the cache, a second pass asked `t4`-`t7` again, because the error passes the cache. The caller had to know how `embedMany` batches.
- (B) A function of the call layer over any model, with one result per text as `Promise.allSettled` gives: `t5` rejected at index 5 and nine fulfilled; with the cache, a second pass asked only `t5`, but five times, once per level of halving.

.NET puts the same split between its layers: `Microsoft.Extensions.AI` ships call helpers, `GenerateAsync` and `GenerateVectorAsync`, the extension methods of `IEmbeddingGenerator`, beside its decorators `CachingEmbeddingGenerator` and `LoggingEmbeddingGenerator`.

## Decision

- The subpath `@zukhruf/model-middleware/calls` holds `embedEach` and `rerankEach`. They sit above the model and its middlewares: the cache, a timeout, a rate limit and a check stay middlewares of the model, and the host maps the results to its own rows.
- `embedEach({ model, values, ...options })` gives one result for each value, in the order of the values: `{ status: 'fulfilled', embedding }` or `{ status: 'rejected', reason }`. `rerankEach({ model, query, documents, ...options })` gives `{ ranking, rejected }`: the ranking of the accepted documents by score, each element in the shape of the ranking of `rerank` (`originalIndex`, `score`, `document`) with its index in `documents`, and each refused document with its index and its 400.
- Each call is an `embedMany` or a `rerank` of `ai`, so retries, `abortSignal`, `headers`, `providerOptions`, `maxParallelCalls` and telemetry are the AI SDK's own.
- Only an `APICallError` of status 400 is a refusal. The call layer then asks again for each half of the call's values, the first half the larger by one when the count is odd, down to single values. A value is refused only when a call that holds it alone fails with a 400, with that error as its reason: the 400 of a larger call can come from the request as a whole, such as too many tokens in one request, so it proves no value of it refused. Each half is asked. Any other failure rejects the whole call as it is: a 401, a 429 or a 5xx after the AI SDK's retries, a timeout's 408 or the error of a check says nothing about one text, and a split would only send more calls to a model that is down. The fallback middleware takes a 400 for a bad request in the same way ([ADR 0018](./0018-a-fallback-middleware-tries-the-next-model-when-an-attempt-fails-before-it-answers.md)).
- The fix of the probe's repeated asks: a value known to be refused, because a call asked it alone and got a 400, is in no later call of the run. The halves are settled depth first, so the call that refuses a value alone is the last call that holds it. In the probe's case `t5` is asked in five calls, `[t4..t7]`, `[t5..t8]`, `[t5, t6, t7]`, `[t5, t6]` and `[t5]`, once at each level of halving, and never after its own refusal.
- An abort rejects with its reason, and no call starts after it: the call layer checks the signal before each call, because `embedMany` calls a model that ignores the signal.
- `rerankEach` takes no `topN`, because each call would cut its own group, and serves pointwise rerankers only: it joins the scores of several calls into one ranking ([ADR 0010](./0010-the-rerank-cache-keeps-one-score-for-each-query-and-document-and-serves-pointwise-rerankers-only.md)).
- A vector that is not finite or of another width is a check of the model layer, `embeddingValidationMiddleware`, which the host composes into the model. Its error rejects the call. The call layer has no checks of its own, and a vector of zeros stays the host's rule (elt keeps it with its rows).
- One module holds the halving, `isolateRefusals` in `src/calls/refusal-isolation.ts`, which `embed-each.ts` and `rerank-each.ts` import. The subpath does not export it.

## Considered Options

- **A middleware that halves and throws a typed error naming the refused indexes** (probe A). The indexes are those of the batch that `embedMany` made, the vectors of the other batches are lost, and the error passes the cache. Rejected on 2026-11-23.
- **Halve on any failure.** A model that is down would get a call for every level of every text. elt halves on a 400 only.
- **Refuse a value without asking it alone.** When the first half of a refused call succeeds, the second half could be taken to hold the refusal and split without a call, and a value left alone there refused with the 400 of its call. It saves a call at each level, but the 400 can come from the request as a whole: `[t5..t8]` refused for its size, `[t5, t6]` and `[t7]` succeed, and `t8` would be refused although it succeeds alone. Rejected on 2026-12-14.
- **Checks in the call layer, such as a zero vector as a refused text.** The model layer has `embeddingValidationMiddleware`; a second check would be a copy of it in another layer.

## Consequences

- `ai` is a runtime import of `/calls` and a dependency of the package. The root and the store subpaths import no `ai` (ADR 0007).
- The callers of #5415 (embeddings `collection.ts`, mteb `ai-sdk-text-encoder.ts`, vector-decisions `service/vectors.ts`) and elt's `Embedding` can move to `embedEach`, each in its own change.
- The callbacks `onStart` and `onEnd` of `ai` run once for each call that the halving makes.

## Confirmation

- `src/calls/embed-each.test.ts`: the probe's case (ten texts, four for each call, `t5` refused): nine vectors and `t5` rejected with its 400 at index 5; the model calls are, in order, `[t0..t3]`, `[t4..t7]`, `[t0..t3]`, `[t4]`, `[t5..t8]`, `[t5, t6, t7]`, `[t5, t6]`, `[t5]`, `[t6]`, `[t7]` and `[t8, t9]`; a model that refuses any call of more than two texts gives every text its vector and refuses none; the last text of a half whose first part succeeds is asked alone before it is refused; the order with two refused texts; a 401 rejects the call; an abort rejects with its reason and asks no more.
- `src/calls/rerank-each.test.ts`: the ranking of the accepted documents by score with their indexes in `documents`, and the refused ones listed apart.
- `src/package.test.ts`: a consumer imports `/calls` by the package name, and the built `/calls` imports only `ai`, `@ai-sdk/provider` and its own files.
