# Code copied in this package

The Rule of Three counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. While copies exist, a fix in one copy goes into each copy, and the commit names each file.

## Test helpers in two places

**`close`, which asserts that two numbers are equal up to a tolerance.**

- Places: `eval/bootstrap.test.ts` and `eval/metrics/metrics.test.ts`, with a tolerance of `1e-12`.
- Not counted: `close` in `eval/fit/irls.test.ts` has a tolerance of `1e-4`, since the fit iterates to its own tolerance.

## Found when copy-check began to read shipped code (2026-12-16)

| Copy                                      | Source                               | What changed |
| ----------------------------------------- | ------------------------------------ | ------------ |
| `close` in `eval/metrics/metrics.test.ts` | The same in `eval/bootstrap.test.ts` | Nothing.     |
