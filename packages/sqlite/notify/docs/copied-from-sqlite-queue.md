# Code copied from sqlite-queue

`@zukhruf/sqlite-queue` and this package each kept a copy of the release order: the file recorded the release that made its tables, and an older release left a newer file alone (the queue's [ADR 0006](../../queue/docs/adr/0006-the-file-records-the-release-that-made-its-schema-and-an-older-release-leaves-it-alone.md), this package's [ADR 0009](./adr/0009-the-file-records-the-release-that-made-its-tables-and-an-older-release-leaves-them-alone.md)). Backlog #4393 waited for a third place to extract the shared parts. They were not extracted. The queue's [ADR 0013](../../queue/docs/adr/0013-the-file-records-no-release-and-one-release-of-the-package-works-on-a-file.md) and this package's [ADR 0017](./adr/0017-the-file-records-no-release-and-one-release-of-the-package-works-on-a-file.md) delete both copies (#9371, #9372): one release of a package works on a file, so no code keeps an order of releases. On this side `release.ts`, `tables.ts`, `install.test.ts` and `releases.test.ts` are gone, and their rows left this ledger.

Paths on the left are in `packages/sqlite/queue/src`. Paths on the right are in `packages/sqlite/notify/src`.

## Tests copied

**`bundle.test.ts` → `bundle.test.ts`.**
Both prove that a bundle of the package loads in a folder with no `package.json` of the package (#4516). The test came with `release.ts`, which imported the version as JSON; this side no longer reads its `package.json`, and the test stays as the proof that the bundle loads.

- The bundle has no `banner` that gives it a `require`. Why: pg-boss requires CommonJS modules, and this package has no CommonJS dependency.
- The test reads `Notifications`, not `SqliteJobQueue`.

## The thread form (#4984 step 3)

`NotificationsThread` copies parts of `SqliteJobQueueThread` (queue `src/thread/`, the source at `7a469580`). This is strike 2: backlog #6374 waits for a third thread form. Until then, mirror every fix in both copies and name both files in the commit.

**`thread/host-clock.ts` → `thread/host-clock.ts`.**

- Same: the thread's clock over the host's. A timer is armed with `arm(timer, ms)` and cleared with `disarm(timer)` to the host, fires when the host sends `fire(timer)`, and the time is the host's last stamp.
- Differs: it implements `Clock` of `@zukhruf/async` (`setTimeout`, `clearTimeout`, `performance.now()`), not pg-boss's `AttachableClock`. Why: `Notifications` takes that clock. So it has no `setInterval`, no `repeat` flag, and no `attach` or `idle`: nothing in the notifications' thread attaches to its clock.

**`thread/engine-thread.ts` → `thread/engine-thread.ts`.**

- Same: one worker, one `ConnectionSupervisor` over a `WorkerConnection` that is given once, a `Client` and a `Server` on it; `exit` while serving reports the thread lost; `end` and `terminate`; the timers the thread armed on the host's clock, cleared at its exit; `time(now)` before each message on a host clock.
- Same since #6432: `end()` disposes the `Client`, so a call still out rejects with `ConnectionLostError`; the link's own close left it waiting forever.
- Differs: no `resourceLimits`, handlers or batches. Why: `Notifications` has no handlers. `idle()`: both hosts count what reached them since the last `idle()` (answers, and the thread's own messages), because the host runs on and may make its next call; this is the same in both copies. It differs in what else it waits for: the queue's thread answers once its engine's statements are done (`Activity`) and the host adds the handlers that settled; here the host also waits while its own calls are out, and the thread answers after one turn of its loop. Why: `Notifications` runs its statements at once, and a notification that a wake brings reaches the host without a call; the queue's host must not wait for its calls that are out, because a graceful `stop()` is out while it waits for batches that wait for the clock (#6432, ADR 0013). Added: `close()` (dispose the notifications in the thread, then end it) and `crash` (the thread's uncaught error, which an attempt rejects with in place of `ConnectionLostError`). Why: `Notifications` has a dispose that removes its listener row, and a thread that cannot start (a host from `--eval`) must reject `create` with its reason.

**The backoff of `thread/sqlite-job-queue-thread.ts` → `thread/notifications-thread.ts`.**
`backoff(failures)`: 1 s doubling up to 30 s, pg-boss's reconnect. The restart around it differs: there is no session, no `start()` options and no `work()` to replay; the new thread listens again on each wanted channel. Since #6432 both split the attempt into a `backoff` phase, a timer of the clock, and an `opening` phase, real time, which an attached clock's `idle()` waits for; the queue's `opening` also says whether it is a restart, which its `stop()` reads.

**The test helpers of `thread/sqlite-job-queue-thread.test.ts` → `thread/notifications-thread.test.ts`.**

- `seen`: copied without a change.
- `startHost`: the same host process from a file, a `Command` of `@zukhruf/process` whose report is a JSON line of stdout; it gives the host the Node.js flags of this process, as `fork` did, and then its rest arguments `...flags`, where the queue's copy gives the host only the flags of its `execArgv` array, and its module imports `Notifications` and `NotificationsThread`.
- `watchTimeouts`, with its `createHook` and the two maps it keeps: copied without a change (#6308). Each test counts the host timers that its own async context arms, because the process's count holds the timers of the tests that run beside it. Its third place is `packages/eventually/src/wait-for.test.ts` of the testrig repo (1a761186, in this repo until 2026-12-30); the three places are test helpers in two repositories, so it stays a copy (testing ADR 0016 needs three repositories, #6895 closed): a fix goes into all three files, and the commit names them.

**The lock-wait test of `thread/sqlite-job-queue-thread.test.ts` → `thread/notifications-thread.test.ts`** (#7980, the queue's #7034 fix at `2059747b`).

- Same: the test "runs the host's timers while a … waits for another process's write lock" claims an order, not a duration. `writeLock` of `@testrig/sqlite` holds the write lock in another process for 60 s at most, a timer of the host that is due while the call waits comes before the read of whether the lock is still held (`lockHeld`, a `BEGIN IMMEDIATE` on a connection with busy timeout 0 that takes `SQLITE_BUSY` as held) and whether the call has settled, and the lock goes only after that timer. A call that waited for the lock on the host's thread would find the lock gone or itself settled, while the tests that run beside it and the load of the machine only delay the timer.
- Differs: the call is `notify('jobs', 'email')`, and the test then hears its notification with `hear` of `src/testing/program.ts`, in place of the queue's `send` and `findJobs`. The flag is `notifySettled`, not `sendSettled`. Since #9751 neither timer waits a fixed 200 ms, and each test sees in its own way that the call waits: the queue's thread answers a `findJobs` after it tried the send, and the notifications' thread answers nothing while SQLite holds it, so the host reads that the thread has no idle time (`worker.performance.eventLoopUtilization()`).
- Why it replaced the drift test: the earlier test measured how late a 50 ms interval ran in a host process of its own (eb34a7d9), and CI run 48854195341 still found it 120 ms late, as the queue's host-process variant failed 2 of 5 runs under load before #7034.
