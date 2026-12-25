# One predicate says that no file is at a path

Status: Accepted 2026-12-25 (#10281).

Decision-makers: Ezz, on 2026-12-25, on the scope: asked if the gaps #10281 and #10282 are built in this batch, he answered "Both, in this batch". The capricious session 18be7215, from the leaders below, on the name and the codes.

A program that reads a file which may not be there goes on when no file is at the path. Node.js has two error codes for that: `ENOENT`, and `ENOTDIR` when a part of the path is a file and not a folder. `isErrno` tests one code, so each caller had to know the pair. The pair was written by hand in 12 places of 8 packages, two of them in this package. A third place here, the removal of the draft of `createExclusive`, had the pair with one more code.

## Decision

- `isMissingFileError(error)` is true for `ENOENT` and `ENOTDIR`, and false for each other value. This is the "Missing file" of the glossary.
- `isErrno(error, code)` keeps one code. A caller that owns the folder, for which a file in its place is damage, tests `ENOENT` alone.
- A place that calls `stat` needs no error test: `throwIfNoEntry: false` of Node.js gives `undefined` for the same two codes. `FileStamp` reads with it.

These codes are not in the predicate:

| Code              | Why not                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------ |
| `EACCES`, `EPERM` | The process may not look. A file can be there.                                             |
| `ELOOP`           | A symbolic link is at the path, and it leads in a loop. Node's `throwIfNoEntry` throws it. |
| `ENAMETOOLONG`    | The path cannot name a file. The caller must correct the path.                             |
| `EISDIR`          | A folder is at the path.                                                                   |

A caller for which one of them also means "go on" adds it with `isErrno`, as `createExclusive` does with `ENAMETOOLONG` for the removal of its draft.

## Considered Options

- **`isErrno(error, 'ENOENT', 'ENOTDIR')`.** Shorter at each place, but each place must still know the pair, and the pair is the knowledge that was copied.
- **`ENOENT` alone**, as Go on Unix, Rust and Python have it. They give a name to each code. Our question is a different one: may the caller go on as if there is no file? Git and Node's `stat` ask that question, and both take the two codes.
- **`fs.existsSync` or `access` before the read.** The check asks a different question than the read, and `existsSync` is false for `EACCES` and `ELOOP` too, so a closed folder looks like a missing file.
- **`util.getSystemErrorName` and `os.constants.errno`.** They name the codes. They do not say what a code means.
- **True for a `FileNotFoundError` too.** A caller of a file system tests the class. No caller needs both.

## Consequences

- A listing of a path that is a file gives `ENOTDIR` too. There the predicate says that no folder is at the path; a file is. Go keeps the codes apart for this reason ([golang/go#18974](https://github.com/golang/go/issues/18974)).
- `sqlite-open` cannot use the predicate, because this package depends on it. `docker`, `process`, `tcc` and `eslint` do not depend on this package at run time, so they keep their copy. Mirror every fix of the pair in them.
- `FileStamp.read` needs Node.js 24.15, or 25.7 on the 25 line. The `stat` of `node:fs/promises` has `throwIfNoEntry` from these versions. An older version ignores the option, so `read` rejects with `ENOENT` for a missing file, and `readSync` gives the stamp of a missing file.

## Confirmation

- `src/errno.test.ts`: a missing path and a path through a file are missing files; a closed folder, a link loop and a value that is no error with a code are not. `src/file-stamp.test.ts`: the stamp of a path through a file is the stamp of a missing file, and a closed folder rejects with `EACCES`.
- Git 2.98.0, [`is_missing_file_error`](https://github.com/git/git/blob/v2.98.0/git-compat-util.h#L1067): `ENOENT` or `ENOTDIR`, "a missing file that we can safely ignore". The name comes from it.
- Node.js 26.15.0, `is_uv_error_except_no_entry_dir` of `src/node_file.cc`: `UV_ENOENT` or `UV_ENOTDIR`. `lstatSync` with the option hides `ENOENT` only.
- Go 1.27.5, [`Errno.Is`](https://github.com/golang/go/blob/go1.27.5/src/syscall/syscall_unix.go#L120): `ErrNotExist` is `ENOENT` alone on Unix. Rust 1.101.0 has `NotFound` and `NotADirectory`; Python 3.15.3 has `FileNotFoundError` and `NotADirectoryError`.
