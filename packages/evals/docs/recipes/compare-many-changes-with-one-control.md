# Recipe: Compare many changes with one baseline

**Use case.** An experiment runs one baseline and k changes on the same tests, and asks for each change: "Is it better than the baseline beyond chance?" A host that compares the baseline with each change on its own tests each primary score at 0.05. With k = 3 changes, the chance of at least one false "better" on the primary score grows to 1 - 0.95³ = 0.1426. `PairedVerdicts`, the class that did that until #7746, also tested the other scores when the primary score did not pass: in the probe of 2026-12-10, a change whose primary score was worse (p = 0, observed -0.2687) still got "better" on its two other scores (`~/.claude/scratch/reviews/repro-7746.md`, finding 1). The SciFact verdicts file shows the same: nDCG@10 is worse, and MRR and R@100 are still reported with a result.

**What you need.** The runs of one baseline and of each change, each with an id, on the same tests; a primary score, chosen before the runs; the secondary scores; and a `PairedComparison`. The design is [ADR 0013](../adr/0013-many-changes-are-compared-with-one-baseline-as-one-family-whose-secondary-scores-wait-for-their-primary.md).

## The steps

1. Give each run an id: the `info.id` of its `RunLog`, so that `Verdicts` of `./report` can check the pair it renders.
2. Choose the primary score before the runs, and give the other scores as secondary scores.
3. Call `verdicts` once, with the baseline and every change. One call per change would test each change at 0.05 and lose the family.
4. Read each change's `gate`: behind an open gate a secondary score can be better or worse; behind a closed gate it is inconclusive or untested.

## The program

The program compares two changes with one baseline on the same tests, and prints each change's verdicts.

```ts title="compare-two-changes.ts"
import {
  Experiment,
  ManyToOneVerdicts,
  PairedComparison,
  Ratio,
} from '@zukhruf/evals';
import { Linear, PercentileInterval } from '@zukhruf/statistics';

// The nDCG@10 of bm25 on 12 tests. Its MRR@10 is 0.1 above it.
const bm25 = [0.4, 0.6, 0.3, 0.5, 0.7, 0.2, 0.45, 0.55, 0.35, 0.65, 0.25, 0.5];

// Each experiment holds a score per test as Ratio(value, 1), so its ratio of
// sums is the mean over the tests. A change moves each score of bm25 on each
// test.
const experiment = (ndcgMove: number, mrrMove: number) => {
  const result = new Experiment();
  for (const [index, ndcg] of bm25.entries())
    result.add(
      `q${index}`,
      {
        ratios: new Map([
          ['nDCG@10', new Ratio(ndcg + ndcgMove, 1)],
          ['MRR@10', new Ratio(ndcg + 0.1 + mrrMove, 1)],
        ]),
      },
      1,
    );
  return result;
};

// Each verdict asks for its own stream: a new generator of the seed 42.
const stream = () => {
  let seed = 42;
  return (n: number) => {
    seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  };
};

const verdicts = new ManyToOneVerdicts({
  primary: { name: 'nDCG@10', higherIsBetter: true },
  secondaries: [{ name: 'MRR@10', higherIsBetter: true }],
  comparison: new PairedComparison({
    nResamples: 2000,
    stream,
    interval: new PercentileInterval({
      low: 0.025,
      high: 0.975,
      method: new Linear(),
    }),
  }),
}).verdicts({
  baseline: { id: 'bm25', experiment: experiment(0, 0) },
  changes: [
    { id: 'unicode61', experiment: experiment(0.1, 0.1) },
    { id: 'porter', experiment: experiment(-0.1, 0.1) },
  ],
});

for (const change of verdicts) {
  const { primary } = change;
  console.log(
    `${change.change} against ${change.baseline} (family ${change.family}, gate ${change.gate}): ${primary.result}${primary.result === 'untested' ? '' : `, simultaneous ${JSON.stringify(primary.simultaneous)}`}`,
  );
  for (const secondary of change.secondaries)
    console.log(
      `  ${secondary.verdict.name}: ${secondary.result}${secondary.result === 'untested' ? '' : `, p ${secondary.verdict.p.toFixed(4)}, adjusted p ${secondary.adjusted.toFixed(4)}, simultaneous ${JSON.stringify(secondary.simultaneous)}`}`,
    );
}
```

Output:

```
unicode61 against bm25 (family 2, gate open): better, simultaneous {"bounds":"low","low":0}
  MRR@10: better, p 0.0010, adjusted p 0.0020, simultaneous {"bounds":"low","low":0}
porter against bm25 (family 2, gate closed): worse, simultaneous {"bounds":"high","high":0}
  MRR@10: inconclusive, p 0.0010, adjusted p 1.0000, simultaneous {"bounds":"none"}
```

## What the output shows

- **The family is 2 changes.** Each primary score starts with 0.05 / 2. unicode61 rises by 0.1 on each of the 12 tests. 2^12 swap patterns are more than 2000 resamples, so the paired permutation test draws them. Almost no resample is as extreme as the observed difference, so p is close to its least value, 2 / 2001, and it is better.
- **unicode61's gate is open**, so MRR@10 is tested with the weight that nDCG@10 passed on to it: better.
- **porter falls on nDCG@10**: worse. A worse primary score hands its weight to the other changes' primary scores and none to its own secondary scores, so MRR@10, which rises by 0.1 on each test and has a raw p of 0.0010, has an adjusted p of 1: inconclusive. Before #7746 that score read "better" beside a worse primary score.
- **Each tested score has a simultaneous interval that agrees with its verdict** ([ADR 0019](../adr/0019-a-verdict-carries-a-simultaneous-interval-compatible-with-its-graph.md)). A score that passes has the half-line from 0 on the side of its change − baseline: unicode61's two scores [0, ∞), porter's nDCG@10 (−∞, 0]. porter's MRR@10 never got weight, so its interval has no bound. A score that does not pass and holds weight gets the bootstrap interval at its share of 0.05, such as `{"bounds":"both","level":0.975,…}`. A non-inferiority rule ("the change loses at most δ") reads this interval, never `verdict.difference`, which is the marginal 95% interval of the score alone. A score that passes gives only its side of 0, no margin. The intervals target a joint coverage of 0.95; Strassburger and Bretz (2008) prove it for gMCP's one-sided form, not for this two-sided adaptation.

## Things to know

- **A two-experiment comparison is many-to-one with one change.** The graph has no other primary score, so its primary score is tested at 0.05, as before. Its secondary scores get weight only when the primary score passes as better, then with Holm at 0.05, and their adjusted p is never below the primary score's.
- **Each score of each change draws from its own stream.** `PairedComparison` asks `stream` once for each verdict, by the ids of the baseline and the change and the name of the score, so a third change or another secondary score moves no verdict; only the family, and so the adjusted p, takes them in (#8224).
- **A row is read with its family.** A change's adjusted p can fall when another change passes on all its scores; `Verdicts` names the family in its claim ("corrected for 3 changes") so that the reader knows.
- **Every score is drawn and has an adjusted p.** Behind an inconclusive primary score, a secondary score's adjusted p is above its primary score's, as the textbook sweep gives it (`GraphicalBonferroni` of `@zukhruf/statistics`); behind a worse one it is 1. "Untested" stays the word for a score that no resample could test.
- **An untested score leaves the family.** A change whose primary score is untested has `family` of the others only, its gate is closed, and its secondary scores have an adjusted p of 1.
- **A worse primary score's weight goes to the other changes.** With no secondary score, the primary scores are corrected as Holm corrects them: same decisions, values within a few machine epsilons ([ADR 0013](../adr/0013-many-changes-are-compared-with-one-baseline-as-one-family-whose-secondary-scores-wait-for-their-primary.md), points 3 and 12).
- **A score passes when the graph rejects it.** The decision is graphicalMCP's: the adjusted p, rounded to 10 decimals, at most 0.05. The weight that a change's 1/3 edges carry back is a hair below its exact value, so a p of 0.05, which `PairedComparison` can return, can read an adjusted p of 0.05000000000048254 and still be better ([ADR 0013](../adr/0013-many-changes-are-compared-with-one-baseline-as-one-family-whose-secondary-scores-wait-for-their-primary.md), point 12).
- **`verdict.p` and `verdict.result` stay the raw ones.** Read `adjusted` and the outer `result`.
- **All pairs is another class.** `AllPairsVerdicts` compares every pair of two or more experiments on one score, as one Holm family, with no baseline and no gate.
- **The baseline and the changes keep the glossary's words** (CONTEXT.md, "Baseline experiment and change experiment"), not control and treatment. Dunnett's control is the baseline.
