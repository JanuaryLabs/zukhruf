# A directory sync is exported, and it does nothing on Windows

Status: Accepted 2026-12-16 (backlog #8576).

Decision-makers: Ezz, on 2026-12-16: "Export it", from the leaders below.

`durableWrite` syncs its directory after the rename, through a function that the package kept private. elt's `LocalFiles` needs the same sync after a link, after a removal, and after it creates a folder. It copied the function without its guards (elt `packages/elt/src/storage/local-files.ts`, `syncDirectory`). Per libuv, that copy rejects with `EPERM` on each call on Windows, and with `EINVAL` on a file system that cannot sync a directory.

Node 26 has no directory sync, and no maintained npm package gives one with these guards: write-file-atomic 8.0.0 and atomically 2.1.1 sync only the file, and @bearly/durable-file 0.2.0 has no guards.

| Leader            | A directory sync                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------- |
| Postgres 18       | `fsync_fname(path, isdir)`; ignores `EBADF` and `EINVAL`; an open that Windows refuses is ignored |
| SQLite (unix)     | syncs the parent of a file; a directory it cannot open is no error; Windows: no sync              |
| Go                | `File.Sync` on a directory handle; Windows answers "Access is denied"                             |
| Rust atomicwrites | unix: `sync_all` on the parent; Windows: `MOVEFILE_WRITE_THROUGH` instead                         |

## Decision

- `syncDirectory(path: string): Promise<void>` is exported. `durableWrite` calls it.
- It opens the path with `O_RDONLY | O_DIRECTORY`. A path to a file rejects with `ENOTDIR`: without the flag, a sync of a file succeeds, and the wrong path is never reported.
- A sync that fails with `EINVAL` or `ENOTSUP` resolves. Linux answers `EINVAL` for `/proc` and `/sys`. Each other error, such as `EIO` or `ENOSPC`, rejects as it is.
- On Windows, it resolves without opening the path. Node opens a directory (libuv sets `FILE_FLAG_BACKUP_SEMANTICS`), but its sync is `FlushFileBuffers`, which needs a handle with `GENERIC_WRITE`. A handle opened for reading fails each time, so the trial is skipped: it can never succeed. Node cannot ask for `MOVEFILE_WRITE_THROUGH` on a rename, so Rust's Windows answer is not open to it.

## Considered Options

- **Keep it private, and fix elt's copy** (strike 2 of the Rule of Three). The copy exists only because the function was private. Every fix would be made two times.
- **Take the file path, and sync its parent** (SQLite, Postgres `fsync_parent_path`). elt syncs folders that it created, and it has no file path for them.
- **Try on Windows, and catch `EPERM`.** The trial always fails, so the catch would turn every Windows call into a no-op at the cost of one open.
- **Ignore every error of the sync** (SQLite, after a new journal). Then a disk error would pass in silence.
- **Also ignore `EBADF`** (Postgres). No system that zukhruf runs on was seen to answer with it.

## Consequences

On Windows, a change of a directory is as durable as NTFS makes it. `ENOTSUP` is kept from the code of 2026-10-06, but no man page lists it for `fsync`.

## Confirmation

- A probe on Linux 6.18 with Node 26.14.0: `/proc` and `/sys` answer `EINVAL`; ext4 and tmpfs sync; a file answers `ENOTDIR` with `O_DIRECTORY`, and succeeds without it. `src/sync-directory.test.ts` runs the `ENOTDIR`, `ENOENT` and `/proc` and `/sys` cases.
- libuv 1.51 `src/win/fs.c` (`FILE_FLAG_BACKUP_SEMANTICS` in `fs__open`, `FlushFileBuffers` in `fs__sync_impl`), `src/win/error.c` (`ERROR_ACCESS_DENIED` gives `EPERM`).
- Postgres `src/backend/storage/file/fd.c` `fsync_fname_ext`; SQLite `src/os_unix.c` `unixSync`; litestream issue 1542.
- Not run: a Windows probe (`fs.open('.', 'r')` then `sync()`, expected `EPERM`). The Windows reason rests on the libuv source.
