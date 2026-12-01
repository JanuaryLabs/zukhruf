# Ranking orders scored ids by the exact score, as trec_eval 10.0 does

Status: Accepted 2026-11-30 (backlog #6736).

On 2026-12-01 (#6830) MTEB 2.26.28 became a second reference implementation of `./ranking`, beside pytrec_eval built against trec_eval 10.0: `src/ranking/fixtures/mteb/generate.py` runs MTEB's own functions (`_filter_queries_without_positives`, `SearchEncoderWrapper.search` with `top_ranked`, `RetrievalEvaluator.evaluate`, `make_score_dict`) on 10 cases, and `src/ranking/mteb.golden.test.ts` compares `./ranking` with them. Its case "two scores that are one float32 and two doubles" shows the split this ADR names inside one MTEB score dict: `precision_at_1` is 0 (pytrec_eval's wheel ranks `b` first) and `mrr_at_1` is 1 (MTEB's own MRR ranks `a` first). The golden test asserts that `./ranking` gives on that case what MTEB gives when the two scores lie apart.

Decision-makers: Ezz chose the order on 2026-11-30 from two options that split the leaders ("trec_eval 10.0, exact" over "pytrec_eval 0.5.11, 32-bit"), with the rule "I don't really want 2 different numbers"; the session 063409fa, on the rest from the sources below.

[ADR 0001](./0001-ranking-follows-pytrec-eval-per-query-and-the-run-takes-the-mean-of-the-queries.md), decision 2, ranked scored ids by the score as a C float (`Math.fround`), as trec_eval 9.0.8 does, which the released wheels of pytrec_eval 0.5.11 build (`setup.py:9`). MTEB 2.26.28 takes `ndcg_cut`, `map_cut`, `recall`, `P` and `success` from pytrec_eval, so in that order, but computes MRR@k itself over the double scores, the greater document id first on a tie (`mteb/_evaluators/retrieval_metrics.py:38-42`; MTEB PR #5136 of 2026-08-13 aligned its tie rule to trec_eval's). So one MTEB run orders the documents of a query two ways, and #6112 would have kept MTEB's MRR@k in `@zukhruf/mteb` beside `ReciprocalRank`: two numbers for one measure name.

trec_eval, the reference, compares doubles since 10.0 (tag 2026-06-17, commit dc0c991c "Convert float to double": `trec_format.h:15` and `form_res_rels.c:35` hold `double sim;`), with the same tie rule (`form_res_rels.c:266-275`, `strcmp(p2->docno, p1->docno)`). The RR@k of ir_measures (its msmarco provider), ranx and BEIR compare doubles too, each with its own tie rule.

## Decision

`RankingComparer` ranks scored ids by the score as a double from the highest, then the greater id by code points: the order of trec_eval 10.0. Every measure of `./ranking` reads this one order, so a measure name has one number.

The golden fixture comes from pytrec_eval 0.5.11 built against trec_eval 10.0 (its `setup.py` builds the trec_eval sources of a local `trec_eval` folder), over the 44 cases of `src/ranking/fixtures/pytrec-eval/cases.json`, which this package now holds itself.

## Considered Options

- **The order of pytrec_eval 0.5.11 (C floats).** ndcg and the other measures equal MTEB's stored numbers on every input, but MRR@k differs from MTEB's own where two scores collide as float32, and the order is that of the reference's old release.
- **Both orders, as a Strategy.** Two numbers for one measure name, which Ezz rules out.
- **The order of trec_eval 10.0.** This option was selected.

## Consequences

- Where two scores of one query are distinct doubles but one float32, ndcg, map, recall, P and recip_rank can differ from the released wheels of pytrec_eval 0.5.11, and so from the numbers that MTEB stores: 222 of the 3,736 values of the golden queries, in 17 of the 44 cases, each a case with such a collision. Scores that are float32 values already rank the same in both orders; every similarity of `@zukhruf/mteb` is one (`cosSim` and `dotScore` return `Float32Array`).
- `@zukhruf/mteb` moves its MRR@k onto `ReciprocalRank` in #6112, so MRR and the other measures read one order.
- The generator downloads the release tarballs of trec_eval 10.0 and pytrec_eval 0.5.11, checks their sha256, and builds pytrec_eval with pip 26.3 and setuptools 84.2.1; its probe asserts that two scores that collide as float32 rank by their doubles.

## Confirmation

- `src/ranking/pytrec-eval.golden.test.ts`: the 44 cases (232 queries) against the 10.0 build; the ranking tests pass 92 of 92.
- Control: the probe of the generator gives `recip_rank` 0.5 on the released wheel (trec_eval 9.0.8) and 1.0 on the 10.0 build.
- Mutations, each caught: `Math.fround` restored in `RankingComparer` (18 tests fail: the 17 changed cases and the comparer test), and the tie rule reversed (35 tests fail).
