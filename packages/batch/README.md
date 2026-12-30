# @zukhruf/batch

`@zukhruf/batch` sends many AI SDK text requests and gives one result for each request. Each request carries its own prompt and settings, as in the AI SDK. The batch holds how the requests travel, and the model and provider options that a request without its own goes to ([ADR 0007](./docs/adr/0007-a-batch-holds-the-default-model-and-provider-options-and-a-request-may-replace-them.md)):

- **`ProviderBatch`** sends them through a provider's batch API, such as Anthropic's Message Batches, OpenAI's Batch API or OpenRouter's Batch API. The provider runs them at its batch price, which is usually half the normal price, within 24 hours. A `Route` is one batch API with the model it runs; `WaitForEnd` sends to one route and waits for the provider's end, and `Failover` moves the requests that have no answer to the next route when a batch stalls, ends without answering them, or its start fails with an error that proves that nothing started. After any other error of a start, a batch may run, so the send rejects and no other route starts ([ADR 0012](./docs/adr/0012-a-stalled-batch-fails-over-to-the-next-route-and-races-the-stalled-one.md)).
- **`LocalBatch`** sends each request as its own `generateText` call, at most `concurrency` at once, for a provider or a model with no batch API, such as an OpenRouter model with no `:batch` variant. It costs the full price and has no wait.

Both give the AI SDK's own batch item for each request, so one batch replaces the other and the code that reads the results does not change. The item's output is `unknown`: the caller narrows it with its own schema where it reads it ([ADR 0006](./docs/adr/0006-a-result-carries-its-output-as-unknown-and-the-caller-narrows-it.md)). A succeeded item also carries its `cost` in US dollars, from [genai-prices](https://github.com/pydantic/genai-prices) ([ADR 0009](./docs/adr/0009-a-batch-prices-each-succeeded-result-with-genai-prices.md)), or a `costError` when its cost is not known, and the exported `ModelPrices` prices a call made outside a batch from the same source, at the standard or the batch price.

## Use it

```ts
import { anthropic } from '@ai-sdk/anthropic';
import { Output } from 'ai';
import { z } from 'zod';

import { ProviderBatch, Route, WaitForEnd } from '@zukhruf/batch';

const batch = new ProviderBatch({
  sending: new WaitForEnd(
    new Route({
      api: anthropic.experimental_batch(),
      model: 'claude-haiku-5-5',
      providerOptions: { anthropic: { effort: 'low' } },
    }),
  ),
  reference: 'reviews.batch.json',
  interval: 30_000,
  clock: globalThis,
  progress: (event) => console.error(event.kind, event.route.model),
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
      result.costError ?? result.cost.total_price,
    );
}
```

### Sum the cost of a send

A paid reply can have a cost that is not known, so count those replies beside the sum. A sum that leaves them out without a word reads as the full cost:

```ts
let spent = 0;
const unpriced: string[] = [];
for await (const result of batch.send(options)) {
  if (result.status !== 'succeeded') continue;
  if (result.costError === undefined) spent += result.cost.total_price;
  else unpriced.push(result.id); // its text, usage and output are there
}
console.log(`${spent} USD, and ${unpriced.length} replies of unknown cost`);
```

### Send one request to another model

With the `ProviderBatch` above, a request's own `model` or `providerOptions` replaces the route's. The two are not merged: a request with `providerOptions` sends only those.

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
import { ProviderBatch, Route, WaitForEnd } from '@zukhruf/batch';
import { OpenRouterBatch } from '@zukhruf/batch/openrouter';

const batch = new ProviderBatch({
  sending: new WaitForEnd(
    new Route({
      api: new OpenRouterBatch({ provider: { only: ['ambient'] } }),
      model: 'deepseek/deepseek-v4.1-flash-1017:batch',
    }),
  ),
  reference: 'reviews.batch.json',
  interval: 30_000,
  clock: globalThis,
  progress: (event) => console.error(event.kind, event.route.model),
});
```

One OpenRouter batch holds one model, so every request of a send goes to the same model.

A batch's `provider` takes only `only` and `allow_fallbacks`; OpenRouter's batch rejects the sync API's other routing preferences, `zdr` and `data_collection` among them ([Choose a provider](https://openrouter.ai/docs/batch-quickstart#choose-a-provider)). OpenRouter also ignores a `provider` inside a request body, so `OpenRouterBatch` refuses, with `InvalidArgumentError` and before it sends anything, a send whose request body carries one (from `providerOptions.openrouter.provider`, for example): a request's `{ zdr: true }` would pass and route nothing. OpenRouter picks a batch's provider from those the account's settings allow, so Zero Data Retention for a batch is a setting of the account ([privacy settings](https://openrouter.ai/settings/privacy)) or of the API key ([guardrail](https://openrouter.ai/docs/guides/features/zdr#guardrail-level-settings)), not of the request. To keep private text on ZDR endpoints, send the batch with a key whose guardrail enforces ZDR:

```ts
const batch = new ProviderBatch({
  sending: new WaitForEnd(
    new Route({
      // A key whose guardrail enforces ZDR for every model group.
      api: new OpenRouterBatch({ apiKey: process.env.OPENROUTER_ZDR_KEY }),
      model: 'deepseek/deepseek-v4.1-flash-1017:batch',
    }),
  ),
  reference: 'private.batch.json',
  interval: 30_000,
  clock: globalThis,
  progress: (event) => console.error(event.kind, event.route.model),
});
```

### Fail over when a provider stalls

A provider can stop working through a batch and still hold it until its window ends: on 2026-12-16 Morph ran 209 of 267 requests in an hour and none of the rest in the next 21 hours. `Failover` takes two routes or more, in order, and a stall rule. When an attempt's `completed` count has not risen for the rule's time (a rising `failed` count is no progress), the next route starts with every request that has no answer yet. The stalled batch is not cancelled: both run, and the first answer of each request is the one given. A route is a batch API and its model, so the routes may be of other providers and other models:

```ts
import { anthropic } from '@ai-sdk/anthropic';

import {
  Failover,
  NoNewCompletedFor,
  ProviderBatch,
  Route,
} from '@zukhruf/batch';
import { OpenRouterBatch } from '@zukhruf/batch/openrouter';

const deepseek = (only: string) =>
  new Route({
    api: new OpenRouterBatch({ provider: { only: [only] } }),
    model: 'deepseek/deepseek-v4.1-flash-1017:batch',
  });

const batch = new ProviderBatch({
  sending: new Failover(
    [
      deepseek('morph'),
      deepseek('ambient'),
      new Route({
        api: anthropic.experimental_batch(),
        model: 'claude-haiku-5-5',
      }),
    ],
    new NoNewCompletedFor(60 * 60_000),
  ),
  reference: 'reviews.batch.json',
  interval: 30_000,
  clock: globalThis,
  progress: (event) => console.error(event.kind, event.route.model),
});

for await (const result of batch.send(options))
  console.log(result.id, result.model);
```

OpenRouter shows no row of a batch until it ends, so a failover pays again for what the stalled batch finished: the stall time sets the trade between paying twice and waiting, and `estimate`'s `cost.high` prices every route. A request whose batch ended without running it (expired, cancelled, or no row) goes to the next route; a stalled batch races on but holds no request back from it. On the last route, once no running or stalled batch holds the request, it comes back as that result, or as `failed` with the batch's status and error.

A route whose start fails with an error that proves that nothing started, such as OpenRouter's 404 for a model with no eligible `:batch` endpoint on the provider that `only` allows, has no batch and costs nothing. So `Failover` says `refused` and starts the same requests on the next route at once, also when the refused start was a stall's successor; the stalled batch races on. These errors prove it ([ADR 0013](./docs/adr/0013-a-start-is-saved-before-its-provider-is-asked-and-an-unknown-start-is-never-sent-again.md)):

- a 4xx status, except 408 and 409, and a 503 or a 529 (an overloaded provider);
- the AI SDK's `InvalidArgumentError`, `InvalidPromptError`, `LoadAPIKeyError`, `LoadSettingError`, `NoSuchModelError` and `UnsupportedFunctionalityError`;
- a connection that was never made: `ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN` or `UND_ERR_CONNECT_TIMEOUT` as the `code` of the error's `cause`.

Any other error leaves the outcome unknown, such as a socket that dropped after the body, a 500, a 200 that cannot be read, or an abort during the call: the provider may run the batch. The send then rejects with the start's own error (a `ModelCallError` for a failed model call, a `BatchSdkError` for an answer that cannot be read), and no other route starts. Only a later `send` or `estimate` throws `UnknownStartError` ([Resume after a crash](#resume-after-a-crash)).

A refusal never ends a send while a batch of it still runs: when every route left refused, the send waits for its running and stalled batches as on the last route, and a request they leave comes back `failed`. Only when the last route refused and no batch of the send still runs does the send reject, with a `NoRouteStartedError` that names each route's model and provider and why it refused, in route order. `WaitForEnd` rejects with its route's own refusal.

The `refused` event says why a route gave no batch: the provider's `statusCode` (when it answered), the `outcome` that its answer was read as, `nothing-started` or `unknown`, and the `error` with its `message`. `error` is what a send rejects with for the same cause, such as a `ModelCallError`, and holds no request of the batch ([Errors](#errors)). After an abort it is the signal's reason, as the caller gave it, which can hold the request of another call. Print the message, because a `Failover` that moved on gives no other sign of the first route's error:

```ts
const progress = (event: BatchProgress) => {
  if (event.kind === 'refused')
    console.error(`${event.route.model}: ${event.outcome}: ${event.message}`);
};
```

A last route that starts nothing gives no event when no batch of the send still runs: the send rejects with its error.

When a start is refused and its entry cannot be removed from `reference`, such as on a full disk, `progress` gets the `refused` event of any route, and the send rejects with an `AggregateError` whose `errors` are the refusal and the save's error. Delete the entry with no batch: nothing runs for it, and until then each send throws `UnknownStartError`.

Each result names the `route` that answered it and the `model` its request was sent to: the request's own model, or else the route's.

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

Each call is paid, so an answer reaches the reader before an error does. When a call fails with a defect or for a missing or refused key, or the signal aborts, no new call starts, the calls in flight are aborted, and the results that wait are read before the send rejects. A call that was cut this way has no answer and gives no result, but the provider may still bill it. The first read starts the calls, and a call keeps its place until the reader asks for the next result: at most `concurrency` requests are in flight or not yet read. The body of the loop also holds the place, so at a `concurrency` of 1 no call runs during it ([ADR 0017](./docs/adr/0017-a-local-batch-gives-every-answer-to-its-reader-before-its-error-and-the-readers-pace-holds-its-calls-back.md)).

`maxRetries` is how many times the AI SDK sends a request again after an error that can clear, such as an overload (HTTP 529), a rate limit (429) or a lost connection. The default is the AI SDK's own, 2, so an overload of more than 6 seconds fails the requests in flight. Give a larger number to wait out a longer one:

```ts
const patient = new LocalBatch({
  provider: createOpenRouter({}),
  model: 'z-ai/glm-5.4',
  concurrency: 4,
  maxRetries: 10,
});
```

The AI SDK (`ai` 7.1.5) waits 2 seconds before the first retry and doubles each wait, up to the 21st retry:

| `maxRetries` | Total wait before the request fails | Last wait        |
| ------------ | ----------------------------------- | ---------------- |
| 2 (default)  | 6 seconds                           | 4 seconds        |
| 8            | 8.5 minutes                         | 4.3 minutes      |
| 10           | 34 minutes                          | 17 minutes       |
| 12           | 2 hours 17 minutes                  | 1 hour 8 minutes |

From the 22nd retry, the doubled wait is over the limit of a Node.js timer (2^31 − 1 ms, about 25 days), and Node.js then waits 1 ms. The cause is in the AI SDK, which does not cap the wait.

The table holds when the provider names no wait. A `retry-after-ms` or `retry-after` header replaces a wait when it is under 60 seconds or shorter than that wait, so a provider that answers `retry-after: 5` each time uses up 10 retries in 50 seconds. A request that waits keeps its place in `concurrency`, and an abort of the signal ends the wait. A `maxRetries` that is negative or not an integer rejects the send with a `RangeError`, and no request leaves.

`estimate` and the `cost` of each result count one call for each request, and a request can reach the model up to `maxRetries + 1` times (#11417).

A `ProviderBatch` has no such setting: the provider's batch API waits for capacity itself.

A caller that records what it sent reads it from the batch, as it does from a `Route`: `batch.model`, `batch.providerOptions`, `batch.counter`, `batch.concurrency` and `batch.maxRetries` ([ADR 0018](./docs/adr/0018-a-local-batch-shows-what-it-sends-and-a-route-keeps-the-type-of-its-counter.md)). They are the values that the batch was built with: a request's own `model` or `providerOptions` still replaces them.

To stop early and keep every paid answer, abort the signal and read on until the send rejects. A `break` or a throw in the loop also stops the calls, but up to `concurrency - 1` paid answers are then not read. A `break` after a defect, a missing or refused key, or an abort still throws that error.

### Resume after a crash

`ProviderBatch` saves each start to `reference` just before it asks the provider: its route, that route's provider and model, the ids of its requests, their sha256 and the time. Once the provider answers, it adds the batch to that entry. Each save is on the disk before the next step ([ADR 0013](./docs/adr/0013-a-start-is-saved-before-its-provider-is-asked-and-an-unknown-start-is-never-sent-again.md)). When the process ends during the wait, run the same `send` again: it finds the file, attaches to every batch in it, and starts none of them again.

When the process ends, the signal aborts or the connection drops while the provider is asked, nobody knows whether the batch runs. The entry then stays with no batch:

```json
{
  "attempts": [
    {
      "route": 0,
      "provider": "anthropic.batch",
      "model": "claude-haiku-5-5",
      "ids": ["q1", "q2"],
      "sha256": "e6f8…556e",
      "startedAt": "2026-12-24T10:00:00.000Z"
    }
  ]
}
```

The next `send` or `estimate` throws `UnknownStartError` before it calls a provider, so a job that may be paid is never sent again by itself. First make sure that no process is still sending with this file: an entry has no batch while its start is on its way, and the provider lists a batch only once it accepted it. Only then look in the list of the entry's `provider` for a batch of that size, created at `startedAt`. Then do one of these:

- **The batch is there.** Add it to the entry, and the next `send` of the same requests on the same routes attaches to it: `"batch": { "version": 2, "id": "<its id>", "provider": "anthropic.batch" }`. The error's message has this object for the entry.
- **It is not there.** Delete that one entry, and keep any other: after a failover, the file also holds an older batch that can still run. A file with no entry left (`{ "attempts": [] }`) reads as no file.

A request can be paid twice in each of these cases, which the package does not prevent today:

- `Failover` starts the next route after a stall. The stalled batch still runs, and both are paid.
- `Failover` starts the next route after a 503 or a 529, and the provider had started the batch after all. No provider's page rules that out.
- The process ends after the last result was given and before the caller stored the results. The file is deleted once the last result was given, so the next `send` starts and pays for a new batch.
- Two sends with the same `reference` start at the same instant. Neither finds a file, so each starts a batch, and the file keeps only the one that was saved last.

Each sha256 is taken of the requests with its route's model and provider options filled in. So when every entry has its batch, a `send` whose route has another `model` or `providerOptions` is a `BatchMismatchError`, not an attach to the old batch. An entry with no batch comes first: it is an `UnknownStartError` that names the provider and model of the entry, whatever the sending has in its place now. A sending with fewer routes than the file names is a `BatchMismatchError` in both cases.

### Estimate a send before you pay

`estimate` takes the options of `send` and gives what that send would pay, before anything is paid ([ADR 0010](./docs/adr/0010-a-batch-estimates-a-send-from-the-providers-own-token-count-and-its-price.md)). The count comes only from the provider's own count endpoint, through the token counter that the batch was given. `AnthropicTokenCounter` comes from the subpath `@zukhruf/batch/anthropic`, which needs `@ai-sdk/anthropic`. Like `createAnthropic`, it reads `ANTHROPIC_API_KEY` when it is given no `apiKey`.

```ts
import { anthropic } from '@ai-sdk/anthropic';
import { Output } from 'ai';

import { ProviderBatch, Route, WaitForEnd } from '@zukhruf/batch';
import { AnthropicTokenCounter } from '@zukhruf/batch/anthropic';

const batch = new ProviderBatch({
  sending: new WaitForEnd(
    new Route({
      api: anthropic.experimental_batch(),
      model: 'claude-haiku-5-5',
      counter: new AnthropicTokenCounter(),
    }),
  ),
  reference: 'reviews.batch.json',
  interval: 30_000,
  clock: globalThis,
  progress: (event) => console.error(event.kind, event.route.model),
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

| `status`    | When                                                                                                                | What it carries                                                                                                                                                                                                                               |
| ----------- | ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `counted`   | Every route has a token counter (a `LocalBatch`: the batch has one), or the send has no requests.                   | `requests`, `inputTokens`, `maxOutputTokens` and `cost.low` of the first route (the counted input, no output), `cost.high` (the counted input and each request's most output, summed over every route), and `attempts`, the number of routes. |
| `resumed`   | A `ProviderBatch` whose `reference` holds batches of the same requests on the same routes. A send attaches to them. | `requests`. Nothing new is paid for them, and nothing is counted.                                                                                                                                                                             |
| `uncounted` | A route, or the `LocalBatch`, has no token counter.                                                                 | `requests` and `attempts`. The cost is not known.                                                                                                                                                                                             |

A caller that must know the cost before it pays can require a counter in its types. A `Route`, a `LocalBatch`, a `WaitForEnd` and a `Failover` keep the type of the counter they were given ([ADR 0018](./docs/adr/0018-a-local-batch-shows-what-it-sends-and-a-route-keeps-the-type-of-its-counter.md)):

```ts
type CountedSending = Sending & {
  readonly routes: readonly [Route<TokenCounter>, ...Route<TokenCounter>[]];
};
declare function sendWithin(
  budget: number,
  sending: CountedSending | LocalBatch<TokenCounter>,
): void;

const api = anthropic.experimental_batch();
const counter = new AnthropicTokenCounter();
sendWithin(5, new WaitForEnd(new Route({ api, model, counter })));
sendWithin(5, new WaitForEnd(new Route({ api, model }))); // does not compile
```

A route whose counter may be missing takes `counter: undefined`, and is not counted in its type.

A request with no `maxOutputTokens` gets the model's maximum output (for example 64,000 tokens), so set it to get a tight `cost.high`. The budget is the host's: the package gives the range, and the host compares it.

## What a call does underneath

| Call                                                                                     | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new ProviderBatch({ sending, reference, interval, clock, progress })`                   | Keeps the inputs. Nothing is sent.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `ProviderBatch.send(...)`, no requests                                                   | Gives no result and ends. No AI SDK function is called (`startBatch` refuses an empty list), and the file at `reference` is neither read nor written ([ADR 0008](./docs/adr/0008-an-empty-send-gives-no-result.md)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `ProviderBatch.send(...)`, no file at `reference`                                        | For each route, each request without its own `model` or `providerOptions` takes the route's, and genai-prices' `calcPrice` looks up the batch price of each model under the route's provider at zero usage (`UnknownPriceError` for a model it has no price for). Then `startBatch` of the AI SDK on the first route. Just before it calls the provider, the file gets `{ attempts }` with the start (`durableWrite` of `@zukhruf/fs`), and just after, the batch. Then `progress` `started`, and at each `interval` on `clock` (`delay` of `@zukhruf/async`) `getBatchStatus` of each batch that has not ended, with `progress` `status`. A batch that ended gives `progress` `ended` and each item of `getBatchResults` whose id has no answer yet, a succeeded one with the `cost` or `costError` of its route's model and its `usage`, and the `route`. A start whose error leaves its outcome unknown gives `progress` `refused`, keeps its entry and rejects the send. Under `Failover`, a start whose error proves that nothing started leaves the file, gives `progress` `refused` and starts the same ids on the next route, and once the last route refused, waits for the batches that still run as on the last route, or, with none, rejects with a `NoRouteStartedError` of every refusal; a batch whose `completed` count did not rise for the stall time, while a route follows it, gives `progress` `stalled` and starts the next route with the ids that have no answer; ids that an ended batch did not answer go to the next route, or come back on the last. Once every id has an answer, the file is deleted. |
| `ProviderBatch.estimate(...)`                                                            | No requests: `counted` at zero, and nothing is called. Else the same filled requests and price lookup as `send`, then: a file at `reference` whose attempts match gives `resumed`, one with a start that has no batch throws `UnknownStartError`, and one that does not match throws `BatchMismatchError`; a route with no `counter` gives `uncounted`; else each route's counter counts its requests, priced at the counted input with no output and with the most output under the route's provider and model; `low` is the first route's, `high` the sum over the routes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `LocalBatch.estimate(...)`                                                               | No requests: `counted` at zero. Else the same filled requests and standard price lookup as each call, then `uncounted` with no `counter`, or the count and price as in `ProviderBatch`. A request whose model the provider does not have is not counted: its send is a failed result, which costs nothing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `AnthropicTokenCounter.count(...)`                                                       | `startBatch` with a batch API of its own (`createAnthropic({ apiKey, baseURL, fetch })`), which starts each request as a batch of one: its `fetch` keeps the `POST …/messages/batches` body and sends nothing. Then for each request, at most 10 at once, `POST …/messages/count_tokens` with only the fields that the endpoint takes (`model`, `messages`, `system`, `output_config`, `tools` and the other fields of `MessageCountTokensParams`). The most output is the request's `max_tokens`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `new OpenRouterBatch({ apiKey, baseURL, provider })`                                     | Keeps the inputs. Nothing is sent.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `OpenRouterBatch`, start                                                                 | For each request, the `doGenerate` of `createOpenRouter({ apiKey, baseURL, fetch }).chat(model)`, whose `fetch` keeps the `POST …/chat/completions` request and sends nothing. A kept body with a `provider` key, or with another model than the first request's, refuses the start with `InvalidArgumentError` before any call: under `Failover` the next route starts. Then `POST …/batches` with `endpoint`, `model`, `provider` and `callback_url` before `requests` (OpenRouter answers 400 when `requests` comes first), each request as `{ custom_id, body }` with the kept body, and the kept headers.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `OpenRouterBatch`, status                                                                | `GET …/batches/{id}`: `validating`, `in_progress` and `finalizing` are `pending`; `completed` is `completed`; `failed`, `expired` and `cancelled` are `failed`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `OpenRouterBatch`, results                                                               | `GET …/batches/{id}/results`, then each next page by its `next_cursor`. The AI SDK asks for a lost first page up to 3 times, and for a later page once: the send rejects, and the next one reads the results again. A row's `response.body` goes through the chat model's `doGenerate`, whose `fetch` answers with that body and its `status_code`; a row with an `error`, or a body the chat model refuses, is a `failed` item. An empty first page reads `GET …/batches/{id}`: a `completed` batch rejects with an `Error` that names it, and a `failed`, `expired` or `cancelled` one gives no item.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `ProviderBatch.send(...)`, a file at `reference`                                         | After the same price lookup: an entry with no batch throws `UnknownStartError`, whatever the requests are. Else, when each attempt's route is one of the sending's and follows the route of the attempt before it (a refused route has none), its ids are these requests' (the first attempt's are all of them), and its `sha256` is that of those requests as its route fills them and the output's JSON schema, the same steps from the wait on, for every attempt. Else `BatchMismatchError`, and nothing is sent.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `new LocalBatch({ provider, counter, model, providerOptions, concurrency, maxRetries })` | Keeps the inputs, and shows each but `provider`. Nothing is sent.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `LocalBatch.send(...)`                                                                   | The first read starts the calls. Each request without its own `model` or `providerOptions` takes the batch's, then `ErrGroup.map` of `@zukhruf/async` runs `generateText` for each request through `provider.languageModel(model)`, each as a `LocalCall` with the batch's `maxRetries`. A call keeps its place until the reader asks for the next result: at most `concurrency` requests are in flight or not yet read, and the body of the loop also holds a place. The call looks up the standard price of the language model's `provider` and `modelId` at zero usage before `generateText` (`UnknownPriceError` for a model genai-prices has no price for), and turns its reply, or its error other than a missing or refused key, into a result, a succeeded one with the `cost` or `costError` of its `usage`. The results come in the order in which their calls end. After a defect, a missing or refused key, or an abort no new call starts, the calls in flight are aborted, and the results that wait are read before the send rejects. No requests: no result, and no call.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

## Results

Each result is the AI SDK's `TextBatchItemResult`, keyed by the request's `id`, in the order the results arrive. A `ProviderBatch` result also carries the `route` whose batch answered it:

| `status`                       | Meaning                                                                                                                                                                        | From `LocalBatch`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `succeeded` with `output`      | The reply fits the output; `output` is `unknown` until the caller narrows it.                                                                                                  | `generateText` gave an output.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `succeeded` with `outputError` | The model replied, but the reply does not fit the output, its `Output` threw while it parsed it, or it ended with no text. Its `text`, `usage` and `cost` or `costError` stay. | `NoObjectGeneratedError`, `NoOutputGeneratedError`, or any error of a host's own `Output`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `failed` with `error`          | The provider refused or failed the request.                                                                                                                                    | Any other error of the AI SDK (`AISDKError`), such as `APICallError` with its `statusCode`. After the AI SDK's retries, the last error. The `message` is the one that a rejection with the same error has. For a failed model call that is the message of its `ModelCallError`: the known key shapes are masked, and at most 400 characters stay. For any other error it is the error's own only when it holds no value of a request or an answer; else it gives the name. A call that a defect or an abort cut gives no result. A missing key and a 401 give none either: they stop the batch with a `ModelCallError`. |
| `cancelled` or `expired`       | The provider did not run the request before the batch ended.                                                                                                                   | Never.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

A `succeeded` result carries `cost` or `costError`, from either batch. `cost` is genai-prices' `input_price`, `output_price` and `total_price` of its model and `usage`, in US dollars. A `ProviderBatch` result is priced at the batch price, and a `LocalBatch` result at the standard price. `costError` says in its `message` why the cost of a paid reply is not known: genai-prices refused the `usage`, such as more cached input tokens than input tokens, or the `usage` has no count of the input or the output tokens. The `text`, the `usage` and the `output` are there, and the send goes on. After the AI SDK's retries, `usage` and `cost` are those of the last attempt: an earlier attempt that the provider charged for is not in them. The other results carry neither.

A result that is not `succeeded` stops nothing: the other requests go on.

A `send` with no requests gives no result and ends, from either batch ([ADR 0008](./docs/adr/0008-an-empty-send-gives-no-result.md)).

## Errors

A failed model call leaves `send` and `estimate` as a `ModelCallError` of `@zukhruf/model-middleware/calls`: a missing key, a refusal, a lost network (the table names one that does not). It has the status and the provider's words, and no field with the request. Any other error of the AI SDK, and Node's `Invalid URL` for the `url` of a tool result, leaves as a `BatchSdkError`, with no request and no answer in it ([ADR 0015](./docs/adr/0015-an-error-leaves-the-package-through-one-exit-and-an-ai-sdk-error-that-is-no-failed-model-call-leaves-as-a-batchsdkerror.md)). So a host needs no class of the AI SDK, and the prompts of a batch are on no error; only the provider's own words can repeat a part of one. An API key is on one error: a key with a line break inside it gives Node's `TypeError`, whose message has the whole key. `report` of `@zukhruf/errors` gives the message for every error that a person can fix, and the stack text for any other ([ADR 0014](./docs/adr/0014-a-refusal-leaves-the-package-as-a-modelcallerror-and-the-route-choice-reads-the-raw-error.md)):

```ts
import { report } from '@zukhruf/errors';

try {
  for await (const result of batch.send(options)) console.log(result.id);
} catch (error) {
  const printed = report(error);
  console.error(
    printed.kind === 'operational' ? printed.message : printed.stack,
  );
  process.exitCode = 1;
}
```

`report` gives the message alone for `ModelCallError`, `NoRouteStartedError`, `BatchMismatchError`, `UnknownStartError` and `UnknownPriceError`.

| Error                                                                        | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | What the caller does                                                                                                                                                                                                                         |
| ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BatchMismatchError`                                                         | `reference` holds batches that were started for other requests, another output, a route's other `model` or `providerOptions`, on a route the sending does not have, or on a route that does not follow the route of the attempt before it. A batch in the file may still run and cost money.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Send what the file was started with to get its results, or give another path. Delete the file only when no batch in it runs.                                                                                                                 |
| `UnknownStartError`                                                          | `reference` holds a start with no batch: the process ended, the signal aborted or the answer was lost while the provider was asked, so a batch may run. The send that lost the answer rejects with the start's own error; each later `send` and `estimate` throws this one before it calls a provider.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Make sure that no process still sends with the file, then add the batch to the entry or delete that one entry ([Resume after a crash](#resume-after-a-crash)).                                                                               |
| `Error` that names a batch                                                   | The provider started the batch, but the file could not be saved with it. The entry stays with no batch.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Add the batch that the message gives to the entry, and send again.                                                                                                                                                                           |
| `UnknownPriceError`                                                          | genai-prices has no price for a request's provider and model. `ProviderBatch` throws it before it starts the batch, `LocalBatch` before the call of that request, and `ModelPrices.cost` when it prices the call.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Send to a priced model, or move to a newer genai-prices.                                                                                                                                                                                     |
| The `signal`'s reason                                                        | The signal aborted. A provider batch keeps running at the provider, and its file stays, so the next `send` resumes it. An abort while the provider is asked to start leaves an unknown start, whatever the reason is but for one form, so the next `send` throws `UnknownStartError`; a refusal whose status came before the abort can still remove the entry. One form of a reason is still read as a refusal: an `APICallError` with a 4xx status, a network `code` on itself and no `cause`. Then the entry leaves the file, and the next `send` can start a second batch ([ADR 0015](docs/adr/0015-an-error-leaves-the-package-through-one-exit-and-an-ai-sdk-error-that-is-no-failed-model-call-leaves-as-a-batchsdkerror.md)). An abort before the provider is asked leaves no entry. A local batch starts no new call, and the calls in flight get the abort.                                                                                                                                                                                                                                                                                                              | Nothing, or send again.                                                                                                                                                                                                                      |
| Any other error in `LocalBatch`                                              | A defect of a call, such as a `TypeError`, also in an attempt that the AI SDK sent again. It stops the batch. An error of the `Output` is an `outputError`, and a usage with no price is a `costError`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Fix the defect.                                                                                                                                                                                                                              |
| `ModelCallError`                                                             | A model call failed in a way that a person can fix, and `failure.kind` says which: `not-configured` (no `apiKey`, and no `ANTHROPIC_API_KEY` or `OPENROUTER_API_KEY` in the environment), `no-such-model`, `refused` with its `statusCode`, or `no-answer` (also for the `TypeError` of a `fetch` that found or reached no host, as Bun throws it). It comes from a refused start under `WaitForEnd` (under `Failover` the next route starts, and the send rejects, with a `NoRouteStartedError`, only when no route is left and no batch of it runs), from a start whose outcome is unknown, a status check, a read of the results, a missing key, a 401, or any refusal of the AI Gateway in `LocalBatch.send`, which stops the batch, and the token count of an estimate, such as a 429 above Anthropic's rate limit, whose message names `count_tokens`. One lost network gives no `ModelCallError`: a connection that breaks while the results of `@ai-sdk/anthropic` stream rejects with Node's `TypeError: terminated`. The file keeps the batch, so the next `send` reads them again. After a start whose outcome is unknown, the next `send` throws `UnknownStartError`. | Read the message and fix the key, the quota, the model name or the network. Do not choose a next step from `kind`: a refused connection and a socket that dropped after the body are both `no-answer`, and a batch may run after the second. |
| `BatchSdkError` with `type` `AI_InvalidArgumentError` from `OpenRouterBatch` | The requests of a send go to more than one model: one OpenRouter batch holds one model. Or a request's body carries a `provider` (from `providerOptions.openrouter.provider`, for example), which OpenRouter's Batch API ignores. No batch is created. Under `WaitForEnd` the send rejects with this error. Under `Failover` the next route starts, and the send rejects, with a `NoRouteStartedError`, only when no route is left and no batch of it runs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Send each model in its own batch. Set routing with `OpenRouterBatch`'s `provider` option, and ZDR with the account's privacy settings or a key's guardrail.                                                                                  |
| `NoRouteStartedError`                                                        | Every route left of a `Failover` failed to start a batch with an error that proves that nothing started, and no batch of the send still runs. `refusals` has the `provider`, the `model` and the `message` of each, in route order, and its message joins them. Nothing was paid for them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Fix the routes, such as a provider that no longer serves the model in batch, and send again.                                                                                                                                                 |
| `AggregateError`                                                             | A refused start whose entry could not be removed from `reference`. Its `errors` are the refusal and the save's error.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Delete the entry with no batch: nothing runs for it.                                                                                                                                                                                         |
| `BatchSdkError`                                                              | The AI SDK refused to build a request, such as two requests with one id or a wrong provider option, or could not read an answer, such as a 200 with other JSON and no `error` in it. Or the `url` of a tool result is no URL. Or an error of your own token counter or batch API has an error of the AI SDK under it. `type` is the name of the error, such as `AI_InvalidPromptError`. The message is the error's own only when it holds no value of a request or an answer; else it gives the name.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Print it with `report`: from a `ProviderBatch`, the stack names your call. Correct the request. To see the value that the SDK refused, call the AI SDK with the same request.                                                                |
| Any other error                                                              | A bug, such as a `TypeError`. It rejects as the same object.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Fix the bug.                                                                                                                                                                                                                                 |

## What the package does not do

- **It prices a one-hour cache write at the five-minute rate.** The AI SDK's `usage` has one count of cache writes, so the price of the longer cache is not known.
- **It does not apply Anthropic's US-only `inference_geo` rate (1.1×).** The AI SDK's `usage` does not say where the request ran.
- **The `cost` is the price at the time the result is read.** genai-prices gives the price of today, not of the day the provider ran the request.
- **It does not know that a count of 0 means no count.** `@openrouter/ai-sdk-provider` 3.1.0 gives 0 input and 0 output tokens for a reply with no `usage`, so such a reply has a `cost` of 0 and no `costError`. `@ai-sdk/openai-compatible` 3.0.105 gives 0 for a count that is missing inside a `usage`, and `undefined`, which is a `costError`, only when the whole `usage` is absent.
- It has no default provider. The AI SDK's batch functions send to the Vercel AI Gateway when no provider is given, so a `Route`'s `api` is required.
- **It does not cancel a stalled batch.** On OpenRouter's non-OpenAI providers a cancel returns no rows, so a `Failover` races the stalled batch instead ([ADR 0012](./docs/adr/0012-a-stalled-batch-fails-over-to-the-next-route-and-races-the-stalled-one.md)).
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

// The cost as genai-prices gives it in US dollars, or why it is not known.
type Cost =
  | {
      readonly cost: ModelPriceCalculationResult; // { input_price, output_price, total_price }
      readonly costError?: undefined;
    }
  | {
      readonly cost?: undefined;
      readonly costError: { readonly message: string; readonly type: string };
    };

// The AI SDK's batch item; a succeeded item also carries its cost or its
// costError.
type BatchResult =
  Experimental_TextBatchItemResult<
    ToolSet,
    Output.Output<unknown>
  > extends infer Item
    ? Item extends { readonly status: 'succeeded' }
      ? Item & Cost
      : Item
    : never;

type BatchEstimate =
  | {
      readonly status: 'counted';
      readonly requests: number;
      readonly inputTokens: number;
      readonly maxOutputTokens: number;
      readonly attempts: number; // the number of routes; 1 for a LocalBatch
      readonly cost: {
        readonly low: ModelPriceCalculationResult; // the first route's counted input, no output
        readonly high: ModelPriceCalculationResult; // the counted input, each request's most output, on every route
      };
    }
  | { readonly status: 'resumed'; readonly requests: number }
  | {
      readonly status: 'uncounted';
      readonly requests: number;
      readonly attempts: number;
    };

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

// A batch API, such as anthropic.experimental_batch(), and the model that a
// request without its own goes to. C is the type of its counter: Route<TokenCounter>
// is a route that counts, and Route one that may count or not.
class Route<C extends TokenCounter | undefined = TokenCounter | undefined> {
  constructor(
    options: {
      readonly api: BatchApi; // Extract<Experimental_BatchProvider, { doStartBatch: unknown }>
      readonly model: string;
      readonly providerOptions?: ProviderOptions;
    } & (undefined extends C
      ? { readonly counter?: C }
      : { readonly counter: C }),
  );
  readonly api: BatchApi;
  readonly model: string;
  readonly providerOptions: ProviderOptions | undefined; // read what the route sends, e.g. for a request hash
  readonly counter: C;
}

interface Sending {
  readonly routes: readonly [Route, ...Route[]];
  stalled(attempt: Running, now: number): boolean;
  // What a send rejects with once its last route refused to start a batch:
  // WaitForEnd its route's own refusal, Failover a NoRouteStartedError of all.
  refused(last: Refusal, earlier: readonly Refusal[]): Error;
}
// A start whose error proves that no batch exists.
type Refusal = { readonly route: Route; readonly error: Error };
class WaitForEnd<R extends Route = Route> implements Sending {
  constructor(route: R);
  readonly routes: readonly [R];
}
class Failover<
  Routes extends readonly [Route, Route, ...Route[]] = readonly [
    Route,
    Route,
    ...Route[],
  ],
> implements Sending {
  constructor(routes: Routes, stall: StallRule);
  readonly routes: Readonly<Routes>;
}

interface StallRule {
  stalled(attempt: Running, now: number): boolean;
}
// A stall: requestCounts.completed did not rise for ms.
class NoNewCompletedFor implements StallRule {
  constructor(ms: number);
}

// The states of one batch that a send started: Running, Stalled (with its
// successor) and Ended (the only one with results()).
class Running {
  readonly sent: Sent; // { route, index, batch, ids, sha256, startedAt? }
  readonly counts: RequestCounts | undefined;
  readonly progressedAt: number; // clock.performance.now() of the last rise of completed
}

type RoutedResult = BatchResult & {
  readonly route: Route;
  readonly model: string; // the request's own model, or else the route's
};

type BatchProgress =
  | { kind: 'started'; route: Route; batch: string; requests: number }
  | {
      kind: 'status';
      route: Route;
      batch: string;
      counts: RequestCounts | undefined;
      sinceProgress: number;
    }
  | {
      kind: 'stalled';
      route: Route;
      batch: string;
      counts: RequestCounts | undefined;
      successor: string;
    }
  | {
      kind: 'ended';
      route: Route;
      batch: string;
      status: Experimental_BatchStatus;
    }
  // the start gave no batch: after 'nothing-started' the next route starts at
  // once, and after 'unknown' the send rejects
  | {
      kind: 'refused';
      route: Route;
      outcome: 'nothing-started' | 'unknown';
      statusCode: number | undefined; // the provider's, when it answered
      message: string; // of error
      error: unknown; // as send rejects with it, such as a ModelCallError or a BatchSdkError
    };

class ProviderBatch implements Batch {
  constructor(options: {
    readonly sending: Sending;
    readonly reference: string;
    readonly interval: number;
    readonly clock: WallClock; // the wall times of a start and a stall go into the file
    readonly progress: (progress: BatchProgress) => void;
  });
  send(options: BatchOptions): AsyncIterable<RoutedResult>;
}

// C is the type of its counter, as in a Route.
class LocalBatch<
  C extends TokenCounter | undefined = TokenCounter | undefined,
> implements Batch {
  constructor(
    options: {
      readonly provider: LanguageModelProvider; // { languageModel(modelId: string): Exclude<LanguageModel, string> }
      readonly model: string;
      readonly providerOptions?: ProviderOptions;
      readonly concurrency: number;
      readonly maxRetries?: number; // the AI SDK's default, 2
    } & (undefined extends C
      ? { readonly counter?: C }
      : { readonly counter: C }),
  );
  readonly model: string;
  readonly providerOptions: ProviderOptions | undefined;
  readonly counter: C;
  readonly concurrency: number;
  readonly maxRetries: number;
}

// From @zukhruf/batch/anthropic. With no apiKey, createAnthropic reads
// ANTHROPIC_API_KEY; baseURL is Anthropic's API by default. The subpath also
// exports the types ModelRequest, TokenCount and TokenCounter.
class AnthropicTokenCounter implements TokenCounter {
  constructor(options?: {
    readonly apiKey?: string;
    readonly baseURL?: string;
  });
}

// From @zukhruf/batch/openrouter. With no apiKey, createOpenRouter reads
// OPENROUTER_API_KEY; baseURL is OpenRouter's API by default. provider is
// OpenRouter's batch routing. The Experimental_ types of its methods are those
// of @ai-sdk/provider.
class OpenRouterBatch implements BatchApi {
  readonly provider: 'openrouter.batch';
  constructor(options?: {
    readonly apiKey?: string;
    readonly baseURL?: string;
    readonly provider?: BatchRouting;
  });
  doStartBatch(
    options: Experimental_BatchV4StartOptions,
  ): Promise<Experimental_BatchV4StartResult>;
  doGetBatchStatus(
    options: Experimental_BatchV4OperationOptions,
  ): Promise<Experimental_BatchV4Status>;
  doGetBatchResults(
    options: Experimental_BatchV4OperationOptions,
  ): Promise<ReadableStream<Experimental_TextBatchV4ItemResult>>;
}

// From @zukhruf/batch/openrouter, which also exports the type BatchApi.
type BatchRouting = {
  readonly only?: readonly string[];
  readonly allow_fallbacks?: boolean;
};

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

// The file holds a start with no batch, so a batch may run.
class UnknownStartError extends Error {
  readonly path: string;
  readonly provider: string; // of the start, as its entry names it, such as anthropic.batch
  readonly model: string;
  readonly startedAt: string; // the wall time just before the provider was asked
  readonly requests: number;
}

// Every route left refused to start a batch, and no batch of the send runs.
class NoRouteStartedError extends Error {
  readonly refusals: readonly {
    readonly provider: string;
    readonly model: string;
    readonly message: string;
  }[];
}

// An error of the AI SDK that is no failed model call. It holds no request and no
// answer.
class BatchSdkError extends Error {
  readonly type: string; // the SDK's name of its class, such as AI_InvalidPromptError
}

class UnknownPriceError extends Error {
  readonly provider: string; // genai-prices' provider id, such as anthropic
  readonly model: string;
}
```

A route's or a `LocalBatch`'s `model` is the model id that a request without its own `model` goes to; its `providerOptions` are the AI SDK's provider options that a request without its own takes whole. `output` is required: `Output.text()` for plain text. `signal` is required, with `undefined` for none, as `poll` and `ErrGroup` of `@zukhruf/async` take their signal.

## Why not an npm package

| Candidate                                       | Last release | Downloads a week | Why not                                                                                                                                                                                                                                                                              |
| ----------------------------------------------- | ------------ | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ai` 7.1.3 alone                                | 2026-12-09   | —                | Has the provider batch functions, but no local batch, no wait and no resume file: each caller writes them.                                                                                                                                                                           |
| `@agentproto/batch` 0.2.5                       | 2026-12-03   | 2,649            | One contract over Anthropic, OpenRouter and a local queue, with a store and a poll helper. Its requests are raw Anthropic Messages bodies, not AI SDK requests: structured output is a hand-written `output_config` and a hand-parsed reply. It takes no `AbortSignal` and no clock. |
| `@openrouter/ai-sdk-provider` 3.1.0             | —            | —                | OpenRouter's own AI SDK provider. It has no batch API ([ADR 0011](./docs/adr/0011-openrouters-batch-api-is-a-batch-api-of-this-package.md)).                                                                                                                                         |
| `@ai-sdk/openai` 4.0.133 `experimental_batch()` | —            | —                | Uploads a JSONL file and creates the batch with its `input_file_id` and no model; OpenRouter's batch takes its requests inline with one top-level model.                                                                                                                             |
| `llm-batchkit` 0.3.1                            | 2026-11-27   | 121              | Lints, splits and submits JSONL files from a CLI, for OpenAI and Azure.                                                                                                                                                                                                              |

## Who uses it

| Consumer                                                                                                                               | Since                                                                                  | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| capricious `@capricious/assessor` (was retrieval-eval `@retrieval-eval/judge`) (#7695, #7716)                                          | 0.8.404, retrieval-eval db1cff6 (2026-12-09); in capricious since b2e6d2c (2026-12-13) | `UmbrelaJudge` gives UMBRELA's prompt for each pool pair and reads each pair's grade, token usage and cost from the `RoutedResult`s that the `judge` stage of `@capricious/cli` gets from its `ProviderBatch`, as one `JudgedReply` for each result, which keeps the request of the `Route` that answered (`packages/assessor/src/judging/rubric-judge.ts`; since capricious 3211dea); the working copy that came before is deleted. Since capricious 1b92fa1 (#9220), `RoutedJudge` gives the `BatchOptions` that the `judge` and `judge-check` stages send through `ProviderBatch`, each request's `temperature` and `seed` from the judge's declared sampling (kind 'temperature' only; assessor ADR 0003), and the `JudgedReply` of each result as it arrives (`packages/assessor/src/judging/routed-judge.ts`), from which `JudgingRoutes` makes the judgments of each `Route` that answered (`judging-routes.ts`, since capricious 3211dea)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| capricious `@capricious/stages` (was `@capricious/cli` until capricious 3191bc0, and retrieval-eval `packages/retrieval-eval`) (#7756) | 0.8.404, retrieval-eval b719e87 (2026-12-10); in capricious since b2e6d2c (2026-12-13) | The declared framework's `judge` stage (`packages/stages/src/judge-stage.ts`) sends the pool's holes through one `ProviderBatch` with the judge file's `sending` (`WaitForEnd` or `Failover` of `Route`s, each with its batch API, model, providerOptions and optional counter; since 0.8.636, capricious 269c4e5), the `BatchOptions` of `RoutedJudge` of `@capricious/assessor` (since capricious 1b92fa1), and a `progress` callback whose `batch` event the bin of `@capricious/cli` prints as a line (`render.ts`, since capricious d2b64e3) when a batch starts, stalls or ends and when a route refuses to start its batch (since 0.8.641, capricious 16fa21e, whose loader also requires a sending's `refused` method), with "the send stops, and no other route starts" for a start whose outcome is unknown (since capricious d0c5972), writes one judgments file for each route that answered, and writes the sum of the costs of the answered results that have a `cost` into the judgments file (since retrieval-eval 86c6ced, @zukhruf/batch 0.8.458), whose `usage.unknown.cost` says how many have a `costError` (since 0.8.809, capricious adf60c0), and keeps its reference at `<outDir>/.journal/<collection>/<split>/judgments/<judge>.batch.json`, in a folder that no stage hashes (since capricious 69be649; a record at the earlier `pending.batch.json` is moved there once). The `judge-check` stage sends the pairs for people to grade the same way, and keeps its reference at `<outDir>/.journal/<collection>/<split>/judge-checks/<judge>.batch.json`; since retrieval-eval 8317ca9 and b1f4d97 (#7962) `plan` prices a held judge stage with `estimate()` and SciFact's `new AnthropicTokenCounter()`, and `judge` refuses a batch whose high estimate is above the evaluation's budget. Since capricious 6022e9e (#8119) each run worker prices every model call of a query with `new ModelPrices({})` (`packages/run/src/model-calls.ts` of `@capricious/run` since capricious 030bb29) |
| capricious `apps/scifact` (retrieval-eval until #8172; #7991)                                                                          | 0.8.477, retrieval-eval d31b9ca (2026-12-12)                                           | SciFact's judge file gives the `judge` stage `new Failover([route('ambient'), route('sail-research')], new NoNewCompletedFor(60 * 60_000))`, each route `new OpenRouterBatch({ provider: { only: [provider] } })` with `deepseek/deepseek-v4.1-flash-1017:batch` (since capricious c3adbe6: Morph dropped batch mode for the model on 2026-12-17; from 269c4e5 a third route on Morph led; before, one `OpenRouterBatch` on Morph), and `maxOutputTokens: 4096`, in place of Haiku's `anthropic.experimental_batch()`; its routes have no counter, so its evaluation declares no budget                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| agent-backlog `apps/eval/search` (#10141)                                                                                              | 0.8.816, agent-backlog 934e713 (2026-12-26)                                            | Three judge files (`umbrela-haiku.ts`, `same-work-sonnet.ts` and `same-work-opus.ts` in `src/judges/`) send through `new LocalBatch({ provider: claudePlan, concurrency: 8, maxRetries: 10 })`, each with its model and `providerOptions`; `claudePlan` is the provider of `@deepagents/providers/claude-code` (`src/judges/claude-plan.ts`, agent-backlog c4a32f9)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
