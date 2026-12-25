# Journal

A file of the finished items of one piece of work, which a rerun reads to skip them. The words below have one meaning each in the documents of this package.

## Language

**Journal**:
An append-only JSON Lines file with one entry for each finished item of one piece of work. It lives from the first finished item until the host removes it, when the work is done.
_Avoid_: Log (a record kept as history), cache (keyed by input, never removed), checkpoint (the progress of a reader of a stream, `@zukhruf/checkpoint`), partial file

**Work**:
The list of items that one run of the host goes through, such as the queries of one run of one system. The host decides what one piece of work is.
_Avoid_: Job, task, batch

**Item**:
One unit of the work that finishes on its own, such as one query.
_Avoid_: Record, row, sample

**Entry**:
What the journal keeps of one finished item: the value of one line, as the `parse` function of the journal makes it.
_Avoid_: Record, event, result

**Line**:
The JSON text of one entry and its newline. A line counts only when its newline is in the file.
_Avoid_: Row, record

**Torn line**:
The text after the last newline of the file: a line whose write a crash stopped. A read drops it, and each write of a group cuts it off first.
_Avoid_: Partial line, truncated entry

**Group**:
The lines that one write adds to the file, in the order of their appends ([ADR 0004](./docs/adr/0004-appends-that-wait-for-the-file-go-into-it-in-one-write.md)). It is open until its write starts, or until a `read` or a `remove` is called. The name is from the group commit of PostgreSQL.
_Avoid_: Batch, buffer, queue

**Writer**:
The one `Journal` that appends to a file. A journal has one writer at a time.
_Avoid_: Producer, owner

**Identity**:
The facts that make two pieces of work the same: the input, the code, the config, and the shape of the entries. The host puts the identity in the path of the journal ([ADR 0002](./docs/adr/0002-the-host-puts-the-identity-of-the-work-in-the-path-and-the-journal-checks-no-binding.md)).
_Avoid_: Binding, version, fingerprint (one way to write an identity, not the concept)
