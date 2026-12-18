# Recipe: Compare every pair of runs

**Use case.** An experiment runs k systems on the same tests and has no baseline: it asks, for each pair, "Is one better than the other beyond chance?" With 3 systems there are 3 pairs, and testing each at 0.05 would raise the chance of at least one false "better" to about 1 - 0.95³ = 0.1426. `AllPairsVerdicts` tests the pairs as one Holm family, and `AllPairs` of `./report` shows them as one section: the total of each run with the runs it is better than, as ranx's `compare` report shows them, and each pair with its difference, p and Holm-adjusted p, as PyTerrier's `Experiment` with a correction shows them.

**What you need.** The `RunLog` of each run, on the same tests, each with its own `info.id`; the score and its direction; and a `PairedComparison`. The design is [ADR 0013](../adr/0013-many-changes-are-compared-with-one-baseline-as-one-family-whose-secondary-scores-wait-for-their-primary.md), point 10, and [report ADR 0009](../adr/report/0009-an-all-pairs-family-shows-each-run-with-the-runs-it-is-better-than-and-each-pair-with-its-holm-adjusted-p.md).

## The steps

1. Give each run an id: the `info.id` of its `RunLog`, so that `AllPairs` can check that the verdicts are of its runs.
2. Call `verdicts` of `AllPairsVerdicts` once, with every run, in the order the page lists them.
3. Pass the logs in that same order and the verdicts to `new AllPairs(logs, { verdicts })`, and add the section to a `Page`.

## The program

The program compares three tokenizers on 12 queries and prints the section as Markdown.

```ts title="compare-every-pair.ts"
import {
  AllPairsVerdicts,
  PairedComparison,
  Ratio,
  RunLog,
  type Sample,
  type Weighted,
} from '@zukhruf/evals';
import { AllPairs, MarkdownRenderer, Page } from '@zukhruf/evals/report';
import { Linear, PercentileInterval } from '@zukhruf/statistics';

// A run of nDCG@10 on 12 queries: one sample per query, its score as
// Ratio(value, 1), so the run's total is the mean over the queries.
const log = (id: string, scores: readonly number[]) =>
  new RunLog(
    { id, label: id, createdAt: new Date('2026-12-10') },
    scores.map((score, at): Sample<string, Weighted> => ({
      test: `q${at}`,
      epoch: 0,
      case: { weight: 1 },
      scorecard: { ratios: new Map([['nDCG@10', new Ratio(score, 1)]]) },
      metadata: {},
      outcome: 'answered',
      answer: `ranking ${at}`,
    })),
  );

const logs = [
  log(
    'bm25',
    [0.41, 0.52, 0.33, 0.6, 0.45, 0.38, 0.57, 0.49, 0.62, 0.3, 0.44, 0.55],
  ),
  log(
    'unicode61',
    [0.5, 0.61, 0.43, 0.68, 0.55, 0.46, 0.66, 0.58, 0.7, 0.4, 0.52, 0.64],
  ),
  log(
    'porter',
    [0.52, 0.59, 0.45, 0.66, 0.54, 0.49, 0.64, 0.6, 0.68, 0.42, 0.51, 0.65],
  ),
] as const;

// The experiment of each log, with the id that names it in the verdicts.
const identified = (each: (typeof logs)[number]) => ({
  id: each.info.id,
  experiment: each.experiment(),
});

// Each verdict asks for its own stream: a new generator of the seed 42.
const stream = () => {
  let seed = 42;
  return (n: number) => {
    seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  };
};

const verdicts = new AllPairsVerdicts({
  score: { name: 'nDCG@10', higherIsBetter: true },
  comparison: new PairedComparison({
    nResamples: 2000,
    stream,
    interval: new PercentileInterval({
      low: 0.025,
      high: 0.975,
      method: new Linear(),
    }),
  }),
}).verdicts([identified(logs[0]), identified(logs[1]), identified(logs[2])]);

console.log(
  new MarkdownRenderer().render(
    new Page('Tokenizers on 12 queries', [new AllPairs(logs, { verdicts })]),
  ),
);
```

Output:

```md
# Tokenizers on 12 queries

## Beyond chance on nDCG@10, corrected for 3 pairs: unicode61 is better than bm25; porter is better than bm25; 1 pair with no difference

| run       | nDCG@10 | better than |
| --------- | ------- | ----------- |
| bm25      | 0.472   | —           |
| unicode61 | 0.561   | bm25        |
| porter    | 0.563   | bm25        |

| run       | against   | difference, marginal interval | p     | Holm-adjusted p | simultaneous interval    | verdict       |
| --------- | --------- | ----------------------------- | ----- | --------------- | ------------------------ | ------------- |
| unicode61 | bm25      | +0.089 \[+0.085, +0.093]      | 0.001 | 0.003           | \[0, ∞)                  | ✓ better      |
| porter    | bm25      | +0.091 \[+0.078, +0.103]      | 0.001 | 0.003           | \[0, ∞)                  | ✓ better      |
| porter    | unicode61 | +0.002 \[-0.009, +0.012]      | 0.927 | 0.927           | \[-0.009, +0.012] at 95% | no difference |
```

## What the output shows

- **Each pair has two intervals.** The marginal interval is of the pair alone, at 95%. The simultaneous interval agrees with the Holm family's verdict ([ADR 0019](../adr/0019-a-verdict-carries-a-simultaneous-interval-compatible-with-its-graph.md)): a pair that passes has the half-line from 0 on its side, [0, ∞), and porter against unicode61, which does not pass, holds all of 0.05 once the two others have left the Holm graph, so its interval is cut at 95% too. Its intervals target a joint coverage of 0.95; that is proven for gMCP's one-sided form, not for this two-sided adaptation.

- **The family is 3 pairs.** Holm corrects the three p-values together; the claim says "corrected for 3 pairs".
- **unicode61 and porter are each better than bm25.** Each rises on every query. 2^12 swap patterns are more than 2000 resamples, so the paired permutation test draws them, and almost no resample is as extreme as the observed difference: p is close to its least value, 2 / 2001, and the adjusted p stays below 0.05. The first table lists bm25 under "better than" in both rows.
- **porter and unicode61 show no difference.** porter is ahead by +0.002, but the interval reaches below 0, and the p of 0.927 is the largest of the family, so Holm leaves it as it is.
- **A row reads "run against".** The difference is the run minus the run it is compared with, and "better" says that the run is better than the other one.

## Things to know

- **The logs and the verdicts must match.** `AllPairs` checks that the verdicts are the pairs (0, 1), (0, 2), …, (1, 2), … of the logs' ids in their order; any other set of pairs is a `RangeError`.
- **The page names each run by its label**, the `info.label` of its log, as `Verdicts` does.
- **One section is one score.** `AllPairsVerdicts` has one score; a page that compares the runs on a second score adds a second `AllPairsVerdicts` and a second `AllPairs`.
- **An untested pair is in the table with no difference and no p**, and leaves the family: the claim counts it as untested.
- **A pair whose test cannot reject it gets a note below the tables.** When a pair's smallest possible p is above its local level, as with too few queries or resamples, its "no difference" says nothing, and a note led by the pair says so; here each pair's smallest p is 2 / 2001, so no note shows.
- **Each pair draws from its own stream.** `PairedComparison` asks `stream` once for each pair, by the ids of its two runs and the score's name, so a fourth run or a second score moves no pair's verdict (#8224).
- **With a baseline, use many-to-one.** When one run is the baseline and the others are changes, `ManyToOneVerdicts` and `Verdicts` test k pairs, not k(k − 1)/2 ([recipe](compare-many-changes-with-one-control.md)).
