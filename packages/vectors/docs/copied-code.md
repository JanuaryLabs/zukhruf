# Code copied into this package

## Copied: the second-copy check of a test (#10368)

- Source: `assertCopy` in `packages/errors/src/error-scope.test.ts`.
- Copies: `assertCopy` of the source `packages/errors/src/error-scope.test.ts` is in `src/vector-class.test.ts` of this package, and in `packages/fs/src/errors.test.ts`, `packages/incremental/src/errors.test.ts` and `packages/process/src/exit-error.test.ts`. `packages/pool/src/errors.test.ts` has the same check in its own form. `packages/journal/src/journal.test.ts` has it in an inline form for one class, `CorruptJournalError`.
- Same: it narrows the module of a `?copy` import to the type of the original, and refuses one whose exports have other names.
- Differs: nothing.
- A fix goes into each; the extraction is zukhruf #10254.
