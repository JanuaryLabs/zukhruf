# An append does not call fsync

Superseded in part on 2026-12-25 (#10688) for the cost of an `append`. Appends that wait for the file together share one open, one write and one close; an `append` that is written alone still costs one of each. There is still no fsync ([ADR 0004](./0004-appends-that-wait-for-the-file-go-into-it-in-one-write.md)).

Status: Accepted 2026-12-15 (backlog #8429).

Decision-makers: the capricious session of #8429, from inspect_ai and Redis.

An `append` that resolves has given its line to the operating system. A crash of the process after that loses nothing: the kernel writes the line to the disk later. A crash of the operating system or a power loss before that write can lose the last lines. An fsync after each line closes that gap, at the cost of a wait for the disk on each line; on macOS, Node's fsync is `F_FULLFSYNC`, which waits for the disk's own cache (libuv `src/unix/fs.c:174-182`, branch v1.x).

The leaders that keep the progress of running work do not fsync each record:

- inspect_ai 0.3.297 skips fsync for each snapshot of a running log and fsyncs only the final write: "snapshots skip fsync since physical writeback of a large log would stall the worker thread for seconds per flush" (`src/inspect_ai/log/_recorders/file.py:47-52`). Its sample buffer runs SQLite with `PRAGMA synchronous=OFF`: "corruption only on OS/power loss, not on a clean process crash … while avoiding the per-commit fsync cost" (`log/_recorders/buffer/database.py:1402-1405`).
- Redis 8.0.0 defaults to `appendfsync everysec`, not `always` (`redis.conf:1463-1465`).

## Decision

1. `append` calls no fsync, on the file or on its folder.
2. A journal keeps progress, not a result. A lost line costs one item that runs again. The result of the whole work is the host's file, which the host writes durably (for example with `durableWrite` of `@zukhruf/fs`) before it removes the journal.
3. After a crash of the operating system, a file can end in bytes that never got their data, such as zeros. Bytes after the last newline are a torn line ([ADR 0001](./0001-a-journal-is-an-append-only-json-lines-file-that-drops-a-torn-last-line-and-refuses-any-other-bad-line.md)). A bad line before a later whole line throws `CorruptJournalError`, and the host removes the journal.

## Considered Options

- **fsync after each line.** No leader of running work does it. It guards against a power loss only, and a lost line costs only a rerun of its item.
- **An option to fsync.** No consumer asks for it. A host that needs durable entries keeps them in a store that is made for it, such as `@zukhruf/checkpoint`.
- **No fsync.** This option was selected.

## Consequences

- An `append` costs one open, one write and one close.
- A power loss can make a rerun do the last few items again.

## Confirmation

- inspect_ai 0.3.297 and Redis 8.0.0 at the lines above, read on 2026-12-15.
- `src/journal.test.ts`: "drops a last line with no newline" and "cuts off a torn last line of a crashed run" cover the bytes that a crash leaves after the last newline.
