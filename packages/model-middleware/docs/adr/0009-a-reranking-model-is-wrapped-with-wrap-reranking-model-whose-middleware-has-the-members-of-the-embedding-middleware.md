# A reranking model is wrapped with `wrapRerankingModel`, whose middleware has the members of the embedding middleware

Superseded in part on 2026-12-14 (#8205) for the instruction before the cache. A host puts an instruction before the query with `rerankingInstructionMiddleware` before the cache, so the key holds the instructed query ([ADR 0014](./0014-input-and-output-shaping-are-middlewares-of-one-call-and-embed-many-splits-an-embedding-request-itself.md)). The rest stays true.

Status: Accepted 2026-12-13 (backlog #8012).

Decision-makers: Ezz gave his go on the API paper of #8012 on 2026-12-13. The zukhruf session that built #8012 chose the tests.

The AI SDK wraps a language, an embedding and an image model with middleware (`wrapLanguageModel`, `wrapEmbeddingModel`, `wrapImageModel` of ai 7.1.3), but it has no `wrapRerankingModel` and no reranking middleware type. The rerank cache needs one, and retrieval-eval needs a second middleware before it: the backlog system puts an instruction before the query in `fetch`, so its model, model id and query equal those of the plain system, and a cache under them would give one system the scores of the other.

## Decision

- `RerankingModelMiddleware` has the members of `EmbeddingModelV4Middleware` of `@ai-sdk/provider`, for a reranking model: `specificationVersion: 'v4'`, `overrideProvider`, `overrideModelId`, `transformParams({ params, model })` and `wrapRerank({ doRerank, params, model })`.
- `wrapRerankingModel({ model, middleware, modelId?, providerId? })` works as `wrapEmbeddingModel` of `ai`: the first middleware transforms the params first, the last one sits next to the model, and `modelId` and `providerId` win over the overrides of the middleware.
- A host that changes the query writes a `transformParams` middleware before the cache, so the key holds the changed query.

## Considered Options

- **A rerank cache that wraps the model with its own class, and no middleware type.** A host could not put a step before the cache, and the backlog system of retrieval-eval would share the scores of the plain one.
- **A middleware type of our own shape.** A reader who knows `wrapEmbeddingModel` would learn a second shape for the same idea.

## Consequences

- When the AI SDK ships a reranking middleware, this type and function are replaced by it, and the hosts move.

## Confirmation

- `src/reranking.test.ts`: "a middleware before the cache transforms the query first, so two instructions over one model and one store keep their scores apart"; "the wrapped model takes its model id and provider from the options, else from the middleware, else from the model".
- Leader: `wrapEmbeddingModel` and `doWrap` in `ai/dist/index.js` of ai 7.1.3 (`[...asArray(middleware)].reverse().reduce(...)`, `providerId ?? overrideProvider?.({ model }) ?? model.provider`).
