# A batch prices each succeeded result with genai-prices

Changed on 2026-12-26 (#10660), by a subagent of a capricious session, after the go of Ezz on the public shape on that day (condition #5599): a succeeded item carries `cost` or `costError: { message, type }` (the exported type `Cost`), and no longer always a `cost`. A caller must check `costError` before it reads the price. One function, `replyCost` in `src/reply-cost.ts`, decides it for both batches. A cost is not known in two cases:

- genai-prices refuses the usage, for example more cached input tokens than input tokens, or a negative count. Before, a local batch stopped and lost the paid answer. A provider batch stopped at that result, and each later send stopped there again.
- The usage has no count of the input tokens or of the output tokens. The AI SDK types each count as `number | undefined`, and `@ai-sdk/openai-compatible` gives all of them `undefined` for a server that reports no usage. genai-prices prices a missing count as 0 tokens, so such a reply had a cost of 0, or of its input alone.

A provider package that gives 0 for a missing count still gets a `cost` and no `costError`: this package takes a count of 0 as the count. `@openrouter/ai-sdk-provider` 3.1.0 gives 0 and 0 for a reply with no usage, so its cost is 0. `@ai-sdk/openai-compatible` 3.0.105 gives 0 for a count that is missing inside a usage block, and `undefined` only when the whole block is absent. The lookup before the send is the same as before: a model with no price is an `UnknownPriceError`, and nothing is paid. `ModelPrices.cost` still throws for a usage that genai-prices refuses, and still prices a missing count as 0.

Status: accepted by Ezz on 2026-12-11.

retrieval-eval priced its judge batches by hand: it read the rate from OpenRouter's model list, under a second model id beside the one it sent, and multiplied the AI SDK's `usage` by it. The package exists for the batch price, and it holds every fact a price needs: the provider, the model, the way the requests travel (a provider batch or a local batch) and the usage of each reply. A caller that prices by hand repeats this work, and can price a batch request at the standard rate.

## Decision

- `BatchResult` stays the AI SDK's `TextBatchItemResult`. Its `succeeded` member also carries `readonly cost: ModelPriceCalculationResult`, the type of [genai-prices](https://github.com/pydantic/genai-prices) (`@pydantic/genai-prices`): `input_price`, `output_price` and `total_price`, in US dollars. A failed, cancelled or expired item carries no cost.
- `BatchPrices` prices for both batches, as `BatchDefaults` fills for both. It takes the genai-prices `PriceContext` of the batch: `{ processing: 'batch' }` for `ProviderBatch`, `{}` (the standard price) for `LocalBatch`.
- The genai-prices provider id is the part of the AI SDK provider id before the first `.` (`anthropic.batch` and `anthropic.messages` are `anthropic`), as the AI SDK itself takes it (`ai` 7.1.3 `dist/index.js:9053`, `batchApi.provider.split(".")[0]`).
- The usage maps as follows: `input_tokens` from `inputTokens`, `cache_read_tokens` from `inputTokenDetails.cacheReadTokens`, `cache_write_tokens` from `inputTokenDetails.cacheWriteTokens`, `output_tokens` from `outputTokens`. The AI SDK's `inputTokens` already counts the cache reads and writes (`@ai-sdk/anthropic` `convertAnthropicUsage`: `total: inputTokens + cacheCreationTokens + cacheReadTokens`), as genai-prices' `input_tokens` does. A count that the AI SDK leaves `undefined` goes to genai-prices as `undefined`.
- `ProviderBatch` takes the batch API (`Extract<Experimental_BatchProvider, { doStartBatch: unknown }>`, such as `anthropic.experimental_batch()`), whose `provider` names the provider to price. Before it starts the batch, it looks up the price of each model of the requests at zero usage. The lookup costs nothing, and the batch is what costs, so a model with no price throws `UnknownPriceError` before anything is paid and before the reference file is written.
- `LocalBatch` looks up the price of the language model's `provider` and `modelId` at zero usage after `provider.languageModel(model)` and before `generateText`. A `NoSuchModelError` there stays a failed result ([ADR 0003](./0003-both-batches-give-the-ai-sdks-batch-item.md)). `UnknownPriceError` is not an AI SDK error, so it stops the batch.
- `LocalBatch`'s `provider` gives a language model object (`Exclude<LanguageModel, string>`): a bare model id string, which the AI SDK sends to the Vercel AI Gateway, names no provider to price.

## Considered Options

- **genai-prices** (chosen). It has the batch, tier and cache prices of each model, does the arithmetic itself, and reads its data from the package, with no network call.
- **OpenRouter's model list.** It names models with OpenRouter's own ids, not the provider's, and lacks 6 of the 22 Anthropic batch rows.
- **LiteLLM's `model_prices_and_context_window.json`.** It is a 5.6 MB file that changes about 13 times a day, and it leaves the tier, cache and batch arithmetic to the caller.
- **models.dev.** It has no batch prices.
- **The cost in `providerMetadata`.** That field holds what the provider sent. The cost stays beside `usage`, as Langfuse (`costDetails`), LangSmith (`total_cost`) and LiteLLM (`response_cost`) keep it.

## Consequences

- A request to a model that genai-prices has no price for is refused before anything is paid: `ProviderBatch` before it starts the batch, `LocalBatch` before that request's call.
- A local model server is not priced, so `LocalBatch` refuses its models. A model that is new to the provider needs a newer genai-prices.
- A one-hour cache write is priced at the five-minute rate: the AI SDK's `usage` has one count of cache writes.
- Anthropic's US-only `inference_geo` rate (1.1×) is not applied: the AI SDK's `usage` does not say where the request ran.
- The `cost` is the price at the time the result is read, not at the time the provider ran the request.
