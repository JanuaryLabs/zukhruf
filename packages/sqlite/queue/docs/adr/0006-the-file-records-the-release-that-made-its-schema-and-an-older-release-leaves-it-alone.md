# The file records the release that made its schema, and an older release leaves it alone

Superseded on 2026-12-18 (#9371) by [ADR 0013](./0013-the-file-records-no-release-and-one-release-of-the-package-works-on-a-file.md), accepted and built on 2026-12-18 (c5934615) ([the paper](../paper/README.md)): the file records no release, `pgboss_version` keeps `cron_on` and loses `version`, and one release of the package works on a file. Ezz's #7567 ruling excludes support for mixed versions as backward compatibility. Of this record only the half "a newer release brings an older file up to date and keeps the jobs" stays true, now at the first verb through `database.provision` ([ADR 0012](./0012-the-queue-takes-a-sqlite-database-that-the-host-built-and-provisions-its-tables-at-its-first-operation.md)).

Superseded in part on 2026-12-02 (#6874) by [ADR 0010](./0010-the-host-installs-the-tables-and-start-only-checks-them.md): the reads and the `IMMEDIATE` transaction below are now `SqliteJobQueue.install(database, { rows })`, which the host calls. `start()` accepts a file that records a later release as it is, and checks any other file. The release order stays as this record gives it.

The schema is a declaration with `rows: 'keep'` ([ADR 0004](./0004-the-schema-is-a-declaration-and-keeps-the-jobs.md)). A declaration says only whether the file stores its objects as declared. It does not say which of two declarations is newer. Two releases can run on one file: the pool for the computer (#3527) puts every host of a computer on one queue file, and an old plugin server keeps running after an update (#2127). Before this change, each `start()` of the older release rebuilt the tables to its own shape and discarded the columns that the newer release added. Then the next `start()` of the newer release added them again, without their values (backlog #4369).

pg-boss does not do this. Its `start()` migrates only when its `schemaVersion` is above the version that its `version` table holds (`node_modules/pg-boss/dist/contractor.js:83-95`). With a newer installed schema the test is false, and `start()` goes on with no change (`contractor.js:87`). An older pg-boss runs on a newer schema unchecked. That is a divergence here ([ADR 0002](./0002-the-parity-suite-is-the-contract.md)).

Thus `pgboss_version` has a `version` column, as the `version` table of pg-boss has (`plans.js:311-321`). It holds the version of the release of this package that last applied the schema. `start()` (`src/contractor.ts`) first reads the version and the drift of the declaration with no lock, as pg-boss reads `isInstalled()` and `schemaVersion()` with no lock (`contractor.js:83-95`). A reader of a WAL file does not wait for a writer. Thus a file that needs no change starts next to the write of another program, as a pg-boss schema does (backlog #4394):

- The file records a later release: `start()` changes nothing and goes on.
- The file records this release and fits the declaration: `start()` changes nothing and goes on.

Any other file needs a change. pg-boss takes its lock only to create or migrate (`plans.js:154`, `:166`). `start()` then reads the version again and applies the declaration in one `IMMEDIATE` transaction, so two programs that start together cannot both act on the version that they read:

- The file now records a later release: `start()` changes nothing and goes on.
- The file records this release, an earlier one, or none (a new file, or a file of a release before this column): `start()` applies the declaration, as before, and records this release.

The version is the `version` of the package's own `package.json`, read at run time. This workspace releases its public packages with fixed versioning, and each release raises the version. Thus no person keeps a number, and none can forget to raise one.

## Considered Options

- **A schema number that a person raises with each schema change, as `schemaVersion` of pg-boss.** pg-boss keeps an integer. ADR 0004 rejected such a number: a person can forget, and nothing finds it. A release whose change of `src/schema.ts` does not raise it would read as the same release, and two releases would again undo each other.
- **A version and a compatible version, as Chromium's `sql::MetaTable`.** An older release could then refuse a file that it cannot read, or open one that it can. pg-boss does neither: it runs on a newer schema unchecked. A compatible version would also be a number that a person keeps.
- **A direction in `@zukhruf/sqlite-drift`.** The drift of a declaration is about the text that SQLite stores. The order of two releases is a fact of the program that ships the declaration, not of the declaration, and pg-boss keeps it in its own `version` table. `@zukhruf/sqlite-notify` also keeps rows across releases, and copies this rule ([its ADR 0009](../../../notify/docs/adr/0009-the-file-records-the-release-that-made-its-tables-and-an-older-release-leaves-them-alone.md), [its ledger](../../../notify/docs/copied-from-sqlite-queue.md)). When a third declaration needs it, the rule moves to one place.
- **The version of the package's own release.** No person keeps it, and it orders the releases. `@zukhruf/testing` names its shared servers by the same version (its ADR 0012). This option was selected.

## Consequences

- An older release on a newer file reads and writes the tables of the newer release. A column that the newer release added needs a default or must be nullable, as ADR 0004 requires. A column that it removed, or a meaning that it changed, breaks the older release, as it breaks an older pg-boss.
- Between two releases, the source in this workspace has the version of the last release. A program that runs that source on a file of the same version applies its declaration, as before this change.
- A release before this column records no version. Its `start()` still rebuilds a newer file to its own shape and drops the column. Only releases from this one on leave a newer file alone.
- `start()` turns foreign keys off around its `IMMEDIATE` transaction, because the rebuild of `pgboss_queue` needs them off and SQLite cannot change them inside a transaction. In a transaction of the caller, the keys stay as they are, and `start()` fails before it changes the file, as ADR 0004 says.
