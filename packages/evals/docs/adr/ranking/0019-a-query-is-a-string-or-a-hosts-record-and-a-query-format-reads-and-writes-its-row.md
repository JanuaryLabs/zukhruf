# A query is a string or a host's record, and a query format reads and writes its row

Moved on 2026-12-27 (#11270) with its code: the decision lives on as [ADR 0005 of `@capricious/collections`](https://github.com/ezzabuzaid/capricious/blob/main/packages/collections/docs/adr/0005-a-query-is-a-string-or-a-hosts-record-and-a-query-format-reads-and-writes-its-row.md), where a later change to it is recorded ([ranking ADR 0030](./0030-evals-holds-judgments-runs-and-measures-and-no-test-collection.md)). The text below stays as it was here.

Status: Accepted 2026-12-14 (backlog #8168, step 1, approved by Ezz). It supersedes [ranking ADR 0008](./0008-a-beir-folder-is-read-as-beirs-generic-data-loader-reads-it.md), rule 2, in part: a layout reads a row of `queries.jsonl` with its `QueryFormat`, and only the default, `TextQuery`, reads `text` and ignores the other fields.

Amended 2026-12-16 by [ADR 0021](../0021-a-hugging-face-dataset-card-is-a-subpath-that-ranking-imports.md): a `QueryFormat` also declares the `features` of the fields it writes.

Amended 2026-12-17 by [ranking ADR 0023](./0023-a-hugging-face-dataset-layout-writes-parquet-whose-schema-types-each-column.md): a `QueryFormat` declares `fields`, the parquet `SchemaElement` list of each field that it writes, in place of `features`, since `HfDatasetLayout` writes parquet.

Amended 2026-12-25 (#10865) for decision 6: when `parse` throws, the layout throws a `RefusedDataError` in place of a `TypeError`. The message and the `cause` stay. A host could not tell a refused row from a mistake in its own `Layout`, since both were a `TypeError`. Any throw of `parse` still refuses the row, a mistake in `parse` too.

Amended 2026-12-27 (#11270) for decision 6: the message starts with the file and then the line or the row, `queries.jsonl: line 2: …` in place of `Line 2 of queries.jsonl: …` ([ranking ADR 0028](./0028-qrels-are-also-built-row-by-row-and-a-layout-names-the-file-of-qrels-that-it-refuses.md)).

Decision-makers: Ezz, on 2026-12-14 (#8168): "Topics becomes generic over a query record (a plain string-like default), so a host's structured query (Meddit's bundle) travels to its system with no side file." The zukhruf session of #8168, on the shape, from the sources below.

`Topics` held each query as a string, and every layout read only `text` from a row of `queries.jsonl` (ranking ADR 0008, rule 2). A host whose query holds more than its text, such as Meddit's evidence search, whose query is a question with its keywords and a PubMed search, kept the other fields in a side file and joined them back by the question's text.

| Leader            | The query record                                                                                                                   | What reads it                                                | Source                                                            |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------- |
| ir_datasets       | Each dataset declares its record type, `queries_cls()`: `GenericQuery(query_id, text)`, `TrecQuery(title, description, narrative)` | `JsonlQueries(query_cls, mapping)` maps a row's fields to it | `formats/base.py:16-20`, `formats/jsonl.py:13-31`                 |
| MTEB v2           | The queries dataset keeps every column: `id`, `text`, and `instruction` beside them                                                | The model is given the structured `QueryInput`               | `retrieval_dataset_loaders.py:33`, `types/_encoder_io.py:92-116`  |
| BEIR              | trec-covid's `queries.jsonl` holds `metadata` beside `text`                                                                        | The loader keeps `text` only                                 | `beir/datasets/data_loader.py:114-118`                            |
| PyTerrier         | Topics are a DataFrame; `query` is the text, and other columns pass through                                                        | A retriever merges the query columns back (`merge_on_index`) | `pyterrier/model.py:60-118`                                       |
| ranx, pytrec_eval | Query ids only                                                                                                                     | The scorers read ids                                         | `ranx/data_structures/qrels.py:62`, pytrec_eval `README.md:28-53` |

## Decision

1. `Topics<Q = string>`, `TopicsWithQrels<Q>`, `TestCollection<Q>`, `TopicsData<Q>` and `SplitData<Q>` hold each query as a `Q`. `Q` has no constraint: the package reads no query, so it names no shape of one. A query is plain data, which survives `structuredClone`, so a host may post it to a worker; no method of `Q` is assumed.
2. `DepthPool.pool` takes `Topics<unknown>` and `RelevanceEvaluator` takes `TestCollection<unknown>`: they read ids only, as ranx and pytrec_eval do, so they take topics of any query.
3. `QueryFormat<Q>` reads and writes one row of `queries.jsonl`, as a `QrelsFormat` reads and writes one qrels file (ranking ADR 0013): `parse(fields)` takes the row's fields with its id fields left out, and `stringify(query)` gives the fields that a layout writes beside `_id`, which `parse` reads back to an equal query. It is ir_datasets' `queries_cls()` with `JsonlQueries(mapping)`. The fields stay top-level in the row, as MTEB's `instruction` does.
4. `TextQuery` implements `QueryFormat<string>`: it reads `text`, a string, and ignores every other field, as ADR 0008's rule 2 read a query. It writes `{ text }`, so a string collection writes the bytes it wrote before.
5. `BeirLayout`, `JsonQrelsLayout` and `HfDatasetLayout` take an optional `queries: QueryFormat<Q>`. A constructor with no `queries` builds a `Layout<string>` with `TextQuery`, and it is refused for any other `Q`, so `new BeirLayout<Topic>({ split })` does not compile.
6. When `parse` throws, the layout throws a `TypeError` whose message names the row's line, as the row errors of ADR 0008 do (`Line 2 of queries.jsonl: …`), with the format's error as its `cause`.
7. `HfDatasetLayout.write` adds a query to a shared queries file only when the file lacks its id, and refuses one that the file holds with other fields (ranking ADR 0015). Two queries are the same when `JSON.stringify` of their `stringify` fields is the same.

## Considered Options

- **A constraint on `Q`, such as `string | { query: string }`.** The package reads no query, and `@zukhruf/retrieval`'s `QueryType`, the shape a host's system takes, lives in a package that evals does not depend on. The host constrains `Q` where it reads one.
- **A nested `metadata` object, as BEIR's trec-covid writes.** BEIR's loader drops it, and MTEB's top-level columns are the newer form. A host's format may still read `metadata` itself.
- **A side file of query fields, joined by the query's id.** Two files say one query; that is what Meddit did, and it is the reason for this record.
- **A required `queries` on each layout.** Every reader of a BEIR folder would name `TextQuery`, the format of every leader's default.
- **The record as `Q`, read with a `QueryFormat` per layout.** This option is chosen.

## Consequences

- A host's system receives the query record as its layout read it, with no adapter, as PyTerrier passes query columns through.
- The `toJSON()` of a layout does not name its query format. A host that keys results by the layout's description and reads one folder with two formats keys them by its own name of the format.
- The constructor signatures prove that `Q` is `string` when no `queries` is given, which TypeScript cannot follow into a generic constructor body. One internal function, `orText`, bridges that step with a generic signature over a `string` body, since the repository's lint refuses a type assertion.

## Confirmation

- `query-format.test.ts` writes and reads a record query through each layout's `write`, `read` and `readTopics` with a host's `QueryFormat`, reads a row that the format refuses and checks that the error names its line, reads the same rows with no format and gets each `text`, and writes a record query to the shared queries file of two Hugging Face splits.
- Every test of a string collection passes unchanged.
