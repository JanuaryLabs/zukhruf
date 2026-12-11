# A test collection is also parsed from the texts of its corpus and its queries, and its parsed qrels

Superseded on 2026-12-11 (#7891) by [ranking ADR 0013](./0013-a-layout-reads-and-writes-a-test-collection-and-a-format-parses-and-stringifies-one-file.md): `TestCollection.fromBeir` is removed. A host reads a collection through a file system and a layout, so no host passes the texts itself.

Status: Accepted 2026-12-10 (backlog #7838).

Decision-makers: the zukhruf session ccc72400, on the shape, from the sources of the leaders below; Ezz, on the split between a text factory and a read of given paths ("Text factory (Recommended)", #7838, 2026-12-10).

`TestCollection.read(directory, layout)` reads one folder with fixed names: `corpus.jsonl`, `queries.jsonl`, and `qrels/<split>.tsv` or `qrels.json` ([ranking ADR 0008](./0008-a-beir-folder-is-read-as-beirs-generic-data-loader-reads-it.md)). The package had no other way to load a collection, and its `Layout` type was private. retrieval-eval's move onto the package (#7501, retrieval-eval 61cf66c) showed what that costs a host (#7838):

- `packages/collection/src/collection-loader.ts` repeats the three file names, to name a file in its problems and to hash it.
- `FolderSource.snapshot` reads each file a second time to hash it, so nothing proves that the hash covers the bytes that were parsed.
- Its `FilesLayout({ corpus, queries, qrels })`, which read any three paths, was deleted: no API of the package reads a corpus or queries file at another path.
- It derives the layout type with `Parameters<typeof TestCollection.read>[1]`.

Each leader names the corpus, the queries and the qrels as three sources, each with its own format. A folder with fixed names is only a default:

- BEIR's `GenericDataLoader(data_folder=None, prefix=None, corpus_file="corpus.jsonl", query_file="queries.jsonl", qrels_folder="qrels", qrels_file="")` takes a path for each part. It joins a path to the folder only when a folder is given (`beir/datasets/data_loader.py:13-34`), and `load_custom()` reads the given `qrels_file` (`:69-70`).
- ir_datasets' `create_dataset(docs_tsv=None, queries_tsv=None, qrels_trec=None)` takes a path for each part, and the keyword names its format (`ir_datasets/__init__.py:76-88`).
- ranx reads one file for each object, `Qrels.from_file(path, kind)` (`ranx/data_structures/qrels.py:251`), and has no corpus or queries object.

No leader parses a whole collection from text. In memory they take rows or dicts (ranx `from_dict`, MTEB `RetrievalSplitData`), which the constructor of `TestCollection` already takes. The package's own idiom for a file is a factory of its text: `Qrels.fromTrec`, `Qrels.fromBeir`, `Qrels.fromJson` and `Run.fromTrec`.

## Decision

1. `TestCollection.fromBeir({ corpus, queries, qrels })` parses the BEIR JSON Lines text of the corpus and of the queries with rules 1, 2, 5 and 6 of ranking ADR 0008. `qrels` is a `Qrels` that the host parsed with `Qrels.fromBeir`, `fromJson` or `fromTrec`, so the format of the qrels stays in the factories of `Qrels`.
2. It keeps the queries that the qrels judge, in the order of the qrels, and refuses with a `RangeError` a judged query that the queries lack, as `read` does (rule 4 of ranking ADR 0008, BEIR's `data_loader.py:87`).
3. Its errors name the part: "Line 2 of the corpus", "Line 1 of the queries", "The qrels judge the query "q1", which the queries lack". It gets no file name. The host that read the file adds the path when it shows the error.
4. `read(directory, layout)` keeps its signature and its errors. It builds its three paths, reads the three files, parses the qrels with the factory of the layout, and then parses the corpus and the queries as `fromBeir` does. Its errors name the files, as before. One private function of the module does the parse for both, with the names that the errors use.
5. `@zukhruf/evals/ranking` exports the type `Layout`.
6. `write(directory, layout)` does not change.

## Considered Options

- **A `read` of three given paths (`read({ corpus, queries, qrels }, qrelsFormat)`), as BEIR's `load_custom` does.** The package does the I/O, so the host does not have the bytes that were parsed. To hash them it reads each file a second time, which is the cost of #7838 that this decision removes.
- **A `format` field beside the qrels text in `fromBeir`.** Two values would hold one fact: the format field and the choice of `Qrels.fromBeir` or `fromJson`.
- **A name for each text, so that an error of `fromBeir` names a file, as TypeScript's `createSourceFile(fileName, text)` does.** The host knows the path and its own way to show a problem. The part is enough for the package to say where the error is. It stays out until a host needs it.
- **A text factory beside `read`, with the qrels parsed.** This option is chosen.

## Consequences

- A host reads the three files from any paths, hashes the bytes that it read, and parses the same bytes with `fromBeir`. retrieval-eval can bring back its any-three-paths layout with no copy of the JSON Lines reader, and its `CollectionLoader` can stop naming the files (#7838).
- `read` is `fromBeir` with fixed paths, so the two cannot read a collection in two ways.
- `write` has no text counterpart. A host that needs the texts of a collection without a folder is a new item.

## Confirmation

- `src/ranking/test-collection.test.ts`: `fromBeir` on the same texts gives the collection that `read` gives from a folder, with the `beir` and the `json` layout (CRLF lines, a number `_id`, a missing title, `metadata`, a query that the qrels do not judge, the order of the qrels). A table of five cases checks that each error of `fromBeir` has its class and names the part: a corpus line that is not JSON, a `null` title, a query line that is a list, a query `_id` listed twice, and a judged query that the queries lack. The tests of `read` and the texts of its errors did not change.
- `src/ranking/test-collection.golden.test.ts`: `fromBeir` on the texts of the fixture folder gives the corpus, the queries and the qrels that BEIR 2.2.0's `GenericDataLoader` loads from it.
- The mutation prover of the `coding:write-test` skill ran ten mutants of `src/ranking/test-collection.ts` against the tests of `fromBeir` and of `read`, and the tests caught each one: a dropped title, the order of the queries, the cast of a number `_id`, the queries text given in place of the corpus text, a file name in place of each part name, the text of the missing-query error, no check of a missing query, and a part name in place of each file name of `read`.

Changed 2026-12-11 (claims review): BEIR 2.2.0 joins `data_folder` onto `corpus_file`, `query_file` and `qrels_folder` only (`data_loader.py:31-33`); `qrels_file` is never joined (`:34`). `load(split)` reads `qrels_folder/<split>.tsv` (`:70`), and only `load_custom()` reads `qrels_file` as given. The decision stands: every part is its own source, and the folder is a default that builds the paths.
