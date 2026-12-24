# Code copied in this package

This package keeps code that another place also has. Each copy is listed here with its source and what changed, so that a fix in one copy goes into each copy, and the commit names all of them.

## The codes of a missing file

- Places: `isMissingFileError` in `packages/fs/src/errno.ts`, the source; copied into `absences` in `src/services/full-disk-access.ts`.
- Same: `ENOENT` and `ENOTDIR` say that no file is at the path ([its ADR 0020](../../../fs/docs/adr/0020-one-predicate-says-that-no-file-is-at-a-path.md)).
- Differs: the copy is a set that `outcome` asks about the code of a failed open, beside the set of the denials. The source takes the error.
- Why it stays: `@zukhruf/tcc` has `@zukhruf/fs` only as a dev dependency, which its published code cannot import. A dependency would also bring `@zukhruf/sqlite-open`, for one test of two codes.
- A change to the codes of the source goes into the copy, and the commit names both files.
