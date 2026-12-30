# An id is never the empty string

Tests changed on 2026-12-30 (#11984): `empty-id.test.ts` no longer holds each constructor with an empty first id, `JsonQrels.parse`, `compareRuns` and `decideRuns`, the input of the writers, the id `0`, and the TREC writers. It keeps an empty id that is not the first entry, `BeirQrels.parse`, and an id that is one space. `trec-res.test.ts` keeps only the refusal of an empty query id. `json-lines.test.ts` and `refused-data.test.ts` hold no row with an empty id; `row.test.ts` and `qrels-builder.test.ts` do.

Amended on 2026-12-27 (#11270): `Topics`, `Pool`, `MemoryCorpus`, `Corpus`, `QueryFormat` and the layouts, which the text names as code of this package, are in [`@capricious/collections`](https://github.com/ezzabuzaid/capricious/tree/main/packages/collections#readme) with their tests. That package follows this decision, with a recorded copy of `emptyId` (#11561). So decision 5, and decision 2 for `new Topics`, `new Pool` and `new MemoryCorpus`, are about code there. Decisions 1, 3, 4, 6 and 7 hold here, for `Qrels`, `Run` and the formats ([ranking ADR 0030](./0030-evals-holds-judgments-runs-and-measures-and-no-test-collection.md)).

Status: Accepted 2026-12-27 (backlog #11495).

Decision-makers: Ezz, on the refusal of a row: to "A row whose id is the empty string is read today, with the id "". What should @zukhruf/evals do (#11495)?" he answered "Refuse it (Recommended)", over "Keep it, pin it" (2026-12-27). The zukhruf session of #11495, on the same rule for each object and on the classes and the words, from the facts below.

A row `{"_id": "", "text": "x"}` of `corpus.jsonl` was read as a document with the id `''`. No test and no document said whether that is an id. Nor did any constructor: `new Qrels`, `new Run` and `new MemoryCorpus` took `''` as given.

An empty id names nothing, and a TREC file cannot hold one. A rule for the rows alone would be half a rule: `JsonLinesQrels.stringify` would write the empty id of a `Qrels` that a host built, and `JsonLinesQrels.parse` would refuse that line.

What the leaders do with an empty id:

- **The readers of TREC files cannot read one.** trec_eval skips white space and reads up to the next one, so a line with a field too few is malformed (`get_qrels.c:230-281`, `get_trec_results.c:370-430`). `parse_qrel` of pytrec_eval, `Qrels.from_file` of ranx and `TrecQrels` of ir_datasets split the line on white space and take a fixed number of fields (`py/__init__.py:31-40`, `ranx/data_structures/qrels.py:271`, `ir_datasets/formats/trec.py:442-451`).
- **ir_datasets refuses an empty field of BEIR's TSV.** It splits the row on white space, so the row has 2 columns: `expected 3 columns, got 2` (`ir_datasets/datasets/beir.py:243-245`).
- **BEIR reads one.** `GenericDataLoader` takes the `_id` of a line as it is and the fields of a qrels row by their place, with no check (`beir/datasets/data_loader.py:109`, `:118`, `:129`). Python's `csv.reader` gives `['', 'd1', '1']` for the row `<TAB>d1<TAB>1`.
- **No rule was found in the others.** The JSON Lines readers of ir_datasets (`ir_datasets/formats/jsonl.py:31`) take an id as it is. The retrieval loader of mteb (`mteb/abstasks/retrieval_dataset_loaders.py:159-214`) casts it to a string, and pytrec_eval (`src/pytrec_eval.cpp:129-161`) checks that it is one. None tests for an empty one.

So no leader was found that gives the empty id a meaning. Where one is read, no check was made.

## Decision

1. **An id of a document or of a query is never the empty string, anywhere in `./ranking`.** Each part that takes ids refuses it where the id enters: at its construction or at a read. So no object of the package takes one there, and no writer gets one from such an object. What a host changes in its own map afterwards is the host's: `Pool` and `QrelsCase` keep the map that they are given, so an id that the host sets in it later shows in `pool.qrels` and `case.expected`.
2. **The class is the one that the part throws for its other faults.** `Row.id`, `new Qrels`, `new QrelsCase` and `new Topics` throw a `RefusedDataError`, and `new Run` and a ranked list throw a `RangeError`, as they did before. `new Pool` holds qrels and `new MemoryCorpus` holds the corpus of `Topics`, so they take the class of those two. `new RunScorecards` takes the `RangeError` with which `TrecRes.stringify` refuses the same scores.
3. **`emptyId` of `src/ranking/empty-id.ts` writes the sentence.** The part names the id, and the query of a document id where it knows the query: `a document id of the query "q1" of the qrels is a non-empty string, not ""`. `Row.id` has its own sentence, `_id is a non-empty string or a number, not ""`, since a row may also hold a number.
4. **A refusal in a text names its line.** `BeirQrels.parse` says `line 2: a query id is a non-empty string, not ""`. `qrels.json` has no line, so `JsonQrels.parse` gives the refusal of `new Qrels`.
5. **`Topics` asks the corpus `has('')`.** `Corpus` is an interface, so a host may give a class of its own, which no constructor of the package checked.
6. **`TrecRes.stringify` keeps its check.** `RunScores` is plain data, so an empty query, measure or run name can reach it. An empty id cannot reach `TrecQrels.stringify` or `TrecRun.stringify`. The check that the three share still refuses white space there.
7. **Only the empty string is refused.** The number `0` of a row is the id `"0"`. A string of white space only stays an id, which the TREC writers refuse.

## Considered Options

- **Keep the empty id, and pin it with a test.** It would be an id that BEIR's files can hold and TREC's cannot, and that names nothing.
- **Refuse it in the rows only.** The package could then write a file that it refuses to read.
- **A check in each writer.** A host would learn of the empty id when it writes, not where it made it, and a scorer would still take it.
- **An `Id` class in place of the string.** Each `Map` of the API would change its key to an object, and a `Map` compares objects by identity.

## Consequences

- A file with an empty id that was read before is now refused, and a host that builds a part with one gets an error.
- An answer of a system that lists an empty id is refused by `RankingComparer`, where it was an unjudged document.
- A `Corpus` of a host whose `has` is true for every string is refused by `Topics`.
- Two routes can still hand a writer an empty id, each a host that breaks a contract (backlog #11555):
  - A `QueryFormat` of a host whose `stringify` gives an `_id` still replaces the id of the row, against the contract of [ranking ADR 0019](./0019-a-query-is-a-string-or-a-hosts-record-and-a-query-format-reads-and-writes-its-row.md). No type and no check refuses it.
  - A `Corpus` of a host that gives an empty id in `for await` and denies it in `has` is not refused by `Topics`, and a layout writes that id. The next read refuses the file.

## Confirmation

- `src/ranking/empty-id.test.ts`: each constructor with an empty query id and an empty document id, with the class and the whole message; `BeirQrels.parse` and `JsonQrels.parse`; an empty id that is not the first entry; `compareRuns` and `decideRuns`; the input of the writers; and an id that is one space or `0`, which each writer but the TREC ones writes and its reader reads back (the TREC writers refuse the space).
- `src/ranking/row.test.ts`, `refused-data.test.ts`, `json-lines.test.ts`, `qrels-builder.test.ts` and `hf-dataset-layout-files.test.ts`: a row with an empty id, in JSON Lines and in Parquet.
- `src/ranking/corpus.test.ts`: a corpus whose file changed after the read, so that its row has an empty id.
- `src/ranking/trec-res.test.ts`: `TrecRes.stringify` refuses an empty run name, measure and query id.
- The sources of the leaders: BEIR ef83d293, ir_datasets 76d107e3, trec_eval 5a3423cf, pytrec_eval 0d8571ef, mteb c262bc2d and ranx 7363db0c, each the head of its default branch on 2026-12-27.
