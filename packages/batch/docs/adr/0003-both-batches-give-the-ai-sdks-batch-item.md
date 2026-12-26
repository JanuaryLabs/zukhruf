# Both batches give the AI SDK's batch item

Changed on 2026-12-26 (#10660), by a subagent of a capricious session, after the go of Ezz on the public shape on that day (condition #5599): a succeeded item has a `cost` or a `costError`, in the form of the AI SDK's `output` and `outputError`. A reply with a usage whose cost is not known is paid and has its text, so it is `succeeded`, with that text, its usage and its output, and the other requests go on. This holds for both batches. `failed` would say that nothing was paid, and a cost of 0 would say that the reply was free. [ADR 0009](./0009-a-batch-prices-each-succeeded-result-with-genai-prices.md) says when a cost is not known. The second consequence below does not hold for an error of the pricing of a reply.

Changed on 2026-12-25 (#10290): a missing key, a missing setting and a 401 are AI SDK errors of a call that stop a local batch, and are no `failed` result. The key belongs to the provider and not to a request, so each request after it would fail in the same way: 20 requests with a refused key made 20 calls and gave 20 `failed` results. A provider batch with that key is refused at its start. The row "Throws another AI SDK error" of the table and both consequences now hold for every other error. A 402, a 403, a 404, a 429 and a 5xx of a direct provider still fail their request alone, because each can be about one request, one model or one moment: OpenRouter gives a 402 for one request with a high `max_tokens` ([its blog](https://openrouter.ai/blog/tutorials/llm-cost-per-customer/)), and a 403 for one flagged prompt ([its errors](https://openrouter.ai/docs/api-reference/errors)). Any refusal of the AI Gateway still stops the send (#10167). [ADR 0017](./0017-a-local-batch-gives-every-answer-to-its-reader-before-its-error-and-the-readers-pace-holds-its-calls-back.md) says how the batch stops. The `provider` of a `LocalBatch` is taken as one key: with a registry of several providers, a refused key of one provider stops the requests of the others too, so give each provider its own `LocalBatch`.

Changed on 2026-12-25 (#10660), by a subagent of the capricious session 769dd6c7: any error that the `Output` throws while it parses a reply is that request's `outputError`, also a `TypeError`. `parseBatchOutput` of the AI SDK catches every error there too (`ai` 7.1.5, `src/batch/batch.ts`, lines 664 to 687), so a provider batch already gave it. Before, a `TypeError` of a host's own `Output` stopped a local batch, and an AI SDK error of it gave a `failed` result; both lost the paid text. The last row of the table and the second consequence now hold for an error of the call, not for one of the parse. A reply that does not fit the output also keeps its `response`, `rawFinishReason`, `providerMetadata` and all its `content`, such as reasoning, and a parse that gives `null` is an `output`, as in a provider batch. The `message` of an `outputError` that comes from an error of the host's own `Output` is that error's own message and is not masked, as in a provider batch, so it can hold a key that the error quotes; masking it for both batches belongs to #10684.

Changed on 2026-12-25 (#10638): the `message` of a `failed` item is the message that a rejection with the same error has ([ADR 0015](./0015-an-error-leaves-the-package-through-one-exit-and-an-ai-sdk-error-that-is-no-failed-model-call-leaves-as-a-batchsdkerror.md)). A failed model call gives that of its `ModelCallError`, and no longer the error's own. The `type` and the `statusCode` are still those of the error, which is the last error of every `RetryError` in the chain, not of the first one only.

Changed on 2026-12-25 (#10289): a call that a defect or an abort cut gives no result, also when the AI SDK throws an error of its own for it, such as an `APICallError` with the status 200 ([ADR 0017](./0017-a-local-batch-gives-every-answer-to-its-reader-before-its-error-and-the-readers-pace-holds-its-calls-back.md)).

Changed on 2026-12-25 (#10167): after the AI SDK's retries, the table below reads the last error of the call, not the `RetryError` ([ADR 0014](./0014-a-refusal-leaves-the-package-as-a-modelcallerror-and-the-route-choice-reads-the-raw-error.md)).

Status: accepted by Ezz on 2026-12-09 (#7713).

A succeeded item now also carries its `cost`, from genai-prices ([ADR 0009](./0009-a-batch-prices-each-succeeded-result-with-genai-prices.md)).

A local batch calls `generateText`, which throws `NoObjectGeneratedError` for the whole call when the reply does not fit the output. A provider batch reads its results with `getBatchResults`, which gives such a reply as `succeeded` with an `outputError`, and keeps its text and usage (`parseBatchOutput` in `ai` 7.1.3: "Failures are reported as `outputError` so that one malformed item does not affect the rest of the batch or discard the item's text and usage").

## Decision

`LocalBatch` gives what a provider batch gives for the same reply:

| The call                                                               | The result                                                       |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Gives an output                                                        | `succeeded` with `output`                                        |
| Throws `NoObjectGeneratedError` with its text, usage and finish reason | `succeeded` with `outputError`, its text and usage               |
| Gives no output (`NoOutputGeneratedError`)                             | `succeeded` with `outputError`                                   |
| Throws another AI SDK error                                            | `failed` with `error`, and the `statusCode` of an `APICallError` |
| Throws an error that is not an AI SDK error                            | The batch stops with it                                          |

The probe of 2026-12-09 gave `AI_NoObjectGeneratedError` as the `outputError` type of the same malformed reply through both batches.

## Consequences

- One failed request never stops the others, in either batch.
- A defect in the caller's code, such as a `TypeError`, still stops the batch: only the errors of the AI SDK are results.
