# A Hugging Face dataset layout writes parquet whose schema types each column

Moved on 2026-12-27 (#11270) with its code: the decision lives on as [ADR 0008 of `@capricious/collections`](https://github.com/ezzabuzaid/capricious/blob/main/packages/collections/docs/adr/0008-a-hugging-face-dataset-layout-writes-parquet-whose-schema-types-each-column.md), where a later change to it is recorded ([ranking ADR 0030](./0030-evals-holds-judgments-runs-and-measures-and-no-test-collection.md)). The text below stays as it was here.

Superseded in part on 2026-12-26 (#9635) for the queries file of decision 2. Only a `TestCollection` shares `queries.parquet`, the queries of other topics go to the queries file of their split alone, and topics that leave a shared file get another path in the card ([ranking ADR 0027](./0027-a-hugging-face-dataset-layout-gives-a-split-a-queries-file-of-its-own-unless-its-qrels-judge-each-of-its-queries.md)).

Status: Accepted 2026-12-17.

Amended 2026-12-25 (#10632) by [hugging-face ADR 0001](../../../../hugging-face/docs/adr/0001-the-dataset-card-and-its-data-files-are-a-package-since-elt-needs-them-without-evals.md) for decision 5: the card is `DatasetCard` of `@zukhruf/hugging-face`, whose `configs` and `config(name)?.patterns` take the place of `names` and `dataFiles`.

Decision-makers: Ezz, on 2026-12-17, who chose typed parquet over keeping `dataset_info` ("Parquet (Recommended)") and approved the API: `QueryFormat.fields` as parquet `SchemaElement` lists, one per field, in place of `features` ("Go (Recommended)"), each list non-empty by its type. The paths stay those of ranking ADR 0015, decision 4 (Ezz, 2026-12-13): only the format of the files changes. The implementer session of this change, on the detail below that the approval leaves open: the read of a missing file as no rows.

## Context

[ADR 0021](../0021-a-hugging-face-dataset-card-is-a-subpath-that-ranking-imports.md) made the card declare the type of each column in `dataset_info`, because `HfDatasetLayout.write` wrote JSON Lines, and a JSON Lines file carries no types. That took about 250 lines of feature code in `DatasetCard` (`features`, `withFeatures`, `Dtype`, `Feature`, `Features`, the YAML reader and writer) and a `features` member on every `QueryFormat`.

A parquet file carries the type of each column in its schema. The research `~/.claude/scratch/research/hf-card-features-removal.md` read and probed what the readers do when the card declares no `dataset_info`:

| Reader                         | With no `dataset_info`                                                                                                                                                                                                    | Source                                                                                         |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| datasets' parquet builder      | takes the features from the schema of the first file of the first split, and casts every table to them                                                                                                                    | datasets 5.2.0 `packaged_modules/parquet/parquet.py:123-128`; `features/features.py:2042-2054` |
| Hub dataset viewer             | copies a parquet config and takes its features from the first file's Arrow schema                                                                                                                                         | dataset-viewer `3475ed0c` `parquet_and_info.py:246-253`, `:555`                                |
| datasets' JSON builder         | infers the features from the first 10 MB block of the first split; a corpus whose every title is missing loses the column, an all-null title reads `Value('null')`, and a later split of another type fails the load      | `packaged_modules/json/json.py:99`, `:132`; probed in the research                             |
| datasets `push_to_hub`         | writes parquet shards `{data_dir}/{split}-{index:05d}-of-{num_shards:05d}.parquet`, where `data_dir` is the config's name, or `data` for the config `default`; it also writes `dataset_info`, which no reader above needs | `arrow_dataset.py:5944`, `:6226`, `:7037-7038`                                                 |
| `hf` 2.7.0 and huggingface_hub | upload files and write no card metadata, so `configs` stays ours                                                                                                                                                          | `huggingface_hub/cli/upload.py`, `cli/datasets.py:60-258`                                      |

The probe wrote each file with hyparquet-writer 0.18.10 and loaded it with datasets 5.2.0 and no card: a corpus whose every title is null loads as `title: Value('string')`, and the qrels as `score: Value('int64')`. hyparquet-writer's `INT64` takes only a `bigint`.

## Decision

1. **`HfDatasetLayout.write` writes each file as parquet with hyparquet-writer and an explicit schema**: the root, then the elements of each column in order. The corpus's `_id` and `text` are `REQUIRED` UTF8 strings and its `title` an `OPTIONAL` UTF8 string, so a title that every row lacks still reads as a string; the queries' `_id` is a `REQUIRED` UTF8 string, then the query format's `fields`; the qrels' `query-id` and `corpus-id` are `REQUIRED` UTF8 strings and `score` a `REQUIRED` `INT64`, written from the grade as a `bigint`.
2. **The paths of ranking ADR 0015, decision 4, stay; only their extension changes**: a new config's corpus and queries go to the shared `corpus.parquet` and `queries.parquet`, and its qrels to `qrels/<subset>/<split>.parquet` (`qrels/<split>.parquet` with no subset). A config that the card already has keeps its path, which must name one `.parquet` file; a glob, several files and a `.jsonl` file are a `RangeError`.
3. **A write still adds the rows that a shared file lacks and changes none** (ranking ADR 0015, decision 6). It reads the old parquet file with hyparquet, row group by row group, and writes the merged rows to a new file beside it; a file that is not there yet holds no rows.
4. **`QueryFormat<Q>` declares `fields`, not `features`**: `ReadonlyArray<readonly [SchemaElement, ...SchemaElement[]]>`, one list per field that `stringify` writes beside `_id`, the field's element first, then its children in order, as hyparquet-writer's `schema` reads them. The tuple type makes a field with no element unbuildable, so the layout needs no check for one. `TextQuery` declares `text` a `REQUIRED` UTF8 string.
5. **The card declares `configs` and `data_files` only.** `DatasetCard` keeps `parse`, `names`, `dataFiles`, `withSplit` and `toString`; `features`, `withFeatures`, `Dtype`, `Feature` and `Features` are deleted. A key that the card does not own, such as `dataset_info` in an older card, stays as it is.
6. **Reading is unchanged**: a split of JSON Lines or of parquet reads (ranking ADR 0022), so public JSON Lines sets such as mteb/scifact still load, and a parquet `INT64` score reads as its number.

## Considered Options

- **JSON Lines with no `dataset_info`.** datasets infers the types from the first block of the first split, and the probes found reachable cases that lose a column, read a title as null or fail the load.
- **Keep `dataset_info`** (ADR 0021). Exact types, but the card keeps its feature code and every `QueryFormat` restates its types in datasets' YAML.
- **Let `hf` or the Hub write `configs` or features.** Neither writes card metadata, and the Hub's automatic layout gives one config with splits only, while a repository of this layout has three configs or more.
- **`push_to_hub`'s shard names**, `<config>/<split>-00000-of-00001.parquet` (`data/` for the config `default`). They would give each subset its own corpus file, while ranking ADR 0015, decision 4, has the subsets of one repository share one corpus and one queries file; a change of the paths was never approved.

## Consequences

- `QueryFormat` is a breaking change: every host format replaces `features` with `fields`. agent-backlog `apps/eval/search/src/search/lookup-query.ts:29`, agent-backlog `apps/eval/dataset/src/dataset/cards.ts:14-107` (its `withFeatures` calls) and meddit `apps/backend/evals/evidence-search/src/search/evidence-topic.ts:33` (keywords, a `LIST` of UTF8 strings) move.
- A repository that an older write built names `.jsonl` files in its configs, so a new write into it is a `RangeError`; read it, and write it into a new folder.
- hyparquet-writer moves from the devDependencies of `@zukhruf/evals` to its dependencies, and `SchemaElement` of hyparquet is in the public type of `QueryFormat`.

## Confirmation

- `src/ranking/hf-dataset-layout.test.ts`: five writes, one after another, build the agent-backlog repository, whose card names the shared files and keeps its other configs, keys and text, whose files hold the written rows and whose every split reads back; two writes of different subsets share one `corpus.parquet` and one `queries.parquet`, which gain the rows they lack and change none, with each subset's qrels at `qrels/<subset>/<split>.parquet`; a write refuses a changed shared row and leaves the files as they were; the schema of each written file, with an all-null title as an `OPTIONAL` UTF8 string and the score as `INT64`, which reads back as the number 2; a card with no `dataset_info` that keeps its other keys; topics with no qrels; a test collection after topics; a qrels config left as it was.
- `src/ranking/query-format.test.ts`: a `QueryFormat` with a `LIST` field round-trips through `queries.parquet`, its schema follows `_id`, and a row its format refuses names `Row 2` of the file.
- `src/ranking/hf-dataset-layout-files.test.ts`: a write to a split that names a glob of shards is refused.
- A probe on 2026-12-17 loaded a written folder with datasets 5.2.0 (`load_dataset(folder, config)`): `search-corpus` gave `{'_id': Value('string'), 'title': Value('string'), 'text': Value('string')}` with every title None, and `search-qrels` gave `score: Value('int64')`.
