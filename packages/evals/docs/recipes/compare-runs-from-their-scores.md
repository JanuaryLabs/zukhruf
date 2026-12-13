# Recipe: Compare runs from their per-query scores

**Use case.** You scored two retrieval systems and kept each run's per-query values in trec_eval's `-q` text. One has the higher mean nDCG@10: is it better, or is the difference luck from which queries the collection holds? A paired comparison answers it from the scores alone, with no new run of either system, and you keep its verdicts in a file that a later step reads back, such as the page of a report.

**What you need.** Each run's scores (`TrecRes` reads the `-q` text), the direction of each measure (its scorer's `higherIsBetter`), each run's unjudged@k, `RunComparison` and `JsonVerdicts` of `./ranking`, and a seeded random generator of `@zukhruf/random`.

## The steps

1. Read each run's scores with `new TrecRes().parse(text)`. Every run holds the same queries for each measure that you compare.
2. Build the comparison once with the resamples and the random index: `new RunComparison({ resamples, randomIndex })`.
3. Call `compare(declared, scores, measures, coverage)` with the design: one baseline and its changes, on a primary measure and its secondary measures, or every pair of the runs on each measure.
4. Write the result with `new JsonVerdicts().stringify(result)`, and read it back with `parse(text)`.

## The program

It compares a dense run with a BM25 run on 8 queries: nDCG@10 is the primary measure and MRR the secondary one, with the seed 42. It prints each verdict and checks that the verdicts text reads back to the same bytes.

```ts title="compare-runs-from-their-scores.ts"
import { JsonVerdicts, RunComparison, TrecRes } from '@zukhruf/evals/ranking';
import { defaultRng } from '@zukhruf/random';

// The per-query scores of two runs, as trec_eval -q or TrecRes.stringify wrote them.
const bm25 = new TrecRes().parse(`runid all bm25
nDCG@10 q1 0.2
nDCG@10 q2 0.3
nDCG@10 q3 0.1
nDCG@10 q4 0.5
nDCG@10 q5 0.4
nDCG@10 q6 0.2
nDCG@10 q7 0.3
nDCG@10 q8 0.6
MRR q1 0.5
MRR q2 0.25
MRR q3 0.5
MRR q4 1
MRR q5 0.5
MRR q6 0.2
MRR q7 0.25
MRR q8 1
`);
const dense = new TrecRes().parse(`runid all dense
nDCG@10 q1 0.5
nDCG@10 q2 0.6
nDCG@10 q3 0.4
nDCG@10 q4 0.7
nDCG@10 q5 0.6
nDCG@10 q6 0.5
nDCG@10 q7 0.6
nDCG@10 q8 0.8
MRR q1 1
MRR q2 0.5
MRR q3 0.5
MRR q4 1
MRR q5 1
MRR q6 0.5
MRR q7 0.5
MRR q8 1
`);

const test = { resamples: 1000, seed: 42 };
const generator = defaultRng(test.seed);
const result = new RunComparison({
  resamples: test.resamples,
  randomIndex: (n) => {
    const [index] = generator.integers(0, n, 1);
    if (index === undefined)
      throw new RangeError(`The generator gave no integer below ${n}`);
    return index;
  },
}).compare(
  {
    comparison: 'bm25-vs-dense',
    evaluation: 'toy',
    design: {
      kind: 'many-to-one',
      baseline: 'bm25',
      changes: ['dense'],
      primary: 'nDCG@10',
      secondaries: ['MRR'],
    },
    test,
  },
  [bm25, dense],
  { 'nDCG@10': { higherIsBetter: true }, MRR: { higherIsBetter: true } },
  { k: 10, unjudged: { bm25: 0, dense: 0.0125 } },
);

if ('verdicts' in result)
  for (const change of result.verdicts) {
    console.log(
      `${change.change} against ${change.baseline}: gate ${change.gate}`,
    );
    for (const score of [change.primary, ...change.secondaries])
      console.log(
        score.result === 'untested'
          ? `  ${score.verdict.name}: untested`
          : `  ${score.verdict.name}: ${score.result}, difference ${score.verdict.difference.observed.toFixed(4)}, p ${score.verdict.p.toFixed(4)}, adjusted p ${score.adjusted.toFixed(4)}`,
      );
  }

// The host writes this text to its verdicts file, and reads it back with parse.
const text = new JsonVerdicts().stringify(result);
console.log(
  new JsonVerdicts().stringify(new JsonVerdicts().parse(text)) === text,
);
```

Output:

```text
dense against bm25: gate open
  nDCG@10: better, difference 0.2625, p 0.0078, adjusted p 0.0078
  MRR: inconclusive, difference 0.2250, p 0.0625, adjusted p 0.0625
true
```

## What the output shows

- **`dense` is better on nDCG@10 beyond chance, so the gate opens.** It improves all 8 queries; with 8 queries there are 256 ways to swap the two runs' scores of each query, so the permutation test takes every one, and p is 2 / 256 = 0.0078 ([ADR 0014](../adr/0014-a-verdicts-p-comes-from-the-paired-permutation-test.md)).
- **MRR is tested behind the gate and stays inconclusive.** It ties on 3 of the 8 queries, and its p of 0.0625 is above 0.05. With one change, the secondary measures are Holm at 0.05 behind the primary one ([ADR 0013](../adr/0013-many-changes-are-compared-with-one-baseline-as-one-family-whose-secondary-scores-wait-for-their-primary.md)).
- **The verdicts text reads back to the same bytes.** It holds no time and no hash, so the same scores and seed give the same file.

## Things to know

- **The comparison reads only the design's measures**, so a run's scores may hold every measure of its evaluation. A run of the design with no scores or no coverage, a measure with no direction, a run whose scores lack a design measure, and a query that one run holds for a measure and another does not, are each a `TypeError` that names them ([ranking ADR 0017](../adr/ranking/0017-runs-compare-from-their-per-query-scores-and-the-verdicts-are-a-json-format-as-ranx-compare-and-report-save-do.md)).
- **Each query weighs the same.** `RunScorecards` makes each measure of each query a `Ratio(value, 1)`, so the difference is of the means over the queries, as trec_eval's mean is. `new RunScorecards(scores).samples(run)` gives the same scorecards as the samples of a `RunLog`, for a page of `./report`.
- **An all-pairs design** (`{ kind: 'all-pairs', systems, measures }`) gives `families`: for each measure, every pair of the runs, each p adjusted by Holm over the measure's pairs ([recipe](compare-every-pair-of-runs.md)).
- **The file IO stays with the program.** `JsonVerdicts` parses and stringifies text, as the other formats of `./ranking` do; `parse` refuses another shape with a `SyntaxError` that names the JSON path, such as `$.verdicts[0].primary`.
