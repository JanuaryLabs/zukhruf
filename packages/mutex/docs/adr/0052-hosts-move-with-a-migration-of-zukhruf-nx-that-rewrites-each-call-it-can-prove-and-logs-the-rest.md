# Hosts move with a migration of `@zukhruf/nx` that rewrites each call it can prove, and logs the rest

Tests changed on 2026-12-30 (#11966): of the tests of the migration, `move-mutex-database-stores-to-database.test.ts` keeps only the one of a second run. The tests of each form went, because the migration is released (nx ADR 0017).

Status: Accepted 2026-12-18 (backlog #9184).

Decision-makers: Ezz, who gave his go on 2026-12-18 in session a9043e99 ("Go, as proposed"), and ruled that datahub's one site moves from a datahub backlog item; the researcher of that session drafted the design. Ezz, 2026-12-17: a breaking change whose consumer edits are mechanical ships with a codemod, so every consumer moves at once. Checkpoint ADR 0022 is the precedent. The paper is [docs/paper/README.md](../paper/README.md), which has the full map of the migration.

ADRs 0048 to 0050 change each `install` and each `open` of the two stores. `@zukhruf/mutex` is in the `packageGroup` of `@zukhruf/nx`, so `nx migrate` brings the migration to a host that has `@zukhruf/nx`: deepagents (0.8.653) and semantic-layer (0.8.637) do; datahub does not.

## Decision

1. **One migration, `move-mutex-database-stores-to-database`, in the release that ships ADRs 0048 to 0050.** Its label in `migrations.json` is set right before the push, from the release that ships it.
2. **It rewrites only a form whose meaning the syntax proves:** a statement `await PostgresStore.install(…)` or `await SqlServerStore.install(…)` (removed); `PostgresStore.open` whose `connect` is `() => P.connect()` (to a `PostgresDatabase` over `new NodePostgresQueryable(P)`); `SqlServerStore.open` whose `connect` is the adapter of the store page, a `query` that spreads `D.query(text, parameters)` with `on` and `close` that do nothing (to a `SqlServerDatabase` over `D`); a missing `schema` becomes `'public'` or `'dbo'`; the `await` of an `open` goes; a name that the file already binds is imported under an alias.
3. **It logs each other place, with its file and line:** another `connect` form, an `open` with a `signal`, a `catch` of `SchemaDriftError` around `open`, a wrapper that opens the store lazily, a use of `PostgresSession`, `PostgresStoreOptions`, `SqlServerSession` or `SqlServerStoreOptions`, and a file that builds two databases over one pool and schema.
4. **It adds `@zukhruf/database` (and `@zukhruf/sql` when it adds `NodePostgresQueryable`) to the `dependencies` of each project whose files it rewrites**, at the range of its `@zukhruf/mutex`, and runs `formatFiles` once. A second run finds no match.
5. **datahub, which has no `@zukhruf/nx`, moves its one site by hand**, from a datahub backlog item that names the site and its rewrite (#9193).

## Considered Options

- **Rewrite the lazy wrappers too.** datahub's and semantic-layer's `WriterLockStore` differ (a module constant against a constructor field), and the rewrite of `install` and `open` inside them already compiles: the wrapper then only memoizes a constructor. The log names it.
- **No migration.** Ezz asked for one, and each of the 17 sites outside zukhruf (12 in deepagents, 2 in datahub, 3 in semantic-layer) is of a form above; 3 of them also need a hand edit that the log names (two lazy wrappers, one `catch` of `SchemaDriftError`).
- **Add `@zukhruf/nx` to datahub for this one site.** Rejected by Ezz on 2026-12-18: a backlog item in datahub covers it.

## Consequences

- deepagents moves in one `nx migrate`: 9 `install` statements go, and 3 `open` calls become constructors. Its doc comments and README lines change by hand.
- semantic-layer moves its writer by the migration and its test by hand (`migrate: false`).
- datahub moves by hand, from its backlog item (#9193).
- The migration has a test for each form, with the text before and after, and a test that a second run changes nothing.

## Confirmation

- `packages/nx/package.json`: `@zukhruf/mutex` is in `nx-migrations.packageGroup`.
- The sites of the paper's "Before and after": `git grep` at deepagents b13517c3, datahub 3e7e97e1 and semantic-layer 679fb1c (2026-12-18).
