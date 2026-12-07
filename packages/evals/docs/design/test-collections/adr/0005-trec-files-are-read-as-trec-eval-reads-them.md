# TREC files are read as trec_eval reads them

Status: Proposed 2026-12-07 (backlog #7501), for Ezz's review.

trec_eval owns the format (`get_qrels.c:15-23`, `get_trec_results.c:17-32` and `:371-425`, commit 5a3423c): fields split on any white space; qrels `query iter document rel`, rel a long; run `query iter document rank sim run_id`, the rank ignored, documents ordered by sim (ties by document), extra fields ignored, a document twice for a query refused. ir_measures (`util.py:280-310`), ranx (`run.py:282-285`, `qrels.py:269-272`) and pytrec_eval (`__init__.py:19-40`) split on any white space too. BEIR's `load_runfile` (`util.py:151`) and memory-curator's `readRun` (`data.ts:153`) split on one space; the survey's probe shows that a line written with two spaces or a tab then reads wrong and does not throw.

## Decision

- Readers split each non-blank line on any white space and strip CR. Qrels take fields 1, 3, 4 (the grade a whole number, negative kept); runs take fields 1, 3, 5 (the score a double) and ignore the rank and the tag. A pair twice is a `RangeError`.
- A run keeps the file's documents with their scores and leaves the order to `RankingComparer`, which already applies trec_eval 10.0's order ([ranking ADR 0002](../../../adr/ranking/0002-ranking-orders-scored-ids-by-the-exact-score-as-trec-eval-10-does.md)).
- Writers write `query 0 document grade` and `query Q0 document rank score tag` with single spaces, documents best first, rank = place + 1 (ranx and memory-curator; BEIR writes 0, trec_eval ignores it either way). An id or tag with white space is a `RangeError`.

## Considered Options

- **Split on one space (BEIR, memory-curator).** Reads mis-spaced files silently wrong.
- **Order by the rank column (retrieval-eval).** trec_eval ignores the rank; a run sorted by rank and by score can disagree.
- **Any white space, order by score.** This option is proposed.

## Consequences

- memory-curator's runs (6 single-space fields on every line, survey probe) read unchanged.
- Open: whether trec_eval's `str_to_double` reads JavaScript's exponent form (`1e-7`); a golden test with trec_eval 10.0 settles it before the release.
