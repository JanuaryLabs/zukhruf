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

**The four sends, a millisecond apart, whose order of priority differs from their order of creation, and a deferred fifth job.**

- Places: the scenario of `fetch()` by priority, then by creation, in `src/parity/fetch-call.test.ts`, and the scenario of `work()` in the same order in `src/parity/fetch.test.ts` (ADR 0011 took out the sort options that told the two apart).
- Same: the arrange step. Differs: `fetch-call.test.ts` sets the clock from `origin` and claims with `fetch()`; `fetch.test.ts` sets it from `ParityRun.start` and runs a worker with `ignoreStartAfter`.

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
- `watchTimeouts` of `src/thread/sqlite-job-queue-thread.test.ts`, with its `createHook` and the two maps it keeps → sqlite-notify `src/thread/notifications-thread.test.ts` (#6308), and a third place, `packages/eventually/src/wait-for.test.ts` of the testrig repo. The three are test helpers of different packages in two repositories, so they stay copies ([testing ADR 0016](https://github.com/JanuaryLabs/zukhruf/blob/705926f4d0c1f793cd61012de3be677f74182dcb/packages/testing/docs/adr/0016-a-test-helper-goes-into-an-area-when-three-repositories-have-its-knowledge-and-it-does-not-use-mock.md), #6895): a fix goes into all three files, and the commit names them.
- The lock-wait test "runs the host's timers while a send waits for another process's write lock" of `src/thread/sqlite-job-queue-thread.test.ts` → sqlite-notify `src/thread/notifications-thread.test.ts` (#7980): the same order claim with `writeLock` and `lockHeld`, a notify and its hear in place of a send and findJobs.

## Copied from `@zukhruf/election`

**`cleanUpAfter` and `cleanUpAfterFailure`, which never suppress an error under itself.**

- Places: `packages/election/src/clean-up-after.ts` (the source, [election ADR 0012](../../../election/docs/adr/0012-a-task-failure-and-a-resign-failure-that-are-one-error-end-the-leader-selector-with-that-error.md) to 0014) and `src/parity/clean-up-after.ts`, for `bareDatabase` in `src/parity/backends.ts` (backlog #6563). Strike 2 across packages (backlog #6621): mirror every fix in both copies and name both files in the commit.
- Same: `cleanUpAfterFailure`, byte for byte.
- Differs: this `cleanUpAfter` gives the value of its body, because `bareDatabase` gives PGlite's dump. Why a copy: Ezz chose it over public API in `@zukhruf/async` while two packages use it (2026-11-30).

## Copied into `@zukhruf/election` and `@zukhruf/mutex`

**`WarningsHeardHere` and `hearers`, which give a test only the warnings of its own async context.** This package no longer has them. Their source, `src/testing/warnings-heard-here.ts` (a3df9bd7), was deleted on 2026-12-15 (#8448), when the tests of the `PGBOSS_DEP_FETCH_SORT` warning, its only users, went with that warning ([ADR 0011](./adr/0011-fetch-and-work-take-no-sort-options.md)). Their four copies in `@zukhruf/election` and `@zukhruf/mutex` are gone too (#9471): each test that used one ran its whole body in its scope, so each now keeps a warning only when `getTestContext()` of `node:test` is the test itself.

## The replacement of a function that the whole process shares, for one test

`DateFollowsClock` in `src/testing/date-follows-clock.ts` replaces `Date.now` as `src/testing/interpose.ts` of `@zukhruf/fs` replaces functions of `node:fs/promises`. `packages/context/src/testing/date-follows-clock.fixture.ts` of deepagents copies it and also replaces `new Date()`. [The ledger of fs](../../../fs/docs/copied-code.md#copied-the-same-replacement-on-other-targets-8550) says why such a replacement stays a copy, and lists places that have one, but not all of them (#8550).

## Found when copy-check began to read shipped code (2026-12-16)

| Copy                                                                                                                                                                                                                  | Source                                                          | What changed                                               |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ---------------------------------------------------------- |
| the test "takes a batch of batchSize jobs by priority, then by creation, and leaves a deferred job" and the test "takes jobs by priority then creation, ignoring ignoreStartAfter" in `src/parity/fetch-call.test.ts` | The same in `src/parity/fetch.test.ts`                          | Nothing in the copied lines; the code around them differs. |
| `isString` and `isNumber` in `src/thread/protocol.ts`                                                                                                                                                                 | The same in `packages/ssh/src/control/messages.ts`              | Nothing.                                                   |
| `isRecord` in `src/thread/protocol.ts`                                                                                                                                                                                | The same in `packages/nx/src/generators/react-app/generator.ts` | Nothing.                                                   |
