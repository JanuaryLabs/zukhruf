# Recipe: Compare runs from their per-query scores

**Use case.** You scored two retrieval systems and kept each run's per-query values in trec_eval's `-q` text. One has the higher mean nDCG@10: is it better, or is the difference luck from which queries the collection holds? A paired comparison answers it from the scores alone, with no new run of either system, and you keep its verdicts in a file that a later step reads back, such as the page of a report.

**What you need.** Each run's scores (`TrecRes` reads the `-q` text), the score of each measure, `{ name, higherIsBetter }` (the list of `Measure`s that scored the runs is one), each run's unjudged@k, `compareRuns` and `JsonVerdicts` of `./ranking`, and the resamples and the seed of the test.

## The steps

1. Read each run's scores with `new TrecRes().parse(text)`. Every run holds the same queries for each measure that you compare.
2. Call `compareRuns(declared, scores, measures, coverage)` with the design: one baseline and its changes, on a primary measure and its secondary measures, or every pair of the runs on each measure. The declaration's `test` holds the resamples and the seed, and the comparison reads them from there only.
3. Write the result with `new JsonVerdicts().stringify(result)`, and read it back with `parse(text)`.

## The program

It compares a dense run with a BM25 run on 8 queries: nDCG@10 is the primary measure and RR the secondary one, with the seed 42. It prints each verdict and checks that the verdicts text reads back to the same bytes.

```ts title="compare-runs-from-their-scores.ts"
import { JsonVerdicts, TrecRes, compareRuns } from '@zukhruf/evals/ranking';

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
RR q1 0.5
RR q2 0.25
RR q3 0.5
RR q4 1
RR q5 0.5
RR q6 0.2
RR q7 0.25
RR q8 1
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
RR q1 1
RR q2 0.5
RR q3 0.5
RR q4 1
RR q5 1
RR q6 0.5
RR q7 0.5
RR q8 1
`);

const result = compareRuns(
  {
    comparison: 'bm25-vs-dense',
    evaluation: 'toy',
    design: {
      kind: 'many-to-one',
      baseline: 'bm25',
      changes: ['dense'],
      primary: 'nDCG@10',
      secondaries: ['RR'],
    },
    test: { resamples: 1000, seed: 42 },
  },
  [bm25, dense],
  [
    { name: 'nDCG@10', higherIsBetter: true },
    { name: 'RR', higherIsBetter: true },
  ],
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
          : `  ${score.verdict.name}: ${score.result}, difference ${score.verdict.difference.observed.toFixed(4)}, p ${score.verdict.p.toFixed(4)}, adjusted p ${score.adjusted.toFixed(4)}, simultaneous ${JSON.stringify(score.simultaneous)}`,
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
  nDCG@10: better, difference 0.2625, p 0.0078, adjusted p 0.0078, simultaneous {"bounds":"low","low":0}
  RR: inconclusive, difference 0.2250, p 0.0625, adjusted p 0.0625, simultaneous {"bounds":"both","alpha":0.05,"low":0.09375,"high":0.35083030413877836}
true
```

## What the output shows

- **`dense` is better on nDCG@10 beyond chance, so the gate opens.** It improves all 8 queries; with 8 queries there are 256 ways to swap the two runs' scores of each query, so the permutation test takes every one, and p is 2 / 256 = 0.0078 ([ADR 0014](../adr/0014-a-verdicts-p-comes-from-the-paired-permutation-test.md)).
- **RR is tested behind the gate and stays inconclusive.** It ties on 3 of the 8 queries, and its p of 0.0625 is above 0.05. With one change, the secondary measures are Holm at 0.05 behind the primary one ([ADR 0013](../adr/0013-many-changes-are-compared-with-one-baseline-as-one-family-whose-secondary-scores-wait-for-their-primary.md)).
- **Each tested measure has a simultaneous interval** ([ADR 0019](../adr/0019-a-verdict-carries-a-simultaneous-interval-compatible-with-its-graph.md)). nDCG@10 passes, so it has the half-line [0, ∞). RR does not pass, and it holds all of 0.05 once nDCG@10 has left the graph, so its interval is the two-sided BCa interval at 95%, with `alpha` 0.05. That interval excludes 0 while p is 0.0625: the interval is a bootstrap and the verdict follows the permutation test's p ([ADR 0014](../adr/0014-a-verdicts-p-comes-from-the-paired-permutation-test.md)).
- **The verdicts text reads back to the same bytes.** It holds no time and no hash, so the same scores and seed give the same file.

## Things to know

- **The comparison reads only the design's measures**, so a run's scores may hold every measure of its evaluation. A run of the design with no scores or no coverage, a measure that no score of `measures` names, a run whose scores lack a design measure, and a query that one run holds for a measure and another does not, are each a `TypeError` that names them ([ranking ADR 0017](../adr/ranking/0017-runs-compare-from-their-per-query-scores-and-the-verdicts-are-a-json-format-as-ranx-compare-and-report-save-do.md)).
- **Each query weighs the same.** `RunScorecards` makes each measure of each query a `Ratio(value, 1)`, so the difference is of the means over the queries, as trec_eval's mean is. `new RunScorecards(scores).samples(run)` gives the same scorecards as the samples of a `RunLog`, for a page of `./report`.
- **An all-pairs design** (`{ kind: 'all-pairs', systems, measures }`) gives `families`: for each measure, every pair of the runs, each p adjusted by Holm over the measure's pairs ([recipe](compare-every-pair-of-runs.md)).
- **The design is data; its strategy is the package's.** A declaration writes `{ kind, … }`, and `ComparisonDesign.from(design)` is the strategy that names its runs and measures and gives its verdicts, so the same checks hold for both designs, and a host reads a declaration's runs from `.systems` with no test ([ranking ADR 0017](../adr/ranking/0017-runs-compare-from-their-per-query-scores-and-the-verdicts-are-a-json-format-as-ranx-compare-and-report-save-do.md)).
- **Each verdict draws from its own generator.** `compareRuns` seeds it with NumPy's `default_rng` of the SHA-256 of the JSON `[seed, baseline, change, measure]`, read as a big-endian integer, so a Python program can draw the same resamples, and declaring another measure or run moves no other verdict (#8224, [ranking ADR 0017](../adr/ranking/0017-runs-compare-from-their-per-query-scores-and-the-verdicts-are-a-json-format-as-ranx-compare-and-report-save-do.md)).
- **The file IO stays with the program.** `JsonVerdicts` parses and stringifies text, as the other formats of `./ranking` do; `parse` refuses another shape with a `RefusedValueError` that names the JSON path, such as `$.verdicts[0].primary`, and a coverage that lacks a run of the design or holds a run outside it, which `compareRuns` never writes, with a `ContradictoryResultError` that names the comparison and each such run. Any other value that the rest of the file does not allow, such as means that do not differ by the observed difference, is a `ContradictoryResultError` too: take the file as `compareRuns` gave it.
