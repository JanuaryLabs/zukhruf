# The package holds every decorator of an AI SDK model, and is `@zukhruf/model-middleware`

Changed in part on 2026-12-30 (Ezz: "we need to be using latest of otel every where. zukhurf should assume that"; [ADR 0042 of `@zukhruf/nx`](../../../nx/docs/adr/0042-node-app-writes-an-opentelemetry-start-and-node-loads-env-and-instrumentation-before-the-server.md)): the optional peer `@opentelemetry/api` is `^1.10.0`.

Amended on 2026-12-25 (#10925) for the imports of the root: since 78fc1857d, `new ModelCacheStore` names a refused table name with `quote` of `@zukhruf/errors`, so the root imports that package at run time too. It was a dependency already, for `/calls`, and it has no dependencies of its own. The built files of the root import only Node built-ins, `@ai-sdk/provider`, `@ai-sdk/provider-utils`, `@zukhruf/async`, `@zukhruf/errors`, `@zukhruf/single-flight` and its `/memory`, `dataloader`, and their own files; the tables of the store import `@zukhruf/sql/postgres` and `@zukhruf/sql/sqlserver`. The import rule holds: the root imports no `ai`, no `@opentelemetry/api` and no database driver. The Confirmation below names the list of 2026-12-13.

Widened on 2026-12-24 (backlog #10152) for the failure of a model call: `/calls` also holds `modelCallError` and `ModelCallError`. They are no decorator: a caller uses them outside the call ([ADR 0030](./0030-a-failed-model-call-is-one-owned-error-with-a-kind-that-the-caller-makes-outside-the-call.md)). `/calls` stays the only entry that imports `ai` at run time, and it now imports `@ai-sdk/gateway` and `@zukhruf/errors` too.

Status: Accepted 2026-12-13 (backlog #8012). Widened on 2026-12-14 (backlog #8205, Ezz): the package holds every domain-free decorator of an AI SDK model, placed by fit and not by a count of copies, for every model type: language, embedding, reranking, decision, extraction, image, speech and transcription. It gives a wrap and a middleware type to each model type that the AI SDK cannot wrap, and default settings to each model type that the AI SDK gives none ([ADR 0013](./0013-the-package-wraps-the-models-that-the-ai-sdk-cannot-wrap-and-gives-each-model-type-its-default-settings.md)). `CoalescingDecisionModel` below is now `decisionBatchingMiddleware` ([ADR 0016](./0016-a-batching-middleware-keeps-its-window-in-dataloader-and-lets-each-caller-leave-on-its-own-signal.md)); the root still has no runtime dependency on `ai`.

Superseded in part on 2026-12-14 (backlog #8205, W3a) for the runtime dependencies: `@ai-sdk/provider` is no longer types only. The timeout middlewares throw its `APICallError`, a runtime class, so that the retry loop of the AI SDK tries a timed-out attempt again, and they make the timeout signal with `timeout` of `@zukhruf/async`, a new runtime dependency ([ADR 0015](./0015-a-timeout-middleware-bounds-one-attempt-and-rejects-with-a-retryable-408.md)). `@ai-sdk/provider-utils` is a runtime dependency since ADR 0014. The root still has no runtime dependency on `ai`.

Superseded in part on 2026-12-14 (backlog #8205, W3e, Ezz) for `ai`: the package declares `ai` as a plain dependency, `^7.1.3` as relevance-filtering, retrieval and embeddings declare it, because the subpath `/calls` calls `embedMany` and `rerank` ([ADR 0020](./0020-the-call-layer-gives-one-result-per-text-and-isolates-the-texts-a-model-refuses.md)). The import rule holds: the root, `/sqlite` and `/sqlserver` import no `ai` at run time, and only `/calls` does.

Widened on 2026-12-14 (backlog #8205, W5a) for null models: the package also holds the unavailable model of each kind, `unavailableLanguageModel` to `unavailableTranscriptionModel`, a null object that stands for a model the host cannot build and rejects every call with the host's error. It is not a decorator: it wraps no model, and a fallback middleware can name it ([ADR 0023](./0023-an-unavailable-model-rejects-every-call-before-any-request.md)).

Widened on 2026-12-14 (backlog #8205, W5c, Ezz) for image telemetry: the package traces each call of an image model, which the AI SDK does not trace, with `imageTelemetryMiddleware` at the root and `imageOpenTelemetryMiddleware` at the new subpath `/opentelemetry` ([ADR 0026](./0026-image-calls-are-traced-by-two-decorators-hooks-at-the-root-and-an-opentelemetry-span-at-a-subpath.md)). The package declares `@opentelemetry/api` `^1.9.0` as an optional peer, in `peerDependencies` and `peerDependenciesMeta`. The import rule holds for it as for `ai`: only `/opentelemetry` imports `@opentelemetry/api`, and the root, `/calls`, `/sqlite` and `/sqlserver` never load it.

Decision-makers: Ezz chose the cut (cut C of the research on the model packages) and the name on 2026-12-13, and gave his go on the API paper of #8012 the same day. It widens the ruling of #5415. The zukhruf session that built #8012 chose the file layout and the tests.

The knowledge "keep the answer of a model under the sha256 of the model, its options and its input; the first write wins; the store has get and set" was in three places: `@zukhruf/embedding-cache`, the language-model cache of offers-evals (`packages/provider/src/cache.ts`, #4241), and the rerank need of #8012 (retrieval-eval reranks the top 100 of each query with `mongodb/rerank-3-lite`, about $0.10 and one minute for each run whose inputs did not change). That is strike 3. A fourth place keeps each decision answer of context-compiler in its own table (relevance-filtering README, "Who uses it").

`CoalescingDecisionModel` is a decorator of an AI SDK decision model with no domain of its own. It sat in `@zukhruf/relevance-filtering`, so a host that wanted only request coalescing imported a package that ranks articles.

.NET keeps every decorator of a model in one package, `Microsoft.Extensions.AI` (`CachingChatClient`, `DistributedCachingChatClient`, `CachingEmbeddingGenerator`, `DistributedCachingEmbeddingGenerator`, and its logging and OpenTelemetry clients). The AI SDK keeps every `wrap*Model` and its middlewares in `ai`. LiteLLM has one `Cache` for every call type.

## Decision

- `@zukhruf/embedding-cache` becomes `@zukhruf/model-middleware`, by a move of its folder. The old name is not kept, and no alias package ships.
- The package holds every decorator of an AI SDK model: the cache middlewares of embedding, reranking and language models, the reranking middleware shape and its wrap function, and `CoalescingDecisionModel`.
- The subpaths stay: the root (the middlewares, the store interface, the memory store, `CoalescingDecisionModel`), `/sqlite` and `/sqlserver`.
- The runtime dependencies stay `@ai-sdk/provider` (types only), `@zukhruf/schema-drift` and `@zukhruf/sql`. The package has no runtime dependency on `ai`.

## Considered Options

- **One package for each decorator (`embedding-cache`, `rerank-cache`, `language-model-cache`, `decision-coalescing`).** Each would copy the store, the key and the two SQL tables, which is the copy that strike 3 ends.
- **The cache in `@zukhruf/retrieval`, beside the reranker.** retrieval takes any `RerankingModel`; a cache in it would make every host of a language model depend on retrieval.
- **`CoalescingDecisionModel` stays in relevance-filtering.** context-compiler imports a ranking package for a decorator.

## Consequences

- Each consumer changes its import and takes the new table `model_cache` (ADR 0008). zukhruf's `@zukhruf/embeddings`, `@zukhruf/vector-decisions` and `@zukhruf/relevance-filtering` move in the same change; retrieval-eval, agent-backlog, offers-evals and context-compiler move after the release, each with an item in its own backlog.
- npm keeps `@zukhruf/embedding-cache` at its last version.

## Confirmation

- `src/package.test.ts`: a consumer imports each subpath by the new name, the root exports the six names, and the runtime dependencies are `@ai-sdk/provider`, `@zukhruf/schema-drift` and `@zukhruf/sql`; the built files import only `node:` built-ins, the two `@zukhruf` packages and their own files.
- Leaders: `Microsoft.Extensions.AI` (one package of chat and embedding decorators), `ai` (`wrapLanguageModel`, `wrapEmbeddingModel`, `wrapImageModel` in `src/middleware`), LiteLLM `litellm/caching/caching.py` (one `Cache` for completion, embedding and rerank).
