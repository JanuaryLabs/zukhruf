# The file records no release, and one release of the package works on a file

Status: Accepted 2026-12-18 (backlog #9371).

Decision-makers: Ezz, who gave his go on 2026-12-18 in session a9043e99 ("Go, as shown"). His ruling of 2026-12-07 (#7567, after #2573) says that support for mixed versions is the backward compatibility he excludes, and that a change that breaks it gets one line in the docs, with no item and no compat design. His ruling of 2026-12-17 says that existing data never decides a design. The researcher of session a9043e99 applied them here. The paper is [docs/paper/README.md](../paper/README.md).

[ADR 0006](./0006-the-file-records-the-release-that-made-its-schema-and-an-older-release-leaves-it-alone.md) made `pgboss_version.version` record the release that last applied the schema. An older release reads that version and leaves a newer file alone (#4369). sqlite-notify copies the rule (#4388), and #4393 waits for a third copy to extract it. Under root ADR 0016 the store provisions through `SqliteDatabase.provision`, which runs schema-drift's `apply` with no notion of a release. Probed: an older declaration provisioned on a newer file drops the newer column. A newer process keeps its provision, so its next write then fails with `table pgboss_job has no column named newer_col` (`mixed.mjs`).

## Decision

1. **The queue records no release.** `pgboss_version` keeps `singleton` and `cron_on`, and loses `version`. `Release` (`src/release.ts`) and the release reads of `Contractor` go.
2. **One release of the package works on a queue file.** The README says it in one line: one version for each file, and a long-running process restarts after an upgrade. So does pool's README, for its one file per computer (`computerStore` of `packages/pool/src/computer-store.ts`): every pool host on a computer runs one release.
3. **A newer release brings an older file up to date at its first verb**, through `provision` with rows `'keep'` ([ADR 0012](./0012-the-queue-takes-a-sqlite-database-that-the-host-built-and-provisions-its-tables-at-its-first-operation.md)). That is the half of ADR 0006 that stays true.
4. **#4393 closes as won't-do**: sqlite-notify's twin of this record (its ADR 0017) drops its copy too, so both copies are deleted, not extracted.

## Considered Options

- **Keep the release in the queue's table, and skip `provision` when the file records a later release.** The store would read its version before `provision` and write it after. It cannot know whether the database was built with `migrate: false` (`#migrate` of `SqliteDatabase` is private, `packages/database/src/sqlite/sqlite-database.ts`), so it would write on a check-only database. Rejected.
- **The database records the release of each declaration, and an older release leaves a newer one alone** (a draft database ADR 0005 of the paper's research). This is what every leader does: pg-boss runs an older release on a newer schema unchecked (`start()` of pg-boss's `dist/contractor.js`), graphile-worker warns and goes on (`migrate` of its `src/migrate.ts`), River's `migrateUp` ignores newer applied versions (`rivermigrate/river_migrate.go`), and Flyway ignores `*:future` by default. Rejected by the #7567 ruling.
- **Keep ADR 0006 as it is.** It needs the exported `install` that root ADR 0016 removes.

## Consequences

- Two releases on one file rebuild it in turn. The rows survive, but the values of a column that only the newer release has are lost. The newer process fails on its next write that names the column, until it restarts and provisions again.
- `src/releases.test.ts` goes, except its two newer-release cases, which move to the first-verb tests of ADR 0012.
- `bundle.test.ts` loses its reason (`release.ts` imported the version as JSON, #4516). It stays as a proof that a bundle loads, since pg-boss imports its own package.json.
- This supersedes ADR 0006, and the release-row parts of [ADR 0010](./0010-the-host-installs-the-tables-and-start-only-checks-them.md), points 1 to 4. #4369 and #4388 get a status note.

## Confirmation

- `probe.mjs` case 2 and `mixed.mjs` (2026-12-18) show the behavior above. No test keeps a mixed-release claim.
