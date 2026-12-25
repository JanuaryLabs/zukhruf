# Both batches give the AI SDK's batch item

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
