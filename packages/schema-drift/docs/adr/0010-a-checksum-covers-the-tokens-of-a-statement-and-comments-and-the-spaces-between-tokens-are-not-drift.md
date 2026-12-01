# A checksum covers the tokens of a statement, and comments and the spaces between tokens are not drift

> **Design accepted 2026-12-01.** Built on Postgres; the SQL Server path has no code yet.

Status: Accepted 2026-12-01 (backlog #2625).

Decision-makers: Ezz, with the session ab798a6e. Ezz ruled that the checksum is over tokens, as sqlite-drift ADR 0001 compares (2026-12-01). The session chose SHA-256 and that a change of case is drift.

sqlite-drift compared the stored text byte for byte at first. A port changed 17 comments inside the CREATE statements of sqlite-queue, and each sqlite-queue database rebuilt its tables at the next upgrade. Since #5300, sqlite-drift compares the tokens of the text, by the rules of the tokenizer of SQLite, with no comments and no spaces between tokens ([sqlite-drift ADR 0001](./0001-compare-the-text-that-sqlite-stores.md), amendment of 2026-11-22). Liquibase normalizes the line endings before its MD5 (`CheckSum.java:85-90`), so a change of line endings is not a change.

## Decision

1. The checksum of a statement is the SHA-256, in hex, of its tokens, each followed by one separator byte that no token holds.
2. A token follows the lexical rules of the engine:
   - Postgres: a `'string'`, an `E'string'`, a `"quoted name"`, a `$tag$ … $tag$` body, a number, a word, an operator or a symbol.
   - SQL Server: a `'string'`, an `N'string'`, a `"quoted name"`, a `[bracketed name]` (with `]]` inside), a number, a word, an operator or a symbol.
3. A `--` comment, a `/* … */` comment (nested on Postgres) and the spaces and line breaks between tokens are not tokens. Inside a string, a quoted name or a dollar-quoted body, they are part of the token.
4. A token is kept as written. A change of case of a word is drift.
5. A closing semicolon is not a token.

## Considered Options

- **The bytes of the statement.** A comment or a new line wrap is drift, and a table rebuilds for nothing, as sqlite-queue did.
- **Fold the case of words outside quotes.** Postgres folds a name outside quotes to lower case, and keywords have no case. SQL Server compares names by the collation of the database, which can be case-sensitive. A fold would hide a change of name on such a database. A change of case costs one rebuild with `rows: 'keep'`, and the README says it.
- **The normal form of the engine**, such as `pg_get_viewdef`. It needs the dev database that [ADR 0009](./0009-postgres-and-sql-server-compare-a-checksum-of-each-declared-statement-with-a-ledger-row-and-need-no-dev-database.md) rejects.
- **MD5, as Liquibase, or CRC32, as Flyway.** SHA-256 is in `node:crypto`, and the SQL stores of `@zukhruf/checkpoint` key their rows with it. The cost of the hash is not a factor at the size of a declaration.
- **SHA-256 of the tokens, case kept.** This option was selected.

## Consequences

- A comment, a new indent or a new line wrap in a statement does not rebuild a table.
- A string, a quoted name and the body of a function compare as written, so a `--` inside a string is not a comment.
- A change of case is drift. A package that formats its SQL with a tool keeps the case of the tool.
- The package has a tokenizer for each of Postgres and SQL Server, and no parser ([ADR 0011](./0011-the-constructor-reads-the-kind-and-the-qualified-name-of-each-statement-from-its-head-and-refuses-one-it-cannot-read.md)).

## Confirmation

- sqlite-drift ADR 0001, amendment of 2026-11-22 (#5300).
- Liquibase `liquibase/change/CheckSum.java:85-90`.
- The build step tests, for each engine: a new comment and a new line wrap give the same checksum; a change inside a string, a quoted name, a dollar-quoted body (Postgres) or a bracketed name (SQL Server) gives another; `--` inside a string is a token; a change of case gives another.
