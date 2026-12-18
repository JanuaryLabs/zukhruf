# The host installs the tables, and the constructor only checks them

Superseded on 2026-12-18 (#9372) by [ADR 0015](./0015-notifications-takes-a-sqlite-database-that-the-host-built-and-provisions-its-tables-at-its-first-listen-or-notify.md), [ADR 0016](./0016-notificationsthread-is-built-with-new-and-its-first-call-spawns-the-thread.md) and [ADR 0017](./0017-the-file-records-no-release-and-one-release-of-the-package-works-on-a-file.md), accepted and built on 2026-12-18 (c5934615) ([the paper](../paper/README.md)), under root ADR 0016, which supersedes schema-drift ADR 0007 for the stores. `Notifications.install`, `Tables` and the release row go: `Notifications` takes a `SqliteDatabase` that the host built, and its first `listen` or `notify` provisions the tables with rows `'keep'` (or only checks them on a database built with `migrate: false`). `NotificationsThread` provisions in its own thread, so a host opens no connection for the tables. The file records no release.

Status: Accepted 2026-12-02 (backlog #6874, step R1e).

Decision-makers: Ezz. He ruled on 2026-12-01 that a package declares its tables, the host applies them when it chooses, and the open of the package only checks ([schema-drift ADR 0007](../../../../schema-drift/docs/adr/0007-the-package-declares-its-objects-the-host-applies-them-and-the-package-only-checks-when-it-opens.md)). On 2026-12-02 he decided the shape for this package and for `@zukhruf/sqlite-queue`: an `install(database, { rows })` that keeps the release order of [ADR 0009](./0009-the-file-records-the-release-that-made-its-tables-and-an-older-release-leaves-them-alone.md), a constructor that accepts a file of a later release and checks any other file, and the rules of the queue's [ADR 0010](../../../queue/docs/adr/0010-the-host-installs-the-tables-and-start-only-checks-them.md) for tables with no release row and tables of an earlier release, mirrored here.

Up to this decision, the constructor of `Notifications` applied the declaration of the tables under `BEGIN IMMEDIATE` and wrote this release into `zukhruf_notify_version` (ADR 0009). Thus each construction on a file that needed a change needed the DDL permission and the write lock of the file, and a new version of the package changed the file of each host when the host only upgraded a dependency.

## Decision

1. `Notifications.install(database, { rows })` is the apply path that the constructor had. Under `BEGIN IMMEDIATE`, a file that records a later release stays as it is. Any other file gets the declaration with the host's `rows`, and `zukhruf_notify_version` records this release. A file that needs no change is read with no lock, as before.
2. The constructor only checks, in one read transaction. A file that records a later release is accepted as it is: an older release reads a newer file (ADR 0009). Any other file goes through `check` of the declaration, which throws `SchemaDriftError` of `@zukhruf/schema-drift`.
3. Tables that fit the declaration but have no row in `zukhruf_notify_version` throw `SchemaDriftError` that names `zukhruf_notify_version` as stale. The row is the record that `install` made the tables, as the queue's `pgboss_version` row is. The next step is the same as for any drift: call `install`.
4. Tables that fit and record an earlier release are accepted, and the constructor does not write the row. Fixed versioning raises the version at each release, also when the tables do not change, so a refusal here would make each upgrade fail until the host installs again.
5. `install` is a static of `Notifications`, as `SqliteJobQueue.install` is. The declaration itself is not exported: a host that applied it without `install` would write no release, and an older release would again rebuild a newer file (#4388).
6. `SqliteJobQueue.install` also calls `Notifications.install` with the same `rows`, because `start()` of a queue on a file builds a `Notifications` on it. A queue host makes one call.

## Considered Options

- **The constructor applies, as before.** The shape that this decision supersedes. It needs the DDL permission and the write lock at each construction on a file that needs a change.
- **The package exports the declaration, and the host applies it.** The host then records no release, and the rule of ADR 0009 is lost. Rejected, as in the queue.
- **The queue's host installs the tables of this package itself.** Each queue host would then make two calls for one queue, and a queue host that forgot the second would fail at `start()`. `SqliteJobQueue.install` owns the tables that its `start()` needs. Rejected.

## Consequences

- Each host calls `install` before the first construction on a file: at deploy, at its own start, or from its own tool. A host of `NotificationsThread` opens its own connection to the file for `install`, because a `DatabaseSync` cannot go to the thread.
- The constructor takes no write lock for the tables.
- A thread form that starts again on a file that was lost meets `SchemaDriftError` at each attempt until its host installs again.
- `@zukhruf/pool`'s `Store.open` calls `SqliteJobQueue.install`, which installs these tables too, before its `NotificationsThread` starts.
- The release order stays copied between this package and `@zukhruf/sqlite-queue` (backlog #4393; [the ledger](../copied-from-sqlite-queue.md)). A fix to it is made in both, and the commit names both files.

## Confirmation

- `src/install.test.ts`: a construction on a file with no tables throws `SchemaDriftError` and makes no table; a construction on tables with no release row names `zukhruf_notify_version` as stale; a construction on tables in another shape names the object and leaves the file as it is; a construction on a file of a later release works on it as it is; an install there changes nothing; a construction on tables of an earlier release works and leaves its release recorded; an install with `rows: 'keep'` keeps the channels of a stale channel table, and one with `rows: 'replace'` drops them.
- `src/releases.test.ts` installs each file, then constructs on it.
- The tests of `@zukhruf/sqlite-queue` on a file start only after `SqliteJobQueue.install`; without its call to `Notifications.install`, each such `start()` throws `SchemaDriftError`.
- Mutations in memory (write-test's `mutate.mjs`), each CAUGHT by `src/install.test.ts`: the constructor installs in place of checking; the check skips the missing row; the check skips the declaration; the check refuses a later release; `install` applies on a later release (both guards removed); the check refuses an earlier release; the check writes the row; `install` hard-codes `rows` to `'keep'`, or to `'replace'`. Removing `Notifications.install` from `SqliteJobQueue.install` is CAUGHT by the queue's `src/install.test.ts`.
