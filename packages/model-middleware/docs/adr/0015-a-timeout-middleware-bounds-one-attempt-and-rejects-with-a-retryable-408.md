# A timeout middleware bounds one attempt, and rejects with a retryable 408

Status: Accepted 2026-12-14 (backlog #8205, wave W3a).

Decision-makers: Ezz gave his go on the catalog of #8205 on 2026-12-14, with the attempt timeout for every model type and a language `timeoutMiddleware` beside the six others. It closes the open trade-off of #5415: the clock is an input, and the whole call stays the AI SDK's `abortSignal`. The zukhruf session that built W3a chose, from the sources below, the fields of the `APICallError`, the split of a stream, and the tests.

A model call that hangs holds its caller until a deadline ends the whole call. elt bounds each embedding call by hand (`packages/embedding/src/embedding.ts:22`, `:109-126`), and zukhruf's embeddings, vector-decisions, mteb, meddit and text2sql call a model with no bound at all. The remove-code pass of #8205 searched `ai` 7.1.5, `@ai-sdk/provider` 4.0.40 and `@ai-sdk/provider-utils` 5.0.92 for an attempt timeout, and found none for any model type:

- `abortSignal` of each call function is a deadline for the whole call. The retry loop gets the same signal, and its wait between attempts ends with it.
- The `timeout` of `generateText` and `streamText` (`stepMs`, `chunkMs`) starts before the retry: `setAbortTimeout` of the step at `ai` 7.1.3 `dist/index.js:1857`, the retry at `:1999`. It aborts with a `DOMException` named `TimeoutError` (`dist/default-stop-condition-D1GsWbdv.js:2086`), and the retry loop throws an abort error at once: `if (isAbortError(error)) throw error` (`@ai-sdk/provider-utils` `dist/index.js:3875`, `isAbortError` at `:601`, which counts `TimeoutError`). So a step that hangs ends the call, and is never tried again.
- `embed`, `embedMany`, `rerank`, `experimental_decide`, `generateImage`, `generateSpeech` and `transcribe` have no `timeout`.

The retry loop of `ai` retries an `APICallError` whose `isRetryable` is true (`dist/default-stop-condition-D1GsWbdv.js:2030`), and the default `isRetryable` of `APICallError` is true for 408, 409, 429 and 5xx. The catalog's probe (`probes/timeout-retry.mjs` of #8205) rejected a hung `doRerank` with `new APICallError({ statusCode: 408 })` under `rerank({ maxRetries: 1 })`, and got `{ attempts: 2 }`; a `DOMException('TimeoutError')` from `doRerank` under `maxRetries: 2` got `attempts 1`.

.NET places the attempt timeout inside the retry: the standard resilience handler of `Microsoft.Extensions.Http.Resilience` runs a total request timeout, then the retry, then the circuit breaker, then `AttemptTimeout`, and its retry counts the `TimeoutRejectedException` of an attempt as transient.

## Decision

The package exports one attempt timeout for each model type that a call function retries: `timeoutMiddleware` (language), `embeddingTimeoutMiddleware`, `rerankingTimeoutMiddleware`, `decisionTimeoutMiddleware`, `imageTimeoutMiddleware`, `speechTimeoutMiddleware` and `transcriptionTimeoutMiddleware`. Each takes `{ milliseconds, clock }` and gives the middleware type of its model: `LanguageModelV4Middleware`, `EmbeddingModelV4Middleware` and `ImageModelV4Middleware` of `@ai-sdk/provider`, and this package's own for the others.

1. An attempt is one call of the model that the middleware wraps: `doGenerate`, `doEmbed`, `doRerank` or `doDecide`. The middleware calls the model itself, with the params of the call and its own signal.
2. The signal is `AbortSignal.any([params.abortSignal, limit.signal])`, or `limit.signal` alone when the caller gives none. `limit` is `timeout(milliseconds, { clock })` of `@zukhruf/async` (its ADR 0006, 0010 and 0012): a signal on the caller's clock, whose timer does not keep the process alive and stops at the end of the attempt (`using`).
3. The attempt races the model with that signal through `untilAborted` of `@zukhruf/async`, so it rejects at the time also when the model does not listen to the signal.
4. At the time it rejects with `new APICallError({ message, url: '', requestBodyValues, statusCode: 408, isRetryable: true, cause })`. The message names the kind, the model id and the milliseconds. `cause` is the `TimeoutError` of the signal. `requestBodyValues` are the params of the call without `abortSignal` and `headers`, which are not values of a body: they are what the middleware knows of the request. `url` is empty, because a middleware does not know the address that the provider calls, and an invented one would read as a request that went there.
5. An abort of the caller's signal rejects with the caller's reason, as the AI SDK does, and is never a 408. Only the reason of the timeout's own signal becomes a 408.
6. Language: `wrapGenerate` bounds `doGenerate`. `wrapStream` bounds `doStream` only until it gives its stream, because the AI SDK retries a stream only before it starts. A stream that started is never cut by the middleware: the timer stops when `doStream` resolves. The time between its chunks is the `timeout.chunkMs` of `streamText`.
7. Transcription: a layer that wraps the call has no `doGenerateFromUrl` and no `doStream` (ADR 0013), so `transcribe` of a URL downloads the audio and calls `doGenerate` through the timeout.

## Considered Options

- **`abortSignal: AbortSignal.timeout(ms)` of the call.** It is the deadline of the whole call, retries included. A host keeps it for that, beside the middleware.
- **The `fetch` setting of the provider with `AbortSignal.timeout(ms)` for each request.** It bounds each HTTP request, but the abort rejects with a `TimeoutError`, which the retry loop throws at once (probed: `attempts 1` with `maxRetries: 2`). It also runs on the real clock.
- **The `timeout` of `generateText` and `streamText`.** It exists only for language calls, starts outside the retry, and is never retried.
- **Reject with the `TimeoutError` of the signal.** The AI SDK would end the call, as with the `fetch` setting.
- **A middleware that only gives the model the signal, with no race.** A model that does not listen to its signal would hang the attempt.
- **Our own timer and `AbortController` in this package.** `@zukhruf/async` already owns a timeout on a caller's clock, its parts and its `unref`; a copy here would be the second home of that knowledge.
- **`mergeAbortSignals` and `setAbortTimeout` of `ai/internal`.** An internal entry for vercel/ai's own packages, and the root has no runtime dependency on `ai` (ADR 0007). `AbortSignal.any` of the platform merges the signals.

## Consequences

- `@ai-sdk/provider` is a runtime import now, for `APICallError` (ADR 0007 is superseded in part). `@zukhruf/async` is a new runtime dependency.
- elt's embedding bound moves to `embeddingTimeoutMiddleware`, with its whole-call limit as `abortSignal: AbortSignal.timeout(120_000)`; the adopters with no bound today add the middleware. Each moves after the release, with an item in its own backlog.
- A retry waits the back-off of the AI SDK (2 s, then 4 s) on the real clock before the next attempt. The middleware bounds the attempts, not the waits between them.

## Confirmation

- `src/timeout.test.ts`, one table of the seven middlewares through `generateText`, `streamText`, `embed`, `rerank`, `experimental_decide`, `generateImage`, `generateSpeech` and `transcribe`, on `TestClock` of `@zukhruf/testing/clock`: an attempt within the time gives the model's answer and leaves no timer; an attempt with no answer aborts the model's signal at the time and not before, and rejects with a retryable 408 whose message names the model and the time; with `maxRetries: 1` the call gives the second answer; an abort of the caller rejects with its reason and is not tried again. Beside it: a caller's signal that does not abort still lets the time end the attempt; `streamText` ends a caller's abort with an `abort` part and no 408; a started stream is not cut.
- `src/package.test.ts`: the root exports the seven names, and the built files import `@ai-sdk/provider` and `@zukhruf/async`.
- Mutations: 18 mutants of `src/timeout.ts`, one for each claim of these tests, run with `mutate.mjs` of the write-test skill on 2026-12-14: 18 CAUGHT.
- Sources: `ai` 7.1.3 `dist/index.js:1857`, `:1999`, `:6411`, `dist/default-stop-condition-D1GsWbdv.js:2001-2040`, `:2086`; `@ai-sdk/provider-utils` `dist/index.js:601`, `:3871-3906`; .NET `Microsoft.Extensions.Http.Resilience` `HttpStandardResilienceOptions` (`TotalRequestTimeout`, `Retry`, `CircuitBreaker`, `AttemptTimeout`).
