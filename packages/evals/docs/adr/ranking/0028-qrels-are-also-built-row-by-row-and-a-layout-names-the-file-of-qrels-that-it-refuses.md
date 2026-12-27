# Qrels are also built row by row, and a layout names the file of qrels that it refuses

Amended on 2026-12-27 (#11536) for decision 3: an empty key is a `RangeError` too, when the format is built: `The query key of the JSON Lines qrels is a non-empty string, not ""`. This holds for `JsonLinesQrels`, `QrelsBuilder` and `JsonLinesRun`. Before, a file with no such key had its first row refused with a text that named a field with no name, and a file with the key `""` was read. The leading tools split, so Ezz chose, on 2026-12-27, to refuse at the constructor. JSON (RFC 8259, section 4), pandas, pyarrow, Polars, ranx and ir_datasets accept the key `""`. DuckDB (`names` of `read_csv`) and `datasets` (`rename_column`) refuse an empty name that a caller gives. The cost: a file whose key is `""` is read only after the host renames that key. Only the empty string is refused, so a key of spaces stays a key, as [ranking ADR 0029](./0029-an-id-is-never-the-empty-string.md), decision 7, keeps an id with white space.

Amended on 2026-12-27 (#11270): the layouts and their readers, which the text names as code of this package, are in [`@capricious/collections`](https://github.com/ezzabuzaid/capricious/tree/main/packages/collections#readme), which follows this decision: `HfDatasetLayout` (now `MtebLayout`), `BeirLayout`, `JsonQrelsLayout`, `CollectionFiles`, `readQrels`, `JsonLinesFile` and `ParquetFile`, with `Topics`, `TopicsWithQrels`, `TestCollection`, `TextQuery` and their tests. The copy ledger of that package has the pair of `readQrels` and `CollectionFiles`, and the ledger here has it no more. `QrelsBuilder`, `Row`, `parseRow` and the shape of a refusal stay in `./ranking` ([ranking ADR 0030](./0030-evals-holds-judgments-runs-and-measures-and-no-test-collection.md)).

Status: Accepted 2026-12-27 (backlog #11270, #9045). It changes [ranking ADR 0024](./0024-qrels-and-a-run-are-also-json-lines-under-the-keys-a-host-names.md), decision 5, in part, [ranking ADR 0010](./0010-qrels-on-disk-are-ranxs-qrels-json.md) for the message of a refused `qrels.json`, and [ranking ADR 0019](./0019-a-query-is-a-string-or-a-hosts-record-and-a-query-format-reads-and-writes-its-row.md), decision 6, for the start of a message.

Decision-makers: the zukhruf session of #11270, on the shape of the builder and of the messages, from the facts below. Ezz, on the export: to "evals gets four public names, so capricious copies no rule: Row, parseRow, isJudged, QrelsBuilder. Go?" he answered "All four (Recommended)" (2026-12-26).

A qrels row of MTEB is `{ query-id, corpus-id, score }`. Two places read one, with the same checks: `readQrels` of `src/ranking/hf-qrels.ts`, for the JSON Lines and Parquet files of a Hugging Face dataset, and `JsonLinesQrels.parse`, for a text (#9045). `readQrels` moves to another repository with the layouts (#11270). There it cannot import `Judgments`, the private class that checks the grades, and a copy of the checks in that repository could grade a pair that this package refuses.

Ranking ADR 0024 kept `Judgments` private because a host gives its text to a format. A Parquet file has rows and no text, so no format can read it.

A second fact is about the messages. They had several shapes. A refused row was `Line 1 of qrels.jsonl: …`, a refused line of a text was `Line 2 of BEIR's qrels TSV: …`, and most refusals of a qrels file by `JsonQrelsLayout` or `BeirLayout`, such as "Qrels hold one query or more, not none", did not say which file to mend. A `QrelsFormat` gets a text and knows no file, so it wrote a name of its own, such as `the JSON Lines qrels`, in the place of the file.

What the leading tools write, from their sources and from runs on broken files (2026-12-27):

- **The order is the file, the place and the reason.** The [GNU standard](https://github.com/coreutils/gnulib/blob/8682727b796eb810e023bcdbe9a92f3ae6089952/doc/standards.texi) says so, and gofmt, rustc, sqlite3 and bash do it.
- **The reason starts in lower case and has no final period.** GNU asks for it after a file name, and [Go](https://go.dev/wiki/CodeReviewComments) asks for error strings with no capital, since they are printed inside other text.
- **The leaders split on the separator.** GNU, the compilers and sqlite3 write `file:N:`. bash writes `file: line N:`. Of the readers of data, the csv reader of Go and DuckDB say `line N`, and Arrow, Miller and ClickHouse say `row N`.
- **A parser of data knows no file.** The csv reader of Go, the `json` of Python and jq name no file. The caller that opened the file adds the name.

## Decision

1. **`new QrelsBuilder(keys?)` builds `Qrels` from rows.** `add(row)` reads the three columns of a `Row` and checks the grade, and `build()` gives the `Qrels`. `JsonLinesQrels.parse` and `readQrels` both use it, so one place reads a row.
2. **A grade is a whole number: a number, its string or a bigint.** A bigint is what a Parquet `INT64` gives. Digits beyond the doubles are refused at their row, and a refusal shows the grade as the row holds it: `1.5` for a number and `"1.5"` for a string. Each refusal of a row shows a bigint as its digits, `text is a string, not 7`, since `"7"` would show a string.
3. **The names of the columns are `QrelsKeys`,** each with MTEB's name as its default. It takes the place of `JsonLinesQrelsKeys`, since it now also names the columns of a row. A key that two roles take is a `RangeError`.
4. **`Judgments` stays private.** The TREC and BEIR formats give it the fields of a text line, which has no names and so is no `Row`.
5. **Each refusal of a file of a test collection, a run or scores has one shape.** A refused line is `<file>: line N: <reason>`, a refused row of a Parquet file is `<file>: row N: <reason>`, and a refused file is `<file>: <reason>`. N counts from 1. `qrels.json` is one JSON object with no line to name, so a refused grade names its query too: `qrels.json: the grade of "d1" for the query "q2" is a whole number, not 1.5`. `new Qrels(grades)` has no line either, and refuses a grade in the same words. The reason starts in lower case and has no final period. Parts that a host gives to `Topics`, `TopicsWithQrels` or `TestCollection` and that do not agree are of no one file, so their refusal is the reason alone: `a test collection holds one query or more, not none`. A layout that finds a judged query with no text knows both files and names them: `qrels.json: the qrels judge the query "q9", which queries.jsonl lacks`.
6. **One place writes each part.** The code that splits a text names the line, and the code that opened the file puts `<file>: ` before it. `JsonLinesFile` and `ParquetFile` do both, so the `where` of their rows is `corpus.jsonl: line 2` or `corpus.parquet: row 2`. `CollectionFiles.read` puts the name of the qrels file before a refusal of its format. The `cause` stays that of the refusal, so text that is not JSON still has the `SyntaxError` as its `cause`.
7. **The `parse` of a format takes no name of its source.** Its refusal is `line N: <reason>` or `<reason>`, and it writes no name in the place of the file. This also holds for `parse` of a run, of the `-q` scores, of a verdicts file and of a decision file. The reason for the last two is `not JSON: …` or starts with the JSON path, such as `$.test is an object, not []`. It settles the proposal of #9379 that `parse` takes the source. The open half of #9379 is that each host puts the file before a refusal by hand.
8. **`QrelsBuilder` takes no file.** `build()` with no row says `the qrels hold one query or more, not none`, the words of `new Qrels(new Map())`, and `readQrels`, which knows the files, puts their names before it.

## Considered Options

- **One call over all rows, `qrelsFrom(rows)`.** `JsonLinesQrels.parse` is synchronous, as each `QrelsFormat` is, and the Parquet reader is not. The call would need two forms, one for an `Iterable` and one for an `AsyncIterable`. The builder takes one row at a time, so one form serves both.
- **Export `Judgments`.** It takes the query, the document and the grade as strings. Each reader of rows would still check the type of the grade and cast the ids, which is the part that had two places.
- **Wait for a third place, as the copy ledger said.** The two places were in one package. After the move they would be in two repositories, and the private class would block the second one.
- **`file:N: <reason>`, the shape of GNU and the compilers.** It is the only written standard for the separator. But a Parquet row is no line, so `corpus.parquet:2:` would give a line that is not there, or a row would need a second shape. And a format that got only a text cannot write it: with no file, only `2:` is left.
- **`parse(text, { source })`, a format that takes the name of its file.** Each format would then write the name into each of its messages, and a host that parses a text with no file would have to make a name up. The parsers of data above take no name.
- **`new QrelsBuilder(file, keys?)`.** The name was used only for the refusal of no row, since a row names its file already. `JsonLinesQrels.parse` has no file and had to make a name up.
- **The refusal of the format as the `cause`.** Its message is already whole in the new one. The `SyntaxError` would become the cause of the cause, and a caller who reads `cause` would break.

## Consequences

- `HfDatasetLayout` reads its qrels with public names of `./ranking` only, so its reader can leave the package.
- The messages change, and the classes, the causes and the refused inputs do not, but for one cause: a query text that is a Parquet `INT64` has the `RefusedDataError` of `TextQuery` as its cause, in place of a `TypeError` of `JSON.stringify`. `Line 1 of qrels.jsonl: the grade of "d1" is a whole number, not "high"` is now `qrels.jsonl: line 1: the grade of "d1" is a whole number, not "high"`, and `qrels.json is not JSON: …` is `qrels.json: not JSON: …`. A host that reads a message by its old text must follow. A host that reads the class and the `cause` does not.
- A host that parses a text of a file puts the file before the message: `` `${path}: ${error.message}` ``.
- A line that a corpus reads again by its place is `corpus.jsonl: line at byte 31: …`. The corpus keeps the byte offset of a line and not its number (ranking ADR 0022).
- Two kinds of refusal keep words that another author wrote. A card that `@zukhruf/hugging-face` refuses, or a path of it that matches no file, has the words of that package. The reason for a query that a `QueryFormat` of a host refuses is the message of the host.
- `readQrels` and `CollectionFiles.read` both put the name before a refusal. That is the second place of this knowledge in the package, so it stays a copy with an entry in [copied-code.md](../../copied-code.md).
- The shape of the builder is the package's own. The pattern is Builder (Gamma et al., _Design Patterns_, 1994), and the names of the columns as parameters are those of `Qrels.from_df` of ranx 0.3.21 (`ranx/data_structures/qrels.py:277-289`).

## Confirmation

- `src/ranking/qrels-builder.test.ts`: a grade as a number, a number below 0, a string and a bigint; ids as a string, a number and a bigint; the keys of the caller; one key for each two of the three roles; each refusal of a row with its whole message, also a string and a bigint of 309 digits; and no row at all.
- `src/ranking/refused-data.test.ts`: a folder of each layout with a broken qrels file, with the whole message, the `SyntaxError` as the `cause` of a `qrels.json` that is not JSON, and no `cause` where the refusal has none.
- `src/ranking/hf-dataset-layout-files.test.ts`: a split whose qrels are in two files gives the grades of both, a pair graded in both names the row of the second file, and two files with no row are both named.
- `src/ranking/json-verdicts.test.ts`, `json-decision.test.ts`, `topics.test.ts`, `topics-with-qrels.test.ts` and `test-collection.test.ts`: the refusals that start with a JSON path, and those of parts that do not agree.
- `src/ranking/row.test.ts`: each refusal of `parseRow` with its whole message.
- `src/ranking/query-format.test.ts`: a query text that is a Parquet `INT64`.
- `src/ranking/json-lines.test.ts`, `run.test.ts`, `trec-res.test.ts` and `qrels.test.ts`: the refusals of a format start with the line and name no file.
