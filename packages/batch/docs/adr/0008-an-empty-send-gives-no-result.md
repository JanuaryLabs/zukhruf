# An empty send gives no result

Status: accepted by Ezz on 2026-12-09 (#7727).

`ai` 7.1.3's `startBatch` refuses an empty list (`validateRequests`: "requests must not be empty", an `InvalidArgumentError`), so `ProviderBatch.send` with no requests threw, while `LocalBatch.send` with no requests gave no result. A caller that filters its requests, such as a judge whose pairs are all graded already, would need a check of its own before each send, and the two batches would not replace each other.

## Decision

- `send({ requests: [], output, signal })` gives no result and ends, in both batches.
- `ProviderBatch` then calls no AI SDK function, and neither reads nor writes the file at `reference`: an empty send has nothing to pay for and nothing to resume, so a file of another batch stays for the next `send` that has requests.

## Consequences

- An empty send under a reference file of other requests is not a `BatchMismatchError`: it asks for nothing that the file could answer wrongly.
