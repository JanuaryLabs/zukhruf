# Code copied from sqlite-queue

`@zukhruf/sqlite-queue` keeps its tables in a declaration of `@zukhruf/schema-drift/sqlite`, applied with `rows: 'keep'`, as this package does. The queue records in its file the release that made its tables, and an older release leaves a newer file alone (its [ADR 0006](../../queue/docs/adr/0006-the-file-records-the-release-that-made-its-schema-and-an-older-release-leaves-it-alone.md)). This package needs the same rule ([ADR 0009](./adr/0009-the-file-records-the-release-that-made-its-tables-and-an-older-release-leaves-them-alone.md)), and keeps its own copy of that code.

The reason is the Rule of Three. It counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. The count says when, never the shape: the shared code is designed from the leading tools and the copies are forced onto it. This package is the second place. When a third declaration needs the rule, the shared parts move to one place (backlog #4393). The third copy decides where they move, because the queue's ADR 0006 keeps the order of releases out of `@zukhruf/schema-drift` (its `./sqlite` path; it was `@zukhruf/sqlite-drift` until 1ac21877). Until then, a fix in one copy is made in the other copy too, and the commit names both files. This note is the input for that step.

Paths on the left are in `packages/sqlite/queue/src`. Paths on the right are in `packages/sqlite/notify/src`. The copies are of the queue's source at `b98871d9`.

## Copied without a change

| sqlite-queue | sqlite-notify |
| ------------ | ------------- |
| `release.ts` | `release.ts`  |

The one line that differs is the comment that names the ADR: `docs/adr/0006` in the queue, `docs/adr/0009` here.

## Copied with changes

**`contractor.ts` → `tables.ts`.**

- The class is `Tables`, and its method is `install`, not `Contractor.start`. Why: `Contractor` is the name of pg-boss, and the queue keeps the names of pg-boss. This package keeps the words of Postgres's `LISTEN` and `NOTIFY`, and they have no contractor.
- The release is in the table `zukhruf_notify_version` of `schema.ts`, not in the `version` column of `pgboss_version`. Why: pg-boss has a `version` table, and this package has none to add a column to. `PRAGMA user_version` is not used: a file has one, backlog #4334 can put the tables of both packages in one file, and a declaration changes only the objects that it names.
- `version` is `NOT NULL`. Why: the queue added its column to a table that releases before it made, so the column is nullable there. Here, the table is new, and each row that the code writes has a version.
- No `PRAGMA foreign_keys` around the transaction. Why: the tables of this package have no foreign keys (the comment in `schema.ts` says why). `SqliteDeclaration.apply` turns foreign keys off itself only when a stale table is referenced (`packages/schema-drift/src/sqlite/sqlite-declaration.ts:92-107`), so it never needs them off for these tables. The queue needs them off to rebuild `pgboss_queue`, which `pgboss_job` refers to.
- The comments name Postgres and this package, not the lines of pg-boss.

**The change of 2026-12-02 (backlog #6874): step R1d in the queue (its [ADR 0010](../../queue/docs/adr/0010-the-host-installs-the-tables-and-start-only-checks-them.md)), mirrored here by step R1e ([ADR 0014](./adr/0014-the-host-installs-the-tables-and-the-constructor-only-checks-them.md)).**

- `Contractor.start` became `Contractor.install(database, rows)`, which the host calls through `SqliteJobQueue.install(database, { rows })`: `rows` is the host's choice, no longer `'keep'` in the code. The release order is the same: under `BEGIN IMMEDIATE`, a file that records a later release stays as it is, and any other file gets the declaration and records this release. The lock-free read first stays.
- `start()` calls `Contractor.check(database)`, which runs no DDL: in one read transaction, a file that records a later release is accepted as it is; any other file goes through `queueSchema.check(database)`, which throws `SchemaDriftError`; tables that fit with no release row throw `SchemaDriftError` that names `pgboss_version` as stale; tables that fit and record an earlier release are accepted, and the row is not written.
- The declaration is not exported. A host that applied it without `install` would record no release (#4388).
- R1e made the same change here: `Tables.install(database)` became `Tables.install(database, rows)`, which the host calls through `Notifications.install(database, { rows })`, and the constructor of `Notifications` calls `Tables.check(database)`, with `notifySchema` and `zukhruf_notify_version` in place of `queueSchema` and `pgboss_version`. The rules of the check and their order are the same in both copies, and so is the error for tables with no release row.
- Differs: `Tables.install` has no `PRAGMA foreign_keys` around it, as before (see above).
- `SqliteJobQueue.install` calls `Notifications.install` with the same `rows`, because `start()` on a file builds a `Notifications` on it.

## Tests copied

**`releases.test.ts` → `releases.test.ts`.**

- `newerRelease` copies the source and `package.json` as the queue's does. The new column is `newer_note` in `zukhruf_notify_queue`, after `payload`. The program of the newer release listens, sends one notification, writes its column on that row and disposes, and it prints nothing.
- The newer release writes a value in its column, and the tests read that value, not only the name of the column. Why: a rebuild that keeps the column and loses its values is the same defect.
- Not copied: the test of a newer release on an older file. That newer release only adds a column, and the tests of `@zukhruf/schema-drift` prove that a declaration adds a column and keeps the rows.
- Added: a file of this release whose index differs gets the declaration applied. In the queue, `upgrade.test.ts` catches that case.
- Since R1e, each test installs the file before it constructs on it, as the queue's tests install before `start()`.

**`install.test.ts` → `install.test.ts`** (R1e).

- The same claims: no tables, no release row, a file of a later release (construct on it; install on it), tables of an earlier release. The later release's file drops `zukhruf_notify_listener_position` in place of `pgboss_job_fetch_i`.
- Differs: the act is `new Notifications`, which throws at once, not `start()`, which rejects. A construction on a file of a later release or an earlier release listens and hears its own notification, in place of a send and a `findJobs`.
- Added: tables in another shape throw `SchemaDriftError` that names the index, and the file stays as it is. The queue's `start()` reaches that branch in `upgrade.test.ts` only through `install`.
- Not copied: the refusal of a database in memory. The constructor of `Notifications` refused it before (a `TypeError`, `failures.test.ts`).

**`upgrade.test.ts` (the test of a file whose `pgboss_version` a release before the version column made) → `releases.test.ts` (the test of a file that a release before the version record made).**
Here, the release before the record had no version table, so the test drops `zukhruf_notify_version`. A listener program that listened before still hears, and the file records this release.

**`bundle.test.ts` → `bundle.test.ts`.**
Both prove that a bundle of the package loads in a folder with no `package.json` of the package, because `release.ts` imports the version as JSON (#4516).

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
- Differs: no `resourceLimits`, handlers or batches. Why: `Notifications` has no handlers. `idle()`: both hosts count what reached them since the last `idle()` (answers, and the thread's own messages), because the host runs on and may make its next call; this is the same in both copies. It differs in what else it waits for: the queue's thread answers once its engine's statements are done (`Activity`) and the host adds the handlers that settled; here the host also waits while its own calls are out, and the thread answers after one turn of its loop. Why: `Notifications` runs its statements at once, and a notification that a backstop reads reaches the host without a call; the queue's host must not wait for its calls that are out, because a graceful `stop()` is out while it waits for batches that wait for the clock (#6432, ADR 0013). Added: `close()` (dispose the notifications in the thread, then end it) and `crash` (the thread's uncaught error, which an attempt rejects with in place of `ConnectionLostError`). Why: `Notifications` has a dispose that removes its listener row, and a thread that cannot start (a host from `--eval`) must reject `create` with its reason.

**The backoff of `thread/sqlite-job-queue-thread.ts` → `thread/notifications-thread.ts`.**
`backoff(failures)`: 1 s doubling up to 30 s, pg-boss's reconnect. The restart around it differs: there is no session, no `start()` options and no `work()` to replay; the new thread listens again on each wanted channel. Since #6432 both split the attempt into a `backoff` phase, a timer of the clock, and an `opening` phase, real time, which an attached clock's `idle()` waits for; the queue's `opening` also says whether it is a restart, which its `stop()` reads.

**The test helpers of `thread/sqlite-job-queue-thread.test.ts` → `thread/notifications-thread.test.ts`.**

- `seen`: copied without a change.
- `startHost`: the same host process from a file, a `Command` of `@zukhruf/process` whose report is a JSON line of stdout; it takes no `execArgv` and gives the host the Node.js flags of this process, as `fork` did, and its module imports `Notifications` and `NotificationsThread`.
- `watchTimeouts`, with its `createHook` and the two maps it keeps: copied without a change (#6308). Each test counts the host timers that its own async context arms, because the process's count holds the timers of the tests that run beside it. Its third place is `packages/testing/src/async/wait-for.test.ts` (1a761186); the three places are in one repository, so it stays a copy (testing ADR 0016 needs three repositories, #6895 closed): a fix goes into all three files, and the commit names them.

**The lock-wait test of `thread/sqlite-job-queue-thread.test.ts` → `thread/notifications-thread.test.ts`** (#7980, the queue's #7034 fix at `2059747b`).

- Same: the test "runs the host's timers while a … waits for another process's write lock" claims an order, not a duration. `writeLock` of `@zukhruf/testing/sqlite` holds the write lock in another process for 60 s at most, a 200 ms timer of the host reads whether the lock is still held (`lockHeld`, a `BEGIN IMMEDIATE` on a connection with busy timeout 0 that takes `SQLITE_BUSY` as held) and whether the call has settled, and the lock goes only after that timer. A call that waited for the lock on the host's thread would find the lock gone or itself settled, while the tests that run beside it and the load of the machine only delay the timer.
- Differs: the call is `notify('jobs', 'email')`, and the test then hears its notification with `hear` of `src/testing/program.ts`, in place of the queue's `send` and `findJobs`. The flag is `notifySettled`, not `sendSettled`.
- Why it replaced the drift test: the earlier test measured how late a 50 ms interval ran in a host process of its own (eb34a7d9), and CI run 48854195341 still found it 120 ms late, as the queue's host-process variant failed 2 of 5 runs under load before #7034.
