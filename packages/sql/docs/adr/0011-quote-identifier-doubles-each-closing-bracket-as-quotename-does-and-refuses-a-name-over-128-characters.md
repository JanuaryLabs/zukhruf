# quoteIdentifier doubles each closing bracket, as QUOTENAME does, and refuses a name over 128 characters

Status: Accepted 2026-12-10 (backlog #6882).

Decision-makers: Ezz, on 2026-12-10. He ruled on four forks: one port `SqlServerQueryable`, a class per error kind, `XACT_ABORT ON` in every session, and the name `SqlServerDataSource`. The other decisions follow the survey of the leaders (`~/.claude/scratch/research/sqlserver-2026-12-10/`), and were shown to him in chat before he ruled.

A store puts a schema name or a table name in SQL text, and SQL Server cannot take a name as a parameter. 8 places in 4 repos quote a name with `[` and `]`: zukhruf `checkpoint/.../sqlserver-checkpoint-store.ts:293`, `mutex/.../sqlserver-store.ts:63`, `retrieval/src/sqlserver/identifier.ts:3`, `schema-drift/.../sqlserver-declaration.ts:123`; elt `sdks/microsoft/sql-server/src/quote-name.ts:3`, `destinations/sqlserver/src/sql-server-identifiers.ts:31`; deepagents `text2sql/src/lib/adapters/sqlserver/sqlserver.ts:129`; datahub `semantic-layer/warehouse/src/wall.ts:35` (report `sqlserver-knowledge-copies.md`, table 1).

## Decision

- `quoteIdentifier(name)` gives `[` + `name` with each `]` doubled + `]`.
- A name longer than 128 characters throws a `RangeError`. `QUOTENAME` returns `NULL` for it, and SQL Server's identifiers have at most 128 characters (`sysname`).
- It is in `./sqlserver`.

## Considered Options

- **T-SQL's rule, in the package.** Chosen. `QUOTENAME` and SqlClient's `SqlCommandBuilder.QuoteIdentifier` (`sqlclient-ref.cs:1022`) do this. Npgsql has `NpgsqlCommandBuilder.QuoteIdentifier`, pg and postgres.js have `escapeIdentifier`.
- **Keep the 8 copies, under the rule that a tiny helper in a package with another dependency profile stays copied.** The copies are in hosts and stores that all import this package's port, so the dependency profile is the same.
- **Return the name unchanged when it is over 128 characters.** The server then refuses the statement with a less clear error, or truncates.

## Consequences

- The 8 copies go.
- A name with a `.` is one identifier: `quoteIdentifier('dbo.t')` gives `[dbo.t]`. A caller quotes the schema and the table one at a time.

## Confirmation

- [QUOTENAME](https://learn.microsoft.com/en-us/sql/t-sql/functions/quotename-transact-sql); `sqlclient-ref.cs:1022`.
- The tests to write: `quoteIdentifier('a]b')` gives `[a]]b]`; a name of 129 characters throws `RangeError`; for each test name, `SELECT QUOTENAME(@name)` gives the same text.
