# One run at a time holds the file lock of the lock

Status: Accepted 2026-12-10 (backlog #7756): Ezz gave the go on the API with its name.

Decision-makers: the zukhruf session of #7756, from the leaders below.

Two runs of one pipeline would write the same outputs and the same lock at once.

## Decision

- `run` takes `FileLock` of `@zukhruf/fs` on `<lock>.lock` with `tryLock`, before any stage. When another run holds it, `run` fails with `PipelineBusyError`, and no stage runs.
- The kernel frees the file lock when its holder dies.
- `plan` and `graph` take no lock: they write nothing.

## Considered Options

- **Wait for the other run.** The other run makes the same outputs; the host decides whether to call again.
- **No lock.** Two runs corrupt the outputs and the lock.

## Consequences

- `FileLock` uses SQLite, which does not lock on network file systems (`@zukhruf/fs` README). Not checked on other file systems.

## Confirmation

- DVC takes a repository lock; wireit keeps a lock file; Gradle's daemon locks.
- The tests to write: two processes run at once and the second gets `PipelineBusyError`; a killed holder frees the lock.
