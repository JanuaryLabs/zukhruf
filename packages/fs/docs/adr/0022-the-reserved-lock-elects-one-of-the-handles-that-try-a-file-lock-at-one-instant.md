# The reserved lock elects one of the handles that try a file lock at one instant

Status: Accepted 2026-12-25 (#10554).

Decision-makers: the zukhruf agents of #10554, from the probes and the leaders below.

`FileLock.tryLock()` took the lock with `BEGIN EXCLUSIVE` ([ADR 0002](./0002-a-file-lock-is-an-exclusive-sqlite-transaction.md)). When two processes tried a free lock at one instant, both could get `false`. Two `Pipeline` runs of `@zukhruf/incremental` could then both fail as busy, and no run was there.

SQLite takes the lock in steps: shared, reserved, pending, exclusive ([File Locking And Concurrency](https://sqlite.org/lockingv3.html)). One handle at a time has the reserved lock, and the shared locks of others can be there beside it. The exclusive lock needs every shared lock to be gone. So a handle that had the reserved lock met the shared lock of a handle that was one step behind. Without a busy timeout it gave up, and the other one was refused by the reserved lock.

## Decision

`tryLock()` elects one handle with the reserved lock, and that handle keeps its locks until it has the exclusive one:

1. `BEGIN IMMEDIATE` with no busy timeout takes the reserved lock. It is the election. It is refused only when another handle has the reserved lock or more, so a holder still refuses at once.
2. `PRAGMA locking_mode = EXCLUSIVE` keeps the locks when a transaction ends ([its documentation](https://sqlite.org/pragma.html#pragma_locking_mode)), so `ROLLBACK` ends the transaction and not the reserved lock.
3. `BEGIN EXCLUSIVE` is tried 100 times with no busy timeout, and then 100 times with one of 1 ms. Each try goes on from the locks that the last one got.
4. `PRAGMA locking_mode = NORMAL`. When no try succeeded, one last `BEGIN EXCLUSIVE` follows. When it is refused in the normal mode, it gives back all the locks.

Step 3 has two kinds of read to pass. A read that starts takes a read lock on the pending byte for a moment, which refuses the pending lock of the elected handle. A read that is open refuses only the exclusive lock. So once a try has the pending lock, no new read starts, `check` answers `'locked'`, and the handle waits only for the reads that were open before.

The held state is the one of ADR 0002, an open exclusive transaction. Mutual exclusion rests on that transaction alone, and not on the locking mode. So `check`, `unlock()`, the disposal, a holder that dies, and the exclusive transactions of published versions work as before.

## What `false` means

At most one handle holds the lock, always. Of the handles that try a free lock at one instant, exactly one gets it, except in the cases under Consequences.

`false` means that another handle holds the lock, or is about to get it, or that a read of the file did not end. The caller cannot tell these apart. `flock(2)` with `LOCK_NB` and `fcntl(2)` with `F_SETLK` do not tell it either: a shared lock of another process refuses their exclusive lock with the same error as a holder does. So `tryLock()` has no third answer.

## Considered Options

- **Keep the reserved lock as the lock.** A read passes it, so `check` would not see the holder. A `check` that tries for the reserved lock itself would call a free lock locked when two processes check at once.
- **A busy timeout on the whole of `BEGIN EXCLUSIVE`.** SQLite then waits for a holder too, for the full time, and blocks the event loop.
- **Let the reserved lock go before `BEGIN EXCLUSIVE`.** Two statements less, and one handle still wins, by the busy timeout. But a handle that comes between the two transactions then waits 100 ms for a holder (1 of 1000 rounds in a probe).
- **One `BEGIN EXCLUSIVE` with a busy timeout of 100 ms after the election.** SQLite keeps the pending lock between its own tries too, but its pauses grow (1, 2, 5, 10, 15, 20, 25 ms), so it tries about 9 times. Each try can meet a read that starts. Beside 16 processes that check without a pause, nobody got the lock in 88 of 300 rounds, and 8 processes that try without a pause got about 5 % of the locks that `BEGIN EXCLUSIVE` alone gave them.
- **Only tries with a pause of 1 ms.** Always a winner beside 16 checkers, but 8 processes that try without a pause got about 8 % of the locks: the first pause is longer than most reads.
- **Tries without a pause for 100 ms.** The same winners and about the same rate as the decision. But it reads a clock, which library code must take from its caller, and it uses a processor for most of the wait (65 ms, against 3 ms) beside a read that stays open.
- **Try again after `check` answers `'unlocked'`.** `check` and the lock are two questions, and the answer can change between them. Two handles in step can refuse each other again, so only a limit ends the loop.
- **An asynchronous call with a clock, as `Presence.open`.** A caller of `tryLock()` keeps the fault.

## Precedent

| Leader                                                                                                                                                           | How one of many wins                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| [`flock(2)`](https://man7.org/linux/man-pages/man2/flock.2.html) with `LOCK_NB`, [`fcntl(2)`](https://man7.org/linux/man-pages/man2/fcntl.2.html) with `F_SETLK` | one call of the kernel, refused only by a lock that is held                                                                               |
| Go `lockedfile`, `gofrs/flock` `TryLock`                                                                                                                         | one `flock` call                                                                                                                          |
| `proper-lockfile`, npm `lockfile`                                                                                                                                | one `mkdir`, one `open` with `O_EXCL`; a retry waits for a holder, and is off by default                                                  |
| SQLite, `sqlite3PagerBegin` of `pager.c`                                                                                                                         | the reserved lock; "the busy-handler callback can be used when upgrading to the EXCLUSIVE lock, but not when obtaining the RESERVED lock" |

Each one elects in one step of its primitive. None repairs a tie with a loop above it. The tries of step 3 are no such loop: the election is over, and they wait for reads, as SQLite's busy handler does.

## Consequences

- `tryLock()` can block the event loop for about 100 ms, and only when it has won the election and a read of the file stays open. The pauses are sleeps of 1 ms, and a sleep can take longer than it says: 109 to 145 ms were measured on a loaded machine. Windows can sleep up to 16 ms in place of 1, so the wait can be more than 1 second there [inference, not run]. A holder never causes this wait.
- Nobody gets the lock, and each of the handles that try gets `false`, in these cases:
  - A read of the file stays open for the whole wait, for example in a process that is stopped in a `check`. The next try after the read ends gets the lock.
  - Processes read the file without a pause, and they are more than the processors can run. On 32 processors with 16 checkers, one handle won in each of 1200 rounds, and in 999 of 1000 rounds when other programs kept the load at 200. With 40 checkers, nobody won in 275 of 600 rounds.
  - The elected process dies in its try. Its locks go with it, but the others were refused already.
- Right after a refusal, `check` can answer `'unlocked'` for a moment: the winner has the reserved lock and not yet the pending one. So a caller that gets `false` must not ask `check` whether to believe it.
- A published version that tries at the same instant can still tie with a new one.
- `Presence.open` and `removeIfEnded` keep their retry: a deleter holds the lock itself, and a read can stay open for longer than one try waits.

## Confirmation

- Mutual exclusion, on `FileLock`: 2, 4 and 8 processes, 8 with 3 checkers, 4 threads, and 4 threads with 2 processes, with 200 holds for each. Each holder wrote its name to one file and checked that it was alone: 0 overlaps in 6400 holds.
- One winner in each of 300 rounds of two processes, with 0, 1, 4 and 16 processes that check without a pause.
- A process killed after each statement of the try, with and without a read open, and at 30 moments of the wait: the next try got the lock, and no journal file was left.
- `src/file-lock.test.ts`: "of two processes that try a free lock at one instant exactly one gets it, and the other then sees it locked and gets it once it is let go", "a read of the file that another process ends a moment later does not refuse the lock", "of two processes that try a free lock while two others check it without a pause exactly one gets it", "while a process waits for a read to end before it gets the lock, each check answers locked and no other process gets the lock", and "a read that stays open refuses the lock, and the refused try leaves nothing locked for other processes".
