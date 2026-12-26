# A pending file replaces a path once its caller wrote the draft

Status: Accepted 2026-12-26 (backlog #8995).

Decision-makers: Ezz, on 2026-12-26, on the public surface: "fs gets three public parts: a folder walk, a file that replaces a path when whole, a range reader. Go?" He chose "All three". On the same day he decided two more points: a `PendingFile` whose draft is written again can be replaced again ("Promise it"), and a draft that cannot be removed gives a warning ("Warn, as createExclusive"). The zukhruf sessions of #11270 decided the shape from the leaders and the probes below.

`atomicWrite` and `durableWrite` take the whole content at once. The layouts of `@zukhruf/evals` stream a corpus to the disk, and write parquet with a library that takes a file name, so they could not use them. Their private class `Drafts` named a draft, moved it and removed it with code of its own. It did not try a rename again that Windows refuses for a moment. [ADR 0003](./0003-the-content-is-bytes-and-the-caller-sets-the-file-mode-of-the-draft.md) deferred this write: "a draft that another writer fills, for example a stream or a child process".

The copies also had one defect. When the write failed and the removal of its draft failed after it, the error of the removal took the place of the error of the write. For example, `atomicWrite` to a path below a file rejected with the `ENOTDIR` of an `lstat`, from the removal, and not with that of its `open`.

## Decision

`@zukhruf/fs` exports `PendingFile`, a file that replaces a path once it is whole:

```ts
await using pending = new PendingFile(path, { clock: globalThis });
await writeFile(pending.draft, lines);
await pending.replace();
```

- **`draft` is a path, and the caller writes it.** A stream, a library that takes a file name and a child process can each write to a path.
- **`replace()` moves the draft over the path with one rename**, and rejects with the error of the rename as it is.
- **The disposal removes the draft, and never rejects.** The error of the write reaches the caller. On Windows, a refused removal is tried again for up to 1 second on the clock, as that of `createExclusive`. A draft that cannot be removed stays. Its name is unique, so it blocks no later write.
- **A draft that stays gives a `PendingFileWarning`** (2026-12-26, the owner: "Warn, as createExclusive"). `createExclusive` warns for the same event, and with no warning the draft of a large corpus stays on the disk with no trace. The warning has the shape of [root ADR 0010](../../../../docs/adr/0010-a-package-warning-names-its-type-code-and-subject-and-keeps-the-failure-as-its-cause.md) and a class of its own, as [root ADR 0011](../../../../docs/adr/0011-a-package-warning-is-an-instance-of-its-own-class-which-the-package-exports.md) decides. Its code is `ZUKHRUF_FS_PENDING_FILE_REMOVE_FAILED`, and not that of `CreateExclusiveWarning`: a host with two copies of the package tells a warning by its code ([root ADR 0011](../../../../docs/adr/0011-a-package-warning-is-an-instance-of-its-own-class-which-the-package-exports.md)), and a host that silences the warning of `createExclusive` still hears of a corpus that stays. A removal that finds no draft emits nothing: `ENOENT`; `ENOTDIR`, `ENAMETOOLONG`, `ELOOP` or a null byte for a path that can hold no draft; and any other refusal when an `lstat` of the draft finds nothing, as on a read-only file system (`EROFS`).
- **The class does not know whether its draft was moved.** The disposal always removes the name of the draft. No other writer has that name, so after a `replace()` nothing is there to remove. A draft that is written again after a `replace()` is a new draft: the next `replace()` moves it over the path, or the disposal removes it. The package promises this (2026-12-26, the owner: "Promise it"). A second `replace()` with no new draft rejects with `ENOENT`.
- **`clock` is required**, as [ADR 0005](./0005-a-write-waits-on-the-clock-that-the-caller-gives.md) decides for each write that can wait. Only a rename or a removal that Windows refuses for now waits.
- **It does not sync.** The new file does not survive a power loss. `durableWrite` syncs the draft before the `replace()` and the directory after it.

`atomicWrite`, `durableWrite` and `Drafts` are built on `PendingFile`. `createExclusive` is not: it links its draft and replaces nothing.

## Considered Options

- **`atomicWrite` with a stream as its content.** A library that takes a file name, such as the parquet writer of the layouts, and a child process still have no draft to write.
- **An open handle in place of the path of the draft.** The same writers cannot use a handle.
- **An `AsyncDisposableStack` that holds the removal, which `replace()` empties with `move()`.** The index lock of `@zukhruf/git-hooks` does this, because another command can hold a lock at its path after the commit. The name of a draft has no other user. With the stack, a second `replace()` of a draft that was written again moved the file and then rejected with a `ReferenceError`, and a draft that was written after a `replace()` stayed after the disposal.
- **A flag that says that the draft was moved**, as `renameio` has. It has the same fault for a draft that is written again.
- **A `SuppressedError` with both errors**, as `createExclusive` gives. The caller must then look for the error of its write inside another one, and the removal failed for the same cause in the cases that we saw.
- **A `mode` option.** The one that creates the draft sets its mode, and the rename keeps it.
- **A group of files that move together.** Two places need one: the layouts, and `install()` of `@zukhruf/systemd`, which wants the drafts of all its unit files written before it renames the first one (backlog #10548, open). Two places are too few to extract a group, so it stays out of this package. That of the layouts stays in `Drafts`, with the folders that it makes.

## Consequences

- `atomicWrite` and `durableWrite` reject with the error of the write also when the removal fails. The `syscall` changes from `lstat` to `open` whenever the path of the draft cannot be looked up, and the code stays the same: `ENOTDIR` below a path that is a file, `ENAMETOOLONG` for a name that is too long, `ELOOP` below a loop of symbolic links, and `EACCES` below a folder that the process may not search.
- A write that succeeds makes one more `unlink`, which finds nothing.
- Below a folder that the process may not search, the removal and the `lstat` after it both give `EACCES`, and nobody can tell whether a draft is there. Then the warning says that the draft stays, also when the write never made one.
- A write of the layouts on Windows tries a refused rename again, for up to 1 second.
- After a crash of the process, the draft stays beside the path, as before.
- The ledger of `@zukhruf/evals` has no entry for the draft any more.

## Confirmation

- `src/pending-file.test.ts` holds each point of the decision: a stream that fails half way, a file from its own rows, a second `replace()`, the disposals, a folder that became read-only, where the `EACCES` of the rename reaches the caller and that of the removal is the cause of the warning, a draft that is a folder, which stays with its file, and the disposals that find no draft and emit no warning. An `unlink` of the test that rejects with `EROFS` stands for the read-only file system, with a draft and without one. Its two Windows cases are skipped elsewhere. They passed on Linux with the platform checks of `patiently` and of the test changed in memory, also when the disk itself refused the file one more time. They have never run on Windows.
- `src/replace-in-one-step.test.ts` and the tests of the layouts in `@zukhruf/evals` passed with no edit. Two tests are new in `layouts.test.ts` of evals: the draft of a layout lies beside its path, and the error of a rename reaches the caller of the write.
- Mutations of the code, each of which failed a test: no removal, a removal that rejects, a draft at the path itself, one name for two drafts, a hidden `ENOENT`, the `AsyncDisposableStack`, a disposal that removes the path, a recursive `rm`, no warning, a warning for a draft that is not there, no `lstat` after a refusal, and a warning with no cause. Two more, another clock and no second try, failed the two Windows cases on Linux, only with the platform checks changed in memory as above.
- The leaders:
  - Go [`google/renameio`](https://github.com/google/renameio), `tempfile.go`: `PendingFile` is "a pending temporary file, waiting to replace the destination path". `Cleanup` does nothing after `CloseAtomicallyReplace`, and `WriteFile` is built on it and drops the error of `Cleanup`. It always syncs the file.
  - Rust [`tempfile`](https://github.com/Stebalien/tempfile), `src/file/mod.rs`: `persist` moves the file, and the drop of one that did not move removes it and ignores the error.
  - npm [`write-file-atomic`](https://github.com/npm/write-file-atomic) 5.0.1, `lib/index.js`: it always removes the name of its draft at the end, also after the rename, and ignores the error.
