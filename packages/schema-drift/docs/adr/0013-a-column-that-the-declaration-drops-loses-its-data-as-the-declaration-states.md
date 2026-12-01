# A column that the declaration drops loses its data, as the declaration states

> **Design accepted 2026-12-01.** Built on Postgres; the SQL Server path has no code yet.

Status: Accepted 2026-12-01 (backlog #2625).

Decision-makers: Ezz, with the session ab798a6e. Ezz ruled that a column that the declaration drops loses its data, as sqlite-drift's `keep` does (2026-12-01).

With `rows: 'keep'`, a rebuild copies the columns that both tables have ([ADR 0012](./0012-keep-rows-rebuilds-a-stale-table-and-replace-drops-and-makes-each-stale-object.md)). A column that only the stored table has is not copied, and its values are gone when the old table is dropped. With `rows: 'replace'`, every row of a stale table is gone. sqlite-drift does the same ([Keep the rows on SQLite](../../README.md#keep-the-rows-on-sqlite)).

The leaders block a change that loses data by default:

- DacFx: `BlockOnPossibleDataLoss` is true by default. The publish stops when a column with data would go.
- Atlas: its lint reports destructive changes (a dropped table or column), and `schema apply` asks before them.
- Prisma: `db push` stops with a warning, and `--accept-data-loss` lets it go on.

## Decision

1. `apply` does not block a change that loses data. The declaration states the intent: a column that it does not have is a column that the package no longer keeps.
2. `rows` has no default. The host states, each time it applies, whether a stale table loses its rows.

## Considered Options

- **Block by default, as DacFx, with an option to accept.** The host would need a second option for each `apply`, and the package that knows its data is not the one that applies. The host would accept by default, and the block would protect nothing.
- **Report the columns that would go, and let the host decide.** The package does not diff the shapes ([ADR 0009](./0009-postgres-and-sql-server-compare-a-checksum-of-each-declared-statement-with-a-ledger-row-and-need-no-dev-database.md)). Before the new table exists, it does not know which columns go.
- **The declaration states the intent.** This option was selected.

## Consequences

- A rename of a column loses its values. The package copies them with its own SQL before `apply`, or keeps the old column.
- A host that keeps data that it cannot make again applies with `rows: 'keep'`. A package does not drop a column with data in the same version as it stops writing to it.

## Confirmation

- DacFx `BlockOnPossibleDataLoss` (`~/.claude/scratch/schema-drift-research/docs/sqlpackage-publish.html`).
- Prisma `db push --accept-data-loss`.
- The build step tests: with `keep`, a dropped column's values are gone and the other columns keep theirs.
