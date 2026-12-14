# A rate-limit middleware takes any rate limiter, and holds its permit for one attempt

Status: Accepted 2026-12-14 (backlog #8205, wave W3b).

Decision-makers: Ezz gave his go on the catalog of #8205 on 2026-12-14: one rate-limit middleware for each model type that takes any limiter (Q4 c), and relevance-filtering's limit of eight calls moves to the host's model (Q5). The zukhruf session that built W3b chose, from the sources below, the lease rule of a stream, the order with the batching middleware, and the tests.

A server answers only so many calls at once, or so many each minute. Today each host limits its calls itself: relevance-filtering's `DecisionScorer` keeps 8 calls in flight with a constant of the package (`IN_FLIGHT = 8`, its ADR 0008), and elt's embedding sends one call at a time (`concurrency = 1`). A limit written into one caller does not see the other callers of the same server, and a retry of the AI SDK runs outside it. The remove-code pass of #8205 searched `ai` 7.1.5, `@ai-sdk/provider` 4.0.40 and `@ai-sdk/provider-utils` 5.0.92 for a limit on a model, and found none: the AI SDK's rate-limiting guide limits the requests of a route handler with `@upstash/ratelimit`, and `maxParallelCalls` of `embedMany` and `toolCallConcurrency` limit the parts of one call.

The leaders put the limit on the model client:

- .NET `Microsoft.Extensions.AI`: the `IChatClient` docs build `RateLimitingChatClient`, a `DelegatingChatClient` over any `RateLimiter` of `System.Threading.RateLimiting` (dotnet/docs `docs/ai/snippets/microsoft-extensions-ai/AI.Shared/RateLimitingChatClient.cs`, read at 13bf96c0). `GetResponseAsync` takes `using var lease = await rateLimiter.AcquireAsync(permitCount: 1, cancellationToken)` and calls the inner client. `GetStreamingResponseAsync` takes the lease in the same way inside its iterator, so the lease lives until the enumeration ends. The caller's `CancellationToken` cancels the wait.
- LangChain: `InMemoryRateLimiter` is a token bucket of requests (`requests_per_second`, `max_bucket_size`), and `AsyncCaller`'s `maxConcurrency` limits the calls in flight.
- LiteLLM's router: `rpm` for each deployment, and `max_parallel_requests`.

`@zukhruf/async` has both limiters: `SemaphoreSlim` (a concurrency limit, whose permit is given back) and `TokenBucketRateLimiter` (a rate limit, commit ed10ef3d, whose token is spent). Both have `acquire({ signal }): Promise<Disposable>`, which rejects with `signal.reason` when the signal aborts, and the caller leaves the line.

## Decision

The package exports one rate-limit middleware for each model type: `rateLimitMiddleware` (language), `embeddingRateLimitMiddleware`, `rerankingRateLimitMiddleware`, `decisionRateLimitMiddleware`, `imageRateLimitMiddleware`, `speechRateLimitMiddleware` and `transcriptionRateLimitMiddleware`. Each takes `{ limiter: RateLimiter }` and gives the middleware type of its model.

1. `RateLimiter` is `@zukhruf/async`'s type, beside its limiters, as .NET keeps its `RateLimiter` abstraction beside its limiters in `System.Threading.RateLimiting`: `{ acquire(options: AcquireOptions): Promise<Disposable> }`. `SemaphoreSlim` and `TokenBucketRateLimiter` declare `implements RateLimiter`, so the compiler checks the fit, and any other limiter of that shape fits too. This package imports the type and does not export one of its own. Models that one server serves share one limiter.
2. The permit is taken with the call's own `abortSignal`. A caller that aborts while it waits leaves the line, its call never reaches the model, and it rejects with its reason.
3. A permit covers one attempt, one call of the model: `using permit = await limiter.acquire(…)`, then the call. It is disposed when the call settles, with its answer or its error.
4. A retry of the AI SDK calls the wrapped model again, so it goes through the middleware again and takes a permit of its own. A failed attempt gives its permit back before the retry waits its back-off.
5. Language: `wrapGenerate` holds the permit for `doGenerate`. `wrapStream` holds it for `doStream`, and then for the stream: the stream goes through a `TransformStream` whose `flush` and `cancel` dispose the permit. `flush` runs when the stream finishes; `cancel` runs when the model's stream errors and when the reader cancels. This is .NET's rule: the lease lives until the enumeration ends. When `doStream` rejects, the permit is disposed at once. The permit sits in a `DisposableStack` until the stream takes it over (`move()`), and a second dispose does nothing.
6. The limit counts requests, not tokens.
7. With `decisionBatchingMiddleware`, the rate limit goes after it, next to the model: `middleware: [decisionBatchingMiddleware(), decisionRateLimitMiddleware({ limiter })]`. The server's capacity is in calls, and the batching merges the callers about one text into one call, so the limit counts the merged calls that reach the server. In the other order each caller takes a permit before its call reaches the batching: with a limit of 1, two interests that ask about one article send two calls, because the second caller waits for the permit while the window of the batch closes.
8. The middleware never disposes the limiter. .NET's `RateLimitingChatClient` disposes its `RateLimiter` with the client, but here the host owns the limiter, and several models share it.

## Considered Options

- **A separate concurrency middleware beside the rate limit (Q4 a and b).** A concurrency limit and a rate limit differ only in when a permit comes back, which is the limiter's knowledge. One middleware that takes any `RateLimiter` serves both, as .NET's `RateLimitingChatClient` takes any `RateLimiter`. Ezz chose this, Q4 c.
- **Count tokens per minute.** A count of tokens before the call needs the tokenizer of the model, which is model-specific, and the output tokens are known only after the call. LiteLLM's `tpm` counts them from the usage after each call. The middleware counts requests, and a host that needs a token budget keeps it.
- **Hold one permit for the whole call, retries included.** A call that waits its back-off would hold a slot of the server that nobody uses, and a retry after a 429 would run at once, outside the limit.
- **Release the permit of a stream when `doStream` gives its stream.** The server still works on the stream, so a limit on calls in flight would undercount; .NET holds the lease until the enumeration ends.
- **A limit in the caller, such as relevance-filtering's `IN_FLIGHT = 8`.** It sees only its own calls, and a second caller of the same server doubles the load. It stops being a constant of relevance-filtering (its ADR 0008).
- **A `maxConcurrency` or `rpm` number as the option.** It ties the middleware to one kind of limit and builds the limiter inside, so two models could not share it.

## Consequences

- relevance-filtering's `DecisionScorer` sets no limit of its own. A host that needs one wraps its model: `wrapDecisionModel({ model, middleware: [decisionBatchingMiddleware(), decisionRateLimitMiddleware({ limiter: new SemaphoreSlim(8) })] })`.
- elt's `concurrency = 1` can move to `embeddingRateLimitMiddleware({ limiter: new SemaphoreSlim(1) })` if it is the server's capacity; the elt session decides, with an item in its own backlog.
- A stream that nobody reads to its end and nobody cancels keeps its permit, as an enumeration that never ends keeps its lease in .NET.
- A permit that a call gives back goes to the next waiter at once. When the first failure of a group of calls frees a permit, the next waiter can start its call before the group aborts the others' signal; that call then aborts with them.

## Confirmation

- `src/rate-limit.test.ts`, one table of the seven middlewares through `generateText`, `streamText`, `embed`, `rerank`, `experimental_decide`, `generateImage`, `generateSpeech` and `transcribe`, with real `SemaphoreSlim` and `TokenBucketRateLimiter` and `TestClock` of `@zukhruf/testing/clock`: with a `SemaphoreSlim` of 2, at most 2 calls reach the model at once, and a call that settles gives its permit to the next; a call whose model fails gives its permit back; a caller who aborts while it waits leaves the line, rejects with its reason, never reaches the model, and the permit goes to the next caller (`streamText` gives an `abort` part); with `maxRetries: 1` and a bucket of one token, the retry of a retryable 429 waits for the next period. Beside it: a bucket of 2 tokens and 1 each second lets calls through at 0, 0, 1000 and 2000 ms; one limiter spans an embedding and a language model; a stream holds its permit until it finishes, errors or is cancelled by its reader.
- relevance-filtering `src/decision-scorer.test.ts`: two interests over 3 articles, on a model wrapped with the batching middleware and then the rate limit of a `SemaphoreSlim` of 1, send 3 calls of 2 questions, one at a time.
- `src/package.test.ts`: the root exports the seven names.
- `@zukhruf/async` `src/rate-limiter.test.ts`: `SemaphoreSlim` and `TokenBucketRateLimiter` are each a `RateLimiter`.
- Mutations: 14 mutants of `src/rate-limit.ts` and 3 of the relevance-filtering composition, one for each claim of these tests, run with `mutate.mjs` of the write-test skill on 2026-12-14: 17 CAUGHT.
- Sources: dotnet/docs `RateLimitingChatClient.cs` at 13bf96c0; `ai` 7.1.3 `dist/default-stop-condition-D1GsWbdv.js:2001-2040` (the retry reads `retry-after-ms`); the catalog of #8205, section 3.5.
