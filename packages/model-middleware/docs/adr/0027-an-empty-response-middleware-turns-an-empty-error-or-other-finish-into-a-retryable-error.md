# An empty-response middleware turns an empty error or other finish into a retryable error

Status: Accepted 2026-12-14 (backlog #8323).

Decision-makers: Ezz decided on 2026-12-14 (session f0b4426b): build `emptyResponseMiddleware()` in this package, with no options; a call that ends with no content part and the finish reason `error` or `other` gives a retryable `APICallError`; `stop`, `length`, `content-filter` and `tool-calls` pass; `fallbackMiddleware` does not change, and the middleware goes inside each fallback model. The zukhruf session that built it chose, from the sources below, which parts are content, the fields of the error, and the rule for a stream that already gave an `error` part.

Meddit saw it on 2026-12-14 (#8319): the final chat step of a turn, `deepseek-v4.1-flash` through OpenRouter on the provider Cloudflare, cost $0 and gave no text. `@openrouter/ai-sdk-provider` maps a finish reason it does not know, or none, to `other`. The AI SDK ended the loop with `stoppedBy: 'model'`, since a step with no tool call ends it whatever its text, and the turn ended completed and blank.

Two leaders call such a response a failure of the provider:

- OpenRouter's zero-completion insurance does not bill a response with zero completion tokens and a blank or null finish reason, or with an error finish reason. By OpenRouter's own rule, the $0 call was a failed upstream response, not an answer.
- pydantic-ai raises `ModelEmptyResponseError` for an empty response that the provider ended with `finish_reason='error'`, and counts it among `TRANSIENT_MODEL_ERRORS`: `RetryOnModelErrors` retries it, and `ModelFallback` falls back on it (`pydantic_ai/capabilities/_fallback.py`, `TRANSIENT_MODEL_ERRORS` and `empty_error_response`). A response with text does not match: that is the output.

The AI SDK retries an `APICallError` whose `isRetryable` is `true` (`shouldRetry` of `retryWithExponentialBackoffRespectingRetryHeaders`). From `ai` 7.1.5, `streamText` also retries a retryable error that the stream reports before the attempt gave any output; `ai` 7.1.3 does not (probe of #8323, two `doStream` calls on 7.1.5 and one on 7.1.3).

## Decision

1. `emptyResponseMiddleware()` is a `LanguageModelV4Middleware` with no options.
2. **Content is every part but the frames of a stream.** `stream-start`, `response-metadata`, `finish`, `ping`, `raw` and `error` describe the call; every other part of `LanguageModelV4StreamPart` is output of the model: a text, a reasoning, a tool input, a tool call, a tool result, a tool approval request, a custom part, a file, a reasoning file and a source. The check names the frames and counts the rest, so a part type that a later `@ai-sdk/provider` adds counts as content and is never turned into an error. A generate result has content when its `content` array is not empty, since each member of `LanguageModelV4Content` is output.
3. **An empty finish of `error` or `other` is a failure.** `error` is pydantic-ai's case, and `other` is what a provider gives for a blank or unknown finish reason, which OpenRouter does not bill. `stop` is the model's own choice to say nothing, `length` and `content-filter` are limits that a retry would meet again, and `tool-calls` with no tool call is the provider's word that the call ended. `interrupted`, a stream that ended without a completion signal, is not named by the decision and passes.
4. **A stream gives an `error` part in place of its `finish` part, and ends.** Every part before it passes as it comes; the middleware reads one part of the model's stream for each `pull`, so the caller's backpressure reaches the model, and its `cancel` cancels the model's stream with the caller's reason (the shape of ADR 0024). A generate call rejects.
5. **A stream that already gave an `error` part keeps its finish.** The caller already gets that error, and a second error part would report one failure twice.
6. **The error is an `APICallError` with `isRetryable: true` and no status.** The AI SDK retries only an `APICallError` (or a `GatewayError`), so a new error class would not be retried; pydantic-ai's `ModelEmptyResponseError` is Python, and no TypeScript leader has one. The message names the model id and the finish reason, unified and raw. `url` is empty, since a middleware does not know the URL that the provider calls, and `requestBodyValues` are the call options without the signal and the headers, as the 408 of `timeoutMiddleware` and the 503 of `fallbackMiddleware` give them.

## How it composes

- Inside `fallbackMiddleware`: a fallback moves on when a stream's first part after `stream-start` is an `error` part, or when `doGenerate` rejects. The empty stream's `error` part is that first part, so the fallback tries its next model. The fallback calls each next model through its own wrap, so each fallback model wraps itself with the middleware too.
- Outside `fallbackMiddleware` it would see only the stream of the model that answered, after the fallback already took it; then only the AI SDK's retry would call the chain again.

## Considered Options

- **Count an empty finish as a failure in `fallbackMiddleware`'s `started()`.** Only a host with a fallback would gain it, and the AI SDK's retry of one model would still take the empty response as an answer.
- **Fail every empty finish, `stop` too.** The loops of the AI SDK, the OpenAI Agents SDK and LangGraph accept an empty message as the end of a turn (research of #8319); the middleware would retry a model that chose to say nothing. pydantic-ai sends such a response a retry prompt at the agent's level, not as a model error.
- **A list of content part types.** A part type that a later `@ai-sdk/provider` adds would read as no content, and a stream of it would fail.
- **An option for the finish reasons.** Whether a provider's empty response is a failure is a fact about providers, not a host's choice; the decision gives the middleware no options.

## Consequences

- Meddit wraps its chat model with it (`apps/backend/src/agent/model.ts`), after the release that holds it and an `ai` of 7.1.5 or later for its streams.
- A provider that keeps answering empty uses up the AI SDK's `maxRetries` and the call fails with the error, instead of ending blank.

## Confirmation

- `src/empty-response.test.ts`, through `generateText` and `streamText` over `MockLanguageModelV4`: for each finish reason, an empty stream and an empty generate result fail with a retryable `APICallError` that names the model id and the raw finish reason (`error`, `other`), or reach the caller with that finish reason (`stop`, `length`, `content-filter`, `tool-calls`, `interrupted`); a stream and a generate result that gave a text, a reasoning, a tool call or a file reach the caller with the finish reason `other`; a stream that gave an `error` part gives that error only; `generateText` and `streamText` send an empty response again and give the retry's answer; inside `fallbackMiddleware`, an empty stream and an empty generate result move to the next model.
- Mutations: 9 mutants of `src/empty-response.ts`, one for each claim, run with `mutate.mjs` of the write-test skill on 2026-12-14: 9 CAUGHT.
