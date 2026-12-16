# A keyword retriever holds a match of its engine over its keyword index

Superseded in part on 2026-12-16 (#7499) for the hits of a SQLite match. A SQLite match gives `SqliteHits`, an FTS5 query and the count of its phrases that score (`{ match, scored }`), not SQL with a score; the retriever scores the hits with the native FTS5 function `retrieval_bm25` ([ADR 0034](./0034-the-sqlite-keyword-retriever-scores-with-lucenes-bm25-through-a-native-fts5-function-and-takes-k1-and-b.md)). The rest of the decision below stays true.

Superseded in part on 2026-12-01 (#5789) for the port of a match. A match gives `hits(...)`, an unordered SQL relation of its matches and their scores that is not cut, in place of `retrieve(...)`. The keyword retriever applies its optional grouping, then orders and cuts to `topK`; a SQL Server match passes `top_n_by_rank` only when no grouping is set ([ADR 0028](./0028-field-collapsing-runs-in-the-sql-of-the-engine-and-topk-counts-groups.md)).

Status: Accepted 2026-12-01 (backlog #5475).

Decision-makers: Ezz, on the split that the evidence did not decide: whether the keyword retrievers follow the embedding retriever of SQL Server to Strategy classes ("Both to classes"); the zukhruf session evals-muc-categories-assertions, from the code and the tests below.

[ADR 0018](./0018-each-keyword-retriever-matches-in-the-strongest-form-of-its-engine.md) gave each keyword retriever `{ store, index, matching? }`, where `matching` is a discriminated union of its own engine, such as `{ predicate: 'CONTAINS', operator: 'AND' }`. Inside, each retriever turned the union into a Strategy object (`ContainsAll`, `DropMostFrequent`, …) with a `switch`, and a `RangeError` for a value that an untyped caller could pass. The strategies already existed; only the union hid them.

[ADR 0026](./0026-the-sql-server-embedding-retriever-holds-a-vector-search-exact-or-approximate.md) then made the vector search of SQL Server a Strategy that the retriever holds, over a data class of the passage vectors, because a string "carries no behaviour" and is "not composable" (Ezz). With the unions kept, the package would describe one kind of choice two ways: a class for a vector search and a string for a keyword match.

## Decision

- Each engine has a keyword index data class, built from the store, that names the index once: `SqliteKeywordIndex({ store, table })` for the FTS5 table, `PostgresKeywordIndex({ store, column, configuration? })` for the `tsvector` column (`'english'` when absent), `SqlServerKeywordIndex({ store, table })` for the table with the full-text index. Its fields are private; the matches of its engine read them through a function of its module that the package does not export, as `SqlServerPassageVectors` gives its relation to `ExactSearch`.
- Each engine has a match interface, a Strategy (GoF): `SqliteMatch<M>`, `PostgresMatch<M>`, `SqlServerMatch<M>`, each with `retrieve(query: KeywordQuery, options: CheckedRetrieveOptions)`. `KeywordQuery` is now exported as a type, so a host can write its own match.
- The matches are public classes over the index of their engine: `AndMatch(index)`, `OrMatch(index)`, `CommonTermsMatch(index, { cutoffFrequency })` on SQLite; `AllWords(index)`, `DropMostFrequent(index, { dropTokensThreshold? })` on Postgres (10 when absent); `FreeText(index)`, `ContainsAll(index)`, `ContainsAny(index)` on SQL Server. A `cutoffFrequency` or a `dropTokensThreshold` that is not a positive finite number is a `RangeError` in the constructor of its match. Their SQL and ranking are those of ADR 0018, unchanged.
- Each keyword retriever takes `{ matching }`, required, and keeps the steps every match shares: the check of `topK`, the abort check and the keyword query of the bundle ([ADR 0013](./0013-a-query-is-a-string-or-a-query-bundle-with-a-text-for-each-kind-of-search.md)).

The store stays the root of the composition ([ADR 0001](./0001-the-package-is-the-query-side-of-rag-and-reads-a-passage-contract-that-elt-writes.md)): the keyword index takes the store, and the match takes the keyword index.

## Considered Options

- **Keep the unions.** Rejected: two conventions in one package after ADR 0026, a `switch` and a `RangeError` for values that a class cannot express, and no way for a host to add a match without a change here.
- **A match that takes the store and the index name itself**, as `CommonTermsMatch({ store, table, cutoffFrequency })`. Rejected: two matches over one index would state it twice, and could disagree; the data class states it once, as `SqlServerPassageVectors` does for the vector searches.
- **Keep a default match on each retriever.** Not possible: a match holds its index, and the retriever no longer has one. A caller states the form ADR 0018 measured best.

## Consequences

- A breaking change, with no alias: `{ store, index, matching? }` becomes `{ matching }` on all three keyword retrievers, and `SqliteMatching`, `PostgresMatching` and `SqlServerMatching` are gone. A caller that relied on a default now writes it: `new CommonTermsMatch(new SqliteKeywordIndex({ store, table }), { cutoffFrequency: 20_000 })`, `new DropMostFrequent(new PostgresKeywordIndex({ store, column }))`, `new FreeText(new SqlServerKeywordIndex({ store, table }))`.
- The message of the `RangeError` names the match, not `matching`: "The cutoffFrequency of CommonTermsMatch is …", "The dropTokensThreshold of DropMostFrequent is …".
- The tests of a value outside a union (an unknown operator, strategy or predicate) are gone: no such value can be built.
- Each match names the keyword index it searches, `readonly index`, and each engine's index is its own class with private fields, so TypeScript compares it by name: a match takes only the index of its engine, and a retriever takes only a match of its engine. Without `index`, the Postgres and SQL Server match interfaces had the same shape (one `retrieve` that answers a promise), and a SQL Server match compiled in the Postgres retriever (a probe of the build, 2026-12-01). `new ContainsAll(match.index)` makes a second match over the same index.

## Confirmation

- The SQL of every match is unchanged: `git diff` of `sqlite-match.ts`, `postgres-match.ts` and `sqlserver-match.ts` changes only imports, constructors, generics' defaults, doc comments and the moved checks.
- The tests of `sqlite-bm25-retriever.test.ts`, `pgvector-keyword-retriever.test.ts` and `sqlserver-keyword-retriever.test.ts`, with their constructor calls rewritten by a TypeScript-AST codemod and the three union-value tests deleted, pass with the rest of the package on 2026-12-01: `retrieval:test` 621 tests, 621 pass, 0 fail, 0 skipped, with SQL Server 2025 on a native amd64 engine.
- `type-tests/published-types.ts` confirms against the built declarations that `matching` is required, that `index`, `operator` and `predicate` are no option of a retriever, that `CommonTermsMatch` requires its `cutoffFrequency`, that an option means something only on the match that reads it, and that a match does not take the keyword index of another engine.
