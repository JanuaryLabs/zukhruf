# The file records no release, and one release of the package works on a file

Status: Accepted 2026-12-18 (backlog #9372).

Decision-makers: Ezz, who gave his go on 2026-12-18 in session a9043e99 ("Go, as shown") and dropped the release order. His ruling of 2026-12-07 (#7567, after #2573) says that support for mixed versions is the backward compatibility he excludes, and that a change that breaks it gets one line in the docs, with no item and no compat design. His ruling of 2026-12-17 (checkpoint ADR 0021) says that existing data never decides a design. The paper is [docs/paper/README.md](../paper/README.md); its research recommended the opposite, an order kept by `@zukhruf/database` (Considered Options).

[ADR 0009](./0009-the-file-records-the-release-that-made-its-tables-and-an-older-release-leaves-them-alone.md) records this package's release in `zukhruf_notify_version`, so an older program on a file that a newer one changed leaves it as it is (#4388). `@zukhruf/sqlite-queue` keeps a copy of the rule (#4393, strike 2). Under root ADR 0016 the store provisions through `SqliteDatabase.provision`, which takes `{ name, statements }` and `{ rows, signal }` and has no notion of a release. So the first operation of an older release on a file that a newer release changed sees the tables as stale and rebuilds them to its own shape, dropping the newer columns.

## Decision

1. **The package records no release.** The table `zukhruf_notify_version` leaves the declaration, and `Release` (`src/release.ts`) and the release reads of `Tables` go.
2. **One release of the package works on a file.** The README says it in one line: one version for each file, and a long-running process restarts after an upgrade.
3. **A newer release brings an older file up to date at its first `listen` or `notify`**, through `provision` with rows `'keep'` ([ADR 0015](./0015-notifications-takes-a-sqlite-database-that-the-host-built-and-provisions-its-tables-at-its-first-listen-or-notify.md)).
4. **A file of 0.8.x needs `zukhruf_notify_version` dropped once.** The ledger says the declaration's name owns the table, so `apply` removes it, and with rows `'keep'` it refuses a removed table that has rows. Probed: `SchemaDriftError` "zukhruf_notify_version (table) is removed and has 1 rows. Move the rows, or apply with rows: 'replace'". The code gets no step for it: the README, the release notes and the migration's log say to run `DROP TABLE zukhruf_notify_version` once, or to delete the file.
5. **#4393 closes as won't-do**, with the queue's twin of this record (sqlite-queue ADR 0013): both copies are deleted, not extracted.

## Considered Options

- **The release order moves into `@zukhruf/database` and schema-drift's `apply`.** A store's declaration gives its `release`; `apply` reads the recorded release inside its own lock, leaves a newer one alone, and records its own; `check` accepts a newer one. This is the majority of the leaders: pg-boss 12.43.0 `start()` migrates only an older schema and its `check()` accepts a newer one (`dist/contractor.js`); Hangfire.SqlServer `Install.sql` rolls back and prints "Will not apply any migrations" when the database is newer; Flyway ignores `*:future` migrations by default; graphile-worker 0.18.1 warns and goes on, and refuses only a newer breaking migration (`dist/migrate.js`). Rejected by the #7567 ruling.
- **The store keeps its own version table, and wraps `provision` in `database.transaction`.** It keeps the second copy, and the store's own table is what #9372 removes.
- **A step that moves the ownership of `zukhruf_notify_version` out of the ledger, or rows `'replace'` for the one change.** Ezz ruled that existing data never decides a design and schema-drift gets no step to move a table's ownership (checkpoint ADR 0021); `'replace'` restarts the ids of the queue table, and a listener with a higher last id reads nothing new.
- **Downgrade a newer file, as PowerSync's SQLite core does** (`ps_migration.down_migrations`). The programs of one computer share the file; a downgrade breaks the newer one that runs.

## Consequences

- Two releases on one file rebuild it in turn. The rows survive, but the values of a column that only the newer release has are lost, and the newer process fails on its next statement that names the column, until it restarts. The tables have kept one shape since 456f3c94 (the version table and the declaration name are the only changes of `src/schema.ts`).
- `src/releases.test.ts` goes.
- The first `listen` or `notify` on a 0.8.x file throws the `SchemaDriftError` above until the host drops the table. The files are the pool's store files of the machines that run elt's sources, and text2sql's queue file when it moves.
- This supersedes ADR 0009, and the release parts of [ADR 0014](./0014-the-host-installs-the-tables-and-the-constructor-only-checks-them.md). #4388 gets a status note.

## Confirmation

- The probe of 2026-12-18 (paper, Decided 2) shows the `SchemaDriftError` of a 0.8.x file. No test keeps a mixed-release claim.
