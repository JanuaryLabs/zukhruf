# A layout writes topics, and the qrels only of topics that hold qrels

Moved on 2026-12-27 (#11270) with its code: the decision lives on as [ADR 0006 of `@capricious/collections`](https://github.com/ezzabuzaid/capricious/blob/main/packages/collections/docs/adr/0006-a-layout-writes-topics-and-the-qrels-only-of-topics-that-hold-qrels.md), where a later change to it is recorded ([ranking ADR 0030](./0030-evals-holds-judgments-runs-and-measures-and-no-test-collection.md)). The text below stays as it was here.

Superseded in part on 2026-12-26 (#9635) for the queries file of `HfDatasetLayout`. Topics that are not a `TestCollection` go to the queries file of their split alone, and are not merged into the queries of the other splits ([ranking ADR 0027](./0027-a-hugging-face-dataset-layout-gives-a-split-a-queries-file-of-its-own-unless-its-qrels-judge-each-of-its-queries.md)).

Status: Accepted 2026-12-17 (backlog #8326).

Amended 2026-12-17 by [ranking ADR 0023](./0023-a-hugging-face-dataset-layout-writes-parquet-whose-schema-types-each-column.md): `HfDatasetLayout` writes parquet whose schema types each column, and the card holds no `dataset_info`, so a write adds no features to the card, and `withFeatures` is deleted. A write of bare `Topics` still leaves an existing qrels config and its file as they are. The text of the decision below is kept.

Decision-makers: Ezz, on 2026-12-17, gave the go to the change a caller sees ("Sure, but no static methods allowed."). The zukhruf session of #8326 chose the shape from the code of `./ranking` below.

`Layout.write(collection: TestCollection<Q>, directory)` ([ranking ADR 0013](./0013-a-layout-reads-and-writes-a-test-collection-and-a-format-parses-and-stringifies-one-file.md)) took only a `TestCollection`, but `readTopics` reads a folder that has no qrels yet as `Topics` ([ranking ADR 0018](./0018-topics-are-the-corpus-and-the-queries-with-no-grades-yet-and-a-depth-pool-pools-from-them-as-trectools-does.md)). A host that builds topics before any judgment had no way to write them. Meddit's evidence-search builder (Meddit #8193) wrote a stand-in passage `seed:no-passage` with a grade-0 qrel just to build a `TestCollection`. Writing the Hugging Face layout by hand in the host would copy facts the package owns: the file names, the configs and the features of the card.

`TestCollection` extends `TopicsWithQrels`, which extends `Topics` (`topics-with-qrels.ts`, `test-collection.ts`). A depth pool already routes by this type: it keeps the grades of `topics instanceof TopicsWithQrels` (`depth-pool.ts:53`).

## Decision

`Layout.write(topics: Topics<Q>, directory: string): Promise<void>` writes the corpus and the queries of any `Topics`. It writes the qrels only when `topics instanceof TopicsWithQrels`, and a `TestCollection` is one.

- `BeirLayout` and `JsonQrelsLayout` always write `corpus.jsonl` and `queries.jsonl`. They write `qrels/<split>.tsv` or `qrels.json` only for a `TopicsWithQrels`.
- `HfDatasetLayout` always merges the rows of the corpus and the queries and adds their configs and their `dataset_info` features to the card. For a `TopicsWithQrels` it adds the qrels split, the qrels features and the qrels file. A write of bare `Topics` leaves an existing qrels config of the card, and its file, as they are. A later write of the collection to the same folder then adds the qrels and keeps the rest, as `push_to_hub` merges configs ([ranking ADR 0015](./0015-a-hugging-face-dataset-layout-reads-a-subset-and-split-by-mtebs-config-names-and-writes-as-push-to-hub-does.md)).
- A `TestCollection` is written byte for byte as before. `withSplit` changes only the configs of the card, and `withFeatures` changes only `dataset_info`, which the card sorts by `config_name`. So adding the qrels config after the corpus and the queries gives the same card.

## Considered Options

- **A stand-in judgment in the host** (a placeholder document with grade-0 qrels). It invents a judgment that no assessor made and adds a document to the corpus. Ranking ADR 0018 rejected it for topics.
- **A separate `writeTopics(topics, directory)` beside `write(collection, directory)`.** `read` and `readTopics` are two methods because their results differ (`SplitData` and `TopicsData`). A write takes its value, so the value's type routes it. With two methods, a `TopicsWithQrels` (the grades a pool has made so far) would be written either as a `TestCollection` it is not or without its qrels.
- **`write(topics: Topics | TestCollection, …)`.** `TestCollection` is a `Topics`, so the union is `Topics`.
- **A flag or an option (`{ qrels: false }`), or an overload.** A flag can disagree with the value: `true` on bare `Topics` has no qrels to write. Routing by the type cannot disagree.
- **A static factory or writer.** Ruled out by Ezz's go and by `zukhruf/no-static-method` (eslint ADR 0020).

## Consequences

Callers keep compiling: a `TestCollection` is a `Topics`. A host class that `implements Layout` must now accept `Topics` in its `write`. Meddit's builder can drop its stand-in passage (Meddit #8193). A `TopicsWithQrels` that judges only some of its queries is written with those qrels. `read` then keeps the judged queries, and `readTopics` keeps every query.

## Confirmation

The tests from 2026-12-17, run through `nx run evals:test`:

- `layouts.test.ts`, run for `beirLayout` and `jsonQrelsLayout` with `test.each`: "write of topics with no qrels writes corpus.jsonl and queries.jsonl, which readTopics reads back with every query, and no qrels file".
- `hf-dataset-layout.test.ts`: "write of topics with no qrels writes the corpus and the queries, which readTopics reads back with every query, declares their configs and features in the card, and writes no qrels config and no qrels file"; "write of a test collection after topics of the same split adds the qrels config and file and keeps the rows of the topics, so read reads the split"; "write of topics to a repository whose card has a qrels config leaves that config and its file as they were".
- The existing write tests of `TestCollection` pass unchanged (evals: 1591 of 1591).
- Mutation proof with write-test's `mutate.mjs`, in memory: 7 mutants, all CAUGHT. The mutants were: a stand-in qrels file for topics (BEIR, JSON); a dropped query (BEIR, JSON, Hugging Face); qrels features or a qrels config for topics (Hugging Face); no qrels config after a later write of the collection; and an existing qrels file overwritten by a write of topics.
