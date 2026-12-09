# A result carries its output as unknown, and the caller narrows it

Status: accepted by Ezz on 2026-12-09 (#7713).

The paper gave `Batch` a generic `send<OUTPUT>`, so a result's `output` had the type of the output's schema. zukhruf's lint rule `island/no-generic-port` (`@zukhruf/eslint`, since 2026-10-06) refuses a port whose methods are generic in their response: "A generic response forces every test stub to assert into T or to return any." The generic also forced an overload and a conditional-type workaround inside `LocalBatch`, because TypeScript cannot check the AI SDK's batch item type while `OUTPUT` is generic.

## Decision

- Ezz chose on 2026-12-09 to follow the rule ("Follow the rule (Recommended)"), over dropping the `Batch` interface and over changing the rule.
- `send` is not generic. `BatchOptions.output` is `Output.Output<unknown>`, and `BatchResult` is the AI SDK's `TextBatchItemResult` of `Output.Output<unknown>`: a succeeded result has `output: unknown` or an `outputError`.
- `output` is required, with `Output.text()` for plain text, so every succeeded result has an output or an output error.
- The caller narrows the output with its own schema where it reads it, such as `schema.parse(result.output)`.

## Consequences

- A test stub of `Batch` builds its results with no type assertion.
- The caller parses each output once more with its schema, a synchronous check of a value the AI SDK already validated.
