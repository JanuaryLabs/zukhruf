# A sample of a system that calls no model has no call

Status: Proposed 2026-12-07 (backlog #7501), for Ezz's review. A core ADR: it moves to docs/adr/ when accepted.

`Sample.call` is required (`scoring/run-log.ts:37`; [ADR 0007](../../../adr/0007-a-run-log-keeps-each-answer-of-a-run-with-its-case-scorecard-metadata-usage-and-latency.md)). A retriever, a BM25 baseline or any system read from a TREC run calls no model, so memory-curator writes a filler `{ replayed: false, usage: undefined, responseModel: undefined }` (`score.ts:156`) that claims a call that did not happen. #7501 asks for "no filler call object".

## Decision

`call` becomes `Call | undefined` on `Sample`: undefined says the system called no model. `Rankings.samples` gives `call: undefined`. Readers of `call` (`CostAndLatency`, the promptfoo adapter) treat undefined as no usage.

## Considered Options

- **Keep `call` required; export a `Call` for "no call".** Still a value that claims a call.
- **Two sample types (model, no model).** Doubles every reader of samples for one field.
- **`call` undefined when no model was called.** This option is proposed.

## Consequences

- A change that callers see in the core: code that reads `sample.call.usage` reads `sample.call?.usage`. The consumers on the devbox that build samples by hand: memory-curator `score.ts`.
