# Code copied in this package

The Rule of Three counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. While copies exist, a fix in one copy goes into each copy, and the commit names each file.

## Test helpers in two places

**`outcome` that adds the code of the error, with the result of the call.**

- Places: `src/parity/fail.test.ts` and `src/parity/ids.test.ts`.
- Same: the call gives its result, or the class, the message and the `code` of the error.

**`outcome` that adds a code of type string.**

- Places: `src/parity/schedule.test.ts` and `src/parity/send-escapes.test.ts`.
- Same: the call gives `resolved`, or the class, the message and the `code` of the error when the code is a string.

**`jobInEachState` that makes one job in each state through the queue's own calls.**

- Places: `src/parity/complete.test.ts` and `src/parity/touch.test.ts`.
- Same: a fetch, then a fail, a cancel or a complete, makes a created, retry, active, completed, cancelled and failed job, each at attempt 0.
- Differs: the queue in `touch.test.ts` has `heartbeatSeconds`, and its fetch checks the ids that it gives.

**`fetchJob` that fetches one job and requires it to be the job `n`.**

- Places: `src/parity/queue-stats.test.ts` and `src/parity/get-queues.test.ts`.
- Same: the code. `fetchJobs` of `src/parity/touch.test.ts` checks a batch of ids and gives their attempts.

## Same name, other knowledge

These `outcome` functions look alike, but each compares a different result, so each stays in its test file.

**`outcome` that gives the result of the call, or the class and the message of the error.**

- Places: `src/testing/outcome.ts`, `src/parity/fence.test.ts` and `src/parity/send-request.test.ts`.
- Differs: `src/testing/outcome.ts` gives `resolved`, `fence.test.ts` gives the result of the call, and `send-request.test.ts` gives the result of the call in a `resolved` field.

**`outcome` that adds a code of the error.**

- Places: `src/parity/fail.test.ts`, `src/parity/ids.test.ts`, `src/parity/policies.test.ts`, `src/parity/queue-lifecycle.test.ts`, `src/parity/schedule.test.ts` and `src/parity/send-escapes.test.ts`.
- Differs: `fail.test.ts` and `ids.test.ts` give the result of the call and any `code`; `policies.test.ts` gives the result of the call and the code of a driver error only; `queue-lifecycle.test.ts` gives `resolved` and the code of a driver error only; `schedule.test.ts` and `send-escapes.test.ts` give `resolved` and a code of type string only.

**`outcome` of `src/parity/transactional.test.ts`** gives the fields of an `AssertionError`.

## Copied by `@zukhruf/sqlite-notify`

The thread form of `@zukhruf/sqlite-notify` copies parts of this package's thread form, strike 2 (backlog #6374). Mirror every fix in both copies and name both files in the commit. The ledger with what differs and why is [sqlite-notify's copied-from-sqlite-queue.md](../../notify/docs/copied-from-sqlite-queue.md).

- `src/thread/host-clock.ts` → sqlite-notify `src/thread/host-clock.ts`.
- `src/thread/engine-thread.ts` → sqlite-notify `src/thread/engine-thread.ts`: the host side of the clock and the thread's lifecycle.
- `backoff` of `src/thread/sqlite-job-queue-thread.ts` → sqlite-notify `src/thread/notifications-thread.ts`.
- `seen` and `startHost` of `src/thread/sqlite-job-queue-thread.test.ts` → sqlite-notify `src/thread/notifications-thread.test.ts`.
- The lock-wait test "runs the host's timers while a send waits for another process's write lock" of `src/thread/sqlite-job-queue-thread.test.ts` → sqlite-notify `src/thread/notifications-thread.test.ts` (#7980): the same order claim with `writeLock` and `lockHeld`, a notify and its hear in place of a send and findJobs.

## Copied from `@zukhruf/election`

**`cleanUpAfter` and `cleanUpAfterFailure`, which never suppress an error under itself.**

- Places: `packages/election/src/clean-up-after.ts` (the source, [election ADR 0012](../../../election/docs/adr/0012-a-task-failure-and-a-resign-failure-that-are-one-error-end-the-leader-selector-with-that-error.md) to 0014) and `src/parity/clean-up-after.ts`, for `bareDatabase` in `src/parity/backends.ts` (backlog #6563). Strike 2 across packages (backlog #6621): mirror every fix in both copies and name both files in the commit.
- Same: `cleanUpAfterFailure`, byte for byte.
- Differs: this `cleanUpAfter` gives the value of its body, because `bareDatabase` gives PGlite's dump. Why a copy: Ezz chose it over public API in `@zukhruf/async` while two packages use it (2026-11-30).

## Copied into `@zukhruf/election`

**`WarningsHeardHere` and `hearers`, which give a test only the warnings of its own async context.**

- Places: `src/testing/warnings-heard-here.ts` (the source, a3df9bd7), and file-level copies in `packages/election/src/leader-election.test.ts` and `packages/election/src/leader-selector.test.ts` (#6308), and in `packages/mutex/src/mutex/acquire-modes.test.ts` (#7033) and `packages/mutex/src/mutex-election.test.ts` (fc63a05e).
- Same: the body, byte for byte. Differs: the copies are a `const` of their file, not an export, because a package exports no test support.
- Why a copy: Ezz ruled on 2026-12-02 that no shared test API goes into `@zukhruf/testing` for these tests, the election ledger (`packages/election/docs/copied-code.md`, backlog #6918) counts its two places, and the mutex ledger (`packages/mutex/docs/copied-code.md`) its two (#7089). A fix here goes into the election files and the mutex files, and the commit names all five.
