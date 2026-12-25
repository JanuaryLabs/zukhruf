# Code copied in this package

This package keeps code that another place also has. Each copy is listed here with its source and what changed, so that a fix in one copy goes into each copy, and the commit names all of them.

## Found when copy-check began to read shipped code (2026-12-16)

| Copy                          | Source                                                   | What changed |
| ----------------------------- | -------------------------------------------------------- | ------------ |
| `isRecord` in `src/guards.ts` | The same in `packages/nx/src/e2e/generated-workspace.ts` | Nothing.     |

## The second-copy check of a test (#10165)

- Source: `assertCopy` in `packages/errors/src/error-scope.test.ts`.
- Copy: `assertCopy` in `src/errors.test.ts`.
- Same: it narrows the module of a `?copy` import to the type of the original, and refuses one whose exports have other names.
- Differs: nothing.
- A fix goes into each; the extraction is zukhruf #10254. The other copies are in `packages/fs/src/errors.test.ts`, `packages/process/src/exit-error.test.ts` and `packages/vectors/src/vector-class.test.ts`, and `packages/pool/src/errors.test.ts` has the same check in its own form. `packages/journal/src/journal.test.ts` has it in an inline form for one class, `CorruptJournalError`.
