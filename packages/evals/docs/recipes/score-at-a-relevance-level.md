# Recipe: Score a ranked list at a relevance level

**Use case.** A test collection grades on a scale, such as TREC DL's 0 to 3. Its binary measures count a document as relevant only from a grade of 2: ir_datasets lists the official measures of `msmarco-passage/trec-dl-2019` as `nDCG@10`, `RR(rel=2)` and `AP(rel=2)`, and those of `msmarco-document-v2/trec-dl-2021` as `AP@100`, `nDCG@10`, `P@10` and `RR(rel=2)`, levels 1 and 2 in one list (`ir_datasets/docs/msmarco-passage.yaml:201`, `msmarco-document-v2.yaml:95`). A host that maps its grades to 0 and 1 itself loses nDCG's gains, so it keeps two qrels for one query, or mixes two scales in one qrels. Each binary measure of `./ranking` takes the level instead ([ranking ADR 0005](../adr/ranking/0005-a-binary-measure-reads-its-relevance-level-and-ndcg-reads-the-grade.md)).

**What you need.** The measures of `@zukhruf/evals/ranking` that read relevance as yes or no, each with its `relevanceLevel`, and `NormalizedDcg`, which reads the grade.

## The steps

1. Keep the raw grades in the `QrelsCase`. Do not map them to 0 and 1.
2. Give each binary measure the level its collection uses: `new ReciprocalRank({ relevanceLevel: 2 })`. A measure without one reads level 1, the default of trec_eval, pytrec_eval, ir_measures and ranx.
3. Give `NormalizedDcg` no level. Its gain is the grade, at every level, as trec_eval's is.
4. Put measures of different levels in one `ScorerSet`, under labels that name the level, as ir_measures writes them (`RR(rel=2)`).

## The program

It scores the list `a, b, c` against the qrels `{ a: 1, b: 2, c: 3 }` with each binary measure at level 2, and nDCG@3, and prints the value of each.

```ts title="score-at-level-2.ts"
import { Precision, Recall, type Scorer } from '@zukhruf/evals';
import {
  AveragePrecision,
  BinaryPreference,
  HitRate,
  InferredAveragePrecision,
  NormalizedDcg,
  QrelsCase,
  RankedMatches,
  type Ranking,
  RankingComparer,
  ReciprocalRank,
} from '@zukhruf/evals/ranking';

const ranking = new RankingComparer().compare(
  ['a', 'b', 'c'],
  new QrelsCase({
    expected: new Map([
      ['a', 1],
      ['b', 2],
      ['c', 3],
    ]),
    weight: 1,
  }),
);

const relevanceLevel = 2;
const measures: Record<string, Scorer<Ranking>> = {
  'RR(rel=2)': new ReciprocalRank({ relevanceLevel }),
  'P(rel=2)@1': new Precision(new RankedMatches({ k: 1, relevanceLevel })),
  'P(rel=2)@3': new Precision(new RankedMatches({ k: 3, relevanceLevel })),
  'R(rel=2)@1': new Recall(new RankedMatches({ k: 1, relevanceLevel })),
  'R(rel=2)@3': new Recall(new RankedMatches({ k: 3, relevanceLevel })),
  'Success(rel=2)@1': new HitRate({ k: 1, relevanceLevel }),
  'Success(rel=2)@3': new HitRate({ k: 3, relevanceLevel }),
  'AP(rel=2)': new AveragePrecision({ relevanceLevel }),
  'Bpref(rel=2)': new BinaryPreference({ relevanceLevel }),
  'infAP(rel=2)': new InferredAveragePrecision({ relevanceLevel }),
  'nDCG@3': new NormalizedDcg({ k: 3 }),
};

for (const [name, measure] of Object.entries(measures))
  console.log(`${name.padEnd(17)} ${measure.score(ranking).value.toFixed(4)}`);
```

Output:

```
RR(rel=2)         0.5000
P(rel=2)@1        0.0000
P(rel=2)@3        0.6667
R(rel=2)@1        0.0000
R(rel=2)@3        1.0000
Success(rel=2)@1  0.0000
Success(rel=2)@3  1.0000
AP(rel=2)         0.5833
Bpref(rel=2)      0.0000
infAP(rel=2)      0.5833
nDCG@3            0.7900
```

pytrec_eval 0.5.11 gives the same values at `relevance_level=2` for this query: `recip_rank` 0.5, `P_1` 0, `P_3` 0.6667, `recall_1` 0, `recall_3` 1, `success_1` 0, `success_3` 1, `map` 0.5833, `bpref` 0, `infAP` 0.5833 and `ndcg_cut_3` 0.79, the last also at level 1 (`src/ranking/measures.test.ts` asserts each of them).

## What the output shows

- At level 2, `a` (grade 1) is judged nonrelevant: R is 2 and bpref's N is 1. So the first relevant document is at rank 2 (RR 0.5), and bpref gives 0, as `a` ranks above both relevant documents. At level 1, the same list gives RR 1, P@1 1 and bpref 1.
- nDCG@3 is 0.7900 at levels 1 and 2. trec_eval's nDCG takes its gain from the grade (`m_ndcg_cut.c:72`, `gain = res_rels.results_rel_list[i]`) and its ideal from every grade above 0 (`m_ndcg_cut.c:91-99`, down to `cur_lvl == 0`). It never reads `relevance_level`.

## Things to know

- **A query with no positive depends on the measure.** A binary measure at level L reads "relevant" as "a grade of L or more". When the qrels hold no such grade, it gives a ratio with the whole 0 (P@k excepted: `Ratio(0, k)`), and `SampleAveraged({ whenEmpty })` says what the query is worth; `whenEmpty: 0` is trec_eval's rule. nDCG's whole is 0 only when the qrels hold no grade above 0. So at level 2, a query whose best grade is 1 gives RR, AP, recall, bpref and infAP the whole 0, and nDCG a real value.
- **The level counts grades, not documents a judge saw.** A grade below 0 stays unjudged at every level, and the condensed list of `judgedOnly` keeps every grade of 0 or more, so a grade-1 document stays in it as nonrelevant at level 2, as trec_eval's `-J` with `-l 2` gives (`form_res_rels.c:212-215`).
- **A level is a whole number of 1 or more.** Any other level is a `RangeError`, as pytrec_eval refuses a level below 1. A level above every grade of the qrels is legal: each binary measure gives the whole 0.
- **Labels name the level.** The package does not name a measure. Write the level in the label, as ir_measures does (`RR(rel=2)`), so a report cannot mix the levels of two runs unseen.
