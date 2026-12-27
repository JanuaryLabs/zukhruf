# A BEIR folder is read as BEIR's GenericDataLoader reads it

Moved in part on 2026-12-27 (#11270) with its code: the rules of the folder, of `corpus.jsonl` and of `queries.jsonl` (1, 2, 4, 5 and 6) live on as [ADR 0001 of `@capricious/collections`](https://github.com/ezzabuzaid/capricious/blob/main/packages/collections/docs/adr/0001-a-beir-folder-is-read-as-beirs-generic-data-loader-reads-it.md), where a later change to them is recorded. The text of the qrels file is still decided here, for `BeirQrels` of `./ranking`, which `BeirLayout` of that package uses. This is rule 3 (the first line is skipped, whatever it holds; each other line is split on a tab, and a CR is stripped; the first three fields are the query, the document and the grade), the header `query-id\tcorpus-id\tscore` that a write starts with, and the refusal of an id that holds a tab or a line break ([ranking ADR 0030](./0030-evals-holds-judgments-runs-and-measures-and-no-test-collection.md)). The text below stays as it was here.

Amended on 2026-12-27 (#11495) for rule 5: an `_id` that is the empty string is a `RefusedDataError` that names its line, `corpus.jsonl: line 2: _id is a non-empty string or a number, not ""`. An empty id of `qrels/<split>.tsv` is one too, `qrels/test.tsv: line 2: a query id is a non-empty string, not ""`. The rules here did not say so, and both were read as the id `''`. The number `0` is still the id `"0"` ([ranking ADR 0029](./0029-an-id-is-never-the-empty-string.md)).

Superseded in part on 2026-12-14 (#8168) for rule 2: a layout reads a row of `queries.jsonl` with its `QueryFormat`, so a query may be a host's record. The default, `TextQuery`, still reads `text` and ignores the other fields, as rule 2 says ([ranking ADR 0019](./0019-a-query-is-a-string-or-a-hosts-record-and-a-query-format-reads-and-writes-its-row.md)).

Superseded in part on 2026-12-11 (#7891) for the API shape: `TestCollection.read(directory, layout)` and `write` become the layout object `new BeirLayout({ split })`, with `read(fileSystem)` and `write(collection, directory)`. How a BEIR folder is read stays as this record says ([ranking ADR 0013](./0013-a-layout-reads-and-writes-a-test-collection-and-a-format-parses-and-stringifies-one-file.md)).

Amended on 2026-12-10 (#7838): `read` is no longer the one way to load a collection. `TestCollection.fromBeir({ corpus, queries, qrels })` parses the texts of the corpus and the queries with rules 1, 2, 4, 5 and 6, and takes the qrels parsed. `read` builds its paths, reads the files and then parses them as `fromBeir` does, and its errors still name the files ([ranking ADR 0012](./0012-a-test-collection-is-also-parsed-from-the-texts-of-its-corpus-and-its-queries-and-its-parsed-qrels.md)).

Status: Accepted 2026-12-10 by Ezz ("Build it", backlog #7501).

Amended 2026-12-25 (#10865): a refusal of what a file holds is a `RefusedDataError`; the checks of an argument keep their class.

Decision-makers: the zukhruf session 0271221c, from the sources of the leaders below. No split is left for Ezz.

BEIR 2.2.0 owns the folder format. Its `GenericDataLoader` (`beir/datasets/data_loader.py`) reads three files:

- `corpus.jsonl`: one JSON object on each line, with `_id`, `title` (read with `.get`, so it is optional) and `text` (`:104-112`).
- `queries.jsonl`: one JSON object on each line, with `_id` and `text` (`:114-118`).
- `qrels/<split>.tsv`: a tab-separated file. `next(reader)` skips the first line, the header. Each row gives the query, the document and `int(row[2])`, a whole-number grade. A pair listed twice overwrites the first (`:120-134`).

The loader then keeps only the queries that the qrels hold (`:87`). It does not change the type of an `_id`: `line.get("_id")` keeps the JSON type. Only the Hugging Face loader casts ids to strings (`data_loader_hf.py:119`, `:142`). BEIR's writers write `title` as `""` when it is missing, add `metadata: {}` (`util.py:107-123`), and write the header `query-id\tcorpus-id\tscore` (`util.py:126-131`).

ir_datasets 0.6.3 asserts the exact header (`datasets/beir.py:239`). memory-curator (`data.ts:71-144`), mteb's beir-keyword (`beir.ts:89-127`) and retrieval-eval (`packages/collection/src/files/`) read the same layout. The MTEB Hub variant keeps qrels as JSON Lines, and `@zukhruf/mteb`'s loader reads it.

## Decision

`TestCollection.read(directory, { format: 'beir', split })` reads the folder as BEIR does:

1. `corpus.jsonl`: `_id` and `text` are JSON strings, and `title` is a JSON string or missing. Other fields, such as `metadata`, are ignored.
2. `queries.jsonl`: `_id` and `text` are JSON strings. Other fields, such as `metadata`, are ignored.
3. `qrels/<split>.tsv`: the first line is skipped, as BEIR's `next(reader)` skips it, whatever it holds. Each other line is split on a tab, and a CR is stripped. The first three fields are the query, the document and the grade. The grade follows [ranking ADR 0007](./0007-trec-files-are-read-as-trec-eval-reads-them.md), rule 4 (a `TypeError` when it is not a whole number), and a pair listed twice is a `RangeError`, as in rule 7.
4. The collection keeps only the queries that the qrels hold, as BEIR does.
5. An `_id` that is a JSON number is cast to its string, as BEIR's Hugging Face loader (`data_loader_hf.py:119`, `:142`) and mteb's `beir.ts:35` cast it: two of the three readers do, and the qrels hold every id as text. An `_id` of any other JSON type is a `TypeError`. A number `1` and a string `"1"` in one file give one id twice, which rule 6 refuses.
6. An `_id` listed twice in `corpus.jsonl` or in `queries.jsonl` is a `RangeError`. BEIR overwrites it. No leader refuses it, but two documents under one id is the same error as a pair listed twice in qrels, which the package refuses.

`testCollection.write(directory, { format: 'beir', split })` writes the same three files. A document without a title is written without `title`, so a read gives the same corpus back. The qrels file starts with the header `query-id\tcorpus-id\tscore`, as BEIR's `write_to_tsv` writes it. An id that holds a tab or a line break is a `RangeError`.

The other form of the folder, `{ format: 'json' }`, reads and writes `qrels.json` in place of `qrels/<split>.tsv` ([ranking ADR 0010](./0010-qrels-on-disk-are-ranxs-qrels-json.md)). Rules 1, 2, 4, 5 and 6 are the same.

## Considered Options

- **Assert the header (ir_datasets).** BEIR owns the format and skips any first line.
- **Refuse a number `_id` (BEIR's generic loader keeps the JSON type).** One reader of three. Its kept number never matches the text id of a qrels line, so a lookup fails with no error.
- **Require `title` (memory-curator).** BEIR reads it with `.get`, so a corpus without titles is valid BEIR.
- **Also read MTEB's JSON Lines qrels now.** `@zukhruf/mteb` already reads them. It stays on the map as later.
- **The BEIR layout as BEIR reads it.** This option is chosen.

## Consequences

- mteb/scifact's `qrels/test.tsv` (CRLF, a header) reads correctly by rule.
- The first draft of this ADR said "BEIR coerces ids". That was wrong for the generic loader (research report, Conflicts). Rule 5 replaces it.
- retrieval-eval's checks across the files (a qrels document that the corpus does not hold) and its list of all problems (`collection-loader.ts:15-47`, `problems.ts:1-24`) stay in retrieval-eval: one copy, and no leader checks it.

## Confirmation

- A test reads mteb/scifact's test split and compares the counts of documents, queries and pairs with BEIR 2.2.0's `GenericDataLoader` on the same folder.
- Each rule has a test through the public surface: a header of any text, CRLF, a missing title, `metadata` on a query, a number `_id` (read as its string), a `true` `_id` (`TypeError`), an `_id` twice and a pair twice (`RangeError`), and a write and a read that give the same collection.
