# Recipe: Decide whether a change ships

**Use case.** You picked a change on a dev split, and now you confirm it once against the baseline on a held-out split. Before you score that split, you state the rule: the change must improve nDCG@10, must not make the latency worse by more than 5% of the baseline's, and reports RR. Then the scores give `ship` or `dont-ship`, with the reason of each measure, and a file that a later step reads back.

**What you need.** Each run's per-query scores (`RunScores`, such as `TrecRes` reads them), the score of each measure, `{ name, higherIsBetter }` (the list of `Measure`s that scored the runs is one), `decideRuns` and `JsonDecision` of `./ranking`, and the resamples and the seed of the test.

## The steps

1. Write the rule before you score the held-out split: the `success` measures, the `guardrails` with their margins, `{ absolute }` in the measure's units or `{ relative }` as a share of the baseline's mean, and the `secondaries`. The type refuses a rule with no success measure and no guardrail.
2. Call `decideRuns(declared, scores, measures)`. The declaration names the baseline run, the change run, the rule, and the `test`: the resamples and the seed. The record's `test` adds the interval every bound is cut from, `{ method: 'bca', level, quantile }`.
3. Write the result with `new JsonDecision().stringify(result)`, and read it back with `parse(text)`.

## The program

It decides a dense run against a BM25 run on 12 queries, with the seed 42. It prints the decision and each measure, and checks that the decision text reads back to the same bytes.

```ts title="decide-whether-a-change-ships.ts"
import {
  JsonDecision,
  type RunScores,
  decideRuns,
} from '@zukhruf/evals/ranking';

// Each run's value of each measure on 12 queries.
const runScores = (
  run: string,
  measures: Readonly<Record<string, readonly number[]>>,
): RunScores => ({
  run,
  scores: new Map(
    Object.entries(measures).map(([measure, values]) => [
      measure,
      new Map(values.map((value, at) => [`q${at + 1}`, value])),
    ]),
  ),
});

const bm25 = runScores('bm25', {
  'nDCG@10': [0.2, 0.3, 0.1, 0.5, 0.4, 0.2, 0.3, 0.6, 0.1, 0.2, 0.4, 0.3],
  latency: [110, 95, 130, 105, 120, 100, 90, 115, 125, 100, 105, 110],
  RR: [0.5, 0.25, 0.5, 1, 0.5, 0.2, 0.25, 1, 0.1, 0.5, 1, 0.5],
});
const dense = runScores('dense', {
  'nDCG@10': [0.5, 0.6, 0.4, 0.7, 0.6, 0.5, 0.6, 0.8, 0.4, 0.5, 0.6, 0.4],
  latency: [108, 97, 128, 108, 118, 104, 89, 113, 127, 101, 104, 112],
  RR: [1, 0.5, 0.5, 1, 1, 0.5, 0.5, 1, 0.5, 1, 1, 0.5],
});

const result = decideRuns(
  {
    name: 'dense-over-bm25',
    evaluation: 'toy',
    baseline: 'bm25',
    change: 'dense',
    rule: {
      success: ['nDCG@10'],
      guardrails: [{ measure: 'latency', margin: { relative: 0.05 } }],
      secondaries: ['RR'],
    },
    test: { resamples: 2000, seed: 42 },
  },
  [bm25, dense],
  [
    { name: 'nDCG@10', higherIsBetter: true },
    { name: 'latency', higherIsBetter: false },
    { name: 'RR', higherIsBetter: true },
  ],
);

console.log(`${result.change} against ${result.baseline}: ${result.decision}`);
for (const measure of result.measures) {
  const line = `  ${measure.role} ${measure.measure}: ${measure.status}`;
  if (measure.status === 'untested') console.log(line);
  else if (measure.role === 'success')
    console.log(
      `${line}, difference ${measure.difference.toFixed(4)}, superiority ${JSON.stringify(measure.superiority)}`,
    );
  else if (measure.role === 'guardrail')
    console.log(
      `${line}, difference ${measure.difference.toFixed(4)}, non-inferiority ${JSON.stringify(measure.nonInferiority)}`,
    );
  else
    console.log(
      `${line}, difference ${measure.difference.toFixed(4)}, interval ${JSON.stringify(measure.interval)}`,
    );
}

// The host writes this text to its decision file, and reads it back with parse.
const text = new JsonDecision().stringify(result);
console.log(
  new JsonDecision().stringify(new JsonDecision().parse(text)) === text,
);
```

Output:

```text
dense against bm25: ship
  success nDCG@10: won, difference 0.2500, superiority {"level":0.95,"threshold":0,"low":0.20833333333333331}
  guardrail latency: safe, difference 0.3333, non-inferiority {"level":0.95,"threshold":5.4375,"high":1.4166666666666714}
  secondary RR: reported, difference 0.2250, interval {"level":0.95,"low":0.1083333333333333,"high":0.33749999999999997}
true
```

## What the output shows

- **nDCG@10 won.** Its superiority test is one-sided at 1 − 0.05 / 1, one success measure: the one-sided BCa lower bound at 95% of the bootstrap differences, 0.2083, lies above 0 ([ADR 0023](../adr/0023-the-marginal-and-simultaneous-interval-of-a-verdict-is-bca.md)). With two success measures each would be tested at 1 − 0.025 (Bonferroni).
- **The latency is safe.** Lower is better, so its non-inferiority test reads the one-sided BCa upper bound at 95% of change − baseline, 1.42 ms, against +5% of the baseline's mean of 108.75 ms, 5.44 ms. It is below, and the change is not worse beyond chance either, so the guardrail holds.
- **RR is reported, and does not decide.** It carries its difference and its two-sided 95% BCa interval.
- **The decision is `ship`**: a success measure won, every guardrail is safe and no success measure lost ([ADR 0020](../adr/0020-a-decision-ships-a-change-only-when-its-success-measures-win-and-its-guardrails-hold.md)).

## Things to know

- **A guardrail that is worse beyond chance is lost, even within its margin.** Every success measure and guardrail also gets a deterioration test, as Spotify's Decision Rule 2 has it, each at 0.05 over the number of success measures and guardrails (Prop 4.1), here 0.025. Had the change been 1 to 4 ms slower on most queries, the latency would be lost and the decision `dont-ship`, although 5.44 ms is allowed.
- **A rule with no success measure is a non-inferiority rule**, such as "not worse than the baseline on Success@5 by more than 0.03": `{ success: [], guardrails: [{ measure: 'Success@5', margin: { absolute: 0.03 } }], secondaries: [] }`. It ships when the guardrail is safe.
- **The direction is the scorer's, not the rule's.** A guardrail of a lower-is-better measure tests change − baseline against +margin, one of a higher-is-better measure against −margin, as Spotify's confidence reads `non_inferiority_margins=(margin, 'decrease')` and `(margin, 'increase')`.
- **A measure that `PairedComparison` cannot test is `untested`**, such as a split of one query: it neither wins nor is safe, so an untested guardrail gives `dont-ship`.
- **Each measure draws from its own generator**, the one `compareRuns` gives it: NumPy's `default_rng` of the SHA-256 of the JSON `[seed, baseline, change, measure]`. A decision and a comparison of the same runs and seed draw the same bootstrap distribution for a measure, but test it differently: the comparison's verdict follows a two-sided permutation p.
- **The file is self-contained.** It holds the rule, the test with its interval `{ method: 'bca', level, quantile }`, and for each measure its means, its bounds with their levels and thresholds, and its status. `parse` refuses a file whose status or decision its bounds do not give, with a `ContradictoryResultError` that names the JSON path, and a file whose interval is missing or `'percentile'`, written before every bound was a BCa cut, with an `OutdatedFileError` that says to decide the runs again.
