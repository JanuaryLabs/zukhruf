# Hosts move with a migration of @zukhruf/nx that rewrites each call it can prove, and logs the rest

Status: Accepted 2026-12-18 (backlog #9371).

Decision-makers: Ezz, who gave his go on 2026-12-18 in session a9043e99 ("Go, as shown"), with one migration for this package and `@zukhruf/sqlite-notify`. He asks for a migration for each deterministic break (memory "deterministic breaks ship a codemod", 2026-12-17). The scope is the session's, after checkpoint ADR 0022 and mutex ADR 0052. The paper is [docs/paper/README.md](../paper/README.md).

## Decision

1. **`move-sqlite-queue-and-notify-to-database`, one migration of `@zukhruf/nx` for this package and `@zukhruf/sqlite-notify`** (sqlite-notify ADR 0018 maps its half), built on `src/migrations/typescript-rewrite` (ad9b4545). It is labelled with the release that ships it.
2. **It rewrites:**
   - the statement `SqliteJobQueue.install(…);` → removed;
   - a block left with only `using X = open(…)`, where `X` has no use → removed;
   - `new SqliteJobQueue({ database: E, ...S })` → `new SqliteJobQueue(new SqliteDatabase(E), { ...S })`, with one argument when there is no `S`;
   - the type name `SqliteJobQueueSettings` → `SqliteJobQueueOptions`;
   - imports left unused → removed.
3. **It logs, with the file and the line, and changes nothing for:**
   - `new SqliteJobQueue({ path, … })` and `new SqliteJobQueue(path)`, where the host now opens and closes the file with the two pragmas, and the log gives the recipe;
   - an `install` with `rows: 'replace'`;
   - an `install` inside a transaction;
   - a use of `SqliteJobQueueOptions` that reads `path` or `database`;
   - two `new SqliteDatabase(…)` over one expression.
4. **It adds `@zukhruf/database` at the range of `@zukhruf/sqlite-queue`** to each project it rewrites, and runs `formatFiles` once.
5. **zukhruf's own sites move by hand in the same change** (pool `store.ts`, `pool-workers.test.ts`, the queue's tests). text2sql's one `path` site is logged, and a text2sql backlog item records it.

## Considered Options

- **Rewrite the `path` form to `new SqliteDatabase(open(P, { journal: … }))`.** It compiles, but it leaks the connection (the queue no longer closes it) and keeps a 5000 ms busy timeout that blocks the main thread ([ADR 0009](./0009-a-write-that-meets-the-lock-of-another-process-waits-for-it-off-the-thread-until-stop.md)). The syntax cannot tell where the host's lifetime ends.
- **No migration.** Only 2 sites outside the package today (pool and text2sql), but the break is mechanical, and Ezz's rule is a codemod for every mechanical break.
- **One migration for each package.** A queue file holds the tables of both, the pool moves both in one `Store.open`, and the queue builds its `Notifications` over its own database; Ezz chose one.

## Consequences

- A host on an `@zukhruf/nx` older than the label runs it at its next `nx migrate`.
