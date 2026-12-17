# The detector checks its tables when it opens, and the host applies the declaration that the detector exports

Superseded on 2026-12-17 (#9104) by root [ADR 0016](../../../../../docs/adr/0016-a-store-is-one-class-for-each-concept-over-a-database-that-the-host-builds-once.md): `new EventDetector(database, { vectors, design })` takes a `SqliteDatabase` of `@zukhruf/database`, and each `add` and `events` first provisions the tables (rows `replace`). The host applies no declaration, and `EventDetector.declaration` is gone.

Status: Accepted 2026-12-02 (backlog #6874).

Decision-makers: Ezz, with the zukhruf session that built step R1c of #6874. Ezz ruled on 2026-12-01 (#2625): a package declares its tables and exports the declaration, the host applies it, and the open of the package only checks and throws a named error ([schema-drift ADR 0007](../../../../schema-drift/docs/adr/0007-the-package-declares-its-objects-the-host-applies-them-and-the-package-only-checks-when-it-opens.md)). On 2026-12-02 he ruled the shape for this package: `EventDetector.declaration`, and a constructor that checks. The build chose the tests below.

The detector keeps three tables, `event_report`, `event_clock` and `event_segment`, and two indexes of `event_report`. Up to this decision, the constructor applied their `SqliteDeclaration` (`src/schema.ts`) with rows `replace` each time a detector opened. This has the costs that schema-drift ADR 0007 names for each package:

- The database of the host changes when the host only upgrades the package. A new shape of a table replaced it, with its rows, at the first open.
- The host cannot choose when the DDL runs, or open the database with a role that has no DDL permission.

The leaders split the work: the host makes the tables at a time that it chooses, and the library checks them. Spring Batch (`spring.batch.jdbc.initialize-schema=never`), Django (`manage.py migrate`), Hangfire SQL Server storage (`PrepareSchemaIfNecessary = false`), pg-boss (`migrate: false`) and Temporal (the server checks the version of its schema when it starts). `@zukhruf/checkpoint` made the same move first ([checkpoint ADR 0014](../../../../checkpoint/docs/adr/0014-a-store-checks-its-tables-when-it-opens-and-the-host-applies-the-declaration-that-the-store-exports.md), bfa664ea).

## Decision

The detector exports the declaration of its tables. The host applies it. The constructor checks it, and runs no DDL.

1. `EventDetector.declaration` is a `SqliteDeclaration` of `@zukhruf/schema-drift/sqlite`, a static member of the class, as `SqliteCheckpointStore.declaration` is. `src/schema.ts` is deleted. The statements are the text that the constructor applied before, byte for byte, so a database that an earlier version made passes the check with no apply.
2. `new EventDetector(...)` calls `EventDetector.declaration.check(database)` before anything else. A missing or stale table or index throws `SchemaDriftError` of `@zukhruf/schema-drift`, which names each one. The package does not re-export it.
3. The host calls `apply(database, { rows })` before the first detector opens. The README tells it to give `rows: 'replace'`: each row derives from the reports that the host added, so a stale table is made again with no rows, and the host adds its reports again. This is the reason that the old comment of `src/schema.ts` gave.

## Considered Options

- **The constructor applies with rows `replace`.** This was the shape before. Each open needs the DDL permission, and an upgrade of the package replaces a table of the host, with its rows, at the first open.
- **The constructor makes missing tables and checks the others.** A missing table is made with no notice, and a stale one still fails. Two rules for one fact.
- **The package exports `eventSchema` from `src/schema.ts` as a named export.** A host then imports two names for one fact. The static member keeps the tables with the class that uses them, as checkpoint does.
- **The host applies, and the detector checks.** This option was selected.

## Consequences

- Each host applies `EventDetector.declaration` before the first detector opens. In zukhruf: the tests of this package (`src/event-detector.test.ts`, `src/conformance.test.ts`) and its eval (`eval/feed.ts`, `eval/fit/analysed.ts`). In context-compiler: `apps/what-is-going-on`, which moves after the release, in the same window (#6874).
- A host that forgets gets `SchemaDriftError` with the names of the tables, not an error of SQLite on a missing table.
- The `Collection` of `@zukhruf/embeddings`, which a host gives as the vectors, moves to the same rule in its own step of #6874. Its host applies its declaration as well.

## Confirmation

- Tests in `src/event-detector.test.ts`: "a detector over a database with no tables throws SchemaDriftError that names each missing object, and makes none", and "a detector over a table of an older shape throws SchemaDriftError that names it as stale" (the `event_report` of the package before round #3152, 75edd13b, which had no `publisher` column). Each gives the detector vectors that fail the test when the detector calls them, so the tests do not depend on a `Collection`.
- Mutation proof (write-test `mutate.mjs`, mutants in memory, 2026-12-02): 4 of 4 mutants caught. A constructor that applies in place of `check`; a constructor that skips `check`; a declaration of the older shape of `event_report`; and a declaration that leaves out an index.
- The statements of `EventDetector.declaration` equal the statements of the deleted `eventSchema`, compared as JSON before the delete.
- The other tests arrange their database with `EventDetector.declaration.apply(database, { rows: 'replace' })`.
