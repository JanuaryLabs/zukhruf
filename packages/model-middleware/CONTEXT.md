# Model middleware

Decorators of an AI SDK model: a cache in front of a model of each kind (embedding, reranking, language, decision, image, speech, transcription), so that an input that the model answered before costs no model call, request batching in front of a decision, an embedding and a reranking model, request coalescing in front of a language, an image, a speech and a transcription model, the wrap of each model type that the AI SDK cannot wrap, the default settings of each model type, the middlewares that shape the input and the output of one call, attempt timeouts, rate limits, a usage budget that a run shares, fallback to the next model, the host's own error for an error of a language call, a retry of an empty response, image tracing, a model that the host cannot build, a call layer that gives one result for each text, and one error for a failed model call. The words below have one meaning each in its documents.

## Language

**Model**:
The AI SDK model that a middleware wraps: a language, an embedding, a reranking, a decision, an extraction, an image, a speech or a transcription model. Its provider and its model id name it.
_Avoid_: Embedder, generator, client, LLM

**Middleware**:
The object that a wrap takes. It can transform the params of a call, wrap the call, and override the provider and the model id of the wrapped model.
_Avoid_: Decorator (for a middleware), plugin, interceptor

**Wrap**:
The function that applies middleware to a model and gives a model of the same type: `wrapLanguageModel`, `wrapEmbeddingModel` and `wrapImageModel` of the AI SDK, and `wrapRerankingModel`, `wrapDecisionModel`, `wrapExtractionModel`, `wrapSpeechModel` and `wrapTranscriptionModel` of this package for the model types that the AI SDK cannot wrap. The first middleware transforms the params first, and the last one sits next to the model.
_Avoid_: Decorate, compose, pipeline

**Default settings**:
The settings of a call that a middleware gives each call that does not set them: `defaultSettingsMiddleware` and `defaultEmbeddingSettingsMiddleware` of the AI SDK, and the six `default…SettingsMiddleware` of this package for the other model types. A setting of the call wins; objects such as the provider options merge at every depth, as `mergeObjects` of `ai` merges them.
_Avoid_: Defaults (for the middleware), config, presets

**Override settings**:
The settings of a call that a middleware gives each call over the call's own: the eight `override…SettingsMiddleware`, one beside each default settings middleware, with its settings. A setting of the middleware wins; a setting that it leaves out keeps the call's; objects such as the provider options merge at every depth, so the call keeps its other keys. It cannot remove a setting.
_Avoid_: Forced settings, fixed settings, precedence

**Instruction**:
The text that a middleware puts before each embedding input (`embeddingInstructionMiddleware`) or before the rerank query (`rerankingInstructionMiddleware`) of every call, as an instruction-tuned model asks, or the system messages that it puts before every message of a language call (`instructionMiddleware`), before the caller's own system message. A cache after it keys the instructed input.
_Avoid_: Prompt (all the messages of a language call), prefix, default instructions (`defaultInstructionsMiddleware` of the AI SDK adds them only to a call that has none)

**Truncation**:
The cut of each embedding input, text document or text part of a decision state to its first graphemes, as `Intl.Segmenter` counts them, so a cut never splits what a reader sees as one character. A cut by tokens needs the model's tokenizer, so it is the host's.
_Avoid_: Trim, clip, character limit

**Request split**:
The calls that one rerank call becomes when its documents pass a count of documents or a budget of UTF-8 bytes, the query's included: each group of documents goes to the model in its own call, and the scores join into one ranking. `embedMany` of the AI SDK splits an embedding call itself.
_Avoid_: Batching (a batch API sends many calls at a lower price later), chunking (the cut of a document into passages)

**Validation**:
The check of what the model gave that the AI SDK does not make: each number of a vector finite, one width for each call and the `dimensions` of the call; each score finite and each document ranked once. A failed check throws.
_Avoid_: Parsing, sanitizing

**Normalization**:
The division of each vector by its Euclidean norm, in float64, so each vector has unit length and a dot product is its cosine similarity. A vector of zeros has no unit vector, so it throws.
_Avoid_: Scaling, standardization (it subtracts a mean)

**Attempt timeout**:
The time that one attempt of a call may take: one call of the model, such as one `doEmbed`, or one `doStream` until it gives its stream. At the time the attempt's request aborts and the attempt rejects with a retryable 408 `APICallError`, so the retries of the AI SDK try again. The `AttemptTimeout` of .NET's standard resilience handler.
_Avoid_: Deadline, total timeout (`abortSignal` of the call bounds every attempt and the waits between them), step timeout (`timeout.stepMs` of the AI SDK, which starts outside the retries and is never retried)

**Error translation**:
The host's `translate` given each failure of a language call, so the caller gets the host's error in its place: the rejection of `doGenerate` or `doStream`, and the error of each `error` part of the stream. A failure once the call's own signal aborted is not translated.
_Avoid_: Error mapping, error handler (`onError` of `streamText` observes an error and changes nothing), failure guard

**Empty response**:
A language call that ends with no content part (no text, reasoning, tool input or call, tool result, file or source) and the finish reason `error` or `other`: a failure of the provider, which OpenRouter does not bill, not an answer. `emptyResponseMiddleware` gives it as a retryable `APICallError`. An empty `stop` is the model's own choice, and is not one. pydantic-ai's `ModelEmptyResponseError`.
_Avoid_: Blank answer, empty completion, no output (an empty `stop` has no output too)

**Rate limiter**:
The object that a rate-limit middleware asks for a permit before each call of the model: the `RateLimiter` type of `@zukhruf/async`, anything with `acquire({ signal })` that gives a disposable permit. `SemaphoreSlim` of `@zukhruf/async` is a concurrency limit, and its `TokenBucketRateLimiter` and `SlidingWindowRateLimiter` are rate limits. Models that one server serves share one. It counts requests, not tokens. The `RateLimiter` of .NET's `System.Threading.RateLimiting`.
_Avoid_: Throttle, concurrency middleware (one middleware takes any of the limiters), quota, token limit (a count of model tokens)

**Permit**:
What one attempt of a call holds while it runs: taken from the rate limiter with the call's signal before the model is called, and disposed when the call settles, or for a language stream when the stream finishes, errors or is cancelled. A retry takes a permit of its own. The lease of .NET's `RateLimiter`.
_Avoid_: Lease (the .NET name, which also carries `IsAcquired`), token (a token of a token bucket is a permit that is never given back), slot

**Fallback**:
The next model that a call tries when an attempt of a model fails before it answers: the models of a fallback middleware, in order after the wrapped one, each called with the same params through its own wrap. A failure moves on unless the caller aborted or the request is bad as sent (status 400, 413 or 422); a language stream moves on only before its first part after `stream-start`. Embedding and reranking have none: another model gives vectors or scores that do not compare. The failover of .NET's `OrderedFailoverChatClient`, LangChain's `withFallbacks` and LiteLLM's `fallbacks`.
_Avoid_: Retry (the AI SDK's retry calls the same model again), failover client (a fallback is a middleware of one model), router (a router picks a model before the call; a fallback picks the next after a failure)

**Cooldown**:
The time for which a fallback middleware skips a model after its failures: after `failures` failures in a row, `milliseconds` on the clock that the cooldown holds. An answer starts the count again. When every model cools down, the call calls no model and rejects with a retryable 503 whose `retry-after-ms` is the time left. LiteLLM's `allowed_fails` and `cooldown_time`.
_Avoid_: Circuit breaker (a breaker also has a half-open state that lets one trial through; a model whose cooldown ended is simply tried again), backoff (the wait between two attempts of one model), ban

**Usage budget**:
The calls and the tokens that one run may spend: a `UsageBudget` with a `maxCalls`, a `maxTokens` or both, which the budget middleware of every model of the run holds. A call counts when it starts, each retry too; its tokens are charged when it answers, for a stream at its `finish` part, so calls that run at once can pass `maxTokens` by their own tokens. Reranking, speech and transcription charge no tokens. It counts no money: prices are the host's. The run limit of LangChain's `modelCallLimitMiddleware`; LiteLLM's budgets, in tokens instead of money.
_Avoid_: Quota (a provider's or a gateway's limit on its server), rate limit (calls per time; a budget never refills), cost limit (a budget holds no prices)

**Budget exceeded**:
The state of a usage budget whose calls reached `maxCalls` or whose charged tokens reached `maxTokens`. Every call through it then rejects with `BudgetExceededError` before it reaches its model, and the AI SDK does not retry it: the run is over.
_Avoid_: Out of credits (a provider's 402, which its server answers; a spent budget calls no model), limit reached (a rate limiter's wait, which ends)

**Unavailable model**:
A model of one kind that the host cannot build, such as one whose API key or server URL is missing, given where a model is expected: `unavailableLanguageModel` and its six siblings. Building it calls nothing; every call rejects before any request with a fresh error from the host's `error()`, which the AI SDK does not retry unless it is a retryable `APICallError`. A fallback middleware can name it. The Null Object pattern, whose behaviour is to fail.
_Avoid_: Mock model (the `ai/test` classes, which answer and keep every call), stub, missing model (`NoSuchModelError` of a provider, thrown when a model id is resolved), disabled model

**Image telemetry**:
The record of each call of an image model, which the AI SDK does not trace: `imageTelemetryMiddleware` gives the host's integrations an `onImageModelCallStart` and an `onImageModelCallEnd` event, and `onError` on a failure; `imageOpenTelemetryMiddleware` of `/opentelemetry` writes one `generate_content {model}` span. Each attempt and each `maxImagesPerCall` part of `generateImage` is its own call. An image is its size and its media type, never its bytes. The `LoggingImageGenerator` and `OpenTelemetryImageGenerator` of .NET.
_Avoid_: Image logging (the hooks log nothing themselves), generateImage telemetry (the operation of `generateImage`, retries included, which only the AI SDK can trace), image metrics (no metric is written)

**Call layer**:
The functions `embedEach` and `rerankEach` of `@zukhruf/model-middleware/calls`, which call a model through `embedMany` or `rerank` of `ai` and give one result for each text, as `Promise.allSettled` does. A middleware cannot: an AI SDK model call gives a vector or a score for every value, or throws for all of them. The call layer sits above the model and its middlewares, and the host maps its results to its own rows.
_Avoid_: Middleware (for the call layer), wrapper, helper

**Failed model call**:
A model call that failed in a way that a person can fix: no key, no such model, a refusal of the provider, or no answer. `modelCallError` of `/calls` gives it as a `ModelCallError`, whose `failure` names which. It is an operational error of `@zukhruf/errors`. A bug of the caller, an answer that the AI SDK cannot use, and an abort are not one.
_Avoid_: API error (a missing key calls no API), provider error (the network can fail too), model error (the model gave no answer)

**Refusal**:
An error that the provider answers with, in place of an answer of the model. It is the kind `refused` of a failed model call. Its status is an HTTP status of 400 or more, or `undefined` when the provider sent the error inside its stream and gave none, or in the body of an answer with a 2xx status. A refused text is the narrow case, a 400 for one text.
_Avoid_: Rejection (the state of a promise), refusal of the model (an answer in which the model declines)

**Refused text**:
A text or a document that the model rejects with an `APICallError` of status 400 when it is asked alone, or that is left alone in a half that holds a refusal while the other half succeeded. Its result is `rejected` with that 400. Any other failure is not a refusal, and rejects the whole call.
_Avoid_: Failed text (any failure), invalid input (a check of the model layer), poison text

**Key**:
The sha256 of the canonical JSON (RFC 8785) of the array of the kind, the format, the provider, the model id and the input of one entry. Another kind, model, option or input gives another key; the same options in another key order give the same key. The headers and the abort signal of a call are not in it. A byte value in the input (audio, an image, a file) is the sha256 of its bytes in the array, not its bytes.
_Avoid_: Hash, content key, cid

**Kind**:
The middleware that keeps an entry: `embedding`, `reranking`, `generate`, `stream`, `decision`, `image`, `speech` or `transcription`. It is the first element of the key, so one table holds the entries of every middleware.
_Avoid_: Type, namespace

**Format**:
The version of the encoding of a value, the second element of the key. A new encoding takes a new format, so an old entry is a miss, never a wrong answer. It is `_cacheVersion` of .NET's `DistributedCachingChatClient`.
_Avoid_: Schema version

**Hit**:
An input whose key the store holds. A hit costs no model call.
_Avoid_: Cached text

**Miss**:
An input whose key the store does not hold. The distinct misses of a call go to the model in one call.
_Avoid_: Uncached text

**Store**:
Where the middlewares keep each key and its value: `ModelCacheStore`, one table in the database that the host built with `@zukhruf/database` (SQLite, Postgres or SQL Server). A store has `get` and `set`, and the first value written for a key stays.
_Avoid_: Backend, repository, cache (for the store alone)

**Value**:
The bytes that a store keeps under a key: a vector or a score as float64 numbers, little-endian, or a language, decision, image, speech or transcription result as its `v8.serialize` structured clone. A hit decodes it to exactly what the model gave.
_Avoid_: Vector (for any value), blob, payload

**Pointwise reranker**:
A reranker that scores each (query, document) pair alone, as a cross-encoder does, so the score of a document does not depend on the other documents of the call. Only a pointwise reranker can be wrapped with the rerank cache. A listwise reranker, which orders the whole list, cannot.
_Avoid_: Cross-encoder (for every pointwise model), stateless reranker

**Request batching**:
The pattern of Facebook's DataLoader, in its own word: the calls that reach a model in one turn of the event loop with equal options go to the model as one call, and each caller gets its own answers. A caller that aborts leaves its batch. Three kinds do it, on npm `dataloader`: `decisionBatchingMiddleware` merges the questions about one text, `embeddingBatchingMiddleware` the values, within the limits of the model, and `rerankingBatchingMiddleware` the documents for one query, for a pointwise reranker only.
_Avoid_: Request coalescing (the callers of the same key joined to one shared outcome, as `@zukhruf/single-flight` uses it), batch API (a provider API that runs many calls later at a lower price, as `@zukhruf/batch` uses it), deduplication, cache

**Request coalescing**:
An equal call that comes while a call of the same model runs shares that call and gets its outcome: the result or the error of the first caller, as `singleflight.Group` of Go's x/sync, on the `MemoryStore` of `@zukhruf/single-flight`. Calls are equal when their key is. Four kinds do it: `coalescingMiddleware` for a language model, a stream too, and `imageCoalescingMiddleware`, `speechCoalescingMiddleware` and `transcriptionCoalescingMiddleware`. A caller that aborts leaves alone, and the call runs on. Only the first caller reports the usage.
_Avoid_: Request batching (the different inputs of the calls of one window merged into one call), deduplication, cache (a cache answers a later call; coalescing joins a call in progress)

**Declaration**:
The CREATE statements of the table of the store for the engine of its database: the table, and on Postgres and SQL Server the schema of the database. The store's first operation gives it to `database.provision` with `rows: 'keep'`, which applies it once, or with `migrate: false` only checks it (root ADR 0016).
_Avoid_: Migration, schema setup, install
