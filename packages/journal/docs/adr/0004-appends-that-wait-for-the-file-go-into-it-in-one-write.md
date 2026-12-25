# Appends that wait for the file go into it in one write

Status: Accepted 2026-12-25 (backlog #10688).

Decision-makers: the capricious session 769dd6c7, from PostgreSQL and the measurements below.

A host that must not do a paid item twice waits for each `append` before it starts the next item. With several workers, the appends then queue for the one `Lock` of the journal. Each one opened the file, read its size and its last byte, wrote one line and closed the file. So capricious did not wait for the appends of its workers, and a kill at answer 1000 of 2000 left 64 to 110 answers in the journal (capricious #10203).

PostgreSQL has the same problem with its write-ahead log, and solves it with group commit. A commit waits until its record is flushed. The one that holds the lock flushes everything that was inserted so far, and the others find their record done (`src/backend/access/transam/xlog.c:2858-2916`, `REL_18_STABLE`).

## Decision

1. The journal keeps the last group of lines. The first `append` opens a group and puts one write in the line for the `Lock`. An `append` that comes while the group is open adds its line, and waits for the same write.
2. The write closes the group when it gets the lock. Then it cuts a torn last line once, and writes all the lines in one `writeFile`, in the order of the calls. The next `append` opens a new group.
3. `read()` and `remove()` close the open group before they wait for the lock. So an `append` that is called after them is written after them, and the calls take effect in the order in which they were made.
4. There is no timer and no size option. An `append` that is alone is written at once, and a group is what arrived while the file was busy. When each caller waits for its `append`, the number of callers bounds its size.
5. `JSON.stringify` runs at the call, before the line joins a group. An entry that JSON cannot hold rejects alone.
6. When a write fails, each `append` of its group rejects with the same error. The file can hold the first lines of the group. Each is a whole entry of a finished item, so a rerun may skip that item.
7. A crash in the write of a group leaves whole lines and at most one torn last line, as before ([ADR 0001](./0001-a-journal-is-an-append-only-json-lines-file-that-drops-a-torn-last-line-and-refuses-any-other-bad-line.md)). An `append` still calls no fsync ([ADR 0003](./0003-an-append-does-not-call-fsync.md)).

## Considered Options

- **Close the group just before `writeFile`, after the open and the cut.** The lines that arrive during the open and the cut would go too, which halved the writes in a trial (8 callers: 250 in place of 500). But an open that fails would leave the group open, so the group would need a second place that closes it. Decision 2 has one.
- **A timer or a size that starts the write, as `commit_delay` of PostgreSQL.** An `append` that is alone would wait for nothing. PostgreSQL's own delay is off by default.
- **An `append` that resolves before its write.** A crash would lose entries that the host believes are kept.
- **A `WriteStream` with `cork()`.** The stream holds the file open, so the journal would need a dispose, which ADR 0001 decided against, and a write that failed destroys the stream.
- **`FileHandle.writev`.** It can write fewer bytes than it was given, and the caller must then write the rest. `writeFile` does that itself.
- **`dataloader` 2.2.3.** It starts a batch on a tick or on a schedule that the caller gives, not when the file is free, and it has a cache and keys that a journal would switch off.
- **`@zukhruf/single-flight`.** A caller that comes during a flight joins that flight. A line that comes during a write must go into the next one.

## Consequences

- The public API does not change.
- A host with three or more workers that each wait for their `append` pays for fewer writes. With one worker, or with two that do work between their appends, there is one write per entry, as before.
- An entry whose `append` rejected can be in the file.

## Confirmation

- 2000 appends, each awaited by its caller, which then waits one turn of the event loop, on real files (2026-12-25, Node 26.15.0, Linux). Before, each `append` was one open and one write. Now there are 2000 writes for 1 caller, 1000 for 4, 500 for 8 and 126 for 32, with one open for each write. The first line stayed first, and no line was lost or doubled.
- A SIGKILL at the 1000th call left 999, 996, 992 and 992 lines for 1, 4, 8 and 32 callers, so the lines not written never exceeded the callers.
- A group of 200 lines under a file size limit of 1 KiB: all 200 appends rejected with one `EFBIG` error, the file held 113 whole lines and a torn one, and `read()` gave the 113. Before, 113 appends resolved and 87 rejected.
- `src/journal.test.ts`: the appends called during a write, an `append` that joins a group behind a `read`, the cut before a group, a write that fails, an entry that JSON cannot hold in a group, an `append` after `remove()`, and a `read()` between appends.
