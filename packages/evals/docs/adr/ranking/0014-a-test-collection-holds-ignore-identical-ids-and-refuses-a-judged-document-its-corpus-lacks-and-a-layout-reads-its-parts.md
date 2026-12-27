# A test collection holds ignoreIdenticalIds and refuses a judged document its corpus lacks, and a layout reads its parts

Moved on 2026-12-27 (#11270) with its code: the decision lives on as [ADR 0002 of `@capricious/collections`](https://github.com/ezzabuzaid/capricious/blob/main/packages/collections/docs/adr/0002-a-test-collection-holds-ignore-identical-ids-and-refuses-a-judged-document-its-corpus-lacks-and-a-layout-reads-its-parts.md), where a later change to it is recorded ([ranking ADR 0030](./0030-evals-holds-judgments-runs-and-measures-and-no-test-collection.md)). The text below stays as it was here.

Superseded in part on 2026-12-13 (#8032) for decision 5. No measure reads `ignoreIdenticalIds`, but `RelevanceEvaluator` drops a query's own document before any measure, and `DepthPool` drops it before the cut, so the host no longer drops it ([ranking ADR 0016](./0016-a-relevance-evaluator-scores-runs-on-a-test-collection-and-a-depth-pool-pools-them-as-the-leaders-of-ranked-lists-do.md)).

Status: Accepted 2026-12-13 (backlog #8018).

Amended 2026-12-25 (#10865): a refusal of what a file holds is a `RefusedDataError`; the checks of an argument keep their class.

Decision-makers: Ezz, on 2026-12-12 (#8018, dialog "Go"): `ignoreIdenticalIds` moves from retrieval-eval into `TestCollection`, required, with the check of retrieval-eval's `CollectionLoader` that each judged document is in the corpus, and `Layout.read` gives the corpus, the queries and the qrels; and on 2026-12-13 (#8018, dialog "Correct it"): the grade scale and its check stay in retrieval-eval with its judge, and evals refuses no grade. The zukhruf session 68b199a0, on the name `SplitData` and on one problem for each refusal, from the sources below.

retrieval-eval reads a collection through a layout of `./ranking` and then adds what the package does not hold (retrieval-eval `packages/collection` at d0348f0):

- `ignoreIdenticalIds` (`collection-loader.ts:22`, default false): the queries are documents of the corpus under the same ids, so a ranked document whose id is its query's id is not scored.
- A check in `CollectionLoader.load()` (`collection-loader.ts:46-60`): each judged document is a document of the corpus. A judged document that the corpus lacks scores 0 in every run, and nothing warns.
- `GradeScale` (`test-collection.ts:6`) and a second check of `CollectionLoader.load()`: each grade is 0 to 1 (binary) or 0 to 3 (graded), the scale of the judge that fills the holes of its qrels.

The flag and the corpus check are facts of the collection, not of one host. The leaders keep the flag beside the files, not in them:

| Leader            | What                                                                                                                                                                                                                             | Source                                                                                                                                                        |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| BEIR 2.2.0        | `EvaluateRetrieval.evaluate(qrels, results, k_values, ignore_identical_ids=True)` drops each result whose id is its query's id before it scores.                                                                                 | `beir/retrieval/evaluation.py:73-84`                                                                                                                          |
| MTEB              | `ignore_identical_ids` is an attribute of a retrieval task, false by default; ArguAna sets it true. `RetrievalSplitData` is the data of one split: the corpus, the queries, the relevant documents and the top-ranked documents. | mteb's port of `mteb/abstasks/retrieval.py` at 4989a1c: `packages/mteb/src/abstasks/retrieval.ts:13-19`, `:26`; `tasks/retrieval/eng/argu-ana-retrieval.ts:9` |
| ir_datasets 0.6.3 | The files give `docs`, `queries` and `qrels`; the declaration of each dataset adds what the files do not say.                                                                                                                    | `ir_datasets/formats/base.py:106`                                                                                                                             |

## Decision

1. **`new TestCollection({ corpus, queries, qrels, ignoreIdenticalIds })` takes `ignoreIdenticalIds`, with no default.** It is not in the files, so the host declares it. BEIR's default is true and MTEB's is false, so no default is right for both.
2. **The constructor also refuses, with a `RangeError`, a judged document that the corpus lacks.** The message names the query and the document, as its other refusals name the query. It throws at the first problem, as its other refusals do.
3. **The constructor refuses no grade.** A grade below 0 keeps its meaning in `./ranking`: in the pool, but not judged (trec_eval's `RELVALUE_UNJUDGED`, [ranking ADR 0004](./0004-ranking-scores-incomplete-qrels-as-trec-eval-10-does.md)). The golden fixture's BEIR folder grades `7` for `q1` -1 (`src/fixtures/test-collections/inputs/beir/qrels/test.tsv`), and a `TestCollection` holds it.
4. **`Layout.read(fileSystem)` gives a `SplitData`, `{ corpus, queries, qrels }`, not a `TestCollection`.** The name is MTEB's `RetrievalSplitData`, the one leader type of these parts, without `Retrieval`, which the subpath `./ranking` already says. BEIR's `load(split)` gives the same three parts as a tuple, and ir_datasets has no type for them without the declaration. The host builds the collection: `new TestCollection({ ...parts, ignoreIdenticalIds })`. `layout.write(collection, directory)` still takes a `TestCollection`, so a folder that a layout writes holds parts that agree. A layout still refuses a judged query that `queries.jsonl` lacks, because that error names the files. An empty corpus is now refused by the constructor, not by `read`.
5. **No measure of the package reads `ignoreIdenticalIds`.** The collection carries it; the host drops a query's own document from each ranked list before it scores or pools, as BEIR does before it scores.

## Considered Options

- **A grade scale on `TestCollection`** (retrieval-eval's `GradeScale`: binary 0 to 1 at a `relevanceLevel`, or graded 0 to 3), with a refusal of each grade off the scale. Rejected for evals. Its 0 to 3 is UMBRELA's, the scale of a host's judge, not of a test collection: real collections grade on other ranges, such as the Web track qrels of ClueWeb09 (`-2: 'Junk'` up to `4: 'Nav'`, `ir_datasets/datasets/clueweb09.py:16-23`) and Touché 2020 (`-2` up to 5, `datasets/touche.py:13-14`). Nothing in evals reads a scale: a binary measure takes its own `relevanceLevel` (ranking ADR 0005) and nDCG reads the grade. So the scale and its check stay in retrieval-eval with the judge.
- **Refuse a grade below 0.** A negative grade is "in the pool, not judged" in `./ranking` (decision 3), and `unj`, `-J`, `bpref` and `infAP` read it so. A collection could not hold the qrels that those measures are for.
- **Collect every problem in one error**, as retrieval-eval's `TestCollectionError` does, so that one round of fixes finds them all. Every other refusal of `./ranking` (`Qrels`, `QrelsCase`, `Run`, the layouts, this constructor's own checks) stops at its first problem. One constructor that lists its problems would give the subpath two error shapes. JavaScript's form for many errors is `AggregateError`; a host that wants the list can still build one from its own checks.
- **A default of `ignoreIdenticalIds: false`** (retrieval-eval's and MTEB's). A collection read with the wrong flag gives wrong scores and no error, and the leaders do not agree on the default.
- **`layout.read(fileSystem, { ignoreIdenticalIds })` gives the `TestCollection`.** A layout is a file format (ranking ADR 0013); the flag is not in the files.
- **`layout.write(parts, directory)`.** It would write parts that no constructor checked.

## Consequences

- This decision supersedes in part [ranking ADR 0013](./0013-a-layout-reads-and-writes-a-test-collection-and-a-format-parses-and-stringifies-one-file.md) for the return type of `read`.
- retrieval-eval keeps its snapshot, its `TestCollectionError`, its `GradeScale` and its check of the grades on that scale, builds evals' `TestCollection` from `layout.read`, and deletes its own `TestCollection` type and its check of the judged documents. Its own layout `OriginLayout` gives a `SplitData` (#8018, retrieval-eval #8014).

## Confirmation

- `src/ranking/test-collection.test.ts`: the constructor refuses, with a `RangeError` whose message names the query and the document, a judged document `d9` that the corpus lacks; it holds the grades 1 and 0, and 3 and -1, with its `ignoreIdenticalIds` as given.
- `src/ranking/test-collection.test.ts` and `test-collection.golden.test.ts`: `layout.read` gives the same corpus, queries and qrels as before. `layout.write` of a `TestCollection` writes the files that `read` reads back to the same parts, a grade of -1 too, and the golden tests build their collection from the fixture's BEIR folder, which grades `7` for `q1` -1.
- The sources of the leaders in the table, read on 2026-12-13: ir_datasets 0.6.3 and BEIR 2.2.0 in the uv environment of `src/fixtures/test-collections/generate.py`, and mteb at 4989a1c.
