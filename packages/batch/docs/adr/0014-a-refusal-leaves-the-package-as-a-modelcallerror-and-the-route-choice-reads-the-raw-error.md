# A refusal leaves the package as a ModelCallError, and the route choice reads the raw error

Changed on 2026-12-30 (#12040): the two classes named `Unsent` in the table below are `UnsentBatchRequestError` (`src/anthropic/anthropic-token-counter.ts`) and `UnsentChatRequestError` (`src/openrouter/openrouter-batch.ts`), because each class of a package has a name of its own. Both have the brand of the package. They are still not operational, and still never leave it.

Changed on 2026-12-28 (#11710, model-middleware 991b04353): "A bug passes as it is" has one exception more. `modelCallError` gives `no-answer` for a `TypeError` that has one of the codes `EAI_AGAIN`, `ENOTFOUND`, `ENETUNREACH` or `EHOSTUNREACH` on itself, as the `fetch` of Bun throws it for a host that was not found or not reached. So such an error leaves the package as a `ModelCallError`, where it was the raw `TypeError`. Every other `TypeError` still passes as it is.

Changed on 2026-12-25 (#10290) for one question: "`kind` decides nothing here" has one exception. `LocalCall` asks `keyRefused` (`src/key-refused.ts`) whether a call failed for its key: the `kind` is `not-configured`, or it is `refused` with the status 401. Then the call gives no failed result, and the send stops ([ADR 0017](./0017-a-local-batch-gives-every-answer-to-its-reader-before-its-error-and-the-readers-pace-holds-its-calls-back.md)). The reason for the rule below is that `no-answer` and `refused` do not say whether a batch started. This is another question, and these two answers leave no doubt about it. The `kind` is read and not the raw error, because in production the AI SDK replaces a bare 401 of the AI Gateway by an error with no status, which `modelCallError` knows by its name. So the last consequence below no longer holds for a missing or refused key. The next route, a retry and whether a batch may exist still do not read `kind`.

Changed on 2026-12-25 (#10690, model-middleware ddcf9e48c): an answer of another shape gives an `APICallError` with its status, which is not retryable. It is a `ModelCallError` (a refusal with no status) only when its 2xx body has an `error` that is not empty. An answer that cannot be read and has no such `error` is still no `ModelCallError`.

Changed on 2026-12-25 (#10167): a call of `LocalBatch` that the AI SDK sent again is judged by its last error, the `lastError` of the `RetryError`, and not by the `RetryError`; of a `RetryError` under a `RetryError`, as a model with retries of its own gives, it is the last error of the lowest one (#10638). So a 429 that outlives the retries is a failed result with `statusCode` 429, a `TypeError` in a later attempt stops the batch as the same object, and a `NoObjectGeneratedError` that a model throws in a later attempt keeps its text, usage and cost. Before, all three were a failed result of the type `AI_RetryError` with no status. The `reason` of the `RetryError` does not decide: `maxRetriesExceeded` also ends a call whose last attempt threw a `TypeError`. The other errors of a call keep the rules of [ADR 0003](./0003-both-batches-give-the-ai-sdks-batch-item.md).

Changed on 2026-12-25 (#10265) by [ADR 0015](./0015-an-error-leaves-the-package-through-one-exit-and-an-ai-sdk-error-that-is-no-failed-model-call-leaves-as-a-batchsdkerror.md): the exit is one function, `leaving(error, signal)`, in place of each `modelCallError(error) ?? error`. An error of the AI SDK that is no failed model call leaves as a `BatchSdkError`, not as it is. `LocalBatch.send` has the exit too. The route choice still reads the raw error.

Status: Accepted 2026-12-24 (backlog #10151, and #10264 for the requests of `OpenRouterBatch` and `AnthropicTokenCounter`).

Decision-makers: the capricious session 769dd6c7, from the research for #10152 and from the review of #10038, which found the conflict in the first design. The agent that built #10151 chose the marks, the fields of `NoRouteStartedError` and the one exit of `send`. Ezz chose how far the redesign of failures a person can fix goes: "All six steps". On 2026-12-25 he chose the AI SDK's request helpers over our own `fetch` code, with their messages: "Yes, reason fixed once".

A provider's refusal left this package as the AI SDK's raw error: an `APICallError`, a `LoadAPIKeyError`, or an `AggregateError` of them. An `APICallError` holds the request body, and Node prints every field of an uncaught error, so the prompts of a batch reached the terminal. A host also had to know the classes of the AI SDK to tell a refused batch from a bug.

`modelCallError` of `@zukhruf/model-middleware/calls` gives one owned error for a failed model call, with the status and the provider's words and no request ([its ADR 0030](../../../model-middleware/docs/adr/0030-a-failed-model-call-is-one-owned-error-with-a-kind-that-the-caller-makes-outside-the-call.md)). `brandOperational` of `@zukhruf/errors` marks a class whose error a person can fix, and `report` then gives a host its message ([its ADR 0006](../../../errors/docs/adr/0006-a-class-says-that-a-person-can-fix-its-error-and-report-gives-a-host-the-message-or-the-stack-text.md)).

The first design also chose the next route by the `kind` of that error. That is wrong for a start. A refused connection and a socket that dropped after the body are both `no-answer`, and a 404 and a 500 are both `refused`. Only the first of each pair proves that no batch exists ([ADR 0013](./0013-a-start-is-saved-before-its-provider-is-asked-and-an-unknown-start-is-never-sent-again.md)), so a route chosen by `kind` would start a second paid batch while the first may run.

## Decision

Inside the package an error stays raw, and `nothingStarted` reads it. It becomes a `ModelCallError` only where it leaves: `modelCallError(error) ?? error`.

- **`kind` decides nothing here.** Not the next route, not a retry, not whether a batch may exist. It is for the person who reads the error.
- **The places where an error leaves.** `ProviderBatch.send` has one exit for each failed start, status check and read of the results. A `Refusal` that a `Sending` gets, the `error` and `message` of the `refused` event, and the first error of the `AggregateError` for an entry that could not be removed hold the same `ModelCallError`. The token count of an `estimate` has its own exit, for `ProviderBatch` and `LocalBatch`.
- **The event keeps `statusCode`**, read from the raw error: the `ModelCallError` of an empty 200 has none.
- **A bug passes as it is.** `modelCallError` gives `undefined` for a `TypeError`, an abort or an answer that cannot be read.
- **A batch API and a token counter keep the AI SDK's errors.** They are the inputs of the package: the AI SDK's retry and `nothingStarted` need the raw error. So `OpenRouterBatch` and `AnthropicTokenCounter` send with `getFromApi` and `postToApi` of `@ai-sdk/provider-utils`, the helpers of the AI SDK's own providers, and hold no `fetch` error code of their own.
- **What the package relies on in those helpers** (5.0.92):
  - A connection that fails before the answer gives an `APICallError` with no status and the reason as its `cause`. `nothingStarted` reads the code there.
  - An answer that breaks off gives an `APICallError` that keeps its status. So a start whose 202 broke off is unknown, and one whose 4xx (but 408 and 409), 503 or 529 broke off proves that nothing started: the status alone is the proof (ADR 0013).
  - Both are retryable, and the helpers ask once. The AI SDK asks a lost status check, or a lost call that opens the results, up to 3 times. It has no retry once the results stream, so a later page of `OpenRouterBatch` is asked once: the send rejects, the file keeps the batch, and a rerun reads the results again. `startBatch` has no retry, so a start is sent once.
  - An answer of another shape gives an `APICallError` with its status, which is not retryable and is no `ModelCallError`.
  - A `TypeError` of another message than "fetch failed" and with no network code passes as it is.
- **These two put no request on their errors.** The helpers copy `body.values` to an error as its `requestBodyValues`, and a host that gives these two to the AI SDK itself gets the raw error. So both give `values: undefined`. `postJsonToApi` always gives the whole body, so the counter does not use it.
- **`NoRouteStartedError` replaces the `AggregateError` of `Failover`.** Its `refusals` hold the provider, the model and the message of each route, in route order, and its message joins them. It holds no error: `nothingStarted` also accepts `InvalidPromptError` and `InvalidArgumentError`, which hold the request and are no `ModelCallError`.
- **The classes that a person can fix are marked:**

  | Class                 | Marked | Why                                                                                                                   |
  | --------------------- | ------ | --------------------------------------------------------------------------------------------------------------------- |
  | `BatchMismatchError`  | yes    | The file is of another send. A person gives another path, or sends what the file was started with.                    |
  | `UnknownStartError`   | yes    | An answer was lost. A person looks in the provider's list and corrects the file.                                      |
  | `NoRouteStartedError` | yes    | Each provider said no. A person fixes the key, the quota, the model or the route's settings, which the message names. |
  | `UnknownPriceError`   | yes    | genai-prices has no price for the model. A person names another model, or moves to a newer genai-prices.              |
  | `Unsent` (two)        | no     | It carries a request inside the package and is always caught there.                                                   |

## Considered Options

- **A class of this package for a refusal.** A host would do the same with it as with `ModelCallError`, so it would be a second name for one thing.
- **The route choice reads `kind`.** It starts a second paid batch, as above.
- **`NoRouteStartedError` holds the errors.** An `InvalidPromptError` in it would bring the request back to the terminal.
- **`NoRouteStartedError` without a mark, so that each refusal decides.** A route whose request the AI SDK refuses to build would make the whole error unexpected, and a person would read a stack in place of the reason of each route.
- **A `catch` at each call of the AI SDK.** A new call could miss it.
- **Our own `fetch` with a copy of the AI SDK's `handleFetchError`**, which `@ai-sdk/provider-utils` does not export. A review found four faults in the first copy, and the exported helpers around that function do the whole call.

## Consequences

- A host that tested `APICallError`, `LoadAPIKeyError` or `AggregateError` around `send` or `estimate` tests `ModelCallError` or `NoRouteStartedError`, or only prints `report(error)`.
- The `message` of a `refused` event now begins with "The model call failed with HTTP 404: ". A host that printed `statusCode` before it prints the status twice.
- The package depends on `@zukhruf/model-middleware` and `@zukhruf/errors`. Neither depends on this package.
- An error of the AI SDK that is no failed model call holds the request or the answer, and `report` prints the answer from the message of its cause. ADR 0015 (#10265) closes this: none leaves the package.
- Still open: a connection that breaks while the results of `@ai-sdk/anthropic` stream leaves as Node's `TypeError: terminated`. The AI SDK gives it no `APICallError`, and `modelCallError` does not know it. It holds no request, and the file keeps the batch.
- The messages of a lost connection are the AI SDK's: "Cannot connect to API: other side closed", and "Failed to process successful response" for an answer that broke off. They do not name OpenRouter or Anthropic. For a host with two addresses the AI SDK gives no reason; `modelCallError` adds it.
- Still open: the two errors of a file that could not be saved have no class and no mark, so `report` gives their stack text.
- `LocalBatch.send` keeps its results: a failed call is that request's failed result (#10167).

## Confirmation

`src/start-record.test.ts` drives `send` and `estimate` with `@ai-sdk/anthropic` against a local server and with fake batch APIs. A 401, a 500, a dropped socket, a missing key and a refused connection of `OpenRouterBatch` reject with a `ModelCallError`, and the text of the whole error, hidden fields and causes too, does not have the prompt. A `TypeError` in a start rejects as the same object. A refused status check, read of results and token count do the same as a refused start. `report` is operational for each marked class. 14 of the first 15 new tests failed before the change; the one for the `TypeError` guards what was already true. One parameterized test drives a start of `OpenRouterBatch` through 401, 404, 408, 409, 429, 500, 503, 529, a 202 that cannot be read, and a 202 and a 404 whose body breaks: the outcome, one call, whether the next route starts, and no request or key on any error. A connection that breaks before or in the answer of `OpenRouterBatch` and of `AnthropicTokenCounter`, a count that cannot be read, a host with two addresses, and a `TypeError` of another message from `fetch` have their own tests; `src/openrouter/openrouter-batch.test.ts` counts the calls of a lost status check, a lost read of the results and the start. The tests of ADR 0013 on which error starts the next route have the same outcomes; only the expected text of two `refused` events and the class of the refusal in the `AggregateError` changed.
