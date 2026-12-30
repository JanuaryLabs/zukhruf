# no-runtime-ddl reports DDL text and the apply of a declaration in library code

Tests changed on 2026-12-30 (#11984): `no-runtime-ddl.test.ts` no longer holds the former install shapes as invalid cases. The tests of an apply in other library code, and of the apply inside `@zukhruf/database`, stay.

Amended on 2026-12-18 (#9184): the install exemption of the 2026-12-07 amendment below is gone. [Root ADR 0016](../../../../docs/adr/0016-a-store-is-one-class-for-each-concept-over-a-database-that-the-host-builds-once.md) makes the `@zukhruf/database` that a store takes provision its declaration, so no library exports an `install` that applies one, and an `apply()` inside an exported `install` is reported as in any other function. `src/island/no-runtime-ddl.test.ts` holds each former install shape as an invalid case.

Amended on 2026-12-07 (#3530) for the disable comment that the decision below shows: `zukhruf/base` turns inline config off (`linterOptions.noInlineConfig`), so ESLint ignores such a comment and reports the rule again. The install entry point needs none, as the amendment that follows says.

Amended on 2026-12-07 (#3530) for the host-called install entry point: it takes no disable comment now, and the rule reads it from the code. The apply of a declaration inside a function named `install` that its module exports, or inside a public static method named `install` of a class that its module exports, is the host's apply, as River's `rivermigrate` (the host calls `Migrate`) and graphile-worker's `runMigrations` are called by the host. An apply in any other function, in an instance or a private install, or in an install that its module does not export is still reported. The four disable comments of `Contractor.install`, `Tables.install`, `PostgresStore.install` and `SqlServerStore.install` are gone. `src/island/no-runtime-ddl.test.ts` holds a case for each shape, and the mutation proof (`mutate.mjs`) caught each of 7 mutants of the new check.

Status: Accepted 2026-12-02 (backlog #6876).

Decision-makers: Ezz, on the ruling that the rule enforces (2026-12-01, elt #2625: "a package declares its fixed tables and exports the declaration; the host applies it"); the zukhruf session ab798a6e, from the survey of `~/.claude/scratch/r2/6876-guardrail`, on the design of the rule and on where the ignores live.

[schema-drift ADR 0007](../../../schema-drift/docs/adr/0007-the-package-declares-its-objects-the-host-applies-them-and-the-package-only-checks-when-it-opens.md) says who changes a database: a library declares its fixed objects in a `SqliteDeclaration`, `PostgresDeclaration` or `SqlServerDeclaration` and exports it, the host applies it when it chooses, and the library only calls `check()` when it opens. A library breaks that rule in two ways. It runs a `CREATE`, `ALTER` or `DROP` that it wrote itself, as `CREATE TABLE IF NOT EXISTS` at the first load, which skips a stale table. Or it builds a declaration and calls `apply()` on it itself, so a role that only reads or loads needs the right to change the schema. Before this rule, only a review saw either one. The dry run of the survey over zukhruf, elt, deepagents and context-compiler found 77 hits of DDL text, 16 of them true.

## Decision

`island/no-runtime-ddl` reports two things in library code (islands, and the files that `settings.island.libraries` names), and `island/recommended/library` turns it on:

- **DDL text.** A string or template literal that holds a `CREATE`, `ALTER` or `DROP` of a `TABLE`, `INDEX`, `VIEW` or `SEQUENCE`, with `OR REPLACE`, `OR ALTER`, `UNIQUE`, `CLUSTERED` or `NONCLUSTERED`. A statement counts when it starts the text, a line or the text after a `;`, in any case, or anywhere when its verb is upper case, as inside a T-SQL `IF` or `EXEC`, so prose such as `'cannot create table jobs'` passes. SQL comments are skipped. A `${}` that names a `const` of the file, or a call on string literals, reads as its text. A literal passes when it flows into `new SqliteDeclaration(…)`, `new PostgresDeclaration(…)`, `new SqlServerDeclaration(…)` or a `Declaration` imported from `@zukhruf/schema-drift` or `@zukhruf/sqlite-drift`: in place, through a `const` of the file, or through an array spread.
- **The library's own apply.** A call of `apply()` whose method is declared in `@zukhruf/schema-drift` or `@zukhruf/sqlite-drift`, found from the type of the call. So the rule needs typed lint, which `zukhruf/base` turns on, as the typed rules of `zukhruf/base` do. Without type information it throws instead of skipping the check.

The scope:

- **Library code only.** A host makes and changes its own database, so an app passes.
- **An object whose whole name comes from data passes.** `` `CREATE TABLE ${table} …` `` makes the table of one stream, which no declaration of the package can know. An index is named by its `ON` table, so an index on such a table passes too.
- **A temporary object passes.** `TEMP` and `TEMPORARY`, a SQL Server `#table` or `[#table]`, and the `temp.` and `pg_temp.` schemas live for one session.
- **The file that holds a declaration's statements builds and exports the declaration.** The rule sees a statement flow into a declaration only inside one file. A file of statement strings that another file passes to the declaration is reported.

A host-called install entry point is the host's own apply, which the library exports for the host to call. It takes a disable comment with its ADR:

```ts
// eslint-disable-next-line island/no-runtime-ddl -- install is the host's entry point, and start() only checks (queue ADR 0010)
queueSchema.apply(database, { rows });
```

zukhruf has four: `Contractor.install` of `@zukhruf/sqlite-queue` (its ADR 0010), `Tables.install` of `@zukhruf/sqlite-notify` (its ADR 0014), and `PostgresStore.install` and `SqlServerStore.install` of `@zukhruf/mutex` (its ADR 0043). The tables of each stream that elt's destinations make at load are load output, not fixed objects (elt-postgresql ADR 0014, "The objects of each stream stay the output of a load"), so their applies, such as `sqlite-writer.ts:569`, take the same disable comment, citing that ADR, when elt turns the rule on (#6877).

Each repo keeps its own ignores. zukhruf turns the rule off for `packages/schema-drift/**`, whose apply runs the statements, and for `packages/testing/**`, which makes the template tables of the tests. It also turns the rule off for `**/type-tests/**`, `**/test/**` and `**/eval/**`, which are not shipped and make the tables they read, as a host does. elt (#6877), deepagents (#6878) and context-compiler (#6879) each turn the rule on with their own fix item.

## Considered Options

- **A sink check: report a literal only when it is passed to `query`, `exec`, `unsafe` or `prepare`.** The backlog item first proposed this. It misses DDL that one file builds and another file runs. deepagents' `ddl.sqlite.ts` files hold statement strings, and the stores run them. The survey found the statements of most true hits far from their sink. A literal reads as DDL wherever it is written, so the rule checks the text and lets the declaration be the one place it may go.
- **Move the ignores of `**/test/**`, `**/eval/**` and `**/type-tests/**` into `island/recommended/library`.** They would follow every repo, and two hits in elt and deepagents would go away. But the block holds every library rule of the island, so the move would also stop `island/no-console`, `island/no-process-env`, `island/no-ambient-time` and `island/jsdom-virtual-console` in those folders of every repo. Each repo adds the ignores it needs.
- **Report DDL text and the library's own apply, scoped to library code.** **Chosen.**

## Consequences

- A library that runs DDL moves its statements into an exported declaration, in the file that holds them, and calls `check()` when it opens. For a repo with statement files (deepagents' 50 hits in `ddl.*.ts`), the file split becomes a code change of its fix item.
- A repo that extends `island/recommended` needs typed lint. zukhruf, elt and context-compiler extend `zukhruf/base`, which turns it on. deepagents turns on single island rules today.
- `Project` of `src/workspace/project-manifest.ts` reads the package's `name`, which the rule uses to find which package declares a called `apply`.
- A statement that a function builds from its parameters and returns to a declaration in another file is reported. The fix is the convention above.

## Confirmation

- `src/island/no-runtime-ddl.test.ts` has 9 tests, with a valid and an invalid case for each part of the rule and each exception, in a fixture workspace whose `node_modules` holds the declarations of `@zukhruf/schema-drift` and `@zukhruf/sqlite-drift`. They pass.
- The mutation proof (`mutate.mjs` of the coding plugin's write-test, mutants in memory) caught 34 of 34 mutants: the scope, each verb, kind and modifier, each split of a statement, the comments, each name from data, each temporary form, each route into a declaration, the import's package, the literal inside a template, and each part of the apply check. Two mutants survived at first, a `Declaration` imported from another module and a literal outside a declaration in a file that has one. A case for each was added, and both were then caught.
- On zukhruf, `npx nx run-many -t lint` over the 56 projects: before the config, the rule reported the four install applies and the files of schema-drift, testing, type-tests and eval, and nothing else. With the config and the four disable comments, the 55 projects other than `eslint` passed. The one red was a type assertion in the rule's own file, fixed after that run.
- The dry run of the rule over the other repos (session scratch `~/.claude/scratch/r3/6876`): 16 hits in elt, 62 in deepagents, 1 in context-compiler (an apply in `packages/settings/src/settings.ts:130`).
