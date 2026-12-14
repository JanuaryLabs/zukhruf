# An error-translation middleware maps a rejection and an error part of a language call

Status: Accepted 2026-12-14 (backlog #8205, wave W5b).

Decision-makers: Ezz gave his go on the catalog of #8205 on 2026-12-14, whose section 3.11 names `errorTranslationMiddleware({ translate }): LanguageModelV4Middleware`, and answered Q6: the decorator is for language models only. The zukhruf session that built W5b chose, from the sources below, the abort rule and the rule for a `translate` that throws.

A host words a provider's failure in its own terms: a 401 becomes "sign in again", a 402 "your plan ran out". text2sql does it today with `translateFailures` (`apps/desktop/backend/src/core/subscription-providers/failures.ts:31-46`), a language middleware that catches the rejection of `doGenerate` and `doStream` and throws `translate(error)`. A language call fails in two more ways that this copy misses: a stream that has started reports a failure as an `error` part and goes on, and survey B of #8205 probed that the part reaches the caller untranslated; or the stream itself errors, its read rejects, as when the connection drops mid-stream.

W5b searched `ai` 7.1.3, `@ai-sdk/provider` 4.0.40 and `@ai-sdk/provider-utils` 5.0.92 for a hook that maps the error of a call. None of them has one:

- `LanguageModelV4Middleware` has `transformParams`, `wrapGenerate`, `wrapStream` and the overrides of the provider, the model id and `supportedUrls`; no member takes an error.
- `createJsonErrorResponseHandler({ errorToMessage })` of `@ai-sdk/provider-utils` belongs to a provider's HTTP layer: it reads an error response body into an `APICallError`, and a host cannot give it to a provider it did not write.
- `onError` of `streamText` observes an error of the stream and changes nothing that the caller reads.
- No stream helper of `ai` or `@ai-sdk/provider-utils` maps the error of a source stream. `ai` normalizes a stream's error into a `StreamProviderError` inside `streamText` (`normalizeStreamProviderError`, not exported), which a host cannot hook.

No leading library names this decorator; the name is a coinage of the catalog.

## Decision

1. `errorTranslationMiddleware({ translate })` is a `LanguageModelV4Middleware`. It gives the caller `translate(error)` in place of each failure of the call, by three paths:
   - **A rejection.** When `doGenerate` or `doStream` rejects, the call rejects with `translate(error)`.
   - **An `error` part.** Each `error` part reaches the caller as an `error` part whose `error` is `translate(error)`, with the other fields of the part kept.
   - **A failed read of the stream.** When a read of the model's stream rejects (its source's `pull` rejects or it calls `controller.error`), the stream that the caller reads errors with `translate(error)`. A `TransformStream` never sees an error of its source: `pipeThrough` errors the output with the source's error and calls no hook. So the middleware gives the caller its own `ReadableStream` that reads the model's stream: one read for each `pull`, so the caller's backpressure reaches the model's stream, and its `cancel` cancels the model's stream with the caller's reason.
2. **Every other part and result passes unchanged.** A call that does not fail never calls `translate`.
3. **A failure once the call's own signal aborted passes untranslated.** `params.abortSignal` is the signal that the AI SDK gives the model, which aborts with the caller's `abortSignal`. When it has aborted, the error is the abort's reason (or the provider's report of the abort), and the caller who aborted expects that reason back, as `timeoutMiddleware` gives it back (ADR 0015). A host's `translate` never sees a caller's abort.
4. **A `translate` that throws gives its thrown error in place of its result.** The call rejects with the thrown error, and an `error` part carries it, and the stream goes on to its next part. This is what a `catch` block that throws does, and what a `.catch(translate)` on a promise does: the newest error wins. The AI SDK does the same with a host function that maps a failure: when `experimental_repairToolCall` throws, `generateText` fails with a `ToolCallRepairError` whose `cause` is the thrown error (`ai` 7.1.3 `dist/default-stop-condition-*.js`, the `catch (repairError)` of `parseToolCall`). The AI SDK swallows the errors of its `notify` callbacks, but those observe an event; `translate` gives the error that the caller gets, so a fault in it must reach the caller. Keeping the original error would hide the host's bug behind a failure the host meant to reword. In the stream, a `translate` that throws inside the `TransformStream` would error the whole stream and drop the parts after the `error` part, so the middleware catches the throw and puts the thrown error into the part. A failed read errors the stream with the thrown error.
5. **Language models only (Q6).** Only a language stream reports a failure as a part of a result that already started. The call of every other kind (embedding, reranking, decision, image, speech, transcription) fails only by a rejection, which a `try`/`catch` around the call translates in one line, so a decorator there adds an export for no knowledge.

## How it composes

- The AI SDK's retries call the wrapped model again, so they see the translated error. `generateText` and `streamText` retry an `APICallError` (or a `GatewayError`) whose `isRetryable` is `true` (`ai` 7.1.3, `shouldRetry` of `retryWithExponentialBackoffRespectingRetryHeaders`); a `translate` that should keep a failure retryable gives back such an error, or the error itself.
- A middleware outside it sees the translated error, and one inside it the provider's own.

## Considered Options

- **Translate only the rejections**, as text2sql's copy does. The `error` parts of a started stream reach the caller untranslated; that miss is the reason this decorator is here.
- **Keep the original error when `translate` throws.** The host's bug is hidden, and the caller gets an error the host meant to reword.
- **Translate a caller's abort too.** A host that maps every unknown error to "the provider failed" would turn the caller's own stop into a failure.
- **A decorator for every kind.** Six exports, each a `try`/`catch` of one call.

## Consequences

- text2sql can replace `translateFailures` with this middleware, and gains the translation of its `error` parts. text2sql is inactive; the switch waits for Ezz's word.

## Confirmation

- `src/error-translation.test.ts`, through `generateText` and `streamText` over `MockLanguageModelV4`: a rejected `doGenerate`, a rejected `doStream`, an `error` part and a failed read of the stream each reach the caller as `translate`'s result, and as `translate`'s thrown error when it throws; an `error` part whose `translate` throws stays a part and the parts after it arrive; a call that does not fail gives its text and every stream part unchanged, without calling `translate`; a failure after the caller's abort rejects with the caller's reason, and `translate` is not called; the parts before a failed read arrive unchanged; a failed read after the caller's abort ends the stream with an `abort` part, and `translate` is not called; the AI SDK's cancel of the stream on the caller's abort reaches the model's stream.
- `src/package.test.ts`: the root exports `errorTranslationMiddleware`.
- Mutations: 15 mutants of `src/error-translation.ts`, one for each claim, run with `mutate.mjs` of the write-test skill on 2026-12-14: 15 CAUGHT.
