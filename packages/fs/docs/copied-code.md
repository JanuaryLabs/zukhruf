# Code copied inside this package

This package keeps no test step in more than one test file. A copy that reaches a third place moves into `src/testing`, which the published build leaves out (`tsconfig.lib.json` excludes it).

## Moved: the replacement of node:fs/promises (#6908)

The tests of `createExclusive`, of `atomicWrite` and `durableWrite`, and of `assertLocalDirectory` each replaced functions of `node:fs/promises` once at load, on the default export, with one that calls the fake of the `AsyncLocalStorage` scope it runs in, or the real function outside any, then called `syncBuiltinESMExports` once. The test of `assertLocalDirectory` made it three places in this package (2b2a7a5b), so the Rule of Three moved it into `src/testing/interpose.ts`, which a test file imports.

- Shared as is: the capture of the real functions, the replacement on the default export, `syncBuiltinESMExports`, and the `AsyncLocalStorage` of the fakes.
- Parameters: the names of the functions to replace (`writeFile`, `link` and `unlink` for `createExclusive`; `open` and `rename` for `atomicWrite` and `durableWrite`; `statfs` for `assertLocalDirectory`), and the type of their fakes, which follows from the names (`Fake<'statfs'>`).
- Stays in each file: the fakes themselves (`recordLinks`, `recordDiskWrites`, `refuseSync`, `mountAs`, `failStatfs` and the others), since each test file fakes what its code under test calls.

`interpose(...names)` returns `real`, the real functions, and `fakes`, the `AsyncLocalStorage`. A test runs its code with `fakes.run({ name: fake }, scope)`; the one-line `onDisk` and `onStatfs` wrappers are gone. The same replacement is still copied in the tests of election, mutex, pool and single-flight (for `statfs`) and of fencing (for `open`): root ADR 0001 (rule 2) keeps the test helpers of different packages as copies, and Ezz ruled on 2026-12-02 that no API that replaces a function of a builtin module goes into `@zukhruf/testing` (#6308). [The ledger of the election](../../election/docs/copied-code.md#test-helpers-in-more-than-two-places) records the `statfs` places, and [the ledger of fencing](../../fencing/docs/copied-code.md) the `open` place.

## Copied: the same replacement on other targets (#8550)

These places also replace a function that the whole process shares, once, with one that calls the fake or the record of the `AsyncLocalStorage` scope that the call runs in, or the real function outside any:

- `captureLogs` in `packages/nx/src/testing/logger.ts`: the methods of the logger of `@nx/devkit` (35fce55a).
- `onNative` in `packages/testing/src/databases/duckdb.integration.test.ts`: `connect` and `closeSync` on the prototype of `DuckDBInstance`, for the one test whose connect fails (no real cause reaches the fixture).
- `renames` in `packages/mutex/src/lock-stores/file-system/ticket-queue-file-store.test.ts`: `rename` of `node:fs/promises`, for the Act of the test whose holder pauses before it replaces the queue file (#8550; it was a `t.mock.method` that reached the tests beside it).
- `onQueue` in `packages/pool/src/pool-workers.test.ts`: the methods on the prototype of `SqliteJobQueueThread` (e9122aa0).
- `DateFollowsClock` in `packages/sqlite/queue/src/testing/date-follows-clock.ts`: `Date.now`.
- `scopedFetch` in `packages/batch/src/start-record.test.ts`: the global `fetch`.
- `blurs` in `packages/ui/src/editable/final-focus-inside-a-base-ui-dialog.test.ts`: `removeChild` on the prototype of `Node`, replaced in the one test of the file, not at load, because the test makes the DOM.
- `DateFollowsClock` in `packages/context/src/testing/date-follows-clock.fixture.ts` of deepagents: `Date.now` and `new Date()`. The tests of its React and devtool packages replace more targets in the same way, such as `navigator.platform` in `packages/react/input/src/testing/page-platform.ts`; this list does not name them all.

In this repository each target is in one place, except `rename` of `node:fs/promises`: `ticket-queue-file-store.test.ts` of mutex replaces it, and so does `src/replace-in-one-step.test.ts` of this package, through `interpose`. So only the replacement is copied, and the knowledge is in two repositories. Thus no domain-free primitive goes in. ADR 0016 of `@zukhruf/testing` asks for three repositories. The ruling of 2026-12-02 (above) keeps such a replacement out of `@zukhruf/testing`. And the tests of this package cannot import `@zukhruf/testing`, because it depends on this package. A fix to the replacement goes into each place, and the commit names each file.

## Copied: the UTF-8 byte order of names (#8979)

`byName` in `src/file-system.ts` sorts the entries of a listing by the UTF-8 bytes of their names, as Go's `ReadDir` sorts them (ADR 0017). `src/directory-hash.ts` sorts the names of a snapshot by the same bytes, as Go's `dirhash` does (ADR 0015).

- Source: the sort of the names in `hashDirectory` of `src/directory-hash.ts` (`Buffer.compare(Buffer.from(a), Buffer.from(b))`).
- Copy: `src/file-system.ts` `byName` (the same compare on `DirEntry.name`), from #8975.
- Rule until a third place: a change of the order changes both, and the commit names both files. A third place moves the compare into one internal function in `src/file-system.ts` that all three use.

## Copied: the removal of a draft (#8995)

- Source: `removeDraft` in `src/create-exclusive.ts`.
- Copy: the disposal in `src/pending-file.ts`.
- `mayBeThere` and `saysNoDraft` are the same in `src/create-exclusive.ts` and `src/pending-file.ts`.
- Same: `unlink` through `patiently` on the clock of the caller, an error that says that no draft is there is no failure (`ENOENT`, `ENOTDIR`, `ENAMETOOLONG`, `ELOOP` or a null byte), and after any other refusal an `lstat` looks the draft up (#11423).
- Differs: `createExclusive` rejects with the failure or warns; the disposal only warns.
- Rule until a third place: a fix goes into both, and the commit names both files.

## Copied: the second-copy check of a test (#10165)

- Source: `assertCopy` in `packages/errors/src/error-scope.test.ts`.
- Copy: `assertCopy` in `src/errors.test.ts`.
- Same: it narrows the module of a `?copy` import to the type of the original, and refuses one whose exports have other names.
- Differs: nothing.
- A fix goes into each; the extraction is zukhruf #10254. The other copies are in `packages/incremental/src/errors.test.ts`, `packages/process/src/exit-error.test.ts` and `packages/vectors/src/vector-class.test.ts`, and `packages/pool/src/errors.test.ts` has the same check in its own form. `packages/journal/src/journal.test.ts` has it in an inline form for one class, `CorruptJournalError`.
