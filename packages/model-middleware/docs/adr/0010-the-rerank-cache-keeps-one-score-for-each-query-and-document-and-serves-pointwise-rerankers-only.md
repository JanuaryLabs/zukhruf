# The rerank cache keeps one score for each query and document, and serves pointwise rerankers only

Status: Accepted 2026-12-13 (backlog #8012).

Decision-makers: Ezz gave his go on the API paper of #8012 on 2026-12-13. The zukhruf session that built #8012 chose the error messages and the tests.

retrieval-eval reranks the top 100 candidates of each query with `mongodb/rerank-3-lite` on OpenRouter (#8012). Two queries share many candidates, and a re-run shares all of them. A cross-encoder scores one (query, document) pair at a time (Voyage docs: it "jointly process[es] a pair of query and document"), so the score of a pair does not depend on the other documents of the call. A listwise reranker, such as a language model that orders the whole list, scores a document against the others. LiteLLM keys a rerank by the whole request for that reason.

The probe of question 4 of the API paper of #8012 showed that `mongodb/rerank-3-lite` is pointwise: the score of one document moved at most 5e-6 between lists of other documents, while the service itself drifts about 3.6e-4 between two equal calls.

## Decision

- `rerankingCacheMiddleware({ store })` keeps one score for each document, under the key of the query, the provider options and the document (ADR 0008). Two equal documents have one key. An object document is keyed by its JSON.
- A call reads the keys with one `store.get`, and sends the distinct misses in one `model.doRerank`, without `topN`, with the query, `abortSignal`, `headers` and `providerOptions` of the call. A call whose documents all hit calls no model.
- The ranking of the model must give each miss once, by an integer index in range. Else the call throws `Error` and writes nothing: a provider that cuts its list by default leaves a miss out.
- A score is kept as one float64, little-endian, so a hit gives the number that the model gave (ADR 0004).
- The answer holds every document, sorted by score from high to low, ties by the original index from low to high, then cut to `topN`. A hit and a miss give the same order. `providerMetadata`, `response` and `warnings` come from the miss call; a full hit has none of them.
- The README names the limit: do not wrap a listwise reranker with this cache.

## Considered Options

- **One key for the whole request, as LiteLLM.** It is correct for a listwise reranker, but a query whose candidates changed by one document pays for all of them again.
- **Send `topN` to the model.** The model would rank only the top of the misses, and the cache could not sort the hits and the misses together.
- **An option that marks a reranker as listwise.** It would be a flag for a case that the cache cannot serve: a host does not wrap such a model.

## Consequences

- A re-run of the same queries calls no model and gives the same scores as the first run.
- The order of the scores of one call can differ from a direct call by the drift of the service, because the scores of some documents come from an earlier call.

## Confirmation

- `src/reranking.test.ts`: a full hit calls no model; a partial hit sends the distinct misses only, without `topN`, with the query, signal, headers and provider options; the answer holds every document, sorted with ties by index and cut to `topN`, the same for a hit and a miss; another query, provider options, model id or provider misses; object documents are keyed by their JSON; a model that leaves a miss out, ranks one twice or gives an index out of range fails the call and writes nothing; response, provider metadata and warnings come from the miss call.
- Leaders: LiteLLM `litellm/caching/caching.py` (a rerank key from the whole request); Voyage AI reranker docs (a cross-encoder scores a pair).
