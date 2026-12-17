# A provider batch waits with poll on a clock that the caller gives

Superseded in part on 2026-12-17 (#9062) by [ADR 0012](./0012-a-stalled-batch-fails-over-to-the-next-route-and-races-the-stalled-one.md): "No deadline" holds for `WaitForEnd` only. A `Failover` starts its next route when an attempt's completed count has not risen for its stall time, since a provider can stop working through a batch and still hold it to the end of its window. The poll on the caller's clock and the abort stand; the clock is a `WallClock`, for the time of a stall.

Status: accepted by Ezz on 2026-12-09 (#7713).

A provider batch ends between minutes and 24 hours after it starts. zukhruf ADR 0004 says that a library that waits takes the clock as an input, so a test can move a fake clock instead of waiting.

## Decision

- `ProviderBatch` takes `interval` and `clock`, and waits with `poll` of `@zukhruf/async`: it calls `getBatchStatus` every `interval` milliseconds on `clock` until the status is not `pending`.
- `send` takes `signal`. Its abort stops the wait with the signal's reason. The batch keeps running at the provider, and its reference file stays (ADR 0004).
- No deadline: the provider ends every batch within its own window (24 hours at Anthropic and OpenAI), and the status then is not `pending`.

## Rejected

- **Webhooks** (the AI SDK's `webhookUrl`): they need a public HTTPS endpoint. A later release can take one.
