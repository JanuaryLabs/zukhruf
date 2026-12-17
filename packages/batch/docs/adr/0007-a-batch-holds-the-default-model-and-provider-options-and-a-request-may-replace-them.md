# A batch holds the default model and provider options, and a request may replace them

Changed on 2026-12-17 (#9062) by [ADR 0012](./0012-a-stalled-batch-fails-over-to-the-next-route-and-races-the-stalled-one.md): for `ProviderBatch`, the model and the provider options belong to each `Route`, not to the batch, so each attempt fills a request with its own route's. A request's own model and provider options still replace them, on every route. `LocalBatch` is unchanged.

Status: accepted by Ezz on 2026-12-09.

ADR 0002 put the model and the provider options on each request, as the AI SDK's batch request does. A caller such as retrieval-eval's judge sends thousands of requests to one model with one set of provider options, and had to write both into every request. The AI SDK's `startBatch` has no batch-level model either: each request carries its own `model`.

## Decision

- `ProviderBatch` and `LocalBatch` take `model` (required: the model id that a request without its own `model` goes to) and `providerOptions` (optional: the AI SDK's provider options, since a batch with none is valid).
- In `BatchRequest`, `model` is optional, as `providerOptions` already is. Every other field (prompt or messages, `temperature`, `maxOutputTokens`, …) stays on the request.
- A request's own `model` or `providerOptions` replaces the batch's whole. Provider options are not deep-merged: a merge would send settings that neither the batch nor the request wrote down as one set.
- `BatchDefaults` fills each request in one place that both batches use, so the request that reaches `startBatch` is the request that `LocalCall` sends to `generateText` through `provider.languageModel(model)`.
- `ProviderBatch` hashes the filled requests for its reference file (ADR 0004). A `send` from a batch with another `model` or `providerOptions` is a `BatchMismatchError`, not a silent attach to a batch that was started for another model.
- The fill keeps the keys of a request in their place, so a request that names its own `model` and `providerOptions` hashes as it did in 0.8.403.

## Rejected

- **A deep merge of the batch's and the request's provider options**: a request could not drop a batch option, and the options sent would be a third set that no code states.
- **Defaults on `send`**: the model and provider options would travel beside the requests on every call, and the class that knows the provider would not know its model.
