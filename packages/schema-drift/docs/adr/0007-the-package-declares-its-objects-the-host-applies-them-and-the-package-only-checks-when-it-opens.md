# The package declares its objects, the host applies them, and the package only checks when it opens

> **Design accepted 2026-12-01.**

Status: Accepted 2026-12-01 (backlog #2625).

Superseded on 2026-12-17 for the stores by [root ADR 0016](../../../../docs/adr/0016-a-store-is-one-class-for-each-concept-over-a-database-that-the-host-builds-once.md): a store is one class for each concept, its constructor takes a database that the host builds once, and the database applies or checks the store's tables on its first operation, with one `migrate` or `check` policy for the whole database. The host no longer applies a store's declaration or gives its `rows`.

Decision-makers: Ezz, with the session ab798a6e. Ezz ruled on 2026-12-01: the package declares and exports its declaration, the host applies it, and the open of the package only checks and throws a named error. On review of the paper the same day he also ruled that `rows` is an option of `apply` and not of the constructor, because the host decides whether its rows can be made again (sqlite-drift had it in the constructor).

A package that keeps tables makes them today when it opens. `@zukhruf/checkpoint`'s Postgres and SQL Server stores create their tables in `open` (its ADR 0011, "Async open() creates them", 2026-11-27). elt-postgresql creates its fixed tables at run time with `IF NOT EXISTS`. This has three costs:

- The code of each open needs the DDL permission, also in production, where the role of an application often has none.
- Two processes that open at the same time race on the DDL, so each store needs its own lock.
- `IF NOT EXISTS` checks only the name. A stale table stays, and the first query on it fails with an error that names a column, not the cause (elt #2625).

The leaders split the work. The host makes the objects at a time it chooses, and the library checks:

- Spring Batch: `spring.batch.jdbc.initialize-schema=never` in production. The host runs the scripts.
- Django: `migrate` is a command of the host. The app does not create tables when it starts.
- Hangfire SQL Server storage: `PrepareSchemaIfNecessary = false` leaves the schema to the host.
- pg-boss: `migrate: false` makes `start()` run no DDL.
- Temporal: the server checks the version of its schema at start and refuses to run on an old one. `temporal-sql-tool` applies the schema.
- `@zukhruf/mutex`: the database lock stores already run no DDL. The host makes the sequence or the table (`docs/stores/postgres-store.md`).

## Decision

1. A package that keeps objects in a database exports their declaration, a `SqliteDeclaration`, `PostgresDeclaration` or `SqlServerDeclaration`.
2. The host calls `apply` when it chooses: at deploy, at start, or from its own tool.
3. The constructor or `open` of the package calls `check`. `check` throws `SchemaDriftError`, which names each missing or stale object. The package runs no DDL.
4. This supersedes `@zukhruf/checkpoint` ADR 0011, point "Async open() creates them" (2026-11-27). The build step adds a status paragraph to that ADR.

## Considered Options

- **The package applies when it opens.** The open needs the DDL permission and a lock, and a version of the package changes the database of each host when the host only upgrades a dependency. This is the shape of checkpoint ADR 0011, which this decision supersedes.
- **The package creates missing objects and checks the others.** A missing object is made with no notice, and a stale one still fails. Two rules for one fact.
- **The host applies, the package checks.** This option was selected. It is the shape of Spring Batch, Django, Hangfire, pg-boss and Temporal.

## Consequences

- Each store of `@zukhruf/checkpoint` exports its declaration, and its open only checks (backlog #2625, step S3).
- Each host applies the declaration of each package that it uses, before the first open. A host that forgets gets `SchemaDriftError` with the names of the objects, not a missing column.
- The packages that use sqlite-drift today apply in their open. They move to this rule in their own items: #6874 (zukhruf SQLite packages), #6877 (elt), #6878 (deepagents), #6879 (context-compiler).
- `@zukhruf/mutex`'s lock stores get a named error for a missing object (#6875).
- A lint rule can report DDL that a package runs outside a declaration (#6876).

## Confirmation

- elt #2625, reproduced on 2026-12-01 (`~/.claude/scratch/checkpoint-triage/pg/repro-2625.ts`): 42703 and 23502 on a warehouse that an older elt made.
- `packages/checkpoint/docs/adr/0011-…md`, line 7: "Async open() creates them".
- `packages/mutex/docs/stores/postgres-store.md`, lines 84, 151 and 164: the host makes the objects of the lock store.
