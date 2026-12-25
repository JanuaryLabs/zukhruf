# OpenRouter's Batch API is a batch API of this package

Changed on 2026-12-25 (#10265) by [ADR 0015](./0015-an-error-leaves-the-package-through-one-exit-and-an-ai-sdk-error-that-is-no-failed-model-call-leaves-as-a-batchsdkerror.md): a send rejects with a `BatchSdkError` where this record says `InvalidArgumentError`, with the same message. A `completed` batch with no rows rejects with a plain `Error` that names the batch, in place of `InvalidResponseDataError`, whose `data` nothing read.

Changed on 2026-12-17 (#9062) by [ADR 0012](./0012-a-stalled-batch-fails-over-to-the-next-route-and-races-the-stalled-one.md): a batch that ended as `failed`, `expired` or `cancelled` with an empty first page gives an empty stream, no longer a rejection; `ProviderBatch` passes those requests to the next route, or gives each a `failed` result with the batch's status and error message. A `completed` batch with no rows still rejects with `InvalidResponseDataError`. `OpenRouterBatch` is given to a `Route` as its `api`.

Changed on 2026-12-15 (#8232, 9fd83767) for the routing decision below: `provider` is `{ only?, allow_fallbacks? }`, with `only` optional, as OpenRouter's Batch API takes it. The batch rejects every other sync routing preference, `zdr` and `data_collection` included (OpenRouter's batch quickstart, "Choose a provider"), so a batch gets zero data retention from the account's privacy settings or from an API key whose guardrail enforces it, not from routing. Since #8510, `doStartBatch` refuses, with `InvalidArgumentError` and before any call, a request whose body carries a `provider`, because OpenRouter's Batch API ignores a provider inside a request body ("A provider field inside a request body does not pin the batch."), and a request's `zdr: true` would otherwise pass and do nothing. The rest of the decision stands.

Status: accepted by Ezz on 2026-12-12 (#7991).

Decision-makers: Ezz approved the API on 2026-12-12 (#7991 in retrieval-eval): `new OpenRouterBatch({ apiKey?, baseURL?, provider? })` from `@zukhruf/batch/openrouter`, given to `ProviderBatch` as its `provider`.

retrieval-eval's judge grades SciFact's pairs with DeepSeek V4.1 Flash through OpenRouter, in place of Claude (#7991; [ADR 0001](./0001-the-batch-is-its-own-package-on-the-ai-sdks-batch-types.md) had DeepSeek grade only the pairs that Claude refuses). On 2026-12-12 OpenRouter's catalog lists `deepseek/deepseek-v4.1-flash-1017:batch`, at the batch price, and OpenRouter has a Batch API: `POST /api/v1/batches` takes the requests inline, `GET /api/v1/batches/{id}` gives the status, and `GET /api/v1/batches/{id}/results` gives the result rows in pages.

`ProviderBatch` sends through a batch API of the AI SDK (`BatchV4`: `doStartBatch`, `doGetBatchStatus`, `doGetBatchResults`). No published package gives one for OpenRouter (npm and grep.app, 2026-12-12):

- `@openrouter/ai-sdk-provider` 3.1.0, OpenRouter's own AI SDK provider, has no batch: no `batch` in its `dist/index.js` or `dist/index.d.ts`.
- `@ai-sdk/openai` 4.0.133's `experimental_batch()` uploads a JSONL file and creates the batch with its `input_file_id` and no model. OpenRouter's batch takes its requests inline in the JSON body, with one top-level `model`.
- `@openrouter/sdk` 1.5.213 calls the batch endpoints, but it is no AI SDK provider.

## Decision

The package has a batch API of its own for OpenRouter, `OpenRouterBatch`, in the subpath `@zukhruf/batch/openrouter`, which needs `@openrouter/ai-sdk-provider` as an optional peer, as `@zukhruf/batch/anthropic` needs `@ai-sdk/anthropic`.

- **The chat model builds each request, and reads each result.** A request's body is the one that `createOpenRouter({ apiKey, baseURL, fetch }).chat(model).doGenerate(options)` sends, kept by a `fetch` that stops the call before anything is sent, as `AnthropicTokenCounter` keeps the Message Batches body. A result row's `response.body` is the sync chat completion, so the same chat model's `doGenerate`, through a `fetch` that answers with that body and its `status_code`, turns it into the AI SDK's generate result. The package writes no chat completions mapping of its own. The batch calls use the headers of the kept request, which carry the API key that `createOpenRouter` loaded.
- **One batch holds one model.** OpenRouter's batch takes one top-level `model`, and a body's `model` must equal it. A start whose bodies name more than one model rejects with `InvalidArgumentError`, as `@ai-sdk/openai`'s batch does.
- **The create puts `endpoint`, `model`, `provider` and `callback_url` before `requests`.** OpenRouter reads the body as a stream and answers 400 when `requests` comes first.
- **`provider` is OpenRouter's batch routing, `{ only, allow_fallbacks? }`.** The batch refuses the sync API's `order` and `sort`, and a `provider` inside a request body does not pin the batch.
- **The batch API's provider id is `openrouter.batch`.** `BatchPrices` prices a result under genai-prices' provider `openrouter`, which keys OpenRouter's batch prices by the `:batch` model id that the caller names.
- **Each method keeps the contract of the AI SDK's own batch APIs.** The status maps `validating`, `in_progress` and `finalizing` to `pending`, `completed` to `completed`, and `failed`, `expired` and `cancelled` to `failed`, as `@ai-sdk/openai`'s does. A row with an `error` is a `failed` item, or `cancelled` for OpenRouter's `batch_cancelled`; a row whose `status_code` is not 2xx is a `failed` item with OpenRouter's message and the status code, as `@ai-sdk/openai`'s `convertResultLine` reports one.
- **The results read the pages as OpenRouter's docs do.** The first page is read at once, so its 409 (the batch still settles) reaches the AI SDK's retry. An empty first page reads the batch: a batch that ended as `failed`, `expired` or `cancelled` with no output rejects with its `error.message`, such as "Failed to submit batch to provider.".

## Considered Options

- **Hand-write the chat completions body and the reply mapping.** The chat model already maps `responseFormat` to `response_format`, the prompt to `messages`, and the reply's content, reasoning, usage and finish reason. A copy would drift from it at each release of the provider.
- **`@ai-sdk/openai`'s batch with OpenRouter's base URL.** OpenRouter's batch takes no `input_file_id`, and the body of an OpenAI batch request is a Responses body.
- **A batch API in the host (retrieval-eval's judge).** OpenRouter's Batch API is a fact of the provider, not of the judge: each host that sends to it would write the same code.

## Consequences

- `ProviderBatch` sends to OpenRouter as it sends to Anthropic, with the same resume file, wait and prices.
- A status check reads `GET /api/v1/batches/{id}`, which holds the results inline once the batch completed; the results themselves are read by pages.
- Right after the create, OpenRouter answers `GET /api/v1/batches/{id}` with 503 and a `Retry-After` header until the batch's job row is readable (the Batch quickstart's "Read results"). The AI SDK's own retries end before that (probed 2026-12-12: `Retry-After: 1`, more than 3 tries), so a status check reads that answer as `pending` (raw status `accepted`), and `ProviderBatch` reads the batch again at its next poll. A 503 with no `Retry-After` stays an error.
- A result row's body has no `usage.cost` (probed 2026-12-12), so the cost is genai-prices' batch price, as for every provider batch ([ADR 0009](./0009-a-batch-prices-each-succeeded-result-with-genai-prices.md)).
- `OpenRouterBatch` sends only to `/v1/chat/completions`.

## Confirmation

- Live probes on 2026-12-12 (main session): OpenRouter's batch takes the `:batch` model id `deepseek/deepseek-v4.1-flash-1017:batch`, `response_format` with a `json_schema` works in a batch, a failed batch gives `error.message` "Failed to submit batch to provider.", and a result row's `body.usage` has the prompt and completion tokens but no `cost`.
- `src/openrouter/openrouter-batch.test.ts` drives `OpenRouterBatch` through `ProviderBatch.send` against a local HTTP server that plays OpenRouter's batch endpoints: the create's field order, top-level model, routing and chat-model bodies; results on two pages out of order, back by `custom_id`, parsed and priced; a row error and a non-2xx row as failed results; a failed batch with its reason; two models refused before any call; and each OpenRouter status through `experimental_getBatchStatus`. Ten claims were broken in memory with the write-test skill's `mutate.mjs`: nine runs failed a test, and the tenth (`failed`, `expired` and `cancelled` read as `pending`) made the failed-batch send wait on a clock that never moves, so that run timed out; with a 10 s limit on that test it failed three status tests and the send test.
- Sources: `@ai-sdk/anthropic` 4.0.119 `dist/index.js` (`AnthropicBatch`), `@ai-sdk/openai` 4.0.133 `dist/index.js` (`doGetBatchResults`, `convertResultLine`, `validateSingleModel`, `mapOpenAIBatchStatus`), `@openrouter/ai-sdk-provider` 3.1.0 `dist/index.js` (`OpenRouterChatLanguageModel.doGenerate`), and OpenRouter's Batch API and Batch quickstart docs (2026-12-12).
