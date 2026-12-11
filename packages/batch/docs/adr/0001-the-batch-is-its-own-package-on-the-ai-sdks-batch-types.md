# The batch is its own package, on the AI SDK's batch types

Changed on 2026-12-12 (#7991) for the premise that OpenRouter "has no batch for it at a lower price": OpenRouter's catalog lists `deepseek/deepseek-v4.1-flash-1017:batch`, and the package sends to OpenRouter's Batch API through `OpenRouterBatch` ([ADR 0011](./0011-openrouters-batch-api-is-a-batch-api-of-this-package.md)).

Status: accepted by Ezz on 2026-12-09 (#7713).

The package also imports `@pydantic/genai-prices` since it prices each succeeded result ([ADR 0009](./0009-a-batch-prices-each-succeeded-result-with-genai-prices.md)).

retrieval-eval's judge grades about 3,700 query and document pairs with an LLM. Claude grades them through Anthropic's Message Batches at half price, and DeepSeek grades the pairs that Claude refuses through OpenRouter, which has no batch for it at a lower price. Both need the same thing: send many requests, get one result for each.

No other place in Ezz's repositories sends a provider batch (search of zukhruf, deepagents, sdk-it, elt, agent-plugin, offers-evals, sob-bench and memory-retrieval-eval for `startBatch`, `messages.batches` and `/v1/batches`, 2026-12-09). zukhruf `retrieval`'s `multi-query-retriever.ts` sends many `generateText` calls with `ErrGroup.map`, which is the local batch's job in one call.

## Decision

- Ezz chose a published package on 2026-12-09 ("@zukhruf/batch, published now"), over a private package in retrieval-eval and over code inside the judge.
- The package builds on the AI SDK's own batch types: `BatchRequest` is the AI SDK's text request with no tools, and `BatchResult` is the AI SDK's `TextBatchItemResult`. A caller who knows the AI SDK knows the package's types.
- The package is in the base layer (zukhruf ADR 0001): it imports `@zukhruf/async`, `ai` and `zod`.

## Rejected

- **`@agentproto/batch` 0.2.5**: one contract over Anthropic, OpenRouter and a local queue, with a store. Its requests are raw Anthropic Messages bodies. Structured output would be a hand-written `output_config` and a hand-parsed reply, and its waits take no `AbortSignal` and no clock (ADR 0005).
- **The AI SDK alone**: it has the provider batch functions, but each caller would write the wait, the resume file and the local batch.

## Consequences

- The judge's working copy moves here, and the copy goes.
- The AI SDK marks its batch functions `experimental_`. A change of them is a change of this package.
