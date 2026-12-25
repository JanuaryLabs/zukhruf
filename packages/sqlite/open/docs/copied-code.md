# Code copied in this package

This package keeps code that another place also has. Each copy is listed here with its source and what changed, so that a fix in one copy goes into each copy, and the commit names all of them.

| Copy                               | Source                                                                      | What changed                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------- | --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/testing/scratch-directory.ts` | `TemporaryFiles` in `packages/fs/src/temporary-files.ts`, as docker kept it | One fixed prefix, `sqlite-open-test-`, and 5 retries of 20 ms; no `parent` option and no sync form. It gives the real path, because a test compares the path that SQLite reports. It stays a copy because of a cycle: `@zukhruf/fs` depends on this package, so its tests cannot import `@zukhruf/fs` ([root ADR 0001](../../../../docs/adr/0001-zukhruf-is-a-layered-standard-library.md)). |

## The codes of a missing file

- Places: `isMissingFileError` in `packages/fs/src/errno.ts`, the source; copied into `missingCodes` in `src/unavailable-error.ts`.
- Same: `ENOENT` and `ENOTDIR` say that no file is at the path ([its ADR 0020](../../../fs/docs/adr/0020-one-predicate-says-that-no-file-is-at-a-path.md)).
- Differs: the copy is a set that `ofFileSystemCode` asks about a code, beside the set of the denied codes. The source takes the error.
- Why it stays: `@zukhruf/fs` depends on this package, so an import of it is a cycle.
- A change to the codes of the source goes into the copy, and the commit names both files.

## The codes of a permission error

- Places: `isPermissionError` in `packages/fs/src/errno.ts`, the source; copied into `deniedCodes` in `src/unavailable-error.ts`.
- Same: `EACCES` and `EPERM` say that the system keeps this process from the file ([its ADR 0023](../../../fs/docs/adr/0023-a-permission-error-is-eacces-or-eperm-and-not-a-read-only-file-system.md)).
- Differs: the copy is a set that `ofFileSystemCode` asks about a code. The source takes the error.
- Why it stays: `@zukhruf/fs` depends on this package, so an import of it is a cycle.
- A change to the codes in one of the two places goes into the other, and the commit names both files.
