# A batch is a way of sending, not a model

Status: accepted by Ezz on 2026-12-09 (#7713).

Superseded in part on 2026-12-09 for the model. A batch now also holds a default `model` and default `providerOptions`, and a request without its own goes to them ([ADR 0007](./0007-a-batch-holds-the-default-model-and-provider-options-and-a-request-may-replace-them.md)). The first two items below no longer hold as written. The way of sending, the `Batch` interface and the caller's choice of class stay true.

The first design of the judge held the way of sending inside a model class: `AnthropicModel` sent through promptfoo, and a later draft had `BatchGrading` and `CallGrading`. Ezz refused each one ("you still mixing classes", "why you still couple them?"). The model, the settings and what the requests ask are not the business of the code that sends them.

Inspect AI makes batching a run option (`eval(..., batch=True)`), apart from the model. `@agentproto/batch` says in its README: "Batch is not a model — it's a delivery mode."

## Decision

- A request carries its own model and settings, as the AI SDK's batch request does.
- A batch holds only how the requests travel: the provider and the reference file for `ProviderBatch`, the provider and the concurrency for `LocalBatch`.
- Both implement one interface, `Batch`, with one method, `send` (Strategy). The caller picks the class, and the code that reads the results does not change.
- A provider with no batch API gets `LocalBatch`, and the caller sees the choice. The package does not switch to local calls on its own, as Inspect AI does when a provider has no batch API.
