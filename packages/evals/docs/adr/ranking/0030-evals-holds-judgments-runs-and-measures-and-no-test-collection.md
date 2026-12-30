# Evals holds judgments, runs and measures, and no test collection

Tests changed on 2026-12-30 (#11984): "evaluate keeps each query's own document at its rank" is gone from `relevance-evaluator.test.ts`. "evaluate on qrels alone keeps each query's own document at its rank and scores a judged query that the run lacks 0, as pytrec_eval does" holds the same rule.

Status: Accepted 2026-12-26 (backlog #11270).

Decision-makers: Ezz, on 2026-12-26 (#11270), on the splits that the evidence did not decide. The zukhruf session of #11270 decided the rest from the facts below.

- **Where the collection lives.** He asked: "regarding HfDatasetLayout this is then wrong name, no? if it just for information retrieval test collection then the name is wrong and I don't understand why it lives in zukhruf and not capricious".
- **What moves.** To "Qrels must stay with the metrics. What moves to capricious? (Moving the pool reverses your ruling of 2026-12-13.)" he answered "Collection and pool (Recommended)".
- **The name of the new package.** To "What is the name of the new public package in capricious?" he answered "collections".
- **The public names that evals gives a reader in another repository.** To "evals gets four public names, so capricious copies no rule: Row, parseRow, isJudged, QrelsBuilder. Go?" he answered "All four (Recommended)".

A **test collection** is the corpus, the queries and the qrels of a retrieval eval. [Ranking ADR 0006](./0006-test-collection-files-live-in-ranking-the-subpath-of-the-ranked-list-answer.md) put its files in `./ranking` on 2026-12-10, and [ranking ADR 0016](./0016-a-relevance-evaluator-scores-runs-on-a-test-collection-and-a-depth-pool-pools-them-as-the-leaders-of-ranked-lists-do.md) put the depth pool there on 2026-12-13. Three facts changed the case:

- **The files brought dependencies that no measure uses.** Ranking ADR 0006 said that a package of its own would depend on `@zukhruf/evals` and "add nothing". At that time, `./ranking` read the files with `node:fs/promises`. By 2026-12-26, 5 of the 9 runtime dependencies of evals served only the files of a collection: `@zukhruf/fs`, `@zukhruf/hugging-face`, `hyparquet`, `hyparquet-compressors` and `hyparquet-writer`. A project that only scored answers installed them all.
- **To read a corpus scores nothing.** The one concept of the package is that it scores the answers of an eval against their labels ([ADR 0001](../0001-one-package-with-a-subpath-for-each-shape-of-answer.md)). Qrels are the labels and a run is the answer. The corpus and the text of the queries are neither.
- **The leaders draw the same line.** pytrec_eval, ranx and ir_measures score a run on qrels and hold no corpus ([ranking ADR 0026](./0026-a-relevance-evaluator-also-scores-runs-on-qrels-alone-as-pytrec-eval-does.md)). ir_datasets, a package of its own, holds the collections for ir_measures. BEIR and MTEB score qrels and results, and load the collection in another module.

## Decision

`@zukhruf/evals` holds judgments, runs and measures. The test collection, its files and its pool are the public package [`@capricious/collections`](https://github.com/ezzabuzaid/capricious/tree/main/packages/collections#readme).

1. **What stays in `./ranking`:** `Qrels`, `QrelsCase`, `Run`, `RunSamples`, every format of qrels, runs and scores, the measures, `RelevanceEvaluator` and the comparison of runs. Ranking ADR 0006 stays true for them: they are exports of `./ranking`, and the package gets no new subpath.
2. **What is gone from `./ranking`, with no alias and no re-export:** `BeirLayout`, `BeirSplitOptions`, `Corpus`, `DepthPool`, `Document`, `HfDatasetLayout`, `HfDatasetSplitOptions`, `JsonQrelsLayout`, `Layout`, `MemoryCorpus`, `Pair`, `Pool`, `QueryFormat`, `SplitData`, `TestCollection`, `TextQuery`, `Topics`, `TopicsData`, `TopicsWithQrels` and `WhenText`. `@capricious/collections` 0.1.104 has them, where `HfDatasetLayout` is `MtebLayout` and `HfDatasetSplitOptions` is `MtebSplitOptions`.
3. **`RelevanceEvaluator` takes `Qrels` alone.** `RetrievalEvaluator` of `@capricious/collections` takes a `TestCollection`, applies its `ignoreIdenticalIds` and gives the rest to `RelevanceEvaluator`. The flag still lives only in a collection, as ranking ADR 0026 asks.
4. **A reader in another repository copies no rule of the qrels.** `Row`, `parseRow`, `isJudged` and `QrelsBuilder` are public ([ranking ADR 0028](./0028-qrels-are-also-built-row-by-row-and-a-layout-names-the-file-of-qrels-that-it-refuses.md)). Two small private functions, `emptyId` and `valueText`, are copied and recorded in [copied-code.md](../../copied-code.md).
5. **The dependency goes one way.** `@capricious/collections` depends on evals, and zukhruf never depends on capricious.

Two decisions here are for both packages, and `@capricious/collections` follows them: the shape of a refusal (ranking ADR 0028) and that an id is never the empty string ([ranking ADR 0029](./0029-an-id-is-never-the-empty-string.md)). Nine decisions moved with their code. Of ranking ADR 0008, the rules of the qrels file stay here, for `BeirQrels`. Each old file stays here and names its new place:

| Ranking ADR here                                                                                                                           | ADR of `@capricious/collections`                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [0008](./0008-a-beir-folder-is-read-as-beirs-generic-data-loader-reads-it.md)                                                              | [0001](https://github.com/ezzabuzaid/capricious/blob/main/packages/collections/docs/adr/0001-a-beir-folder-is-read-as-beirs-generic-data-loader-reads-it.md)                                                              |
| [0014](./0014-a-test-collection-holds-ignore-identical-ids-and-refuses-a-judged-document-its-corpus-lacks-and-a-layout-reads-its-parts.md) | [0002](https://github.com/ezzabuzaid/capricious/blob/main/packages/collections/docs/adr/0002-a-test-collection-holds-ignore-identical-ids-and-refuses-a-judged-document-its-corpus-lacks-and-a-layout-reads-its-parts.md) |
| [0015](./0015-a-hugging-face-dataset-layout-reads-a-subset-and-split-by-mtebs-config-names-and-writes-as-push-to-hub-does.md)              | [0003](https://github.com/ezzabuzaid/capricious/blob/main/packages/collections/docs/adr/0003-a-hugging-face-dataset-layout-reads-a-subset-and-split-by-mtebs-config-names-and-writes-as-push-to-hub-does.md)              |
| [0018](./0018-topics-are-the-corpus-and-the-queries-with-no-grades-yet-and-a-depth-pool-pools-from-them-as-trectools-does.md)              | [0004](https://github.com/ezzabuzaid/capricious/blob/main/packages/collections/docs/adr/0004-topics-are-the-corpus-and-the-queries-with-no-grades-yet-and-a-depth-pool-pools-from-them-as-trectools-does.md)              |
| [0019](./0019-a-query-is-a-string-or-a-hosts-record-and-a-query-format-reads-and-writes-its-row.md)                                        | [0005](https://github.com/ezzabuzaid/capricious/blob/main/packages/collections/docs/adr/0005-a-query-is-a-string-or-a-hosts-record-and-a-query-format-reads-and-writes-its-row.md)                                        |
| [0021](./0021-a-layout-writes-topics-and-the-qrels-only-of-topics-that-hold-qrels.md)                                                      | [0006](https://github.com/ezzabuzaid/capricious/blob/main/packages/collections/docs/adr/0006-a-layout-writes-topics-and-the-qrels-only-of-topics-that-hold-qrels.md)                                                      |
| [0022](./0022-a-corpus-stays-on-disk-and-is-read-by-id-or-in-order.md)                                                                     | [0007](https://github.com/ezzabuzaid/capricious/blob/main/packages/collections/docs/adr/0007-a-corpus-stays-on-disk-and-is-read-by-id-or-in-order.md)                                                                     |
| [0023](./0023-a-hugging-face-dataset-layout-writes-parquet-whose-schema-types-each-column.md)                                              | [0008](https://github.com/ezzabuzaid/capricious/blob/main/packages/collections/docs/adr/0008-a-hugging-face-dataset-layout-writes-parquet-whose-schema-types-each-column.md)                                              |
| [0027](./0027-a-hugging-face-dataset-layout-gives-a-split-a-queries-file-of-its-own-unless-its-qrels-judge-each-of-its-queries.md)         | [0009](https://github.com/ezzabuzaid/capricious/blob/main/packages/collections/docs/adr/0009-a-hugging-face-dataset-layout-gives-a-split-a-queries-file-of-its-own-unless-its-qrels-judge-each-of-its-queries.md)         |

[ADR 0010 of that package](https://github.com/ezzabuzaid/capricious/blob/main/packages/collections/docs/adr/0010-a-test-collection-is-a-package-of-its-own-above-the-scorer.md) says why it exists and what it holds.

## Considered Options

- **Leave the collection in `./ranking`,** as ranking ADR 0006 decided. Each project that only scores keeps the five dependencies.
- **Move the readers of the files alone,** and keep `Corpus`, `Topics`, `TestCollection` and the pool. A class and its reader would be in two repositories, and a new column of a document would need two releases in order.
- **Keep the pool here,** as ranking ADR 0016 decided. `DepthPool.pool` reads the queries, the earlier grades and `ignoreIdenticalIds` of the `Topics`, so it lives where `Topics` lives.
- **Move the qrels too.** The measures hold `Qrels` when they score, and hosts score qrels with no collection.
- **A new package in zukhruf.** Ezz chose capricious.
- **`RelevanceEvaluator` with a parameter `{ qrels, ignoreIdenticalIds }`.** A host could then set the flag with no collection. Ranking ADR 0026 refused it for that reason.

## Consequences

- evals no longer depends on `hyparquet`, `hyparquet-compressors`, `hyparquet-writer` and `@zukhruf/hugging-face`. `@zukhruf/fs` is a dependency of its tests only.
- A host moves with `nx migrate`: the migration `move-test-collection-to-capricious` of `@zukhruf/nx` (8055e6cf6) moves the imports, renames the two names and prints a step for what it cannot move. A host moves all the imports of a program at once, since the classes tell each other by `instanceof`.
- A `TestCollection` given to `RelevanceEvaluator` does not compile. In JavaScript, `evaluate` throws a `TypeError`.
- A host can write `new RelevanceEvaluator(collection.qrels, measures)`. The `ignoreIdenticalIds` of the collection is then ignored with no error.

## Confirmation

- f6504c060 deletes the code. `evals:test` passes with 1,863 tests, and `etc/evals.ranking.api.md` loses exactly the 20 names of decision 2: 148 exports become 128.
- 481 test titles left, by a comparison of the junit files of 2026-12-27. 480 of them have a counterpart in `packages/collections` of capricious. The other was a duplicate of a case that stays here.
- 30,000 random cases through evals 0.8.827 and the new source gave the same scores and the same refusals for `Qrels` (2026-12-27).
- `src/ranking/relevance-evaluator.test.ts`: "evaluate keeps each query's own document at its rank".
- `src/ranking/qrels.golden.test.ts`: `BeirQrels` still reads and writes what the `GenericDataLoader` of BEIR 2.2.0 reads.
- The sources of the leaders, with their commits, are in ADR 0010 of `@capricious/collections`.
