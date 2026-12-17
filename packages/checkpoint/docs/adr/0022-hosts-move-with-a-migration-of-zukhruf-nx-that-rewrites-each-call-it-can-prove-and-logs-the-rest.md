# Hosts move with a migration of `@zukhruf/nx` that rewrites each call it can prove, and logs the rest

Status: Proposed 2026-12-17 (backlog #9064).

> **Design for review.** No code yet. The paper is [docs/paper/README.md](../paper/README.md), which has the full map of the migration.

Decision-makers: the session a9043e99, for Ezz's review. On 2026-12-17 Ezz asked for "some kind of code mod since the change is deterministic, so the consumers can change all at once without having them to go and understand what the changes means".

ADRs 0018 to 0021 change each call that makes a store, each type that names an engine's store or write, and each host that applies or composes the declaration. `@zukhruf/checkpoint` is in the `packageGroup` of `@zukhruf/nx`, so `nx migrate` brings a migration of `@zukhruf/nx` to each host that updates the group. The migrations of `@zukhruf/nx` rewrite TypeScript with the TypeScript compiler API and `applyChangesToString` of `@nx/devkit`, and log each place that they cannot rewrite for sure (`src/migrations/update-0-8-395/move-vite-hmr-options-to-ws.ts`).

## Decision

1. **One migration, `move-checkpoint-stores-to-database`, of `@zukhruf/nx`, in the release that ships the new `@zukhruf/checkpoint`.** Its label in `migrations.json` is set right before the push, from the release that ships it.
2. **It rewrites only a form whose meaning the syntax proves:** an import of a removed name, a `new` or `open` of a store with an object literal, `new MemoryCheckpointStore()`, a statement that applies the declaration, a spread of the declaration's statements, and a type argument of `ConsumerGroup`, `PartitionContext` or `CheckpointStore`. The paper's table "The map of the migration" gives each form and its result.
3. **It logs each other place, with its file and line, and leaves it as it is:** the body of a `write` (its argument changes from a `DatabaseSync` or a queryable to a database), a class that implements the port, a type parameter of the host that carried `W`, an `open` with a `signal`, and the move of the ledger rows of a declaration that composed the statements (ADR 0021, Consequences).
4. **It adds `@zukhruf/database` to the `dependencies` of each project whose files it rewrites, at the range of its `@zukhruf/checkpoint`.**
5. **It runs `formatFiles` once at the end, and changes nothing in a file that has no match.** A second run finds no match.

## Considered Options

- **A migration that also rewrites the bodies of the writes.** The engine of a write is a fact of the types: elt passes its writes through its own generics (`Stage<W>`, `Load<Target, W>`). A tree of `@nx/devkit` has no program and no type checker, so the migration cannot prove which of `.connection` and `.queryable` a body needs. A wrong guess compiles on one engine and fails on another.
- **A program with the type checker over the host's tsconfig.** It loads the dependencies of the host, and the result then depends on its installed packages. The places that need types are few (paper, "Before and after"), and the log names each one.
- **No migration; each host edits by hand from the paper.** Ezz asked for the migration, and most sites are of a few forms.

## Consequences

- elt moves in one `nx migrate` run, then fixes the logged places: its `Stage` writes, its type parameter `W`, the spy `RecordingCheckpoints`, and the move of the ledger rows of its warehouses.
- `@zukhruf/sqlite-changefeed` moves in zukhruf in the same change as the package, by hand, because its `Changefeed<W>` changes meaning.
- The migration has a test for each form, with the text before and after, and a test that a second run changes nothing.

## Confirmation

- `packages/nx/package.json`: `@zukhruf/checkpoint` is in `nx-migrations.packageGroup`. elt pins `@zukhruf/nx` 0.8.639 and agent-plugin 0.8.634, so both get the migration from `nx migrate`.
- The sites of the paper's "Before and after" table: `git grep` at elt 17d305b0, zukhruf 73f2e6e4 and agent-plugin.
