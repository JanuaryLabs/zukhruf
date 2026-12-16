# @zukhruf/batch

`@zukhruf/batch` sends many AI SDK text requests and gives one result for each request. Each request carries its own prompt and settings, as in the AI SDK. The batch holds how the requests travel, and the model and provider options that a request without its own goes to ([ADR 0007](./docs/adr/0007-a-batch-holds-the-default-model-and-provider-options-and-a-request-may-replace-them.md)):

- **`ProviderBatch`** sends them through the provider's batch API, such as Anthropic's Message Batches, OpenAI's Batch API or OpenRouter's Batch API. The provider runs them at its batch price, which is usually half the normal price, within 24 hours.
- **`LocalBatch`** sends each request as its own `generateText` call, at most `concurrency` at once, for a provider or a model with no batch API, such as an OpenRouter model with no `:batch` variant. It costs the full price and has no wait.

Both give the AI SDK's own batch item for each request, so one batch replaces the other and the code that reads the results does not change. The item's output is `unknown`: the caller narrows it with its own schema where it reads it ([ADR 0006](./docs/adr/0006-a-result-carries-its-output-as-unknown-and-the-caller-narrows-it.md)). A succeeded item also carries its `cost` in US dollars, from [genai-prices](https://github.com/pydantic/genai-prices) ([ADR 0009](./docs/adr/0009-a-batch-prices-each-succeeded-result-with-genai-prices.md)), and the exported `ModelPrices` prices a call made outside a batch from the same source, at the standard or the batch price.

## Use it

```ts
import { anthropic } from '@ai-sdk/anthropic';
import { Output } from 'ai';
import { z } from 'zod';

import { ProviderBatch } from '@zukhruf/batch';

const batch = new ProviderBatch({
  provider: anthropic.experimental_batch(),
  model: 'claude-haiku-5-5',
  providerOptions: { anthropic: { effort: 'low' } },
  reference: 'reviews.batch.json',
  interval: 30_000,
  clock: globalThis,
});

const sentiment = z.object({
  sentiment: z.enum(['positive', 'negative', 'neutral']),
});

const results = batch.send({
  requests: reviews.map((review) => ({
    id: review.id,
    type: 'text',
    prompt: `Classify the sentiment of: ${review.text}`,
  })),
  output: Output.object({ schema: sentiment }),
  signal: undefined,
});

for await (const result of results) {
  if (result.status !== 'succeeded') console.error(result.id, result.status);
  else if (result.outputError !== undefined)
    console.error(result.id, result.outputError);
  else
    console.log(
      result.id,
      sentiment.parse(result.output).sentiment,
      result.cost.total_price,
    );
}
```

### Send one request to another model

With the `ProviderBatch` above, a request's own `model` or `providerOptions` replaces the batch's. The two are not merged: a request with `providerOptions` sends only those.

```ts
batch.send({
  requests: [
    { id: 'easy', type: 'text', prompt: 'Classify: great' },
    {
      id: 'hard',
      type: 'text',
      model: 'claude-sonnet-5',
      providerOptions: { anthropic: { effort: 'high' } },
      prompt: 'Classify: not bad, not great',
    },
  ],
  output: Output.object({ schema: sentiment }),
  signal: undefined,
});
```

### Send through OpenRouter's Batch API

`OpenRouterBatch` comes from the subpath `@zukhruf/batch/openrouter`, which needs `@openrouter/ai-sdk-provider`. It is the batch API of [OpenRouter's Batch API](https://openrouter.ai/docs/guides/features/batch-api), as `anthropic.experimental_batch()` is Anthropic's ([ADR 0011](./docs/adr/0011-openrouters-batch-api-is-a-batch-api-of-this-package.md)). The model is a `:batch` model id, which genai-prices prices under its provider `openrouter`. `provider` is OpenRouter's batch routing: the providers that may run the batch (`only`), and whether it may move to another (`allow_fallbacks`). Like `createOpenRouter`, it reads `OPENROUTER_API_KEY` when it is given no `apiKey`.

```ts
import { ProviderBatch } from '@zukhruf/batch';
import { OpenRouterBatch } from '@zukhruf/batch/openrouter';

const batch = new ProviderBatch({
  provider: new OpenRouterBatch({ provider: { only: ['morph'] } }),
  model: 'deepseek/deepseek-v4.1-flash-1017:batch',
  reference: 'reviews.batch.json',
  interval: 30_000,
  clock: globalThis,
});
```

One OpenRouter batch holds one model, so every request of a send goes to the same model.

A batch's `provider` takes only `only` and `allow_fallbacks`; OpenRouter's batch rejects the sync API's other routing preferences, `zdr` and `data_collection` among them ([Choose a provider](https://openrouter.ai/docs/batch-quickstart#choose-a-provider)). OpenRouter also ignores a `provider` inside a request body, so `OpenRouterBatch` refuses, with `InvalidArgumentError` and before it sends anything, a send whose request body carries one (from `providerOptions.openrouter.provider`, for example): a request's `{ zdr: true }` would pass and route nothing. OpenRouter picks a batch's provider from those the account's settings allow, so Zero Data Retention for a batch is a setting of the account ([privacy settings](https://openrouter.ai/settings/privacy)) or of the API key ([guardrail](https://openrouter.ai/docs/guides/features/zdr#guardrail-level-settings)), not of the request. To keep private text on ZDR endpoints, send the batch with a key whose guardrail enforces ZDR:

```ts
const batch = new ProviderBatch({
  // A key whose guardrail enforces ZDR for every model group.
  provider: new OpenRouterBatch({ apiKey: process.env.OPENROUTER_ZDR_KEY }),
  model: 'deepseek/deepseek-v4.1-flash-1017:batch',
  reference: 'private.batch.json',
  interval: 30_000,
  clock: globalThis,
});
```

### Send to a model with no batch API

OpenRouter's `z-ai/glm-5.4` has no `:batch` variant (catalog, 2026-12-12), so its requests go one call each:

```ts
import { createOpenRouter } from '@openrouter/ai-sdk-provider';

import { LocalBatch } from '@zukhruf/batch';

const batch = new LocalBatch({
  provider: createOpenRouter({}),
  model: 'z-ai/glm-5.4',
  concurrency: 4,
});
// batch.send({ requests, output, signal }) is unchanged: the same requests give results of the same shape.
```

### Resume after a crash

`ProviderBatch` writes the running batch to `reference` before it starts to wait. When the process ends during the wait, run the same `send` again: it finds the file, attaches to the same batch, and starts no new one, so nothing is paid twice. The file is deleted after the last result was read. The file's sha256 is taken of the requests with the batch's model and provider options filled in, so a `send` from a batch with another `model` or `providerOptions` is a `BatchMismatchError`, not an attach to the old batch.

### Estimate a send before you pay

`estimate` takes the options of `send` and gives what that send would pay, before anything is paid ([ADR 0010](./docs/adr/0010-a-batch-estimates-a-send-from-the-providers-own-token-count-and-its-price.md)). The count comes only from the provider's own count endpoint, through the token counter that the batch was given. `AnthropicTokenCounter` comes from the subpath `@zukhruf/batch/anthropic`, which needs `@ai-sdk/anthropic`. Like `createAnthropic`, it reads `ANTHROPIC_API_KEY` when it is given no `apiKey`.

```ts
import { anthropic } from '@ai-sdk/anthropic';
import { Output } from 'ai';

import { ProviderBatch } from '@zukhruf/batch';
import { AnthropicTokenCounter } from '@zukhruf/batch/anthropic';

const batch = new ProviderBatch({
  provider: anthropic.experimental_batch(),
  counter: new AnthropicTokenCounter(),
  model: 'claude-haiku-5-5',
  reference: 'reviews.batch.json',
  interval: 30_000,
  clock: globalThis,
});

const options = {
  requests: reviews.map((review) => ({
    id: review.id,
    type: 'text' as const,
    prompt: `Classify the sentiment of this review: ${review.text}`,
    maxOutputTokens: 20,
  })),
  output: Output.object({ schema: sentiment }),
  signal: undefined,
};

const estimate = await batch.estimate(options);
if (estimate.status === 'counted' && estimate.cost.high.total_price > budget)
  throw new Error(
    `The batch can cost up to ${estimate.cost.high.total_price} USD`,
  );
for await (const result of batch.send(options)) console.log(result.id);
```

| `status`    | When                                                                                           | What it carries                                                                                                                                                 |
| ----------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `counted`   | The batch has a token counter, or the send has no requests.                                    | `requests`, `inputTokens`, `maxOutputTokens`, and `cost.low` (the counted input, no output) and `cost.high` (the counted input and each request's most output). |
| `resumed`   | A `ProviderBatch` whose `reference` holds a batch of the same requests. A send attaches to it. | `requests`. Nothing new is paid, and nothing is counted.                                                                                                        |
| `uncounted` | The batch has no token counter.                                                                | `requests`. The cost is not known.                                                                                                                              |

A request with no `maxOutputTokens` gets the model's maximum output (for example 64,000 tokens), so set it to get a tight `cost.high`. The budget is the host's: the package gives the range, and the host compares it.

## What a call does underneath

| Call                                                                                           | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new ProviderBatch({ provider, counter, model, providerOptions, reference, interval, clock })` | Keeps the inputs. Nothing is sent.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `ProviderBatch.send(...)`, no requests                                                         | Gives no result and ends. No AI SDK function is called (`startBatch` refuses an empty list), and the file at `reference` is neither read nor written ([ADR 0008](./docs/adr/0008-an-empty-send-gives-no-result.md)).                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `ProviderBatch.send(...)`, no file at `reference`                                              | Each request without its own `model` or `providerOptions` takes the batch's, then genai-prices' `calcPrice` looks up the batch price of each model at zero usage (`UnknownPriceError` for a model it has no price for), then `startBatch` of the AI SDK with the given provider, then the file `{ batch, sha256 }`, then `poll` of `@zukhruf/async` calls `getBatchStatus` every `interval` on `clock` until the status is not `pending`, then each item of `getBatchResults`, a succeeded one with the `cost` of its request's model and its `usage`, then the file is deleted.                                                        |
| `ProviderBatch.estimate(...)`                                                                  | No requests: `counted` at zero, and nothing is called. Else the same filled requests and price lookup as `send`, then: a file at `reference` with the same `sha256` gives `resumed`, and one with another `sha256` throws `BatchMismatchError`; no `counter` gives `uncounted`; else the counter counts each request, and each is priced at its counted input with no output (`low`) and with its most output (`high`).                                                                                                                                                                                                                 |
| `LocalBatch.estimate(...)`                                                                     | No requests: `counted` at zero. Else the same filled requests and standard price lookup as each call, then `uncounted` with no `counter`, or the count and price as in `ProviderBatch`. A request whose model the provider does not have is not counted: its send is a failed result, which costs nothing.                                                                                                                                                                                                                                                                                                                              |
| `AnthropicTokenCounter.count(...)`                                                             | `startBatch` with a batch API of its own (`createAnthropic({ apiKey, baseURL, fetch })`), whose `fetch` keeps the `POST …/messages/batches` body and sends nothing. Then for each request, at most 10 at once, `POST …/messages/count_tokens` with only the fields that the endpoint takes (`model`, `messages`, `system`, `output_config`, `tools` and the other fields of `MessageCountTokensParams`). The most output is the request's `max_tokens`.                                                                                                                                                                                 |
| `new OpenRouterBatch({ apiKey, baseURL, provider })`                                           | Keeps the inputs. Nothing is sent.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `OpenRouterBatch`, start                                                                       | For each request, the `doGenerate` of `createOpenRouter({ apiKey, baseURL, fetch }).chat(model)`, whose `fetch` keeps the `POST …/chat/completions` request and sends nothing. A kept body with a `provider` key, or with another model than the first request's, rejects the send before any call. Then `POST …/batches` with `endpoint`, `model`, `provider` and `callback_url` before `requests` (OpenRouter answers 400 when `requests` comes first), each request as `{ custom_id, body }` with the kept body, and the kept headers.                                                                                               |
| `OpenRouterBatch`, status                                                                      | `GET …/batches/{id}`: `validating`, `in_progress` and `finalizing` are `pending`; `completed` is `completed`; `failed`, `expired` and `cancelled` are `failed`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `OpenRouterBatch`, results                                                                     | `GET …/batches/{id}/results`, then each next page by its `next_cursor`. A row's `response.body` goes through the chat model's `doGenerate`, whose `fetch` answers with that body and its `status_code`; a row with an `error`, or a body the chat model refuses, is a `failed` item. An empty first page reads `GET …/batches/{id}`, and rejects with the batch's `error.message`.                                                                                                                                                                                                                                                      |
| `ProviderBatch.send(...)`, a file at `reference`                                               | After the same price lookup: when its `sha256` is the sha256 of these requests (with the batch's model and provider options filled in) and the output's JSON schema, the same steps from the wait on. Else `BatchMismatchError`, and nothing is sent.                                                                                                                                                                                                                                                                                                                                                                                   |
| `new LocalBatch({ provider, counter, model, providerOptions, concurrency })`                   | Keeps the inputs. Nothing is sent.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `LocalBatch.send(...)`                                                                         | Each request without its own `model` or `providerOptions` takes the batch's, then `ErrGroup.map` of `@zukhruf/async` runs `generateText` for each request through `provider.languageModel(model)`, at most `concurrency` at once, each as a `LocalCall`. The call looks up the standard price of the language model's `provider` and `modelId` at zero usage before `generateText` (`UnknownPriceError` for a model genai-prices has no price for), and turns its reply or its error into a result, a succeeded one with the `cost` of its `usage`. Each result is given as soon as its call ends. No requests: no result, and no call. |

## Results

Each result is the AI SDK's `TextBatchItemResult`, keyed by the request's `id`, in the order the results arrive:

| `status`                       | Meaning                                                                                                                  | From `LocalBatch`                                                                           |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `succeeded` with `output`      | The reply fits the output; `output` is `unknown` until the caller narrows it.                                            | `generateText` gave an output.                                                              |
| `succeeded` with `outputError` | The model replied, but the reply does not fit the output, or it ended with no text. Its `text`, `usage` and `cost` stay. | `NoObjectGeneratedError` or `NoOutputGeneratedError`.                                       |
| `failed` with `error`          | The provider refused or failed the request.                                                                              | Any other error of the AI SDK (`AISDKError`), such as `APICallError` with its `statusCode`. |
| `cancelled` or `expired`       | The provider did not run the request before the batch ended.                                                             | Never.                                                                                      |

A `succeeded` result carries `cost`: genai-prices' `input_price`, `output_price` and `total_price` of its model and `usage`, in US dollars. A `ProviderBatch` result is priced at the batch price, and a `LocalBatch` result at the standard price. The other results carry no `cost`.

A result that is not `succeeded` stops nothing: the other requests go on.

A `send` with no requests gives no result and ends, from either batch ([ADR 0008](./docs/adr/0008-an-empty-send-gives-no-result.md)).

## Errors

| Error                                                          | When                                                                                                                                                                                                                                                                         | What the caller does                                                                                                                                        |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BatchMismatchError`                                           | `reference` holds a batch that was started for other requests, another output, or another batch `model` or `providerOptions`.                                                                                                                                                | Delete the file, or give another path.                                                                                                                      |
| `UnknownPriceError`                                            | genai-prices has no price for a request's provider and model. `ProviderBatch` throws it before it starts the batch, `LocalBatch` before the call of that request, and `ModelPrices.cost` when it prices the call.                                                            | Send to a priced model, or move to a newer genai-prices.                                                                                                    |
| The `signal`'s reason                                          | The signal aborted. A provider batch keeps running at the provider, and its file stays, so the next `send` resumes it. A local batch starts no new call, and the calls in flight get the abort.                                                                              | Nothing, or send again.                                                                                                                                     |
| Any error that is not an AI SDK error in `LocalBatch`          | A defect, such as a `TypeError`. It stops the batch.                                                                                                                                                                                                                         | Fix the defect.                                                                                                                                             |
| `APICallError` from `AnthropicTokenCounter`                    | Anthropic's `count_tokens` refused a count, such as a 429 above the rate limit. The estimate rejects, and nothing is paid.                                                                                                                                                   | Estimate again later.                                                                                                                                       |
| `LoadAPIKeyError` from `AnthropicTokenCounter`                 | The counter has no `apiKey` and the environment has no `ANTHROPIC_API_KEY`. The estimate rejects before any call.                                                                                                                                                            | Pass `apiKey`, or set `ANTHROPIC_API_KEY`.                                                                                                                  |
| `InvalidArgumentError` from `OpenRouterBatch`                  | The requests of a send go to more than one model: one OpenRouter batch holds one model. Or a request's body carries a `provider` (from `providerOptions.openrouter.provider`, for example), which OpenRouter's Batch API ignores. The send rejects, and no batch is created. | Send each model in its own batch. Set routing with `OpenRouterBatch`'s `provider` option, and ZDR with the account's privacy settings or a key's guardrail. |
| `Error` from `OpenRouterBatch`, "ended as failed"              | OpenRouter ended the batch as `failed`, `expired` or `cancelled` with no results, such as "Failed to submit batch to provider." The file at `reference` stays.                                                                                                               | Read the reason, delete the file, and send again.                                                                                                           |
| `LoadAPIKeyError` from `OpenRouterBatch`                       | The batch has no `apiKey` and the environment has no `OPENROUTER_API_KEY`. The send rejects before any call.                                                                                                                                                                 | Pass `apiKey`, or set `OPENROUTER_API_KEY`.                                                                                                                 |
| Errors of `startBatch`, `getBatchStatus` and `getBatchResults` | The provider cannot start or read the batch.                                                                                                                                                                                                                                 | As the AI SDK documents them.                                                                                                                               |

## What the package does not do

- **It prices a one-hour cache write at the five-minute rate.** The AI SDK's `usage` has one count of cache writes, so the price of the longer cache is not known.
- **It does not apply Anthropic's US-only `inference_geo` rate (1.1×).** The AI SDK's `usage` does not say where the request ran.
- **The `cost` is the price at the time the result is read.** genai-prices gives the price of today, not of the day the provider ran the request.
- It has no default provider. The AI SDK's batch functions send to the Vercel AI Gateway when no provider is given, so `provider` is required.
- It runs no tools: a provider batch never runs a tool, so `BatchRequest` has no `tools`.
- It does not split a job that is bigger than the provider's limit (Anthropic: 100,000 requests or 256 MB in one batch; OpenRouter: 200 MB).
- **`OpenRouterBatch` sends only to `/v1/chat/completions`.** OpenRouter's batch also takes `/v1/responses`, `/v1/messages` and others; the package's requests are text requests of the chat model.
- It does not cancel a provider batch when the signal aborts.
- **It never counts tokens itself.** No tokenizer and no characters ÷ 4: a batch with no token counter gives `uncounted` ([ADR 0010](./docs/adr/0010-a-batch-estimates-a-send-from-the-providers-own-token-count-and-its-price.md)). Only `AnthropicTokenCounter` calls an API itself, Anthropic's `count_tokens`, because the AI SDK has no count API (vercel/ai#19376).
- **It has no token counter for OpenAI, Gemini, the AI Gateway or OpenRouter.** The AI Gateway and OpenRouter have no count endpoint.
- **It does not enforce a budget.** The host compares the estimate with its own limit.

## The same concepts in other systems

| System              | Provider batch                                                                           | Local batch                                  |
| ------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------------- |
| AI SDK 7            | `experimental_startBatch`, `experimental_getBatchStatus`, `experimental_getBatchResults` | None                                         |
| Inspect AI          | `eval(..., batch=True)`: a run option, ignored by a provider with no batch API           | `max_connections`                            |
| LangChain JS        | None                                                                                     | `Runnable.batch(inputs, { maxConcurrency })` |
| `@agentproto/batch` | `anthropicBatchDriver`, `openrouterBatchDriver`                                          | `localQueueDriver`                           |
| Anthropic Go SDK    | `client.Messages.Batches.New`                                                            | None                                         |
| OpenAI .NET         | `OpenAI.Batch.BatchClient`                                                               | None                                         |

## API

```ts
// The AI SDK's provider options (SharedV4ProviderOptions), which the ai package does
// not export by name.
type ProviderOptions = NonNullable<ModelRequest['providerOptions']>;

// One AI SDK text request with no tools, whose model may be left to the batch.
type BatchRequest = Omit<
  Experimental_TextBatchRequest,
  'tools' | 'toolChoice' | 'toolOrder' | 'toolsContext' | 'model'
> & { readonly model?: string };

type BatchOptions = {
  readonly requests: readonly BatchRequest[];
  readonly output: Output.Output<unknown>;
  readonly signal: AbortSignal | undefined;
};

// The AI SDK's batch item; a succeeded item also carries its cost, as
// genai-prices gives it in US dollars.
type BatchResult =
  Experimental_TextBatchItemResult<
    ToolSet,
    Output.Output<unknown>
  > extends infer Item
    ? Item extends { readonly status: 'succeeded' }
      ? Item & { readonly cost: ModelPriceCalculationResult } // { input_price, output_price, total_price }
      : Item
    : never;

type BatchEstimate =
  | {
      readonly status: 'counted';
      readonly requests: number;
      readonly inputTokens: number;
      readonly maxOutputTokens: number;
      readonly cost: {
        readonly low: ModelPriceCalculationResult; // the counted input, no output
        readonly high: ModelPriceCalculationResult; // the counted input, each request's most output
      };
    }
  | { readonly status: 'resumed'; readonly requests: number }
  | { readonly status: 'uncounted'; readonly requests: number };

interface Batch {
  send(options: BatchOptions): AsyncIterable<BatchResult>;
  estimate(options: BatchOptions): Promise<BatchEstimate>;
}

type TokenCount = {
  readonly inputTokens: number;
  readonly maxOutputTokens: number;
};

// ModelRequest is a BatchRequest with its model filled in.
interface TokenCounter {
  count(options: {
    readonly requests: readonly ModelRequest[];
    readonly output: Output.Output<unknown>;
    readonly signal: AbortSignal | undefined;
  }): Promise<ReadonlyMap<string, TokenCount>>; // keyed by the request's id
}

class ProviderBatch implements Batch {
  constructor(options: {
    // The batch API, such as anthropic.experimental_batch().
    readonly provider: Extract<
      Experimental_BatchProvider,
      { doStartBatch: unknown }
    >;
    readonly counter?: TokenCounter;
    readonly model: string;
    readonly providerOptions?: ProviderOptions;
    readonly reference: string;
    readonly interval: number;
    readonly clock: Clock;
  });
}

class LocalBatch implements Batch {
  constructor(options: {
    readonly provider: LanguageModelProvider; // { languageModel(modelId: string): Exclude<LanguageModel, string> }
    readonly counter?: TokenCounter;
    readonly model: string;
    readonly providerOptions?: ProviderOptions;
    readonly concurrency: number;
  });
}

// From @zukhruf/batch/anthropic. With no apiKey, createAnthropic reads
// ANTHROPIC_API_KEY; baseURL is Anthropic's API by default.
class AnthropicTokenCounter implements TokenCounter {
  constructor(options?: {
    readonly apiKey?: string;
    readonly baseURL?: string;
  });
}

// From @zukhruf/batch/openrouter. With no apiKey, createOpenRouter reads
// OPENROUTER_API_KEY; baseURL is OpenRouter's API by default. provider is
// OpenRouter's batch routing.
class OpenRouterBatch implements Extract<
  Experimental_BatchProvider,
  { doStartBatch: unknown }
> {
  readonly provider: 'openrouter.batch';
  constructor(options?: {
    readonly apiKey?: string;
    readonly baseURL?: string;
    readonly provider?: {
      readonly only?: readonly string[];
      readonly allow_fallbacks?: boolean;
    };
  });
}

// The price both batches charge, from genai-prices, for a call in or out of a
// batch: new ModelPrices({}) at the standard price, new ModelPrices({
// processing: 'batch' }) at the batch price. provider is the AI SDK's
// provider id; the part before the first '.' is genai-prices' provider id.
// An embedding's tokens are input tokens. Throws UnknownPriceError for a
// model genai-prices has no price for.
class ModelPrices {
  constructor(context: PriceContext); // genai-prices' PriceContext
  cost(options: {
    readonly provider: string;
    readonly model: string;
    readonly usage: LanguageModelUsage | EmbeddingModelUsage; // the AI SDK's
  }): ModelPriceCalculationResult; // { input_price, output_price, total_price }
}

class BatchMismatchError extends Error {
  readonly path: string;
}

class UnknownPriceError extends Error {
  readonly provider: string; // genai-prices' provider id, such as anthropic
  readonly model: string;
}
```

`model` is the model id that a request without its own `model` goes to; `providerOptions` are the AI SDK's provider options that a request without its own takes whole. `output` is required: `Output.text()` for plain text. `signal` is required, with `undefined` for none, as `poll` and `ErrGroup` of `@zukhruf/async` take their signal.

## Why not an npm package

| Candidate                                       | Last release | Downloads a week | Why not                                                                                                                                                                                                                                                                              |
| ----------------------------------------------- | ------------ | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ai` 7.1.3 alone                                | 2026-12-09   | —                | Has the provider batch functions, but no local batch, no wait and no resume file: each caller writes them.                                                                                                                                                                           |
| `@agentproto/batch` 0.2.5                       | 2026-12-03   | 2,649            | One contract over Anthropic, OpenRouter and a local queue, with a store and a poll helper. Its requests are raw Anthropic Messages bodies, not AI SDK requests: structured output is a hand-written `output_config` and a hand-parsed reply. It takes no `AbortSignal` and no clock. |
| `@openrouter/ai-sdk-provider` 3.1.0             | —            | —                | OpenRouter's own AI SDK provider. It has no batch API ([ADR 0011](./docs/adr/0011-openrouters-batch-api-is-a-batch-api-of-this-package.md)).                                                                                                                                         |
| `@ai-sdk/openai` 4.0.133 `experimental_batch()` | —            | —                | Uploads a JSONL file and creates the batch with its `input_file_id` and no model; OpenRouter's batch takes its requests inline with one top-level model.                                                                                                                             |
| `llm-batchkit` 0.3.1                            | 2026-11-27   | 121              | Lints, splits and submits JSONL files from a CLI, for OpenAI and Azure.                                                                                                                                                                                                              |

## Who uses it

| Consumer                                                                                      | Since                                                                                  | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| capricious `@capricious/assessor` (was retrieval-eval `@retrieval-eval/judge`) (#7695, #7716) | 0.8.404, retrieval-eval db1cff6 (2026-12-09); in capricious since b2e6d2c (2026-12-13) | `UmbrelaJudge` gives UMBRELA's prompt for each pool pair and reads each pair's grade, token usage and cost from the `BatchResult`s that the `judge` stage of `@capricious/cli` gets from its `ProviderBatch` (`packages/assessor/src/umbrela/umbrela-judge.ts`); the working copy that came before is deleted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| capricious `@capricious/cli` (was retrieval-eval `packages/retrieval-eval`) (#7756)           | 0.8.404, retrieval-eval b719e87 (2026-12-10); in capricious since b2e6d2c (2026-12-13) | The declared framework's `judge` stage (`packages/cli/src/stages.ts`) sends the pool's holes through one `ProviderBatch` with the judge file's batch API (anthropic.experimental_batch()), model and providerOptions, and each request's `temperature` and `seed` from the judge's declared sampling (kind 'temperature' only; capricious ee1cc70, assessor ADR 0003), and writes the sum of each answered result's cost into the judgments file (since retrieval-eval 86c6ced, @zukhruf/batch 0.8.458), and keeps its reference beside the judgments (`pending.batch.json`). The `judge-check` stage sends the pairs for people to grade the same way, and keeps its reference in `judge-checks/<collection>/pending.batch.json`; since retrieval-eval 8317ca9 and b1f4d97 (#7962) `plan` prices a held judge stage with `estimate()` and SciFact's `new AnthropicTokenCounter()`, and `judge` refuses a batch whose high estimate is above the evaluation's budget. Since capricious 6022e9e (#8119) each run worker prices every model call of a query with `new ModelPrices({})` (`packages/cli/src/model-calls.ts`) |
| capricious `apps/scifact` (retrieval-eval until #8172; #7991)                                 | 0.8.477, retrieval-eval d31b9ca (2026-12-12)                                           | SciFact's judge file gives the `judge` stage `new OpenRouterBatch({ provider: { only: ['morph'] } })` with `deepseek/deepseek-v4.1-flash-1017:batch` and `maxOutputTokens: 4096`, in place of Haiku's `anthropic.experimental_batch()`; it has no counter, so its evaluation declares no budget                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
