# The host installs the tables, and start() only checks them

Status: Accepted 2026-12-02 (backlog #6874, step R1d).

Decision-makers: Ezz. He ruled on 2026-12-01 that a package declares its tables, the host applies them when it chooses, and the open of the package only checks ([schema-drift ADR 0007](../../../../schema-drift/docs/adr/0007-the-package-declares-its-objects-the-host-applies-them-and-the-package-only-checks-when-it-opens.md)). On 2026-12-02 he decided the shape for this package: an `install(database, { rows })` that keeps the release order of [ADR 0006](./0006-the-file-records-the-release-that-made-its-schema-and-an-older-release-leaves-it-alone.md), and a `start()` that accepts a file of a later release and checks any other file. The build of step R1d chose the place of `install`, the answer for tables with no release row, and the refusal of a queue in memory.

Up to this decision, `start()` applied the declaration of the queue ([ADR 0004](./0004-the-schema-is-a-declaration-and-keeps-the-jobs.md)) under `BEGIN IMMEDIATE`, with foreign keys off around it, and wrote this release into `pgboss_version`. Thus each start needed the DDL permission and the write lock of the file, and a new version of the package changed the file of each host when the host only upgraded a dependency.

pg-boss has both forms. With `migrate: false`, its `start()` only runs `contractor.check()`, which throws when the schema is not installed or needs a migration (`node_modules/pg-boss/dist/index.js:212-217`, `contractor.js:255-264`). The host makes the schema from `getConstructionPlans()` (`index.js:33-35`).

## Decision

1. `SqliteJobQueue.install(database, { rows })` is the apply path that `start()` had. Under `BEGIN IMMEDIATE`, a file that records a later release stays as it is. Any other file gets the declaration with the host's `rows`, and `pgboss_version` records this release. A file that needs no change is read with no lock, as before.
2. `start()` only checks, in one read transaction. A file that records a later release is accepted as it is: an older release reads a newer file (ADR 0006). Any other file goes through `check` of the declaration, which throws `SchemaDriftError` of `@zukhruf/schema-drift`. On a queue file, the `Notifications` that `start()` makes checks the tables of `sqlite-notify` in its constructor. Both checks run before `start()` attaches the clock or arms a timer, as pg-boss runs `contractor.check()` before it starts anything (`index.js:212-217`), so a file that drifts fails `start()` with nothing running.
3. Tables that fit the declaration but have no row in `pgboss_version` throw `SchemaDriftError` that names `pgboss_version` as stale. The row is the record that `install` made the tables, as the ledger row is on Postgres and SQL Server, where schema-drift names an object with no ledger row as stale. The next step is the same as for any drift: call `install`. Thus the host catches one class for one next step.
4. Tables that fit and record an earlier release are accepted, and `start()` does not write the row. Fixed versioning raises the version at each release, also when the schema does not change, so a refusal here would make each upgrade fail until the host installs again. The order of two releases still holds, because `install` reads the row before it applies.
5. `install` is a static of `SqliteJobQueue`. Each export of the package is a class, and the precedent of the ruling is a static too (`SqliteCheckpointStore.declaration`). The declaration itself is not exported: a host that applied it without `install` would write no release, and an older release would again rebuild a newer file (sqlite-notify #4388).
6. `new SqliteJobQueue()` with no argument, and a `path` of `':memory:'` or `''`, are gone. No host can install the tables of a database that only the queue's own connection sees. The constructor takes a `path` or a `database`, and refuses those two paths with an `AssertionError`. A queue in memory takes a `database` that its host opened and installed.

## Considered Options

- **start() applies, as before.** The shape that this decision supersedes. It needs the DDL permission and the write lock at each start.
- **The package exports the declaration, and the host applies it.** The host then records no release, and the rule of ADR 0006 is lost. Rejected.
- **start() refuses tables that record an earlier release, as pg-boss's check refuses another version.** pg-boss keeps a schema number that changes only with the schema. Here the version is the release, which changes each time, so each upgrade would fail. Rejected.
- **A named error of this package for tables with no release row.** Its next step is the next step of `SchemaDriftError`: call `install`. Two classes for one next step. Rejected.

## Consequences

- Each host calls `install` before the first `start()`: at deploy, at its own start, or from its own tool. `@zukhruf/pool`'s `Store.open` installs before its queue thread starts. A host of the thread form opens its own connection to the file for `install`, because a `DatabaseSync` cannot go to the thread.
- `start()` takes no write lock for the schema. The `create` plan is gone from `src/plan.ts`, and with it the test "a start of a file with no schema yet waits while another process holds the write lock".
- A thread form that starts again on a file that was lost meets `SchemaDriftError` until its host installs again.
- `@zukhruf/sqlite-notify` follows the same ruling since step R1e (its [ADR 0014](../../../notify/docs/adr/0014-the-host-installs-the-tables-and-the-constructor-only-checks-them.md)). `install` also calls `Notifications.install` with the same `rows`, because `start()` on a file builds a `Notifications` on it, so a queue host makes one call. The release order stays copied between the two packages (backlog #4393; [the ledger](../../../notify/docs/copied-from-sqlite-queue.md)).
- The parity suite runs pg-boss with `migrate: false` on a schema from `getConstructionPlans()`, as the SQLite forms run on a file that `install` made. A call before `start()` then resolves on pg-boss and on the main thread. The thread form opens its file at `start()`, so the scenario of calls before start runs without it.

## Confirmation

- `src/install.test.ts`: a start on a file with no tables throws `SchemaDriftError` and makes no table; a start on tables with no release row names `pgboss_version` as stale; a start on a file of a later release works on it as it is; an install there changes nothing; a start on tables of an earlier release works and leaves its release recorded; a queue in memory is refused; a start on a file whose notify tables drift throws and arms no timer (red before the fix: two timers armed); an install with `rows: 'keep'` keeps the jobs of a stale job table and one with `rows: 'replace'` drops them. Mutants caught: the notifier made after the timers, and `rows` hard-coded to `'keep'` or `'replace'`.
- `src/releases.test.ts` and `src/upgrade.test.ts` install each file of another release, then start on it.
