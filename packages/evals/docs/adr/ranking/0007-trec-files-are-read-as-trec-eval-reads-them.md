# TREC files are read as trec_eval reads them

Amended on 2026-12-27 (#11544) for decision 4: a grade is a safe integer, a whole number from -9007199254740991 to 9007199254740991 (`Number.isSafeInteger`). This holds for `TrecQrels`, `BeirQrels`, `JsonQrels`, `JsonLinesQrels` and `QrelsBuilder`, for `new Qrels` and for `new QrelsCase`, and a refusal names the bound: `line 1: the grade of "d" is a whole number from -9007199254740991 to 9007199254740991, not "1e+21"`. Before, a grade had no bound. `JsonQrels` read back a grade of 1e21, while the other three formats refused the `1e+21` that they had written, and all four read `9007199254740993` as 9007199254740992. trec_eval, pytrec_eval, ranx and MTEB hold a grade in an integer of a fixed width: 64 bits in trec_eval (`strtol` into a `long`, `input_utils.c:18-36`), pytrec_eval (`PyLong_AsLong`, `pytrec_eval.cpp:245-251`) and ranx (`int64`, `qrels.py:66`, `:82`), and 32 bits in MTEB (`retrieval_dataset_loaders.py:205-213`). The TSV reader of BEIR takes a Python `int`, which has no width (`data_loader.py:129`). The safe integers are the part of the 64 bits that a JavaScript number holds with no rounding. A grade of 1e21 cannot be written for trec_eval: trec_eval 10.0-rc4 reads the text `1e+21` as the grade 1, with a warning and exit code 0, and refuses its 22 digits as out of range. A negative grade stays legal. The cost: a grade from 2^53 to 2^63 - 1, which trec_eval, ranx and BEIR read, is refused, and `JsonLinesQrels` can still write a grade from 2^31 that MTEB cannot load. Ezz chose the safe integers on 2026-12-27. The option that lost: every whole number that a double holds.

Superseded in part on 2026-12-14 (#8269) for decision 6, the name of a run. The caller gives the name, `new TrecRun().parse(text, { name })`, as ranx's `Run.from_file(path, name=...)` does, since a run that answered no query is a file with no line and so no name. A line whose name is another is a `RangeError` that names both: such a file is inconsistent, and no name in it is the run's. Ezz chose this on 2026-12-14 ([ranking ADR 0009](./0009-a-trec-run-is-a-run-and-the-cores-scorecard-run-takes-another-name.md)).

Superseded in part on 2026-12-11 (#7891) for the API shape: `Qrels.fromTrec` and `Run.fromTrec` become the format objects `new TrecQrels().parse(text)` and `new TrecRun().parse(text)`, and `toTrec` becomes their `stringify`. How a TREC file is read stays as this record says ([ranking ADR 0013](./0013-a-layout-reads-and-writes-a-test-collection-and-a-format-parses-and-stringifies-one-file.md)).

Status: Accepted 2026-12-10 by Ezz ("Build it", backlog #7501).

Amended 2026-12-25 (#10865): a refusal of what a file holds is a `RefusedDataError`; the checks of an argument keep their class.

Decision-makers: the zukhruf session 0271221c, from the sources of the leaders below. No split is left for Ezz.

trec_eval owns the two TREC formats (usnistgov/trec_eval@5a3423cf, the main branch):

- A **qrels** line is `qid iter docno rel`. The fields are split on any white space. `iter` is ignored. `rel` is a whole number (`strtol` with a full-string check), and a negative `rel` is unjudged. A line with more or fewer than 4 fields is "Malformed" (`get_qrels.c:15-23`, `:262-275`; `input_utils.c:18-35`).
- A **run** line is `qid iter docno rank sim run_id`. The rank is ignored. The documents are ordered by `sim`, a double read by `strtod`, and ties are broken by `docno`. Fields after `run_id` are ignored. The `run_id` of the last line is kept, with no check that the lines agree (`get_trec_results.c:17-31`, `:288`).
- Both readers skip blank lines and lines that start with `#`, and both refuse a file with no line ("No judgments", "No results"; `get_qrels.c:109-117`, `:125-137`; `get_trec_results.c:249-256`, `:276`, `:299-301`).
- A document listed twice for one query of a run is refused ("duplicate docs", `form_res_rels.c:132-137`). A qrels pair listed twice is kept twice (`get_qrels.c:202-207`).

The other leaders: pytrec_eval 0.5.11 (`py/__init__.py:41-47`, `:70-76`), ranx 0.3.21 (`run.py:282-287`, `qrels.py:269-272`) and ir_measures 0.4.3 (`util.py:229-247`, `:275-310`) split on any white space too. pytrec_eval refuses a duplicate document in a run and a duplicate pair in qrels with `assert`. BEIR's `load_runfile` (`util.py:151`) and memory-curator's `readRun` (`data.ts:153`) split on one space, so a line written with two spaces or a tab reads wrong and does not throw (device survey probe, 2026-12-07).

## Decision

Read:

1. Split each line on any white space, and strip a CR. Skip a blank line and a line that starts with `#`.
2. A qrels line has exactly 4 fields: the query, the iteration, the document and the grade. The iteration is dropped.
3. A run line has 6 fields or more: the query, the iteration, the document, the rank, the score and the name. The iteration and the rank are dropped. A field after the name is ignored, as trec_eval does.
4. The grade is a whole number, and a negative grade stays. A grade that is not a whole number is the `TypeError` that `QrelsCase` throws (`src/ranking/qrels-case.ts:32-36`). One class, for every reader and the constructor.
5. The score is a finite decimal number: an optional sign, digits with an optional fraction, and an optional exponent. Both trec_eval's `strtod` and Python's `float()`, the reader of pytrec_eval, ranx and ir_measures, read this form whole and to the same double. `1e-7` is a score: `strtod` reads the exponent form (`input_utils.c:46-76`), so JavaScript's `String(1e-7)` writes a score that trec_eval reads. Any other text is a `RangeError`: `inf`, `nan`, a number that overflows to infinity, and the forms that only one of the two reads, such as hex (`0x10`: `strtod` reads 16, `float()` refuses it) and underscores (`1_000`: `float()` reads 1000, `strtod` reads 1).
6. The name of the run is the name of the last line, as trec_eval keeps it. A file whose lines have other names is not refused: no leader refuses it.
7. A pair listed twice in qrels is a `RangeError`, as pytrec_eval refuses it. A document listed twice for one query of a run is a `RangeError`, as trec_eval and pytrec_eval refuse it.
8. A file with no line is a `RangeError`, as trec_eval refuses it.

Order:

9. A run is ordered by **trec_eval's order**: the score from the highest, then the greater document id by code points (`form_res_rels.c`; [ranking ADR 0002](./0002-ranking-orders-scored-ids-by-the-exact-score-as-trec-eval-10-does.md)). One function of `./ranking`, `inTrecOrder` (`src/ranking/scored-document.ts`), holds this rule, and the package does not export it. `RankingComparer`, `run.ranked(query)` and `run.toTrec()` call it. retrieval-eval's `RunFile.write` (`packages/run/src/run-file.ts:18-22`) holds a second copy today, and it goes away when retrieval-eval writes with `run.toTrec()`.

Write:

10. Qrels lines are `query 0 document grade`. Run lines are `query Q0 document rank score name`, in trec_eval's order, with the rank = place + 1. One space separates the fields, and each line ends with a newline. The iteration column is written as `0` in qrels and `Q0` in runs: trec_eval, pytrec_eval and ranx drop it, and ranx and BEIR write these values (`qrels.py:212`, `run.py:219`).
11. An id that holds white space is a `RangeError` when a TREC writer meets it: no TREC reader could read it back. A run name that is empty or holds white space is a `RangeError` when the `Run` is built.
12. The writer takes scored documents only. trec_eval needs a `sim` on each line. No leader writes a run from an order alone, so a host that has only an order gives the scores itself.

## Considered Options

- **Split on one space (BEIR's `load_runfile`, memory-curator).** A mis-spaced file reads wrong and does not throw.
- **Order by the rank column (npm `retrieval-eval` 0.1.1).** trec_eval ignores the rank. A run ordered by rank and the same run ordered by score can disagree.
- **Exactly 6 run fields (pytrec_eval, ranx, ir_measures fail on unpacking).** trec_eval owns the format and ignores the extra fields.
- **The name of the first line (ranx, `run.py:284-287`).** trec_eval owns the format and keeps the last.
- **Refuse a file whose lines have other names.** No leader does it.
- **Keep a duplicate qrels pair (trec_eval) or overwrite it (BEIR, ranx, ir_measures).** Two grades for one pair is a judging error. pytrec_eval's refusal is the only rule that shows it.
- **Keep the iteration column (ir_measures `Qrel.iteration`, ir_datasets `TrecQrel.iteration`).** trec_eval, pytrec_eval and ranx drop it, and no measure of `./ranking` reads it.
- **Make up scores from the order (npm `retrieval-eval` writes `length - index`).** The package would invent data that the file then shows as the system's scores.
- **Any white space, order by score, trec_eval's rules.** This option is chosen.

## Consequences

- memory-curator's runs (6 single-space fields on each line, device survey probe) read unchanged.
- trec_eval's main branch reads `inf` as a `sim` (`str_to_double(sim_str, TRUE, …)`, `get_trec_results.c:288`) and reads a score such as `1.5x` as 1.5 with a warning ("partially read", `input_utils.c:76-78`). This reader refuses both, because `RankingComparer` reads finite scores only and a score that trec_eval reads in part is a file error. No copy writes either.
- trec_eval's main branch refuses a qrels pair listed twice when it scores the query ("duplicate docs", `form_res_rels.c:141-151`), although `get_qrels.c` reads it: rule 7 agrees with it there too.
- A `Run` refuses a query with no documents: a TREC file cannot hold it, so a write and a read would lose it.
- The open point of the first draft (does trec_eval read `1e-7`) is closed by the source, and the golden test below proves it on the binary.

## Confirmation

- `src/ranking/run.golden.test.ts` reads `src/fixtures/test-collections/inputs/run.txt` (a byte order mark, tabs, runs of spaces, CRLF, `#` and blank lines, a seventh field, `1e-7`, `+3`, `.25`, ties, `café` beside `cafe`, two names) and the run that `Run.toTrec` writes from it, and each gives the order, the count and the name that trec_eval at 5a3423cf gives (its `recip_rank` against a qrels that judges one document at a time, its `num_ret` and its `runid`). pytrec_eval 0.5.11's `parse_run` and ranx 0.3.21's `Run.from_file` read the written run to the same scores, and ranx to the same name. `generate.py` beside the fixture builds trec_eval from its pinned archive and makes `expected.json`.
- `src/ranking/qrels.golden.test.ts` does the same for qrels (part A).
- Each rule above has a test through the public surface: two spaces and a tab, CRLF, a `#` line, 7 run fields, a grade of `1.5` (`TypeError`), a pair twice and a document twice (`RangeError`), an empty file, two names (the last wins).
