# Qrels and a run are also JSON Lines, under the keys a host names

Tests changed on 2026-12-30 (#11984): `json-lines.test.ts` no longer holds these refusals of qrels: a list, a missing id, a grade of 1.5, `1e21` or `true`, a pair graded twice and text with no line. `row.test.ts`, `qrels-builder.test.ts` and `qrels.test.ts` hold the refusals of a row and of its grades. Of a run, a line that is not JSON, an entry with no id and an empty id are gone.

Amended on 2026-12-27 (#11601) for decision 4: a key given as `undefined` is a `RangeError` too, in the qrels and in a run ([ranking ADR 0028](./0028-qrels-are-also-built-row-by-row-and-a-layout-names-the-file-of-qrels-that-it-refuses.md)).

Amended on 2026-12-27 (#11536) for decision 4: an empty key is a `RangeError` too, in the qrels and in a run ([ranking ADR 0028](./0028-qrels-are-also-built-row-by-row-and-a-layout-names-the-file-of-qrels-that-it-refuses.md)).

Amended on 2026-12-27 (#11270): `JsonLinesFile`, `readQrels` and `HfDatasetLayout` (now `MtebLayout`), which the text names as code of this package, are in [`@capricious/collections`](https://github.com/ezzabuzaid/capricious/tree/main/packages/collections#readme). `JsonLinesQrels` and `JsonLinesRun` stay in `./ranking`, and decisions 1 to 4 hold ([ranking ADR 0030](./0030-evals-holds-judgments-runs-and-measures-and-no-test-collection.md)).

Amended on 2026-12-27 (#11495): an id that is the empty string is a `RefusedDataError` that names its line, in the qrels and in a run. `stringify` cannot write one, since a `Qrels` and a `Run` hold none ([ranking ADR 0029](./0029-an-id-is-never-the-empty-string.md)).

Superseded in part on 2026-12-27 (#11270, #9045) for decision 5 and the second place that reads an MTEB row. A host builds `Qrels` from rows with `QrelsBuilder`, which `JsonLinesQrels.parse` and `readQrels` both use; `Judgments` stays private. The type of the keys is `QrelsKeys` ([ranking ADR 0028](./0028-qrels-are-also-built-row-by-row-and-a-layout-names-the-file-of-qrels-that-it-refuses.md)).

Amended 2026-12-27 (#11270): `textRows` is in `src/ranking/json-lines-rows.ts`, with `parseRow`.

Status: Accepted 2026-12-17 (backlog #8963).

Amended 2026-12-25 (#10865): a refusal of what a file holds is a `RefusedDataError`; the checks of an argument keep their class.

Decision-makers: the zukhruf session that closed the gaps of agent-plugin #8963, from the sources of the leaders below. Ezz's rule decided where the code goes: a gap of a package is fixed in the package, never around it in a host.

agent-plugin's optimize skill scores the stored runs of an eval with `./ranking` (#8963). Its eval writes the grades as JSON Lines, `{"query": "q1", "ref": "doc-7", "grade": 2}`, and a run as JSON Lines, one record for each query, `{"query": "q1", "top": [{"ref": "doc-7", "score": 0.93}]}`. `./ranking` read TREC qrels and runs, BEIR's qrels TSV and ranx's qrels JSON (ranking ADRs 0007, 0008 and 0010), and read MTEB's JSON Lines qrels rows only inside `HfDatasetLayout` (`readQrels` of `src/ranking/hf-qrels.ts`). So the skill parsed each JSON Lines file itself, in `ranking-files.ts`: its own line reader, its own id and grade checks, and its own refusal of a pair graded twice.

| Leader       | Qrels as rows                                                                                                                       | A run                                                                                                                     | Source                                                                          |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| MTEB 2.26.28 | A Hugging Face split, a row `{ query-id, corpus-id, score }` for each grade; an id cast to a string, the score to an int            | Not read; `{ query: { document: score } }` in memory                                                                      | `mteb/abstasks/retrieval_dataset_loaders.py:187-223`                            |
| ranx 0.3.21  | `Qrels.from_df(df, q_id_col="q_id", doc_id_col="doc_id", score_col="score")`: the caller names each column, with a default for each | `Run.from_df` with the same columns; `Run.from_file` reads JSON `{ query: { document: score } }`, TREC, gzipped TREC, LZ4 | `ranx/data_structures/qrels.py:277-289`; `ranx/data_structures/run.py:261-294`  |
| BEIR 2.2.0   | The TSV of `qrels/<split>.tsv`; the Hugging Face loader reads MTEB's rows                                                           | Not read; `{ query: { document: score } }` in memory                                                                      | `beir/datasets/data_loader.py:120-133`; `beir/datasets/data_loader_hf.py:77-85` |
| trec_eval    | TREC qrels lines                                                                                                                    | TREC run lines                                                                                                            | ranking ADR 0007                                                                |

Two facts follow. A grade as a row of JSON Lines has a standard, MTEB's keys, and ranx lets the caller name the columns of its rows. No leader read here keeps a run as JSON Lines: each keeps it as TREC lines or as one JSON object of queries. A run with a record for each query is what an eval harness writes, one record for each case, so its keys are the host's.

## Decision

`./ranking` exports two formats, `JsonLinesQrels implements QrelsFormat` and `JsonLinesRun implements RunFormat`, with `parse` and `stringify` as the other formats have (ranking ADR 0013).

1. **`new JsonLinesQrels(keys?)` reads a JSON object on each line, one grade a line.** The keys are `{ query, document, grade }`, and each defaults to MTEB's, `query-id`, `corpus-id` and `score`; a host names only the keys that differ, as ranx's `from_df` names only the columns that differ. A line is read as MTEB reads a row: an id that is a number is its string, and a grade is a whole number or its string ("1", as mteb/scifact writes it). The grade checks are those of every qrels format of the package (`Judgments`): a grade that is not a whole number is a `TypeError`, a pair graded twice is a `RangeError` (pytrec_eval), and text with no line is a `RangeError`. `stringify` writes a line for each grade in the order of the qrels, the grade a JSON number.
2. **`new JsonLinesRun(keys)` reads a JSON object on each line, one query a line with its list of scored documents.** The keys are `{ query, documents, document, score }`, and the host names all four: the package invents no names for a file that no leader writes. The documents are ranked by their scores, as trec_eval ranks them, not by their place in the list. The caller names the run, as `TrecRun.parse(text, { name })` does. A list with no entry is a query that the run answered with no document: a TREC run cannot hold it, so the run leaves it out, and trec_eval's `-c` scores it as a query that the run lacks, 0 (ranking ADR 0016). A query listed twice, a document listed twice for one query and a score that is not finite (JSON.parse reads `1e400` as Infinity) are each a `RangeError`; a field of another type is a `TypeError`. `stringify` writes a line for each query of the run, its documents in trec_eval's order.
3. **Both read JSON Lines as `JsonLinesFile` reads a file.** A newline ends the last line and starts no line of its own; any other line that is not a JSON object is a `SyntaxError` or a `TypeError`, a blank line too, as BEIR's `json.loads` of each line refuses it. Each error names its line. The other fields of a line are ignored, as the layouts ignore `metadata`. The two share `textRows` of `src/ranking/json-lines-file.ts`, beside the reader of a file.
4. **A key that two roles take is a `RangeError`** when the format is built: two roles of a grade, two roles of a run's line, or two roles of an entry of its list. A run's line and an entry are other objects, so `query` and `document` may share a key, such as `id`.
5. **`Judgments` stays private.** A host that reads grades now gives its text to a format; the checks of a grade are a fact of each format of the package, not a part of the API that a host builds with.

## Considered Options

- **One `JsonLines` format with a key map for both files, as the skill's `--field ROLE=KEY` has.** Qrels and a run are other files with other roles, and `QrelsFormat` and `RunFormat` are other interfaces.
- **Defaults for the keys of a run.** No leader names them. The skill's `top` and `ref` are its own; a default would make one host's names the package's.
- **ranx's run JSON, `{ query: { document: score } }`, in place of JSON Lines.** It is the run file of ranx, and no consumer of the package asks for it now. The skill writes a record for each query. Wait for a consumer of ranx's run JSON.
- **A run that refuses a list with no entry, as `new Run` refuses a query with no documents.** The record of a query that a system answered with nothing is a real record of an eval, and trec_eval scores it the same as a query that the run lacks.
- **Moving `readQrels` of `hf-qrels.ts` onto `JsonLinesQrels`.** It reads rows of parquet and of JSON Lines files through `RowFile`, and its loop reads a row as `JsonLinesQrels.parse` does. It was under another change when this one was made; see Consequences.

## Consequences

- agent-plugin's optimize skill deletes `JsonLinesGrades`, `JsonLinesRun`, `rows` and `id` of `scripts/ranking-files.ts`, and reads with `new JsonLinesQrels({ query, document, grade })` and `new JsonLinesRun({ query, documents, document, score })` of its `--field` keys.
- The reading of one MTEB qrels row, the score check and `Judgments.add` with `row.id` of each id, now has two places: `readQrels` of `src/ranking/hf-qrels.ts` and `JsonLinesQrels.parse`. A third place moves it into one function that both call; the copy is recorded in [docs/copied-code.md](../../copied-code.md).
- `stringify` of a run writes each score with `JSON.stringify`, which writes the shortest text that reads back to the same double, so a round trip keeps each score to the bit.

## Confirmation

- `src/ranking/json-lines.test.ts`: MTEB's rows with a number id, a string grade, a CRLF line, `0.0` and an ignored field; the host's keys with the default of a key left out; the exact text of `stringify` and the round trip of each format, an id with white space too; a run ranked by score with the tie of the greater id, a number id and `-1e-7`; a list with no entry left out; text with no line; and each refusal with its error class and its line: a line that is not JSON, a blank line, a list, a missing id, a grade of 1.5 and `true`, a pair graded twice, no line, a query listed twice, a list that is an object, an entry that is not an object, an entry with no id, a string score, `1e400`, a document listed twice, and a key that two roles take.
- The sources in the table, read on 2026-12-17: MTEB 2.26.28 and BEIR 2.2.0 from the packages of the MTEB golden test (ranking ADR 0001), and ranx 0.3.21 from the same environment.
