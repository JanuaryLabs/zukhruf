# A permission error is EACCES or EPERM, and not a read-only file system

Amended on 2026-12-25 (elt #10427): the function that this record calls a plan of elt exists. `@eltjs/elt` exports `fileSystemFailureType` since elt c4d2d9fa9, and it gives `config` for `EACCES`, `EPERM` and `EROFS`. The decision here does not change.

Status: Accepted 2026-12-25 (elt #10427).

Decision-makers: Ezz, on 2026-12-25, in a dialog, on the name and the codes. He took the recommended option: "The new `@zukhruf/fs` export is `isPermissionError` (EACCES and EPERM; not EROFS)", as the plan of the elt session records it.

A program that may not use a file tells the user to give it access. Node.js has two error codes for that: `EACCES` and `EPERM`. `isErrno` tests one code, so each caller had to know the pair. elt wrote the pair by hand in 8 places, and three of its sets also have `EROFS`, the code of a write on a read-only file system. So the callers did not agree on what a permission error is.

## Decision

- `isPermissionError(error)` is true for `EACCES` and `EPERM`, and false for each other value. This is the "Permission error" of the glossary.
- `isErrno(error, code)` keeps one code, as [ADR 0020](./0020-one-predicate-says-that-no-file-is-at-a-path.md) decides.

These codes are not in the predicate:

| Code                | Why not                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------ |
| `EROFS`             | The file system refuses the write of every process. Access for this process does not help. |
| `EBUSY`             | The file is refused for now, because another program holds it. `patiently` tries again.    |
| `ENOENT`, `ENOTDIR` | No file is at the path. `isMissingFileError` tells that.                                   |

A caller for which a read-only file system means the same adds `EROFS` itself. elt plans that in its `fileSystemFailureType`, where each of the three codes is a configuration failure.

## Considered Options

- **The name `isDeniedFileError`.** It pairs with `isMissingFileError` and with the `DeniedError` of `sqlite-open`. No leader below uses it, and Go, Python and chokidar say "permission".
- **`EROFS` in the set**, as three sets of elt have it. No leader below has it there, and the advice to the user is a different one.
- **`isErrno(error, 'EACCES', 'EPERM')`.** Each place must still know the pair, and the pair is the knowledge that was copied.
- **`access` before the read.** The check asks a different question than the read, and the answer can change between the two.

## Consequences

- `sqlite-open` cannot use the predicate, because this package depends on it. It keeps `deniedCodes`, and [its ledger](../../../sqlite/open/docs/copied-code.md) names the copy. A change to the codes goes into both places.
- On Windows the same codes can also mean that a file is refused for a moment. The predicate cannot tell the two apart. `patiently` keeps its own set, with `EBUSY`, because it asks a different question: may the caller try again?
- A place that needs the code itself, such as the problem records of `model-discovery`, keeps the code.
- `EPERM` of a call that is not about a file, such as `process.kill`, is also true. The caller chooses which error it asks about.

## Confirmation

- `src/errno.test.ts`: a file that the process may not read gives a real `EACCES`, and an `EPERM` made by hand is a permission error. A real `ENOENT`, a real `EROFS` from a read-only bind mount, an `EBUSY` made by hand, and a value that is no error with a code are not.
- Mutations of `errno.ts`, each of which failed exactly one test: `EACCES` dropped, `EPERM` dropped, `ENOENT` added, `EROFS` added, `EBUSY` added, the test for an `Error` dropped.
- The leaders, read on 2026-12-25. The plan cited the same sets; the versions and lines here are from this reading:
  - Go 1.27.5, [`Errno.Is`](https://github.com/golang/go/blob/go1.27.5/src/syscall/syscall_unix.go#L122): `ErrPermission` is `EACCES` or `EPERM`.
  - Python 3.15.3, [`Objects/exceptions.c`](https://github.com/python/cpython/blob/v3.15.3/Objects/exceptions.c#L4595): `PermissionError` is `EACCES` and `EPERM`, and `ENOTCAPABLE` where WASI defines it.
  - .NET 10.0.16, [`Interop.IOErrors.cs`](https://github.com/dotnet/runtime/blob/v10.0.16/src/libraries/Common/src/Interop/Unix/Interop.IOErrors.cs#L136): `EACCES`, `EPERM` and `EBADF` give an `UnauthorizedAccessException`. `EBADF` is a closed or wrong file descriptor, so it is not in our set.
  - chokidar 6.0.1, [`classifyError`](https://github.com/paulmillr/chokidar/blob/6.0.1/src/runtime.ts#L24): `EPERM` or `EACCES` is `'permission'`, and its `isPermissionError` asks for that class.
- None of the four has `EROFS` in the set.
- From the plan, not read again: the count of the places in elt.
