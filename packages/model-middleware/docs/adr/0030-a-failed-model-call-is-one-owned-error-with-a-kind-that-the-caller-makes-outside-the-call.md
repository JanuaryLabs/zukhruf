# A failed model call is one owned error with a kind, that the caller makes outside the call

Status: Accepted 2026-12-24 (backlog #10152).

Amended on 2026-12-25 (#10264): a `no-answer` names its reason when the AI SDK leaves it out. This is a gap of `@ai-sdk/provider-utils` 5.0.92. `handleFetchError` ends its message with the message of the cause (`Cannot connect to API: ${cause.message}`, `dist/index.js:634`, and with the thrown error's message at line 655) and does not look whether that is empty. It is empty when a host has more than one address, such as `localhost`, and none answers: Node gives an `AggregateError` with no message (`lib/net.js:1492`, Node 26.15). The place for the fix is `handleFetchError`. Until then `modelCallError` adds the reason once, for every provider:

- The reason is the messages of the `AggregateError`'s members, which are Node's own words for one address: `connect ECONNREFUSED ::1:4000, connect ECONNREFUSED 127.0.0.1:4000`. For another cause with an empty message it is the cause's `code`, and with no code it is `no reason given`: line 634 takes any cause that a host's `fetch` gives.
- A host name, an address and a port are no secret, so the message may hold them. A URL can hold a key in its query, so the `url` of the `APICallError` is not read. The mask and the limit of 400 characters apply to the added text too.
- A message that has a reason, as with one address, stays as the AI SDK wrote it.
- Not used: `getErrorMessage` of `@ai-sdk/provider` gives `AggregateError` for this cause, and `getSystemErrorMessage` of `node:util` takes an `errno`, which the `AggregateError` does not have, and names no address.

Decision-makers: the capricious session 769dd6c7, from its research of 2026-12-24 on the errors of the AI SDK. The agent that built #10152 chose the rules for the gateway from the source of the AI SDK. Ezz chose how far the redesign of failures a person can fix goes: "All six steps".

A model call can fail in a way that a person can fix: a missing key, a spent quota, a wrong model name, a lost network. A host then prints one line. Any other failure is a bug or an unusable answer, and a host needs its stack. The AI SDK has no single class for the first group. The research found 13 places in 7 repositories that each keep their own list of its classes, and the lists differ.

The facts below are of `ai` 7.1.5, `@ai-sdk/provider` 4.0.40 and `@ai-sdk/gateway` 4.0.167:

- An `APICallError` holds the request body, the response body, the headers and the URL beside its message. `inspect` of it prints the prompt.
- The retry gives a `RetryError`. Its reason `maxRetriesExceeded` does not say that the last failure was retryable: the count is checked before the error (`provider-utils/src/retry-with-exponential-backoff.ts:101`). A `TypeError` after two 429s has that reason.
- The retry sends a call again only for an error of the AI SDK that is retryable (`ai/src/util/retry-with-exponential-backoff.ts:73`).
- A `GatewayError` is not an `AISDKError`, and `ai` does not export it. It always has a status, also when no server answered: 401 with no key (`gateway-provider.ts:462`), 408 for a timeout of its own, and 500 for a lost network or a bug in `fetch` (`as-gateway-error.ts`).
- An error that a provider sends inside its stream becomes a `StreamProviderError`, "Error reported by a provider after a model response stream has started" (`ai/src/error/stream-provider-error.ts`). Its status is "when supplied by or inferable from the provider error metadata", so `{ message, type: 'invalid_request_error' }` gives none (`ai/src/prompt/normalize-stream-provider-error.ts`).
- `streamText` gives a failure in two ways. For a refused call, and for an error that the provider sends inside its stream, the error is in the `error` part of `stream` and in `onError`, whose default prints the raw error (`stream-text.ts:989`). Nothing is thrown: `textStream` ends, and `text` rejects with a `NoOutputGeneratedError` with no cause (`ai/src/generate-text/stream-text.ts:1989`) or resolves with the text that came. When the connection breaks in the stream, reading `stream`, `textStream` or `text` throws the raw error, there is no `error` part, and `onError` is not called.
- `generateText` and its siblings replace a `GatewayAuthenticationError` by an error with only a name (`ai/src/prompt/wrap-gateway-error.ts`).

## Decision

1. `modelCallError(error: unknown)` of `/calls` gives a `ModelCallError`, or `undefined` when the error is no failed model call. A caller writes `throw modelCallError(error) ?? error`.
2. `ModelCallError` is one class, marked operational with `brandOperational` of `@zukhruf/errors` ([ADR 0006](../../../errors/docs/adr/0006-a-class-says-that-a-person-can-fix-its-error-and-report-gives-a-host-the-message-or-the-stack-text.md)). Its `failure` is a union: `not-configured`, `no-such-model` with the model id, `refused` with `statusCode: number | undefined`, and `no-answer`. Only `refused` has a status, so no other kind can hold one. An error inside a stream can have no status. The provider did answer, so that is no `no-answer`, and a status for it would be invented: it is `refused` with `undefined`. The field is required, so the maker must say that there is none.
3. **Known key shapes are masked in its message, and it holds nothing else.** The message is the status and the provider's words, under the message rule below. The class takes no `cause`, because the cause holds the request, and a printer that walks causes would print it.
4. **The caller uses it outside the call. It is not a middleware.** A middleware runs inside the retry, which does not send a call again for an error that it does not know.
5. **A `RetryError` is judged by its `lastError`**, never by its `reason`.
6. **A class of the AI SDK is found with its `isInstance`**, not with `instanceof`. `isInstance` reads a `Symbol.for` marker, so it finds an error of another copy, such as the copy that `@openrouter/ai-sdk-provider` bundles.

| Error                                                                                                                                                                                                                                   | Result                        |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `LoadAPIKeyError`, `LoadSettingError`                                                                                                                                                                                                   | `not-configured`              |
| `NoSuchModelError`, `NoSuchProviderError`                                                                                                                                                                                               | `no-such-model`               |
| `StreamProviderError` with no status                                                                                                                                                                                                    | `refused`, status `undefined` |
| `APICallError` with status 408 whose `cause` is a `TimeoutError`: a timeout middleware of this package made it ([ADR 0015](./0015-a-timeout-middleware-bounds-one-attempt-and-rejects-with-a-retryable-408.md)), and no server answered | `no-answer`                   |
| Any other `APICallError`, and a `StreamProviderError`, with a status of 400 or more                                                                                                                                                     | `refused`                     |
| `APICallError` with no status, or with a lower one that is retryable (the connection broke in the body), has an empty `responseBody`, or has an `EmptyResponseBodyError` as its cause                                                   | `no-answer`                   |
| Any other `APICallError` with a lower status: an answer that the AI SDK cannot read                                                                                                                                                     | `undefined`                   |
| `GatewayResponseError`                                                                                                                                                                                                                  | the result of its `cause`     |
| `GatewayAuthenticationError` whose `cause` is a `LoadAPIKeyError` or the `VercelOidcTokenError` of `@vercel/oidc`: no key. Also the error that replaces it                                                                              | `not-configured`              |
| `GatewayAuthenticationError` with another `cause` that is no `APICallError`: the host's `apiKey` function threw it                                                                                                                      | the result of its `cause`     |
| `GatewayTimeoutError`                                                                                                                                                                                                                   | `no-answer`                   |
| Any other `GatewayError` with a status of 400 or more                                                                                                                                                                                   | `refused`                     |
| `ModelCallError`                                                                                                                                                                                                                        | itself                        |
| A bug of the caller, an answer of the model (`NoObjectGeneratedError`, `TypeValidationError`), an abort, any other value                                                                                                                | `undefined`                   |

**The message rule: the message is the status and the provider's words on one line of at most 400 characters, with each known key shape replaced by `[redacted]`, and never a page or a long response body.**

- The constructor of `ModelCallError` masks and cuts, so a message that a host gives obeys it too. The mask is before the cut, because a cut key has no known shape.
- The mask reads the shape of a key, at every status. The words are the only place that says what to fix ("Your credit balance is too low"), and one real message holds a whole key: Google's 403 `Permission denied: Consumer 'api_key:<the key>' has been suspended.` ([model-backends#49](https://github.com/grffn9/model-backends/issues/49), [firebase-ios-sdk#13968](https://github.com/firebase/firebase-ios-sdk/issues/13968)). `@openrouter/ai-sdk-provider` passes it on.
- The other messages that the review read hold no whole key. OpenAI's 401 and the LiteLLM proxy's 401 hold a key that they masked; the 401 of Anthropic, the 401 of OpenRouter and the 400 of Google hold none.
- The first shapes are those of LiteLLM, which masks in its exception mapping too ([secret_redaction.py](https://raw.githubusercontent.com/BerriAI/litellm/main/litellm/litellm_core_utils/secret_redaction.py)), without its labels for passwords, databases and private keys. The prefixes of other providers are added, with 16 or more characters after them. The OpenAI SDK and LangChain JS keep the message as it is.
- A run of 32 or more letters and digits that holds a digit is masked with no prefix. Azure, Mistral, Cohere and Together give bare keys, so the mask does not depend on a list of brands for most keys. A run after `req_` or after the words `request id`, with or without a colon and in any case, stays: OpenAI asks the person to quote that id, and the error holds it nowhere else.
- The mask does not make the message safe by construction. Its text is a third party's, and no type says that it holds no key.
- `extractRawMessage` of `@openrouter/ai-sdk-provider` 3.1.0 gives `metadata.raw`, the body of the upstream, as the message when it is not JSON. A `raw` that is one line of at most 200 characters, holds no `<` and does not start with `{` or `[` stays: it is a reason, such as "m is temporarily rate-limited upstream", and the same words in JSON stay too. For any other `raw`, OpenRouter's own `message` takes its place. The mask and the 400 characters still apply. Words that hold `responseBody` or an HTML page are dropped.

`@ai-sdk/gateway` becomes a dependency, for the marker of its classes. It installs nothing new: `ai` depends on it.

## Considered Options

- **A class for each cause**, as the OpenAI SDK, the Anthropic SDK, LiteLLM and Vercel's gateway do (4 of the 8 tools read). This is the majority. It lost because a class earns its place when a catch does something else for it. The 13 places print the failure or read the status. `kind` says what a person reads about the failure. It does not say whether another route may start: a refused connection and a socket that dropped after the body are both `no-answer`, and only the first proves that nothing started. `@zukhruf/batch` answers that question itself, on the raw error, with its `nothingStarted`.
- **A predicate**, as `should_retry` of inspect_ai. Each caller would still choose which text is safe to print, and that choice is the hard part.
- **A code on the provider's own error**, as LangChain JS. The error keeps the request and the response, so a host still cannot print it.
- **A middleware that throws the class.** Probed: a 429 was sent once, not three times. `errorTranslationMiddleware` stays for a host that wants its own words inside the call ([ADR 0024](./0024-an-error-translation-middleware-maps-a-rejection-and-an-error-part-of-a-language-call.md)).
- **A subclass of `APICallError`**, which keeps the retries. It must hold the request body and the URL.
- **No words for a 401 or a 403.** It loses "invalid x-api-key", "no access to this model" and "country not supported". It does not make the message safe either, because a 400 or a 500 can repeat a key too.
- **A fifth kind, `refused-without-status`**, which this change had until its second review. It splits one concept: the provider refused, and a caller does the same thing, print its words. `failure.kind === 'refused'` then misses a refusal inside a stream. "The provider gave no status" is a real state of a refusal and not filler, and it is the AI SDK's own shape (`StreamProviderError.statusCode?`). `failure.statusCode === 429` works as it is with `undefined`, and every switch keeps four kinds.
- **A stream transform for `experimental_transform` of `streamText`**, which errors the stream with the `ModelCallError`. It runs after the retries, so it is not the mistake of the middleware. It lost because it does not see an error of its source, so for a broken connection the raw error still comes out. It also stops `onError`, the option is experimental, and no host in the packages or the apps would use it. One `catch` around the loop covers every case.
- **The function in `@zukhruf/errors`.** That package has no dependencies, and this would add `ai`.

## Consequences

- There is no `retryable` field. A retry, and the start of another route, are decided on the raw error, before this function.
- A 400 can also be a bug of the caller. The status cannot tell, so it is `refused`.
- `generateText` gives the same error for a gateway with no key and for one with a wrong key, so both are `not-configured` there. `embed` keeps the difference: a wrong key is `refused` with 401.
- A key of a shape that the mask does not know, with no label before it, passes. So does a part of a prompt that the provider repeats, at most 400 characters of it.
- A bare id of 32 or more letters and digits is masked too, such as a trace id. A model id, a UUID, a shorter id, and a request id of any length after `req_` or the words `request id` stay.
- The text of an OpenRouter upstream is lost when it is a page, JSON with no message in it, more than one line or longer than 200 characters. The status and the name of the upstream stay.
- A caller of `streamText` reads `stream`, throws the error of an `error` part, and calls `modelCallError` in one `catch` around the loop. That covers both ways. A caller of `textStream` or `text` needs `onError` and a `catch`.
- A key that contains a newline fails in `fetch` with a `TypeError` that holds the key. That is no failed model call, so this function gives `undefined`, and the text is for `report` to handle.
- The packages that keep a list today to print a failure move to this function in #10151. `@zukhruf/batch` keeps its own check of the raw error for the choice of a route.

## Confirmation

- `src/calls/model-call-error.test.ts`: each row of the table, built with the AI SDK's own classes or thrown by its own calls over a `fetch` that a test gives. For each `ModelCallError` of a constructed error, `report` is operational, and no field of the source is found by a walk of its own properties or by `inspect`. Red before the function: 22 of 32 failed.
- `src/package.test.ts`: `generateText` with a gateway that has no key, in a process with `NODE_ENV=production` and in one with `development`.
- The review of 2026-12-24 found six defects. Their tests in the same file were red first: 19 of 104 failed. 18 mutants of the new rules, 18 caught.
- The second review of 2026-12-24 found seven more. Their tests in the same file: 25 of 142 failed on the code before, and the test of a broken connection failed on the loop that the README had. 42 mutants of the rules it touched, 42 caught.
- Before the review: 17 mutants of `src/calls/model-call-error.ts` on 2026-12-24, 17 caught.
- Probe of 2026-12-24 over a `MockLanguageModelV4` that answers 429: `modelCallError` in `errorTranslationMiddleware` gave 1 request, and outside `generateText` 3.
- Amendment of 2026-12-25: `src/calls/model-call-error.test.ts` has a host with two addresses and one with one, both with the error of Node's own `connect`, a cause with a code only, one with neither, and a key in the added text. Red before the change: 4 of 106 failed. 5 mutants, 5 caught.
- Sources: [openai-node error.ts](https://raw.githubusercontent.com/openai/openai-node/master/src/core/error.ts), [anthropic-sdk error.ts](https://raw.githubusercontent.com/anthropics/anthropic-sdk-typescript/main/src/core/error.ts), [LiteLLM exceptions.py](https://raw.githubusercontent.com/BerriAI/litellm/main/litellm/exceptions.py), [gateway-error.ts](https://raw.githubusercontent.com/vercel/ai/main/packages/gateway/src/errors/gateway-error.ts), [inspect_ai _model.py](https://raw.githubusercontent.com/UKGovernmentBEIS/inspect_ai/main/src/inspect_ai/model/_model.py), [LangChain JS errors](https://raw.githubusercontent.com/langchain-ai/langchainjs/main/libs/langchain-core/src/errors/index.ts).
