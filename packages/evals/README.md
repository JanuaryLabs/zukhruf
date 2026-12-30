# @zukhruf/evals

An eval sends inputs to a harness and scores each answer against its label. This package scores the answers and shows them: `./report` draws a page of one run, a run pair or many runs. It does not run the harness or store the results: a runner does that work, and the package has an adapter for promptfoo. `./ranking` reads and writes the text of qrels, runs and scores, such as the files of trec_eval, ranx and BEIR. It holds no test collection ([Read, pool and score a test collection](#read-pool-and-score-a-test-collection)).

The answers of evals have different shapes: a structured record, a label, a ranked list, a partition. Each shape has its own rules, so each shape has its own subpath. All subpaths share one core: a scorer gives a ratio for one answer, and a runner adds the ratios of many answers. The words are defined in [CONTEXT.md](CONTEXT.md).

## The parts

| Import path                         | Job                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@zukhruf/evals`                    | The core: scorers, ratios, gates, scorer sets, scorecards, totals, bootstrap intervals, runs, paired comparisons and risk-aware decisions.                                                                                                                                                                                                                                                        |
| `@zukhruf/evals/promptfoo`          | The adapter that makes a scorer or a scorer set a promptfoo assertion, and reads the rows of a promptfoo run as the samples of a run log.                                                                                                                                                                                                                                                         |
| `@zukhruf/evals/structured`         | Compares a structured value with the value that a person labelled.                                                                                                                                                                                                                                                                                                                                |
| `@zukhruf/evals/classification`     | Compares the actual labels of an answer with its expected labels, as scikit-learn's `sklearn.metrics` does (ADR 0003).                                                                                                                                                                                                                                                                            |
| `@zukhruf/evals/ranking`            | Compares a ranked list with the qrels of its query, as trec_eval 10.0 does through pytrec_eval 0.5.11 (ranking ADRs 0001, 0002 and 0004), reads and writes TREC qrels and runs, BEIR's qrels TSV, ranx's qrels JSON, and JSON Lines qrels and runs (ranking ADRs 0007, 0010, 0013 and 0024), and compares runs from their per-query scores (ranking ADR 0017).                                    |
| `@zukhruf/evals/clustering` (later) | Compares a partition with a labelled partition, as the CoNLL reference scorer does.                                                                                                                                                                                                                                                                                                               |
| `@zukhruf/evals/report`             | Pages that a host composes from building blocks over one run, a run pair or many runs, and their renderers: `Page`, `HtmlRenderer`, `MarkdownRenderer`, `Summary`, `Slices`, `ValidityGap`, `RepeatSpread`, `Latency`, `Cost`, `Build`, `Throughput`, `Verdicts`, `AllPairs`, `TestsMoved`, `Trend`, `Influence`, `Cutoffs` and `TestScores` are built ([docs/report.md](docs/report.md), #6108). |

> **Design for review (#6108).** [docs/report.md](docs/report.md) adds a run log, a run pair, sections and primitives to the core, an adapter of promptfoo runs to `./promptfoo`, `./report` (a page, its renderers and the building blocks of every family), and the building blocks of structured answers to `./structured`. With it, the package also shows the results that the runner stores. Built so far: the run log and run pair of the core, `PromptfooSamples`, the primitives of the core, `Page`, `HtmlRenderer` and `MarkdownRenderer` of `./report`, its building blocks of one run, `Summary`, `Slices`, `ValidityGap`, `RepeatSpread`, `Latency`, `Cost` and `Influence` (#4282), the building blocks of a run pair `Verdicts`, `TestsMoved` and `Influence` (#6462), `Cutoffs` (of one run or a run pair) and `TestScores` (of a run pair) (#6112, report ADR 0007), the building blocks of many runs `Trend` and `AllPairs` (#7795, report ADR 0009), `Build` (of one run or many, each with the one-off work it did before its samples, core ADR 0016, #7167), `Latency` of one run or many at p50, p95 and p99, and `Throughput` (of one run or many, each with its wall time, core ADR 0017, #8093), and `FieldErrors` and `FieldDiff` (of one run and of a run pair) of `./structured`. Every building block is built; the hosts move onto them next (docs/report.md, "The order of the work", step 7).

A subpath imports only the core, and never another subpath.

Each subpath also exports, as types only, every type of the core that its own declarations use, so a host that imports one subpath can name each type it gets. Import the classes, such as `Ratio` and `RunLog`, from `@zukhruf/evals`.

The core holds the parts that all families share: the ratios, the scorers, the penalties, `Comparer`, `Grouped`, `ScorerSet`, `Totals`, `Bootstrap`, `Experiment`, `RunLog`, `RunPair`, `PairedComparison`, `ManyToOneVerdicts`, `AllPairsVerdicts`, `RiskAwareDecision` and `byName`. A part that reads an input has a type parameter for that input. So a scorer of one family cannot read the input of another family (ADR 0002). `./promptfoo` holds `ScorerAssertion` and `BreakdownAssertion`. The families are `./structured`, `./classification` and `./ranking`.

The package has three required peers, `mdast-util-to-markdown`, `mdast-util-gfm-table` and `@types/mdast`, which npm installs with it: `MarkdownRenderer` of `./report` writes its Markdown with them, and `./report` cannot be imported without them ([report ADR 0003](docs/adr/report/0003-a-page-is-html-or-markdown-text-in-the-base-layer.md)).

## Score one answer

A family compares an actual answer with its case. The result is the input of its scorers: a `Comparison` in `./structured`, a `LabelComparison` in `./classification`, a `Ranking` in `./ranking`. A scorer reads that input and gives one `Ratio`.

```ts
import { F1, Precision, Recall } from '@zukhruf/evals';
import {
  ClassMatches,
  LabelComparer,
  LabelVarsCase,
} from '@zukhruf/evals/classification';

const comparer = new LabelComparer({ labels: ['program', 'home', 'list'] });
const testCase = new LabelVarsCase().from({ expected: 'program' });
const comparison = comparer.compare('home', testCase);

new Recall(new ClassMatches('program')).score(comparison); // Ratio { part: 0, whole: 1 }
new Precision(new ClassMatches('home')).score(comparison); // Ratio { part: 0, whole: 1 }
```

A `Ratio` is a part and a whole. Its value is the part divided by the whole, and 0 when the whole is 0.

Each scorer declares its direction in `higherIsBetter`, as scikit-learn's `make_scorer(greater_is_better=…)` and MLflow's `make_metric(greater_is_better=…)` do ([ADR 0015](docs/adr/0015-each-scorer-declares-whether-a-higher-value-is-better.md)). It is `true` for each scorer of the package except `Unjudged` and `BrierScore`, where a lower value is better. A scorer of your own declares it too, so build the `Score` of a comparison from the scorer, not from its class:

```ts
import { Ratio, type Score, type Scorer } from '@zukhruf/evals';

const missed: Scorer<{ hits: number; expected: number }> = {
  higherIsBetter: false,
  score: ({ hits, expected }) => new Ratio(expected - hits, expected),
};

const score: Score = {
  name: 'missed',
  higherIsBetter: missed.higherIsBetter,
};
```

`Precision`, `Recall`, `F1` and `FBeta` read the counts of a `Matches`: the hits, the actual and the expected. Each family gives its own matches, and these scorers take any of them.

The ratio of `new FBeta(matches, { beta, form })` has the part (1 + β²) × hits and the whole β² × expected + actual, so many of them add up to the micro F-measure. `F1` is `FBeta` with β = 1. The form gives the value (ADR 0003):

- `new CountsForm()` is the default. It is scikit-learn's arithmetic, and its value is the part divided by the whole: 0 when the whole is 0. So 1 hit of 5 actual and 1 expected gives 1/3.
- `new PrecisionRecallForm()` is (1 + β²)·P·R / (β²·P + R): 0 when there are no hits. SOB's evaluate.py uses it. The same counts give 0.33333333333333337.

## Combine scorers

A penalty is a factor in [0, 1] for one input, as BLEU's brevity penalty is. The factor 1 is no penalty. A penalty is also a scorer: its ratio is `Ratio(factor, 1)`. A gate is the penalty whose factor is 0 or 1. A gate says what it checks (`holds`) and why it fails (`explain`).

- `new Penalized(scorer, ...penalties)` multiplies the part of the ratio by each factor. The whole stays, so a failed answer keeps its place in the denominator.
- `new AtLeast(scorer, threshold)` is a gate that holds when the value of the scorer reaches the threshold.
- `new ShortfallPenalty(scorer, { target, power })` gives `min(1, (value / target) ** power)`: 1 at the target, and less below it.
- `new SampleAveraged(scorer, { whenEmpty })` gives the value of the scorer over 1. `whenEmpty` is the value of an answer whose ratio has the whole 0.
- `new MeanOf(scorer, ...scorers)` gives the mean of the values of some scorers for one answer. The scorers share one direction; scorers of both directions are a `RangeError`.

`Penalized`, `SampleAveraged` and `MeanOf` declare the direction of their scorers. A penalty and a gate declare `true`: the factor 1 is no penalty.

## Score with many scorers at once

A `ScorerSet` holds labelled scorers and gives a `Scorecard`: passed, reason, checks and one named ratio for each label. It passes when each of its gates holds. Each gate gives a check, whose `name` is the label of the gate. The `comparer` of the family is required, because the core cannot know a family: `new ScorerSet(scorers, { comparer: new LabelComparer({ labels }) })`. It makes the input once, and each scorer reads it.

A grouped scorer gives one ratio for each group of an input, under the label `${group} ${label}`: `PerField` gives one for each field in `./structured`, and `PerClass` gives one for each class in `./classification`. Both extend `Grouped` of the core: a subclass gives its groups with `groups(input)`, and `ratios` drops a group whose whole is 0. So a `ScorerSet` holds them beside plain scorers (Inspect AI's `grouped()` applies a metric to each group in the same way). A group can also be a projection of the input, of another type: `Grouped<Input, Group>` takes a `Scorer<Group>`, such as a count of the actual items without a pair, for each of their kinds. A grouped scorer is a breakdown, so its ratios stay out of the score of the record, which is the mean of the plain scorers.

```ts
import { Recall, ScorerSet } from '@zukhruf/evals';
import {
  AllClassMatches,
  LabelComparer,
  LabelsMatch,
} from '@zukhruf/evals/classification';

const pageKinds = new ScorerSet(
  {
    accuracy: new LabelsMatch(),
    recall: new Recall(new AllClassMatches()),
  },
  { comparer: new LabelComparer({ labels: ['program', 'home', 'list'] }) },
);
```

## Add up many answers

`Totals` adds the ratios of many scorecards, name by name: the sum of the parts divided by the sum of the wholes. So the scorer decides the average:

- A plain scorer gives its counts, such as Ratio(2, 3). `Totals` then gives the micro average.
- A `SampleAveraged` scorer gives its value over 1. `Totals` then gives the samples average: the mean of the values of the answers.

`Totals` adds with CPython's compensated `sum()`. A sum of integer weights is exact, so its means and accuracies equal scikit-learn's for integer weights. A sum of float weights can differ from numpy's pairwise sum in the last bit. For float weights, use `ClassCounts` and `BrierScore.mean` of `./classification`.

`RatioOfSums.of(ratios)` adds a list of ratios in one call.

`Bootstrap` gives the interval of one name over an `Experiment`, with `@zukhruf/statistics` (ADR 0010). Each resample draws as many tests as the experiment has, with replacement. A test is the mean of its epochs times the weight of its case, and the statistic is the ratio of sums of those units, `Experiment#total(name)`, the value to show beside the interval (it equals `Totals` of the scorecards only when every test has the same number of epochs): the scorer decides the average, and the bootstrap keeps it. A resample whose tests have no whole has no statistic and is left out, as R boot's `boot.ci` keeps only the finite statistics: the interval is a `BootstrapInterval` of `@zukhruf/statistics` with `resamples`, the count it kept, and `undefined` when no resample has a value (#6267). You give it the number of resamples, the random index and the method of the interval.

```ts
const experiment = new Experiment();
for (const answer of answers)
  experiment.add(
    answer.testId,
    scorer.score(answer.actual, answer.case),
    answer.case.weight,
  );

const generator = defaultRng(31957);
const bootstrap = new Bootstrap({
  nResamples: 2000,
  randomIndex: (n) => generator.integers(0, n, 1)[0] ?? Number.NaN,
  interval: new PercentileInterval({
    low: 0.025,
    high: 0.975,
    method: new Linear(),
  }),
});
bootstrap.interval(experiment, 'values_recall'); // { low, high, resamples, nResamples }, or undefined when no resample has a value
```

A test with 3 epochs is one unit of a resample, so its answers are not counted as independent (Inspect AI reduces the epochs of a sample before its metrics). A name that no test gives throws an `Error`, and a run with no tests throws a `RangeError`.

## Compare two experiments

The package has `Experiment` and `PairedComparison` (backlog #3870, [ADR 0004](docs/adr/0004-two-runs-are-compared-by-a-paired-bootstrap-over-their-tests.md); #7757, [ADR 0014](docs/adr/0014-a-verdicts-p-comes-from-the-paired-permutation-test.md)).

A caller runs one harness two times on the same tests: once with the baseline model and once with a change, such as another model. Two means side by side do not say if the change is better. `PairedComparison` gives one verdict for each name: better, worse or inconclusive, with the difference, its interval from a paired bootstrap and a p-value from a paired permutation test; or untested, with none of them, when the experiments have fewer than two tests or no resample gives the name a whole in both experiments (#6267, #7757).

```ts
import { Experiment, PairedComparison } from '@zukhruf/evals';
import { defaultRng } from '@zukhruf/random';
import { BcaInterval, Linear } from '@zukhruf/statistics';

const baseline = new Experiment();
const change = new Experiment();
for (const answer of baselineAnswers)
  baseline.add(
    answer.testId,
    scorer.score(answer.actual, answer.case),
    answer.case.weight,
  );
for (const answer of changeAnswers)
  change.add(
    answer.testId,
    scorer.score(answer.actual, answer.case),
    answer.case.weight,
  );

const paired = new PairedComparison({
  nResamples: 2000,
  // Each verdict asks for its own stream, by its two ids and its name.
  stream: () => {
    const generator = defaultRng(31957);
    return (n) => generator.integers(0, n, 1)[0] ?? Number.NaN;
  },
  interval: new BcaInterval({ alpha: 0.05, method: new Linear() }),
});
const haiku = { id: 'haiku', experiment: baseline };
const deepseek = { id: 'deepseek', experiment: change };

const recall = paired.verdict(haiku, deepseek, 'recall', {
  higherIsBetter: true,
});
recall.result; // 'better', 'worse', 'inconclusive' or 'untested'
if (recall.result === 'untested') throw new Error('no resample had a whole');
recall.difference.observed; // Totals of the change minus Totals of the baseline
recall.difference.low; // the 2.5% quantile of the bootstrap differences
recall.p; // the two-sided p-value of the paired permutation test
recall.improvements; // the tests whose value is higher in the change

const brier = paired.verdict(haiku, deepseek, 'brier', {
  higherIsBetter: false,
});
```

Each verdict draws from the stream that `stream` gives it for the ids of its two experiments and its name, and asks for it once (#8224). So a verdict depends on its own tests and its stream only: a verdict drawn before it, or another score or change of the same family, never moves it. A stream that returns a new generator of one seed draws the same indices for every verdict, as ranx seeds each of its tests with `random_seed`; `compareRuns` of `./ranking` seeds each verdict's generator with the declaration's seed and the verdict's names.

An experiment holds the scorecards of one model. It reads only their ratios, as `Totals` does, so a host that scores without a scorer of this package adds `{ ratios }` alone. A second `add` of a test id is one more epoch of that test: startup-credits adds three runs of one model as three epochs of one `Experiment`. To test many names, call `verdict` once for each name, and correct the p-values, such as with `Holm` of `@zukhruf/statistics`. To test one name, use its p-value as it is.

`ManyToOneVerdicts` does both for one baseline and one or more changes, on a primary score chosen before the runs and its secondary scores ([ADR 0013](docs/adr/0013-many-changes-are-compared-with-one-baseline-as-one-family-whose-secondary-scores-wait-for-their-primary.md), [recipe](docs/recipes/compare-many-changes-with-one-control.md)). The family is the changes whose primary score is tested and their tested secondary scores, and the chance of one false "better" or "worse" in it stays at 0.05. The procedure is the graph of Bretz et al. (2009), whose adjusted p-values `GraphicalBonferroni` of `@zukhruf/statistics` gives: each primary score starts with 0.05 / k for k changes; a change's secondary scores get weight only when its primary score passes as better (the gate); a primary score that is worse hands its weight to the other primary scores only; and a change that passes on all its scores hands its weight to the other primary scores. A score passes when the graph rejects it at 0.05, as graphicalMCP decides: its adjusted p, rounded to 10 decimals, is at most 0.05, so a p of 0.05 that the sweep's floating point puts a few ulps above 0.05 still passes. With one change it is the primary score at 0.05, then Holm on the secondary scores at 0.05 behind the gate. `Verdicts` of `./report` renders the verdicts of one change (#7631, #7746):

```ts
const [verdicts] = new ManyToOneVerdicts({
  primary: { name: 'recall', higherIsBetter: true },
  secondaries: [{ name: 'brier', higherIsBetter: false }],
  comparison: paired,
}).verdicts({
  baseline: { id: 'haiku', experiment: baseline },
  changes: [{ id: 'deepseek', experiment: change }],
});
verdicts.primary.result; // 'better', 'worse', 'inconclusive' or 'untested'
for (const secondary of verdicts.secondaries)
  if (secondary.result !== 'untested') secondary.adjusted; // the adjusted p
// Behind a closed gate a secondary score is 'inconclusive' or 'untested'.
if (verdicts.primary.result !== 'untested') verdicts.primary.simultaneous;
// better or worse: [0, ∞) as { bounds: 'low', low: 0 }, or (−∞, 0] as { bounds: 'high', high: 0 }
// inconclusive: { bounds: 'both', alpha: 0.025, low, high }, or { bounds: 'none' }
```

Each tested score also has its simultaneous interval: the interval of change − baseline that agrees with the verdict of the family, where `verdict.difference`, the marginal 95% interval, is of the score alone ([ADR 0019](docs/adr/0019-a-verdict-carries-a-simultaneous-interval-compatible-with-its-graph.md)). It is a two-sided adaptation of gMCP's `simConfint`. A score that passes, better or worse, has the half-line from 0 on the side of its change − baseline, as `simConfint` gives a rejected hypothesis with an interval function: `{ bounds: 'low', low: 0 }` for [0, ∞), `{ bounds: 'high', high: 0 }` for (−∞, 0]; a better score of a lower-is-better name lies below 0. A score that does not pass has the BCa interval ([ADR 0023](docs/adr/0023-the-marginal-and-simultaneous-interval-of-a-verdict-is-bca.md)) at its local level in the graph, α_j, the share of 0.05 that it holds once the graph has rejected what it rejects, which the interval carries as `alpha`: alpha 0.025, a 97.5% interval, for each of two changes that do not pass. A score whose share is 0, such as a secondary score behind a closed gate, has no bound (`{ bounds: 'none' }`). The type pairs each result with its kind of interval. `simultaneousNotation(interval)` writes it as the report does, such as `[+0.001, +0.049] at 97.5%` or `(−∞, 0]`, its confidence level 1 − alpha with as many decimals as keep a level below 1 from reading 100% (`at 99.96%` for 1 − 0.05 / 128), so a host that prints verdicts writes the same. Each tested verdict also has `smallestP`, the smallest p its permutation test could give for its tests: when it is above the score's local level, the test can never reject the score, however large the difference, and its "inconclusive" says nothing; the `Verdicts` and `AllPairs` sections of the report name such a score or pair in a note below their tables, and a two-sided interval's `alpha` is the level to compare `smallestP` with. The intervals target a joint coverage of 0.95; Strassburger and Bretz (2008) prove it for gMCP's one-sided form, not for this two-sided adaptation. Read a non-inferiority margin from the simultaneous interval, never from the marginal one.

`AllPairsVerdicts` compares every pair of two or more experiments on one score, with no baseline and no gate: its family is the pairs that have a p, one family for each measure as Sakai's randomised Tukey HSD and ranx's `"tukey"` test form it, corrected with Holm (ADR 0013, point 10 and its #7867 note), as the Holm graph of `GraphicalBonferroni`, so each pair has a simultaneous interval too (ADR 0019). `AllPairs` of `./report` shows its verdicts as one section ([report ADR 0009](docs/adr/report/0009-an-all-pairs-family-shows-each-run-with-the-runs-it-is-better-than-and-each-pair-with-its-holm-adjusted-p.md), [recipe](docs/recipes/compare-every-pair-of-runs.md)).

```ts
// @zukhruf/evals: two experiments side by side
import type {
  BcaInterval,
  ConfidenceInterval,
  DifferenceInterval,
} from '@zukhruf/statistics';

/** The scorecards of one model on many tests. A test can have many epochs. */
export class Experiment {
  /** Adds one epoch of a test. Another weight for a test id that the experiment has is a RangeError. */
  add(
    testId: string,
    scorecard: Pick<Scorecard, 'ratios'>,
    weight: number,
  ): void;
}

export type Verdict = TestedVerdict | UntestedVerdict;

/** What both verdicts count: the tests that the change improves, regresses and ties. */
export type TestCounts = {
  readonly name: string;
  readonly improvements: number;
  readonly regressions: number;
  readonly ties: number;
  readonly tests: number;
};

export type TestedVerdict = TestCounts & {
  readonly result: 'better' | 'worse' | 'inconclusive';
  /** change − baseline: its observed value and its marginal bootstrap interval, with no correction for a family. */
  readonly difference: DifferenceInterval;
  /** The two-sided paired-permutation p of scipy's permutation_test, with no correction. It is never 0. */
  readonly p: number;
  /** The smallest p the test could give for these tests (PairedPermutation's smallestP), at most p. Above a hypothesis's local level the test cannot reject it. */
  readonly smallestP: number;
  /** The bootstrap resamples where both experiments have a whole, of the nResamples drawn. */
  readonly resamples: number;
  readonly nResamples: number;
  /** The ratio of sums of the name on each experiment over the paired tests (MLflow's baseline_mean and candidate_mean): change − baseline is difference.observed to the last bit. */
  readonly means: { readonly baseline: number; readonly change: number };
  /** difference.observed over the deviation of the tests' delta-method terms (Deng et al. 2018), so it has observed's sign; Sakai's paired effect size (MLflow's effect_size) when every test has weight 1 and whole 1, ADR 0022. */
  readonly effectSize: EffectSize;
};

/** The observed ratio-of-sums difference, change − baseline, over the sample standard deviation (ddof 1) of the tests' delta-method terms, (n − R·d) / d̄ of each side's unit, the change's minus the baseline's; the constant kind, with the observed difference, when every term is the same, where that deviation is 0. */
export type EffectSize =
  | { readonly kind: 'standardized'; readonly value: number }
  | { readonly kind: 'constant'; readonly difference: number };

/** Fewer than two tests, or no resample, or not the two experiments themselves, gave the name a whole in both experiments: no difference, no interval, no p. */
export type UntestedVerdict = TestCounts & { readonly result: 'untested' };

/** A verdict as a family draws it: a tested one can cut its bootstrap distribution again at any alpha, in memory only. */
export type Drawn =
  | {
      readonly verdict: TestedVerdict;
      readonly cut: (alpha: number) => ConfidenceInterval;
    }
  | { readonly verdict: UntestedVerdict };

/** Two experiments on the same tests: the interval of a paired bootstrap (Koehn 2004) and the p of a paired permutation test. */
export class PairedComparison {
  constructor(options: {
    nResamples: number;
    /** The random indices of one verdict: each call gives an index from 0 to n − 1. */
    stream: (compared: Compared) => (n: number) => number;
    /** The marginal BCa interval (ADR 0023); a family cuts the same estimate at its local levels with atAlpha. */
    interval: BcaInterval;
  });
  /** Asks stream once for the stream of the two ids and the name; the bootstrap draws first, then the permutation test. A test id in one experiment only, or a test with two weights, is a RangeError. A name that one experiment does not give is an Error. */
  verdict(
    baseline: IdentifiedExperiment,
    change: IdentifiedExperiment,
    name: string,
    options: { higherIsBetter: boolean },
  ): Verdict;
  /** The verdict, and for a tested one the cut of its distribution at alpha / 2 and 1 − alpha / 2. */
  draw(
    baseline: IdentifiedExperiment,
    change: IdentifiedExperiment,
    name: string,
    options: { higherIsBetter: boolean },
  ): Drawn;
}

/** An experiment with the id that names it in the verdicts: the info.id of its RunLog. */
export type IdentifiedExperiment = {
  readonly id: string;
  readonly experiment: Experiment;
};

/** What one verdict compares: the ids of its two experiments and its name. */
export type Compared = {
  readonly baseline: string;
  readonly change: string;
  readonly name: string;
};

export type Score = { readonly name: string; readonly higherIsBetter: boolean };

/** change − baseline of a score that the family's graph does not reject (ADR 0019). */
export type TwoSidedInterval =
  /** At the local level alpha = α_j > 0 of the graph, such as 0.025: a (1 − alpha) interval, 97.5%. */
  | {
      readonly bounds: 'both';
      readonly alpha: number;
      readonly low: number;
      readonly high: number;
    }
  /** (−∞, ∞): the local level is 0. */
  | { readonly bounds: 'none' };

/** change − baseline of a score that the graph rejects: a half-line from 0 on its side. */
export type HalfLineInterval =
  /** [0, ∞) */
  | { readonly bounds: 'low'; readonly low: 0 }
  /** (−∞, 0] */
  | { readonly bounds: 'high'; readonly high: 0 };

export type SimultaneousInterval = TwoSidedInterval | HalfLineInterval;

export type TestedResult = TestedVerdict['result'];

/** A tested verdict with the adjusted p of the family, the result it gives and its simultaneous interval, one type for each result; verdict.p, verdict.result and verdict.difference stay raw. */
export type AdjustedVerdict<R extends TestedResult = TestedResult> =
  R extends TestedResult
    ? {
        readonly verdict: TestedVerdict;
        readonly adjusted: number;
        readonly result: R;
        readonly simultaneous: R extends 'inconclusive'
          ? TwoSidedInterval
          : HalfLineInterval;
      }
    : never;

/** An untested score: no p, no adjusted p. */
export type UntestedScore = {
  readonly verdict: UntestedVerdict;
  readonly result: 'untested';
};

export type SecondaryVerdict = AdjustedVerdict | UntestedScore;

/** One change of a family against its baseline. */
export type FamilyChange = {
  readonly baseline: string;
  readonly change: string;
  /** The changes whose primary score is tested: the k of the family. */
  readonly family: number;
};

/** The primary score is better, so the change's secondary scores have weight. */
export type OpenGate = FamilyChange & {
  readonly gate: 'open';
  readonly primary: AdjustedVerdict<'better'>;
  readonly secondaries: readonly SecondaryVerdict[];
};

/** The primary score is worse, inconclusive or untested, so no secondary score can pass. */
export type ClosedGate = FamilyChange & {
  readonly gate: 'closed';
  readonly primary: AdjustedVerdict<'worse' | 'inconclusive'> | UntestedScore;
  readonly secondaries: readonly (
    AdjustedVerdict<'inconclusive'> | UntestedScore
  )[];
};

export type ChangeVerdicts = OpenGate | ClosedGate;

/** k changes against one baseline, as one family in the graph of Bretz et al. (2009). */
export class ManyToOneVerdicts {
  constructor(options: {
    primary: Score;
    secondaries: readonly Score[];
    comparison: PairedComparison;
  });
  /** One entry for each change, in their order. Two experiments with one id are a RangeError. */
  verdicts(experiments: {
    baseline: IdentifiedExperiment;
    changes: readonly [IdentifiedExperiment, ...IdentifiedExperiment[]];
  }): readonly [ChangeVerdicts, ...ChangeVerdicts[]];
}

/** The verdict of second against first: the difference is second − first. */
export type PairVerdict = {
  readonly first: string;
  readonly second: string;
} & (AdjustedVerdict | UntestedScore);

/** Every pair of the experiments on one score, as one Holm family: the Holm graph of GraphicalBonferroni. */
export class AllPairsVerdicts {
  constructor(options: { score: Score; comparison: PairedComparison });
  /** The pairs (i, j) with i < j in the order of the experiments. Two experiments with one id are a RangeError. */
  verdicts(
    experiments: readonly [
      IdentifiedExperiment,
      IdentifiedExperiment,
      ...IdentifiedExperiment[],
    ],
  ): readonly PairVerdict[];
}
```

| Call                                        | What it does underneath                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `experiment.add(testId, scorecard, weight)` | Keeps the scorecard as one epoch of the test. The weight belongs to the case, so another weight for the same test id throws.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `paired.verdict(baseline, change, …)`: join | Pairs the tests by test id, in the order in which the baseline experiment first got them. A test id in one experiment only throws, with each such id. A test whose weight differs between the two experiments throws.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| reduce                                      | Takes the mean of the epochs of each test, name by name: Ratio(sum of the parts / k, sum of the wholes / k) for k epochs (Miller 2024, §3.1). A scorecard without the name counts as Ratio(0, 0), as in `Totals`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| resample                                    | `IidBootstrap` of `@zukhruf/statistics` draws the pairs of tests `nResamples` times, from the verdict's own stream. Each resample takes one index of the stream for each test. Fewer than two tests give an untested verdict, ask for no stream and draw nothing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| statistic                                   | On the same resampled tests: the ratio of sums of the name over the change, minus the same over the baseline, with each weight (Koehn 2004). `difference.observed` is the same statistic on all the tests.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| interval and verdict                        | The `BcaInterval` gives the marginal interval of the resamples where both experiments have a whole, with the observed difference and the jackknife that leaves out one test at a time (ADR 0023); a family cuts the same BCa estimate again at each score's local level for its simultaneous interval (ADR 0019). A verdict whose BCa interval has no value (an observed difference beyond every resample) is untested; a distribution or a jackknife with no spread, read with numpy.allclose, gives [c, c] or the bias-corrected interval. The verdict is `decide(p, observed, higherIsBetter)`: inconclusive when p is above 0.05, else better or worse by the sign of the observed difference in the direction of the name; the interval is there to read, since at p = 0.05 exactly a BCa bound can reach 0 (#6367, ADR 0023). With no such resample, or no whole in an experiment on all the tests, the verdict is untested (#6267). |
| p                                           | `PairedPermutation` of `@zukhruf/statistics`, after the bootstrap's draws: each of `nResamples` resamples swaps the baseline and the change of each test, or keeps them, with one index below 2 of the same stream for each test, and the p is scipy's two-sided p, never 0 when drawn. With 2^n patterns at most `nResamples`, it takes every pattern and draws nothing. The caller applies a correction, such as Holm (ADR 0014).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| counts                                      | Counts the tests by the sign of (change value − baseline value), with the direction: improvements, regressions and ties.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| means                                       | `means`: the ratio of sums of the name over the paired tests for the baseline and for the change; `change − baseline` is `difference.observed`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| effect size                                 | `effectSize`: `difference.observed` over the sample deviation (ddof 1) of the tests' delta-method terms (Deng et al. 2018; Sakai's ES_paired at weight 1 and whole 1), `{ kind: 'standardized', value }`; `{ kind: 'constant', difference }` when the terms are all equal.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

`Bootstrap` and `PairedComparison` use one statistic, the ratio of sums of `Experiment#total` over the units of the tests of their experiments: `Bootstrap` for one experiment, `PairedComparison` for the difference of two (ADR 0004, ADR 0010). So the interval of `Bootstrap` is the interval of `Experiment#total`, which equals the number of `Totals` when each test has the same number of epochs, and the interval of `PairedComparison` is the interval of its observed difference.

The design does not resample clustered tests, such as many questions about one page, and it reduces the epochs only by the mean.

| Who uses it                                  | For                                                                                    | Backlog                                     |
| -------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------- |
| context-compiler, startup-credits page kinds | jev-1.14 against another model on the 121 pages, with the runs of each model as epochs | context-compiler #3882 slice 2, mutex #3870 |
| context-compiler, startup-credits offers     | a run against the baseline run of its harness, for recall, precision, kind and amount  | mutex #3870, context-compiler #3882         |

## Decide whether a change ships

The package has `RiskAwareDecision` (capricious #8014, [ADR 0020](docs/adr/0020-a-decision-ships-a-change-only-when-its-success-measures-win-and-its-guardrails-hold.md), [recipe](docs/recipes/decide-whether-a-change-ships.md)).

Verdicts say better, worse or inconclusive on each measure; a decision says `ship` or `dont-ship` under a rule stated before the runs. The rule gives each measure a role: the success measures, which the change sets out to improve; the guardrails, which it must not make worse by more than a margin; and the secondary measures, which it reports. The rule is Spotify's risk-aware Decision Rule 2 (arXiv 2402.11609): ship if and only if a success measure won (or the rule has none), every guardrail is safe and no success measure lost. Each measure is read in the direction of its scorer's `higherIsBetter`, never the rule's.

```ts
import { RiskAwareDecision } from '@zukhruf/evals';

const decision = new RiskAwareDecision({
  rule: {
    success: ['recall'],
    guardrails: [{ measure: 'brier', margin: { absolute: 0.05 } }],
    secondaries: ['precision'],
  },
  // Each measure's name and direction; a Measure of ./ranking is one.
  measures: [
    { name: 'recall', higherIsBetter: true },
    { name: 'brier', higherIsBetter: false },
    { name: 'precision', higherIsBetter: true },
  ],
  comparison: paired, // the PairedComparison of "Compare two experiments"
}).decide({ baseline: haiku, change: deepseek });

decision.decision; // 'ship' or 'dont-ship'
for (const measure of decision.measures) measure.status; // its reason
```

| Test            | Of                                 | Null hypothesis, D = change − baseline, s = +1 where higher is better, −1 where lower is | Level                                                | Status when it rejects |
| --------------- | ---------------------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------- | ---------------------- |
| superiority     | each success measure               | sD ≤ 0                                                                                   | one-sided, 1 − 0.05 / \|success\|                    | won                    |
| non-inferiority | each guardrail                     | sD ≤ −margin                                                                             | one-sided, 0.95, uncorrected                         | safe, unless lost      |
| deterioration   | each success measure and guardrail | sD ≥ 0                                                                                   | one-sided, 1 − 0.05 / (\|success\| + \|guardrails\|) | lost                   |

Each bound is a one-sided BCa cut of the paired bootstrap distribution that `PairedComparison#draw` keeps, the one that its marginal interval comes from: a bootstrap adaptation of a rule that Spotify states for z-tests. A test rejects when its bound lies strictly beyond its threshold: 0, or −margin where higher is better and +margin where lower is. A margin is `{ absolute }` in the measure's units, or `{ relative }`, a share of the baseline's mean, as Spotify's confidence 4.1.0 reads `non_inferiority_margins` (a golden test checks the threshold to the last bit). A success measure or guardrail whose tests do not reject is neutral; one that `PairedComparison` leaves untested is `untested`, and neither wins nor is safe. A secondary measure carries its difference and its marginal 95% interval, and never decides.

```ts
/** A guardrail's largest allowed loss, a finite number above 0: in the measure's units, or a share of the baseline's mean, which must be above 0. */
export type Margin =
  | { readonly absolute: number; readonly relative?: never }
  | { readonly relative: number; readonly absolute?: never };

export type Guardrail<Measure extends string = string> = {
  readonly measure: Measure;
  readonly margin: Margin;
};

/** The roles of a decision's measures; it has a success measure or a guardrail. */
export type DecisionRule<Measure extends string = string> =
  | {
      readonly success: readonly [Measure, ...Measure[]];
      readonly guardrails: readonly Guardrail<Measure>[];
      readonly secondaries: readonly Measure[];
    }
  | {
      readonly success: readonly Measure[];
      readonly guardrails: readonly [
        Guardrail<Measure>,
        ...Guardrail<Measure>[],
      ];
      readonly secondaries: readonly Measure[];
    };

/** A bound of change − baseline at its level, and the threshold its test reads it against. */
export type OneSidedBound =
  | { readonly level: number; readonly threshold: number; readonly low: number }
  | {
      readonly level: number;
      readonly threshold: number;
      readonly high: number;
    };

/** Each measure: its role, name, direction, paired tests and ties, then its means, bounds and status, or status 'untested'. */
export type MeasureOutcome =
  SuccessOutcome | GuardrailOutcome | SecondaryOutcome;

export type Decision = {
  readonly baseline: string;
  readonly change: string;
  readonly rule: DecisionRule;
  readonly decision: 'ship' | 'dont-ship';
  readonly measures: readonly MeasureOutcome[];
};

/** Spotify's Decision Rule 2 on one change. A measure named twice (in the rule or in measures), a rule with no success measure and no guardrail, and a margin that is not a finite number above 0 are a RangeError; a measure that no score names a TypeError. */
export class RiskAwareDecision {
  constructor(options: {
    rule: DecisionRule;
    measures: readonly Score[];
    comparison: PairedComparison;
  });
  decide(experiments: {
    baseline: IdentifiedExperiment;
    change: IdentifiedExperiment;
  }): Decision;
}
```

## Look a measure up by its name

A verdict, a decision and a scorecard name each measure, and a host that holds only the name, such as a row of a page or a column of a table, reads its direction from the list of measures. `byName` gives that list as a `ReadonlyMap` by name, the lookup that `compareRuns`, `decideRuns` and `RelevanceEvaluator` read their measures with. A list that names one measure twice is a `RangeError` that names it.

```ts
import { type Score, byName } from '@zukhruf/evals';

const measures: readonly Score[] = [
  { name: 'recall', higherIsBetter: true },
  { name: 'brier', higherIsBetter: false },
];

byName(measures).get('brier')?.higherIsBetter; // false
```

## Compare structured values

`./structured` compares a structured value with the value that a person labelled: one walk pairs the leaves of the two values, the alignment of each array is a Strategy (by position, or by best match with the Hungarian algorithm), and each scorer gives a ratio for one record. SOB's evaluate.py is a configuration of the same scorers. [docs/structured.md](docs/structured.md) shows the whole API: `ComparisonSpec`, `TreeWalk`, `Comparison`, `PathMatches`, `ValueMatches`, `PartialCreditMatches`, `ItemMatches`, `TokenF1`, `TypePrecision`, `RequiredKeyRecall`, the gates, `PerField`, `JsonSchema`, `ValueVarsCase` and `TextVarsCase`. Its decisions are the ADRs in [docs/adr/structured](docs/adr/structured), from the time when it was `@zukhruf/structured-eval`.

It needs two optional peers: `npm install @zukhruf/evals @cfworker/json-schema munkres`.

## Score labels

`./classification` compares the actual labels of an answer with its expected labels. One label is a set of one label, so one model serves multiclass answers (one class) and multilabel answers (a set of classes). The arithmetic follows scikit-learn 1.9.1, bit for bit (ADR 0003). The golden tests compare each number with the output of `src/classification/fixtures/sklearn/generate.py`.

It needs no peer: `npm install @zukhruf/evals`. Its sums are `sum` and `mean` of `@zukhruf/statistics`, which give `numpy.sum` and `numpy.mean` bit for bit.

### For each answer

A case holds the expected labels and the weight: `new LabelCase({ expected, weight })`. `expected` is a label or a list of labels. `LabelVarsCase` reads `vars.expected` and `vars.weight` of a test (a test without a weight weighs 1).

`new LabelComparer({ labels })` reads the actual labels of an answer and gives a `LabelComparison`. `labels` is the class set (see [The class set](#the-class-set)), and each comparison holds it. The comparer reads a label or a list of labels as they are. It reads text in this order:

1. A JSON array of labels gives those labels.
2. A number gives a number label, but only when each expected label of the case is a number. So `"7"` matches the label `7` and the label `"7"`.
3. Other text is one string label, without its white space at the start and the end.

`comparison.labels()` gives the class set, in the order that the caller gives. `comparison.only(label)` gives the comparison of one class: its class set is `[label]`, and each side keeps the label when it has it.

The matches of a comparison count one answer:

| Matches                   | Hits                             | Actual                   | Expected               |
| ------------------------- | -------------------------------- | ------------------------ | ---------------------- |
| `new ClassMatches(label)` | 1 when both sides have the label | 1 when the answer has it | 1 when the case has it |
| `new AllClassMatches()`   | the classes that both sides have | the actual classes       | the expected classes   |

`AllClassMatches` counts only the classes of the class set of the comparison. `LabelsMatch` is a gate: it holds when the actual labels are the expected labels. `new PerClass(scorer)` gives one ratio for each class of the class set, under the label `${class} ${label}`, in the order of the class set.

`Totals` of these ratios gives scikit-learn's numbers, bit for bit, for integer weights:

- `ClassMatches` gives the precision, recall and F1 of each class (`average=None`).
- `AllClassMatches` gives the micro average.
- `LabelsMatch` gives `accuracy_score` (for multilabel answers, the subset accuracy).

So a promptfoo run gives the micro precision, recall and F1, and the score of each class, in its column headers.

### For a whole run

A macro average or a weighted average is not a ratio of sums: it needs the score of each class first. `ClassCounts` keeps the counts of each class: the true positives (hits), the predicted (actual) and the true (expected). It adds the weight of each answer in the order of the answers, as numpy's `bincount` does. torchmetrics does the same with `update()` and `compute()`.

```ts
import {
  ClassCounts,
  LabelCase,
  LabelComparer,
  MacroAverage,
  WeightedAverage,
} from '@zukhruf/evals/classification';

const counts = ClassCounts.of({
  labels: ['a', 'b'],
  expected: ['a', 'b', 'b'],
  actual: ['a', 'a', 'b'],
});

counts.accuracy(); // accuracy_score
counts.fBeta({ beta: 1, average: new MacroAverage() }); // f1_score(average='macro')
counts.precision({ average: new WeightedAverage() }); // precision_score(average='weighted')
counts.confusionMatrix().rows(); // confusion_matrix, the classes in the order of labels

// The same counts, one answer at a time:
const run = new ClassCounts({ labels: ['a', 'b'], multilabel: false });
const testCase = new LabelCase({ expected: 'a', weight: 1 });
const comparer = new LabelComparer({ labels: ['a', 'b'] });
run.add(comparer.compare('a', testCase), testCase.weight);
```

- `ClassCounts.of({ labels, expected, actual, weights })` builds multiclass counts from two arrays of labels. `labels` is the class set. `weights` is optional, and an answer without a weight weighs 1.
- `ClassCounts.ofIndicators({ expected, actual, weights })` builds multilabel counts from two label indicator matrices. Each column is a class, also when no answer has it.
- `new ClassCounts({ labels, multilabel })` starts empty, and `add(comparison, weight)` adds one answer to the classes of the class set of the counts. Multiclass counts refuse an answer with no label or more than one label on a side.
- `labels()`, `support()` and `confusionMatrix()` give the classes of the class set, in its order.
- `average` is a Strategy: `new MicroAverage()`, `new MacroAverage()`, `new WeightedAverage()` or `new BinaryAverage(positiveLabel)`. `Average.of(classes, score)` gives one number from the score of each class. The micro average adds the counts with numpy's pairwise sum. The macro average is numpy's `nanmean`. The weighted average is scikit-learn's `_nanaverage`: it drops each NaN score with its weight, and it gives the plain mean when the weights add up to 0. `BinaryAverage` reads the class set. It throws for multilabel counts, for a class set of more than two classes, and for a positive label outside the class set. The samples average is a `SampleAveraged` scorer, because it needs the value of each answer.
- `zeroDivision` is the score of a class whose denominator is 0: 0 (the default, as scikit-learn's `"warn"` gives), 1 or `NaN`. A macro average and a weighted average skip a `NaN` score.
- `form` is the arithmetic of the F-measure (ADR 0003). `new CountsForm()` is scikit-learn's and the default. It also gives the bits of TREC's F0.5 for integer counts. `new PrecisionRecallForm()` is van Rijsbergen's and SOB's.
- `confusionMatrix()` throws for multilabel counts, as scikit-learn raises.

### The class set

[ADR 0006](docs/adr/0006-classification-counts-only-the-classes-that-the-caller-gives.md) gives this rule. A harness can state any text, such as the answer null of a failed call. If the answers give the classes, each such text adds a class, and the macro averages change. So the caller gives the class set, scikit-learn's `labels`, to the comparer and to the counts. The answers never add a class.

```ts
import { ClassCounts, LabelComparer } from '@zukhruf/evals/classification';

const pageKinds = ['program', 'home', 'list', 'investor', 'other'];
const comparer = new LabelComparer({ labels: pageKinds });
const counts = new ClassCounts({ labels: pageKinds, multilabel: false });
```

A label outside the class set counts in no class, as scikit-learn gives it when the caller gives `labels`. An actual label outside it is a miss of the expected class, and it is not a predicted count of any class. `LabelsMatch` still reads it as a wrong answer. `PerClass` and `AllClassMatches` read the class set of the comparison, so they take no `labels`. `ClassCounts.ofIndicators` takes its classes from the columns. To port a scikit-learn call with `labels=None`, give the sorted labels of both sides.

### Probabilities

`ProbabilityComparer` reads the actual probability of each class of an answer and gives a `ProbabilityComparison`. The answer is a `Map`, a plain object or the JSON text of an object. A key is a number label when the expected label is a number. A probability outside [0, 1] throws a `RangeError`, and a key that is not a label throws a `TypeError`. The case has one expected label.

`BrierScore` follows scikit-learn's `brier_score_loss`. For one answer, it adds the squares of (1 for the expected label, else 0, minus the probability) over the classes in sorted order, with numpy's pairwise sum. For two classes, it multiplies the sum by 0.5. `new BrierScore({ positiveLabel })` reads only the probability p of the positive label, and the two classes are 1 − p and p. `form` is the arithmetic of the score of p (ADR 0003). `new TwoColumnForm()` is scikit-learn's and the default: 0.5 × the sum of the squares of the two classes. `new SquaredErrorForm()` is (p − y)², as numpy gives `np.mean((p - y) ** 2)`. The two forms can differ in the last bit. A form needs `positiveLabel`. Its ratio is the score of one answer over 1. `brierScore.mean(comparisons, weights)` gives the score of a whole run with numpy's pairwise sum, bit for bit.

## Score ranked lists

`./ranking` compares the ranked list of one query with the qrels of that query: the grade of each judged document. Each measure gives a ratio for one query, and the mean over the queries is the mean of the run. The arithmetic follows pytrec_eval 0.5.11, bit for bit, because every MTEB and BEIR number comes from it ([ranking ADR 0001](docs/adr/ranking/0001-ranking-follows-pytrec-eval-per-query-and-the-run-takes-the-mean-of-the-queries.md)), and the order of scored ids follows trec_eval 10.0, which compares the scores as doubles where pytrec_eval's wheels compare them as C floats ([ranking ADR 0002](docs/adr/ranking/0002-ranking-orders-scored-ids-by-the-exact-score-as-trec-eval-10-does.md)). The golden test compares each number with the output of `src/ranking/fixtures/pytrec-eval/generate.py` (pytrec_eval built against trec_eval 10.0), on the 44 cases of `src/ranking/fixtures/pytrec-eval/cases.json`. A second golden test, `src/ranking/mteb.golden.test.ts`, compares each number with what MTEB 2.26.28 gives through its own functions, from `src/ranking/fixtures/mteb/generate.py`: ties, `skip_first_result`, `top_ranked`, MTEB's cutoffs, a query that judges no document relevant, a query with empty qrels and the mean over the queries. MTEB ranks by the score as a C float in its ndcg, map, recall, precision and hit rate, which come from pytrec_eval's wheel, and as a double in its own MRR@k, so two scores that are one float32 are where `./ranking` differs from those five (ranking ADR 0002). MTEB rounds the means of those five to 5 decimals; `./ranking` gives the mean unrounded. Its nAUC keys come from `nauc` of the core over `confidenceScores` of `./ranking` ([ranking ADR 0003](docs/adr/ranking/0003-nauc-is-in-the-core-and-the-confidence-scores-of-a-query-in-ranking.md)).

Qrels are incomplete: a test collection grades only the documents that the systems of its time found (the pool), so a new system finds documents that nobody graded. `./ranking` measures that coverage and scores around it with trec_eval 10.0's measures: `unj`, `bpref`, `infAP` and the judged-only scoring of `-J` ([ranking ADR 0004](docs/adr/ranking/0004-ranking-scores-incomplete-qrels-as-trec-eval-10-does.md)).

It needs no peer: `npm install @zukhruf/evals`.

### For each query

A case holds the qrels and the weight: `new QrelsCase({ expected, weight })`. `expected` is a `Map` of document ids and their grades. A grade is a safe integer, a whole number from -9007199254740991 to 9007199254740991 (`Number.isSafeInteger`), in `QrelsCase`, in `Qrels` and in every format of qrels ([ranking ADR 0007](docs/adr/ranking/0007-trec-files-are-read-as-trec-eval-reads-them.md)). An id of a document or of a query is never the empty string, anywhere in `./ranking`: an empty id names nothing, and no line of a TREC file can hold it. Each part that takes ids refuses one ([ranking ADR 0029](docs/adr/ranking/0029-an-id-is-never-the-empty-string.md)). `QrelsVarsCase` reads `vars.expected`, an object of document ids and their grades, and `vars.weight` (a test without a weight weighs 1).

`new RankingComparer()` reads the ranked list of an answer and gives a `Ranking`. The answer is one of these, or its JSON text:

1. A list of ids. The order of the list is the rank.
2. A list of scored ids, `{ id, score }`. They rank as trec_eval 10.0 ranks them: by the score as a double, from the highest, and equal scores put the greater id by code points first ([ranking ADR 0002](docs/adr/ranking/0002-ranking-orders-scored-ids-by-the-exact-score-as-trec-eval-10-does.md)).

A list that holds a document twice is a `RangeError`, as trec_eval refuses it. A list that holds an empty id is one too.

These rules come from trec_eval:

- A measure reads a grade at or above its relevance level as relevant. The level is 1 unless the measure says another, and nDCG reads the grade. A grade of 0 is judged nonrelevant, and a judged grade below the level is nonrelevant too.
- A negative grade is in the pool but unjudged, such as a document that a sampled pool did not grade. A document that the qrels do not hold is not in the pool. Both are unjudged documents, and `isJudged(grade)` is false for both: for a grade below 0 and for `undefined`.
- Most measures read a grade of 0 and an unjudged document as not relevant. Such a document takes its rank, so it pushes the documents after it down. `Unjudged`, `BinaryPreference`, `InferredAveragePrecision` and the judged-only measures tell them apart.
- A query with no relevant document gives a ratio with the whole 0. `new SampleAveraged(scorer, { whenEmpty })` says what it is worth. `whenEmpty: 0` is the rule of trec_eval and pytrec_eval.

| Measure                          | Ratio for one query                                                                                                                                                                                | Relevance level  | trec_eval    | Name         |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ------------ | ------------ |
| `new NormalizedDcg({ k })`       | DCG of the first k ranks over the DCG of the ideal ranking; gain = grade, discount log2(rank + 1); the ideal ranks the positive grades of the qrels, also of documents that the list does not hold | none: the grade  | `ndcg_cut_k` | `nDCG@k`     |
| `new RankedRecall({ k })`        | relevant documents in the first k ranks, of the relevant documents of the qrels                                                                                                                    | `relevanceLevel` | `recall_k`   | `R@k`        |
| `new RankedPrecision({ k })`     | relevant documents in the first k ranks, of k (nonrelevant documents fill a short list)                                                                                                            | `relevanceLevel` | `P_k`        | `P@k`        |
| `new AveragePrecision({ k })`    | the sum of the precision at each relevant rank in the first k, of the relevant documents                                                                                                           | `relevanceLevel` | `map_cut_k`  | `AP@k`       |
| `new AveragePrecision()`         | the same, over the whole list                                                                                                                                                                      | `relevanceLevel` | `map`        | `AP`         |
| `new ReciprocalRank({ k })`      | 1 of the rank of the first relevant document in the first k, else 0 of 1                                                                                                                           | `relevanceLevel` | —            | `RR@k`       |
| `new ReciprocalRank()`           | the same, over the whole list                                                                                                                                                                      | `relevanceLevel` | `recip_rank` | `RR`         |
| `new HitRate({ k })`             | 1 of 1 when a relevant document is in the first k ranks, else 0 of 1                                                                                                                               | `relevanceLevel` | `success_k`  | `Success@k`  |
| `new Unjudged({ k })`            | unjudged documents in the first k ranks, of k (judged documents fill a short list)                                                                                                                 | none             | `unj_k`      | `Unjudged@k` |
| `new BinaryPreference()`         | for each relevant document, 1 − min(judged nonrelevant above it, R) / min(N, R), of R; R and N are the relevant and the judged nonrelevant documents of the qrels; unjudged documents are skipped  | `relevanceLevel` | `bpref`      | `Bpref`      |
| `new InferredAveragePrecision()` | average precision estimated from a sampled pool: a negative grade is pooled but unjudged, and a document outside the qrels adds a 0                                                                | `relevanceLevel` | `infAP`      | `infAP`      |

`k` is a whole number of 1 or more. Any other `k` is a `RangeError`. A `k` beyond the end of the list reads the whole list.

A measure with `relevanceLevel` reads a grade of that level or more as relevant, as trec_eval's `-l` and ir_measures' `rel` do: `new ReciprocalRank({ relevanceLevel: 2 })` is `RR(rel=2)`, the official measure of TREC DL. The level is 1 when the measure has none. It is a whole number of 1 or more; any other level is a `RangeError`. R, bpref's N and the whole of each binary measure follow the level, so a query with no grade at the level gives the whole 0. `NormalizedDcg` and `Unjudged` take no level: nDCG's gain is the grade at every level, as trec_eval's is. Measures of different levels can share one list: each names its level, `Success(rel=2)@5` beside `Success@5` ([ranking ADR 0005](docs/adr/ranking/0005-a-binary-measure-reads-its-relevance-level-and-ndcg-reads-the-grade.md), [recipe](docs/recipes/score-at-a-relevance-level.md)).

`RankedMatches`, `NormalizedDcg`, `AveragePrecision`, `ReciprocalRank` and `HitRate` take `judgedOnly: true`. The measure then scores the condensed list: the list without its unjudged documents, in the same order, against the same qrels, as trec_eval's `-J` and ir_measures' `judged_only` do. R and the ideal of nDCG stay those of the qrels. Give a measure twice, with and without `judgedOnly`, to see how much the unjudged documents cost a run. trec_eval warns that numbers made with `-J` are easy to take for ordinary ones, and a judged-only measure names itself so: `nDCG(judged_only=True)@10`, never `nDCG@10`.

### The name of a measure

Each measure is a `Measure`: a `Scorer<Ranking>` that owns its `name`, as an ir_measures measure object does. It prints the name that ir_measures 0.4.3 prints for the same measure (`str(measure)`), from its options, so a host lists measures and never names them by hand ([ranking ADR 0020](docs/adr/ranking/0020-a-ranking-measure-owns-its-ir-measures-name.md)):

- the measure's name, never an alias: `RR`, not `MRR`; `AP`, not `MAP`;
- in parentheses, each param that differs from its default, `rel` before `judged_only` (the order of ir_measures' `SUPPORTED_PARAMS`), a flag as Python prints it: `Success(rel=2,judged_only=True)@10`; a level of 1 and `judgedOnly: false` are not printed, given or not;
- then `@` and the cut-off, when the measure has one: `RR` over the whole list, `RR@10` over the first 10.

The type of `name` is the same string: `new HitRate({ k: 5, relevanceLevel: 2 }).name` is typed `'Success(rel=2)@5'`, so a host that names a measure by a string, in a comparison design or a decision rule, gets a compile error for a name that no measure of its list prints. A `k` typed `number` gives `` `Success@${number}` ``. `Unjudged` has no ir_measures measure (ir_measures' `Judged@k` divides by the length of a shorter list and counts a negative grade as judged), so its name, `Unjudged@k`, is its own in the same grammar. A golden test checks every name against ir_measures 0.4.3 (`src/ranking/fixtures/ir-measures/generate.py`). Each class is generic over its options object and prints its name, in its type and at runtime, from the options that it reads and no other: an option that it does not read, such as a relevance level of `NormalizedDcg`, does not compile, also from a variable shared with other measures. To hold measures of any options in a field or a list, annotate with `Measure`, not with the bare class.

`Precision` and `Recall` stay generic over their input, with no name: `RankedPrecision` and `RankedRecall` are each over `RankedMatches`, `P@k` and `R@k`.

To read a measure from its name, such as a `--measure nDCG@10` flag, call `parseMeasure(name)`, as ir_measures' `parse_measure` reads a name. It reads the bases of the package's measures and their ir_measures aliases, and the params `rel` and `judged_only` in either order and at their defaults; the measure prints its canonical name, so `parseMeasure('MRR@10').name` is `'RR@10'`. A name that no measure of the package has is a `RangeError` that names it: the names that ir_measures refuses, and `nDCG` with no cut-off, `rel=0`, `@0`, `cutoff=` and white space, which ir_measures reads and the package does not. A golden test reads each name of a fixture that ir_measures 0.4.3 made ([ranking ADR 0025](docs/adr/ranking/0025-a-measure-is-also-parsed-from-its-ir-measures-name.md)).

```ts
import { RelevanceEvaluator, parseMeasure } from '@zukhruf/evals/ranking';

const measures = ['nDCG@10', 'MRR@10', 'P(rel=2)@5'].map(parseMeasure);
measures.map(({ name }) => name); // ['nDCG@10', 'RR@10', 'P(rel=2)@5']
const evaluator = new RelevanceEvaluator(qrels, measures);
```

### A measure of your own

A measure is a `Measure`: a `Scorer<Ranking>` with a `name`. Give it a name in ir_measures' grammar, so it reads like the others and ir_measures could print it: an identifier, its params in parentheses as Python prints them (a string in single quotes), then `@` and its cut-off, with no white space. `Ranking` gives what each measure of `./ranking` reads: `ids`, the document id at each place from the best (`ids[i]` has `grades[i]`); `grades`, the grade at each place, undefined for a document that the qrels do not hold; `ideal`, the positive grades of the qrels from the highest; `qrels`, the judged documents of the query and their grades, also those that the list does not hold; `relevant(level)` and `nonrelevant(level)`; and `judgedOnly()`, the condensed list, whose `ids` and `grades` stay aligned. A measure that reads a fact of a document beside its grade reads it from the id, as ir_measures' custom measures read `doc_id` and TREC Fair Ranking's per-group measures read a table of document groups. This one counts the places in the first k whose grade is at least a level and whose id starts with a source:

```ts
import { Ratio } from '@zukhruf/evals';
import type { Measure, Ranking } from '@zukhruf/evals/ranking';

class UsefulFrom implements Measure {
  readonly higherIsBetter = true;
  readonly name: string;
  readonly #options: { k: number; level: number; source: string };

  constructor(options: { k: number; level: number; source: string }) {
    this.#options = options;
    const { k, level, source } = options;
    this.name = `UsefulFrom(source='${source}',rel=${level})@${k}`;
  }

  score(ranking: Ranking): Ratio {
    const { k, level, source } = this.#options;
    const count = ranking.ids
      .slice(0, k)
      .filter(
        (id, place) =>
          id.startsWith(source) && (ranking.grades[place] ?? -1) >= level,
      ).length;
    return new Ratio(count, k);
  }
}
```

`new UsefulFrom({ k: 4, level: 2, source: 'pubmed:' })` is named `UsefulFrom(source='pubmed:',rel=2)@4` and gives `Ratio(1, 4)` for the list `pubmed:1` (grade 2), `wiki:1` (2), `pubmed:2` (1), `pubmed:4` (not judged): one place of the first four is a PubMed passage of grade 2 or more.

### For a whole run

Every leader takes the mean over the queries: trec_eval, pytrec_eval, ranx and ir_measures. `RelevanceEvaluator` takes a list of measures and scores each under its own name, refusing a list that names one twice; it gives each measure to `SampleAveraged`, so its ratio is its value over 1, and `Totals`, `Bootstrap` and `PairedComparison` then read the mean over the queries.

```ts
import {
  AveragePrecision,
  NormalizedDcg,
  RankedPrecision,
  RankedRecall,
  ReciprocalRank,
  RelevanceEvaluator,
} from '@zukhruf/evals/ranking';

const evaluator = new RelevanceEvaluator(qrels, [
  new NormalizedDcg({ k: 10 }), // nDCG@10
  new RankedRecall({ k: 100 }), // R@100
  new RankedPrecision({ k: 10 }), // P@10
  new AveragePrecision({ k: 100 }), // AP@100
  new ReciprocalRank({ k: 10 }), // RR@10
]);
const { scores, meanScores } = evaluator.evaluate(run);
meanScores.get('nDCG@10'); // the mean over the judged queries
```

The mean of `Totals` is CPython's `sum(values) / len(values)`, which MTEB and BEIR take. pytrec_eval's `compute_aggregated_measure` takes numpy's mean, which differs in the last bit for 178 of the 1,892 means of the golden cases (numpy 2.5.4, measured 2026-12-08). A plain `Precision` with no `SampleAveraged` gives the sum of the hits over the sum of the k: the same number in algebra, and other bits in 21 of 148 means.

To score whole runs, give `RelevanceEvaluator` the `Qrels` and a list of measures, as pytrec_eval's `RelevanceEvaluator(qrels, measures)` and ir_measures' `evaluator(measures, qrels)` take them; each is scored under its own name, and a list that names one twice is a `RangeError`. `evaluate(run)` scores each query that the qrels judge, a query that the run lacks as 0 (trec_eval's `-c`), so every run of one evaluator is scored on the same queries; a judged query with no relevant document scores 0 and counts in the mean, as in trec_eval, pytrec_eval, ranx, BEIR and MTEB, which drop only a query with no judgment, and `Qrels` holds none. Every document of the run keeps its rank, a query's own document too. To score a run on a test collection, use `RetrievalEvaluator` of `@capricious/collections`, which drops each query's own document first when the collection sets `ignoreIdenticalIds` ([Read, pool and score a test collection](#read-pool-and-score-a-test-collection); [ranking ADR 0030](docs/adr/ranking/0030-evals-holds-judgments-runs-and-measures-and-no-test-collection.md), [ranking ADR 0026](docs/adr/ranking/0026-a-relevance-evaluator-also-scores-runs-on-qrels-alone-as-pytrec-eval-does.md)). It gives `scores`, measure → query → value, and `meanScores`, the mean of `Totals`. `TrecRes` writes the scores as trec_eval's `-q` text and reads them back ([ranking ADR 0016](docs/adr/ranking/0016-a-relevance-evaluator-scores-runs-on-a-test-collection-and-a-depth-pool-pools-them-as-the-leaders-of-ranked-lists-do.md), [recipe](docs/recipes/score-runs-on-a-test-collection.md)).

To compare runs from their scores, as ranx's `compare` does, give each run's `RunScores` to `compareRuns(declared, scores, measures, coverage)`, whose `measures` gives each measure of the design its direction by its name (`{ name, higherIsBetter }`; the list of `Measure`s that scored the runs is one), and whose `declared.test` holds the resamples and the seed (#8245). Each verdict draws from its own NumPy generator, `default_rng` of the SHA-256 of the JSON `[seed, baseline, change, measure]` read as a big-endian integer, so declaring another measure or run moves no other verdict (#8224); an all-pairs pair's baseline is its first run. `RunScorecards` makes each query a test of weight 1 and each measure a `Ratio(value, 1)`, and the declared design's strategy, built with one `PairedComparison`, gives its verdicts: `ManyToOneVerdicts` for one baseline and its changes, or `AllPairsVerdicts` for each measure of every pair. `compareRuns` asks the strategy for the runs and the measures that it compares, and never reads the design's kind (#8245). A host reads the same from `ComparisonDesign.from(design).systems` and `.measures`, with no test: a many-to-one design's baseline first, then its changes, and its primary measure first; the runs keep the declaration's own names, such as a run at a revision. `JsonVerdicts` writes the result as the verdicts JSON and reads it back, as ranx's `Report.save` keeps a comparison ([ranking ADR 0017](docs/adr/ranking/0017-runs-compare-from-their-per-query-scores-and-the-verdicts-are-a-json-format-as-ranx-compare-and-report-save-do.md), [recipe](docs/recipes/compare-runs-from-their-scores.md)).

To decide whether a change ships against a baseline, give the two runs' `RunScores` to `decideRuns(declared, scores, measures)`, whose declaration names the baseline run, the change run, the `DecisionRule` and the `test` ([ADR 0020](docs/adr/0020-a-decision-ships-a-change-only-when-its-success-measures-win-and-its-guardrails-hold.md), [recipe](docs/recipes/decide-whether-a-change-ships.md)). It uses the `PairedComparison` of `compareRuns`, so a measure draws the same resamples in a decision and in a comparison of the same runs and seed. `JsonDecision` writes the result as the decision JSON and reads it back; `parse` refuses a status or a decision that the file's bounds do not give.

### How well the confidence predicts the score

`nauc(confidence, metrics)` gives the normalized area under the abstention curve, nAUC ([arXiv 2402.12997](https://arxiv.org/abs/2402.12997)), as MTEB 2.26.28 computes it: abstain on the least confident instances first, at the rates 0.0 to 0.9, and compare the area under the curve of the mean metric that is left with the flat curve (0) and the oracle curve, which abstains on the worst metrics first (1). It is in the core, because the instances can be the tests of any family. `confidenceScores(scores)` of `./ranking` gives MTEB's three confidences of one query from the scores of its ranked list, in the order of the answer: `max`, `std` (numpy.std) and `diff1`, the margin between the two highest scores ([ranking ADR 0003](docs/adr/ranking/0003-nauc-is-in-the-core-and-the-confidence-scores-of-a-query-in-ranking.md)).

```ts
import { nauc } from '@zukhruf/evals';
import { confidenceScores } from '@zukhruf/evals/ranking';

const confidences = runs.map((scores) => confidenceScores(scores).max);
const ndcgAt10 = scorecards.map(
  (scorecard) => scorecard.ratios.get('nDCG@10')?.value ?? 0,
);
nauc(confidences, ndcgAt10); // MTEB's nauc_ndcg_at_10_max
```

With promptfoo, one test is one query: `vars.expected` holds its qrels, and the output is its ranked list. Give `ScorerAssertion` the comparer and `new QrelsVarsCase()`, as in [Use it with promptfoo](#use-it-with-promptfoo).

### Read and write qrels and runs

The **qrels** of a retrieval eval are, for each query, the grade of each judged document. A **run** is one system's scored documents for each query, and its name. `./ranking` reads and writes both in the formats that the leaders read:

- **TREC files**, as trec_eval reads them ([ranking ADR 0007](docs/adr/ranking/0007-trec-files-are-read-as-trec-eval-reads-them.md)): qrels lines `query 0 document grade`, run lines `query Q0 document rank score name`, with the fields split on any white space.
- **ranx's qrels JSON** ([ranking ADR 0010](docs/adr/ranking/0010-qrels-on-disk-are-ranxs-qrels-json.md)): `{ query: { document: grade } }`. It is the on-disk qrels of an eval.
- **BEIR's qrels TSV**, `qrels/<split>.tsv` of a BEIR folder, as BEIR's `GenericDataLoader` reads it: a header, then lines of query, document and grade.
- **JSON Lines** ([ranking ADR 0024](docs/adr/ranking/0024-qrels-and-a-run-are-also-json-lines-under-the-keys-a-host-names.md)): qrels rows as MTEB writes them, one grade a line, and a run with one query a line, under the keys that the host names.

A **format** parses the text of one file and stringifies a value back to it: `TrecQrels`, `BeirQrels`, `JsonQrels` and `JsonLinesQrels` for `Qrels`, `TrecRun` and `JsonLinesRun` for `Run`, `TrecRes` for `RunScores`. It gets the text and opens no file ([ranking ADR 0013](docs/adr/ranking/0013-a-layout-reads-and-writes-a-test-collection-and-a-format-parses-and-stringifies-one-file.md)). The values keep only their constructors.

A reader of your own reads each line of JSON Lines with `parseRow(where, line)` and makes a `new Row(where, fields)` of a row of another file, such as parquet. A null of parquet is a field that the row lacks, so leave it out of `fields`. `where` is the place of the row, the file and then the line or the row, and each refusal starts with it, as the refusals of the package do ([Errors](#errors)):

```ts
import { parseRow } from '@zukhruf/evals/ranking';

const row = parseRow('topics.jsonl: line 2', '{"_id": 7, "text": 5}');
row.id(['_id', 'id']); // '7', the first of the fields that the row has
const text = row.field('text');
if (typeof text !== 'string') throw row.fieldError('text', 'a string', text);
// RefusedValueError: topics.jsonl: line 2: text is a string, not 5
```

When each row is a grade, give the rows to a `QrelsBuilder`, which checks them and builds the `Qrels` ([ranking ADR 0028](docs/adr/ranking/0028-qrels-are-also-built-row-by-row-and-a-layout-names-the-file-of-qrels-that-it-refuses.md)). It takes one row at a time, so it also serves a reader that waits for its rows:

```ts
import { QrelsBuilder, Row } from '@zukhruf/evals/ranking';

const builder = new QrelsBuilder({ grade: 'grade' });
builder.add(
  new Row('grades.parquet: row 1', {
    'query-id': 'q1',
    'corpus-id': 'd1',
    grade: 2n,
  }),
);
builder.build().case('q1').expected; // Map(1) { 'd1' => 2 }
```

A TREC run is `Run`, after ranx's `Run` and trec_eval's `run_id`; the core's class of scorecards is `Experiment` ([ranking ADR 0009](docs/adr/ranking/0009-a-trec-run-is-a-run-and-the-cores-scorecard-run-takes-another-name.md)). A run against its qrels gives the samples of a `RunLog` ([ranking ADR 0011](docs/adr/ranking/0011-the-samples-of-a-run-take-a-scorer-and-name-trec-evals-query-set.md)). The caller names the **query set**: `'intersection'`, trec_eval's default, the queries of the qrels that the run holds, or `'complete'`, trec_eval's `-c`, every query of the qrels, where a query that the run lacks scores 0.

```ts
import { readFile, writeFile } from 'node:fs/promises';

import { RunLog, ScorerSet } from '@zukhruf/evals';
import {
  JsonQrels,
  NormalizedDcg,
  RankingComparer,
  RunSamples,
  TrecQrels,
  TrecRun,
} from '@zukhruf/evals/ranking';

const qrels = new JsonQrels().parse(await readFile('qrels.json', 'utf8'));
const run = new TrecRun().parse(await readFile('bm25.run', 'utf8'), {
  name: 'bm25',
});

await writeFile('qrels.txt', new TrecQrels().stringify(qrels));
await writeFile('bm25.run', new TrecRun().stringify(run));

const log = new RunLog(
  { id: 'bm25-2026-12-10', label: run.name, createdAt: new Date() },
  new RunSamples(run, {
    qrels,
    scorer: new ScorerSet(
      { 'nDCG@10': new NormalizedDcg({ k: 10 }) },
      { comparer: new RankingComparer() },
    ),
    queries: 'complete', // trec_eval -c: a query that the run lacks scores 0
  }),
);
```

| Call                                                          | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new TrecQrels().parse(text)`                                 | skips a byte order mark, blank lines and `#` lines; splits each other line on any white space (CRLF too) into exactly 4 fields; drops the iteration; a grade that is not a safe integer, a pair listed twice (pytrec_eval) and a file with no line (trec_eval) are each a `RefusedDataError`; a negative grade stays (unjudged)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `new BeirQrels().parse(tsv)`                                  | skips the first line, whatever it holds, as BEIR's `next(reader)` does; splits each other line on a tab; the first three fields are the query, the document and the grade; an empty query or document is a `RefusedDataError`; the grade and pair rules of `TrecQrels`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `new JsonQrels().parse(text)`                                 | `JSON.parse`, then an object of objects of grades, each a safe integer; text that is not JSON, another JSON type, an empty query id or document id, no query, a query with no documents, or a grade that is not a safe integer is a `RefusedDataError`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `new JsonLinesQrels(keys?).parse(text)`                       | JSON Lines, a JSON object for each grade, as MTEB reads a qrels row: the keys `{ query, document, grade }` default to MTEB's `query-id`, `corpus-id` and `score`, and a host names those that differ; a number id is its string, and an empty id is a `RefusedDataError`; a grade is a safe integer or its string; other fields are ignored; a newline ends the last line, and any other line that is not a JSON object, a blank one too, is a `RefusedDataError`; the grade and pair rules of `TrecQrels`; the error of a line starts with it, such as `line 2: `; an empty key, a key given as `undefined` and one key for two roles are each a `RangeError` ([ranking ADR 0024](docs/adr/ranking/0024-qrels-and-a-run-are-also-json-lines-under-the-keys-a-host-names.md))                                                                                                                                                                                                                                                                                                                                                                                                      |
| `new QrelsBuilder(keys?)`, `add(row)`, `build()`              | builds `Qrels` from the `Row`s of a file that has no text to parse, such as parquet, by the rules of `JsonLinesQrels` for one row and with the same keys (`QrelsKeys`); a grade is also a bigint, which a parquet `INT64` gives; a refused row is a `RefusedDataError` that starts with `row.where`; `build()` with no row at all is the `EmptyQrelsError` "the qrels hold one query or more, not none", which names no file, so the reader that opened the files names them in an error of its own ([ranking ADR 0028](docs/adr/ranking/0028-qrels-are-also-built-row-by-row-and-a-layout-names-the-file-of-qrels-that-it-refuses.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `new JsonLinesRun(keys).parse(text, { name })`                | JSON Lines, a JSON object for each query, `{ [query]: "q1", [documents]: [{ [document]: "d7", [score]: 0.93 }] }`, under the four keys that the host names, as no leader writes a run as JSON Lines; the documents rank by score, as trec_eval ranks them; a list with no entry leaves its query out of the run, and `-c` scores it 0; the line rules of `JsonLinesQrels`; a query listed twice, a document listed twice for a query and a score that is not finite are each a `RefusedDataError`; text with no line is the run that answered no query ([ranking ADR 0024](docs/adr/ranking/0024-qrels-and-a-run-are-also-json-lines-under-the-keys-a-host-names.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `qrels.case(query)`                                           | the `QrelsCase` of the query, with the weight 1; a query that the qrels lack is a `RangeError`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `new TrecRun().parse(text, { name })`                         | the line rules of `TrecQrels`, with 6 fields or more and the fields after the sixth ignored (trec_eval); drops the iteration and the rank; the score is a finite decimal number, such as `1e-7`, which trec_eval's `strtod` and Python's `float()` both read whole; the caller names the run, as ranx's `Run.from_file(path, name=...)` does, and a line whose name is another is an `OtherRunError`; text with no line is the run that answered no query; a line with under 6 fields, a score of another form and a document listed twice for a query (trec_eval) are each a `RefusedDataError`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `new Run(documents, { name })`                                | may answer no query, as pytrec_eval and trec_eval score an empty run; refuses with a `RangeError` an empty query id or document id, a query with no documents, a document listed twice, a score that is not finite, and a name that is empty or holds white space                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `run.ranked(query)` / `new TrecRun().stringify(run)`          | trec_eval's order: the score from the highest, then the greater id by code points, the rule that `RankingComparer` also applies (ranking ADR 0002); `stringify` writes `query Q0 document rank score name`, the rank from 1, and no line for a run that answered no query; `ranked` of a query that the run lacks is a `RangeError`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `stringify(qrels)` of `TrecQrels` / `BeirQrels` / `JsonQrels` | `query 0 document grade` lines / the header `query-id\tcorpus-id\tscore`, then tab rows / ranx's JSON with a 2-space indent; each ends with a newline                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| any TREC or TSV writer                                        | an id that holds white space (a tab, a line break or a leading double quote for TSV) is a `RangeError`: no reader could read it back                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `new RunSamples(run, { qrels, scorer, queries })`             | one answered sample for each query of the query set, in the order of the qrels: its `test` is the query, its `epoch` 0, its `case` `qrels.case(query)`, its `answer` `run.ranked(query)` (`[]` for a query that the run lacks, in `'complete'`), its `scorecard` `scorer.score(answer, case)`, its `metadata` `{}`; no call part, as a run file holds no latency (core ADR 0012)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `new TrecRes().parse(text)`                                   | the line rules of `TrecQrels`, with exactly 3 fields, `measure query value`; the line `runid all <run>` names the run, and a missing one is a `MissingRunNameError`; the `all` mean lines are skipped; a line of another number of fields, a value that is not a finite decimal number, or a measure given twice for a query, is a `RefusedDataError`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `new TrecRes().stringify({ run, scores })`                    | `runid\tall\t<run>`, then for each measure its `measure\tquery\tvalue` lines and its `measure\tall\t<mean>` line, the mean as trec_eval's plain sum over the queries; a measure named `runid`, a query named `all`, a measure with no query or a value that is not finite is a `RangeError`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `new RelevanceEvaluator(qrels, measures).evaluate(run)`       | a `RunEvaluation`, as pytrec_eval's: `scores` (measure → query → value) for every query that the qrels judge, and `meanScores` (measure → mean); a query the run lacks scores 0 (trec_eval `-c`); every document of the run keeps its rank, a query's own document too; each `Measure` of the list is scored under its own name, and a list that names one twice is a `RangeError`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `new RunScorecards(scores).experiment()` / `.samples(run)`    | one scorecard for each query of the scores, in the order the measures first give it, each measure a `Ratio(value, 1)` and each query a test of weight 1: an `Experiment`, or one answered sample for each query with `run.ranked(query)` (`[]` for a query the run lacks); an empty query id is a `RangeError`, and `samples` of a run of another name is a `TypeError`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `compareRuns(declared, scores, measures, coverage)`           | the design's runs found by `RunScores.run`, cut to the design's measures, each in the direction of the score of `measures` that has its name (`{ name, higherIsBetter }`, such as a `Measure`); one `PairedComparison` of `declared.test.resamples` (paired bootstrap, 0.025 to 0.975 BCa interval; paired permutation p), each verdict from its own generator of `declared.test.seed` and its baseline, change and measure; a many-to-one design is one `ManyToOneVerdicts` call, an all-pairs design one `AllPairsVerdicts` call for each measure; the result echoes `declared` and the coverage of the design's runs in its order; a run with no scores or no coverage, a measure that no score of `measures` names, a run that lacks a design measure, and runs over other queries for a measure are each a `TypeError` that names them, and `measures` naming one twice a `RangeError`                                                                                                                                                                                                                                                                                        |
| `ComparisonDesign.from(design)`                               | `.systems`: a many-to-one design's baseline, then its changes, or an all-pairs design's runs, by the declaration's own names; `.measures`: the primary, then the secondaries, or the all-pairs measures; `.verdicts(comparison, experiments)`: the design's verdicts by that paired test                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `new JsonVerdicts().stringify(result)` / `.parse(text)`       | `{ comparison, evaluation, design, test, coverage, verdicts }` or `{ …, families }`, JSON with a 2-space indent and a newline; `parse` gives each difference back as a `DifferenceInterval`, leaves out unknown keys, and refuses another shape, the gate's rules included, with a `RefusedDataError` that names the JSON path; a tested verdict with no `simultaneous` interval, from a file written before ADR 0019, is refused with an `OutdatedFileError` that says to compare the runs again, and so is a two-sided interval with a `level` in place of `alpha`, from a file written before #9202; so is a better or worse verdict with no half-line from 0, an inconclusive one with one, a low above its high, or an `alpha` outside (0, 1); a tested verdict with no `smallestP` is refused the same way as one with no interval, and one outside (0, 1] or above its `p` is refused; so are a `test` with no `interval` and a tested verdict with no `means` or no `effectSize` (ADR 0022), and means whose difference is not the observed one; so is a coverage with no entry for a run of the design, or with one for a run outside it, which `compareRuns` never gives |
| `decideRuns(declared, scores, measures)`                      | the baseline and the change found by `RunScores.run`, cut to the rule's measures, each in the direction of the score of `measures` that has its name (`{ name, higherIsBetter }`, such as a `Measure`); one `RiskAwareDecision` with the `PairedComparison` of `compareRuns` (each measure from its own generator of `declared.test.seed`, its two runs and its name); the result echoes the declaration; a run with no scores, a measure that no score of `measures` names, a run that lacks a measure of the rule and runs over other queries are each a `TypeError`, a baseline and a change that name one run, a measure named twice in the rule or in `measures`, a rule with no success measure and no guardrail, a margin that is not a finite number above 0 and a relative margin of a baseline mean not above 0 a `RangeError`                                                                                                                                                                                                                                                                                                                                           |
| `new JsonDecision().stringify(result)` / `.parse(text)`       | `{ name, evaluation, baseline, change, rule, test, decision, measures }`, JSON with a 2-space indent and a newline; `parse` leaves out unknown keys and refuses another shape with a `RefusedDataError` that names the JSON path, and so a rule with no success measure and no guardrail, a margin that is not a finite number above 0, measures that are not the rule's in its order, counts, a difference or two bounds that contradict each other, a bound on another side, level or threshold than the rule gives, a test with no marginal interval or a percentile one (a file written before the interval was BCa: decide the runs again, ADR 0023), a status that its bounds do not give and a decision that the statuses do not give                                                                                                                                                                                                                                                                                                                                                                                                                                       |

The golden tests read and write each format against its owner, except `TrecRes`, which has no golden test against trec_eval's `-q` output yet (#8036; it stringifies each of retrieval-eval's 262 scores files back to the same bytes): trec_eval at 5a3423cf, built by `src/fixtures/test-collections/generate.py`, for the order, the count and the name of a run and for both query sets; pytrec_eval 0.5.11 and ranx 0.3.21 for TREC qrels, runs and qrels JSON; BEIR 2.2.0 for BEIR's qrels TSV. The recipe [Score a TREC run against its qrels](docs/recipes/score-a-trec-run-against-its-qrels.md) writes both files, reads them back and scores them in both query sets.

### Read, pool and score a test collection

A **test collection** is the corpus, the queries and the qrels of a retrieval eval. `./ranking` holds the qrels alone. The collection, the readers and writers of its files, its pool and the scorer that takes it are in [`@capricious/collections`](https://github.com/ezzabuzaid/capricious/tree/main/packages/collections#readme), which imports the qrels, the runs and the measures from here ([ranking ADR 0030](docs/adr/ranking/0030-evals-holds-judgments-runs-and-measures-and-no-test-collection.md)). `./ranking` gave these names until #11270:

| Until #11270, `@zukhruf/evals/ranking`                                                                                                                                                                                                             | `@capricious/collections`                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `BeirLayout`, `JsonQrelsLayout`, `Layout`, `BeirSplitOptions`, `QueryFormat`, `TextQuery`, `WhenText`, `Corpus`, `MemoryCorpus`, `Document`, `Topics`, `TopicsData`, `TopicsWithQrels`, `TestCollection`, `SplitData`, `DepthPool`, `Pool`, `Pair` | the same names; `QueryFormat` is `RowFormat` from 0.1.105, and the migration `rename-query-format-to-row-format` renames it |
| `HfDatasetLayout`, `HfDatasetSplitOptions`                                                                                                                                                                                                         | `MtebLayout`, `MtebSplitOptions`                                                                                            |
| `new RelevanceEvaluator(collection, measures)`                                                                                                                                                                                                     | `new RetrievalEvaluator(collection, measures)`                                                                              |

`nx migrate` moves the imports, and prints a step for what it cannot move ([the migration `move-test-collection-to-capricious` of `@zukhruf/nx`](../nx/README.md)).

## Read and write a Hugging Face dataset card

The dataset card and the files that it names are in [`@zukhruf/hugging-face`](../hugging-face/README.md). This package exports neither. What `@zukhruf/evals/hugging-face` gave is now:

| `@zukhruf/evals/hugging-face`                                       | `@zukhruf/hugging-face`                                                                                                                                                                                           |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `card.names()`                                                      | `card.configs.map(({ name }) => name)`                                                                                                                                                                            |
| `card.dataFiles(config)`                                            | `card.config(config)?.patterns`                                                                                                                                                                                   |
| the type `DataFiles`                                                | `DataFilesPatterns`. The `DataFiles` there holds the files that the patterns match                                                                                                                                |
| `DatasetCard.parse(name, '---\n---\n')`, the card of no `README.md` | `DatasetCard.parse(name, '')`                                                                                                                                                                                     |
| `RefusedDataError`                                                  | `RefusedCardError`                                                                                                                                                                                                |
| `validateDataset(fileSystem)`                                       | `new DatasetRepository(fileSystem).resolve()`, whose `problems` and `undeclared` say what is wrong. A dataset whose card names no config has neither when the search finds its files, so check `card.configs` too |

The `dataset` target of [`@zukhruf/nx`](../nx/README.md#dataset) checks that the card of a dataset project names every data file.

## Use it with promptfoo

`ScorerAssertion` and `BreakdownAssertion` are in `./promptfoo`. Each takes the comparer and the case reader of a family, and reads the case from the vars of the test. The sample below scores labels. [docs/structured.md](docs/structured.md) has a structured sample.

`ScorerAssertion` holds one scorer with its `weight` (how much it counts in the score of the test) and its `threshold` (when it passes). Both numbers are required. It grades a row as a promptfoo GradingResult: the value of the ratio is the score of the row and its named score, and the whole of the ratio is the weight of the named score. promptfoo adds a named score over the rows as the sum of value × weight over the sum of the weights, so the column header shows the ratio of sums, the same as `Totals` of cases of weight 1. A `SampleAveraged` scorer has the whole 1, so its column shows the mean of the rows. The row passes when the value reaches the threshold. The weight of the case is not in the stored weight: `Experiment` applies it once (ADR 0009). structured ADR 0018 gives the reasons.

`BreakdownAssertion` holds a `Grouped` scorer, such as `PerField` or `PerClass`. It gives one named score for each group, under the label `<group> <name>`, with the whole of the group as the weight. A breakdown is not a score of its own: it has no weight and no threshold, its assertion has the weight 0, and it passes, so it changes neither the score nor the pass of the test.

promptfoo stores the config of a run as JSON, and `--resume` and `--retry-errors` build the run from that stored config. A function does not survive JSON, so a config holds no scorer assertion. An `AssertionModule` holds the assertions by name, in a module that promptfoo loads. Its `assert(...names)` gives JSON assertions whose `value` is the file reference `file://<module>:<name>`. promptfoo loads the function from the default export of the module when it grades, on the first run and on a resumed run (structured ADR 0013 in docs/adr/structured).

```ts
// page-kinds/scorers.ts: the module that promptfoo loads
import { Recall } from '@zukhruf/evals';
import {
  AllClassMatches,
  LabelComparer,
  LabelVarsCase,
  LabelsMatch,
} from '@zukhruf/evals/classification';
import { AssertionModule, ScorerAssertion } from '@zukhruf/evals/promptfoo';

const labels = {
  comparer: new LabelComparer({ labels: ['program', 'home', 'list'] }),
  cases: new LabelVarsCase(),
};

export const scorers = new AssertionModule(import.meta.url, {
  accuracy: new ScorerAssertion(new LabelsMatch(), {
    weight: 1,
    threshold: 1,
    ...labels,
  }),
  recall: new ScorerAssertion(new Recall(new AllClassMatches()), {
    weight: 0,
    threshold: 0,
    ...labels,
  }),
});
export default scorers.functions;
```

```ts
// page-kinds/promptfooconfig.ts
import type { UnifiedConfig } from 'promptfoo';

import { scorers } from './scorers.ts';

export default {
  defaultTest: { assert: scorers.assert('accuracy', 'recall') },
} satisfies UnifiedConfig;
```

The name is the named score of a scorer assertion, unless the scorer assertion gives its own `metric`. A name that the module does not hold is a compile error. The JSON assertion has no promptfoo `metric`: promptfoo replaces the named score of an assertion's `metric` with the score of the assertion times its weight, and the whole of the ratio would be lost.

### A failed call

[ADR 0005](docs/adr/0005-a-failed-call-is-the-answer-null.md) gives the reasons (backlog #3970).

A failed call is a model call that failed for its one test, also after its retries. promptfoo does not grade a result whose provider gives `error` or no output. That result is an error result: it has no named scores, so its case adds nothing to the wholes, and the recall goes up. A failed call is an answer of the harness: the answer null, the text `'null'`. promptfoo grades it, and each family reads it as no answer. `FailedCall` is a coinage of this package. A consumer uses one of two forms.

When the provider is your own, return `new FailedCall(reason).response(metadata)`. promptfoo grades the result, and `promptfoo retry <evalId>` does not run it again. The reason is in `metadata.failed`.

```ts
import { FailedCall } from '@zukhruf/evals/promptfoo';

const [result] = await rule.compute([row.input], options?.abortSignal);
if (result !== undefined && 'error' in result)
  return new FailedCall(result.error).response(metadata);
```

When the provider is a built-in one, such as `openai:chat`, an `afterEach` extension hook grades each error result on `FailedCall.answer`. The result stays an error result, so `promptfoo retry <evalId>` and `--retry-errors` run it again.

```ts
import {
  type AfterEachExtensionHookContext,
  ResultFailureReason,
  assertions,
} from 'promptfoo';

import { FailedCall } from '@zukhruf/evals/promptfoo';

export async function afterEach({
  test,
  result,
}: AfterEachExtensionHookContext): Promise<void> {
  if (result.failureReason !== ResultFailureReason.ERROR) return;
  const graded = await assertions.runAssertions({
    test,
    providerResponse: { output: FailedCall.answer },
    vars: test.vars ?? {},
  });
  Object.assign(result.namedScores, graded.namedScores);
}
```

A hook cannot write `namedScoreWeights`, so promptfoo gives each score of the hook the weight 1. Use the hook only with scorers whose whole is 1, such as a `SampleAveraged` scorer or a gate, as in SOB. A scorer with other wholes, and a breakdown, need the first form. `PromptfooSamples` reads such a result as a failed sample, the answer null with the error of the result, and weighs each of its scores 1, as promptfoo does; after `--retry-errors`, the row of the retried call takes its place.

A failure of the run, such as a 401, is not a failed call: each call would fail. Throw it. The result then stays an error result, and `promptfoo retry <evalId>` runs it again.

An assertion that throws is not a failed call either: it is a defect of the scorer, so the score of its test is unknown. promptfoo 0.126.0 grades it as a failed assertion with no named scores, the same way as an assertion that returns `false` with no `metric`, and `PromptfooSamples` refuses the run with an `UnscoredAnswerError`, whose `tests` hold each test and epoch that no assertion scored, with the reason that promptfoo wrote. An assertion that throws beside one that scores a name, or with a `metric`, is read as an answered sample, since promptfoo writes the same row for it as for a failed assertion (ADR 0009). A host that must still finish its own work, such as writing a failed line, catches the class by its type. An assertion that fails on its scores is an answered sample with those scores.

## Errors

The package throws the built-in error classes, the leaves of `RefusedDataError` of `./ranking`, and `UnscoredAnswerError` of `./promptfoo`. A `RangeError` is a value outside the rules of a part. An `Error` is a name that no scorecard gives, or a case field that a case reader cannot read. A `TypeError` is a value of the wrong type.

A `RefusedDataError` is data that a reader of evals refuses: what the text of qrels, of a run, of scores or of a verdicts or decision file holds, or a row that a host gives to `Row` or `QrelsBuilder`. It is an abstract family, so `instanceof RefusedDataError` tells bad data from a mistake in the code, which keeps its own class and its stack. The class that is thrown is one of its leaves, and it says the next step ([ADR 0025](docs/adr/0025-a-refusal-is-a-family-with-a-leaf-for-each-next-step-and-a-host-throws-its-own.md)):

| Class                      | What to do                                                                                                                  |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `RefusedValueError`        | Write the value that is expected, at the place that the message names                                                       |
| `NotJsonError`             | Repair the JSON. The `SyntaxError` is the `cause`                                                                           |
| `RepeatedEntryError`       | Remove one of the two entries                                                                                               |
| `FieldCountError`          | Give the line its fields                                                                                                    |
| `QuotedFieldError`         | Write the field of BEIR's TSV with no double quote at its start                                                             |
| `OtherRunError`            | Give `TrecRun.parse` the name that the file has, or give it the file of that run                                            |
| `MissingRunNameError`      | Add the line `runid all <run>` to the scores                                                                                |
| `EmptyQrelsError`          | Give qrels with one judged document or more for each query                                                                  |
| `ContradictoryResultError` | Give the verdicts or decision file as the run gave it, and do not edit it: a value does not agree with the rest of the file |
| `OutdatedFileError`        | Compare or decide the runs again, as an older version of evals wrote the file                                               |

`report` of `@zukhruf/errors` calls each leaf operational, and `UnscoredAnswerError` too.

The message of refused qrels, of a refused run or of refused scores starts with its place ([ranking ADR 0028](docs/adr/ranking/0028-qrels-are-also-built-row-by-row-and-a-layout-names-the-file-of-qrels-that-it-refuses.md)):

- `line N: <reason>` for a line, such as `line 2: a query id is a non-empty string, not ""`, or `<reason>` for the whole text, such as `the qrels hold one query or more, not none`, from the `parse` of a format, which gets text and knows no file. N counts from 1. A host that read the text from a file throws an error of its own that starts with `<file>: `, with this one as the `cause`.
- `<where>: <reason>` for a `Row`. The host gives `where`: `<file>: line N` for a line, such as `topics.jsonl: line 2`, and `<file>: row N` for a row of a file with no lines, such as parquet.

The reason for a verdicts or decision file is `not JSON: …` or starts with the JSON path, such as `$.test is an object, not []`.

A host does not throw a `RefusedDataError` of its own. When a field of a `Row` is not of the form that the host takes, `row.fieldError(name, expected, value)` gives the `RefusedValueError` to throw. For any other rule of its data, a host has an error class of its own.

| Error                 | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RangeError`          | `run.add` gets another weight for a test id that the run has.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `RangeError`          | `paired.verdict` gets a test id that is in one run only, or a test whose weight differs between the two runs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `RangeError`          | `verdicts` of `ManyToOneVerdicts` or `AllPairsVerdicts` gets two runs with one id; `new Verdicts(pair, { verdicts })` gets a pair whose ids are not the verdicts' ids; `new AllPairs(logs, { verdicts })` gets logs whose pairs are not the verdicts' pairs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `RangeError`          | A penalty of `Penalized` gives a factor outside [0, 1].                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `RangeError`          | `MeanOf` gets scorers of both directions (`higherIsBetter`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `RangeError`          | `ShortfallPenalty` gets a target or a power that is not more than 0.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `RangeError`          | `BinaryAverage` reads multilabel counts, a class set of more than two classes, or a positive label outside the class set.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `RangeError`          | `ProbabilityComparer` gets a case that does not have exactly one expected label, or a probability outside [0, 1].                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `RangeError`          | `ClassCounts` gets a row of a label indicator matrix that does not hold one 0 or 1 for each column, sides and weights of different lengths, or a multiclass answer with no label or more than one label on a side. `confusionMatrix()` of multilabel counts also throws it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `RangeError`          | `brierScore.mean` gets weights of another length, or an answer with no probability of the label that it reads.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `RangeError`          | `RankingComparer` or `Ranking` gets a ranked list that holds a document twice or an empty id. `RunScorecards` gets scores with an empty query id, as do `compareRuns` and `decideRuns` for a run and a measure that they compare. `RankedMatches`, `NormalizedDcg`, `AveragePrecision`, `ReciprocalRank`, `HitRate` or `Unjudged` gets a `k` that is not a whole number of 1 or more. `RankedMatches`, `AveragePrecision`, `ReciprocalRank`, `HitRate`, `BinaryPreference` or `InferredAveragePrecision` gets a `relevanceLevel` that is not a whole number of 1 or more.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `RangeError`          | `new Run` gets an empty query id or document id, a query with no documents, a document listed twice for a query or a score that is not finite; an id with white space on write; a run name that is empty or holds white space; `qrels.case` or `run.ranked` of a query that they lack.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `UnscoredAnswerError` | `PromptfooSamples` reads a run with answers that no assertion scored, since an assertion threw or failed with no score; `tests` holds each test and epoch with promptfoo's reason.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `Error`               | `totals.get(name)` gets a name that no scorecard gave.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `Error`               | `bootstrap.interval` gets a name that a scorecard does not give.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `Error`               | `paired.verdict` gets a name that no scorecard of the baseline experiment or of the change experiment gives.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `Error`               | `LabelVarsCase` reads an expected value that is not a label or a list of labels. `LabelVarsCase` reads a `vars.weight` that is not a number.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `TypeError`           | `BrierScore` without a `positiveLabel` sorts the labels of an answer, and they mix a number and a string, which scikit-learn refuses.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `TypeError`           | `LabelComparer` gets an actual answer that is not a label, a list of labels or text, such as a `Map` or a `Set`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `TypeError`           | `ProbabilityComparer` gets an actual answer that is not a `Map`, a plain object or the JSON text of an object, or a key that is not a label: a finite number or a string, and a number when the expected label is one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `TypeError`           | `RankingComparer` gets an actual answer that is not a list of ids, a list of `{ id, score }` with a finite score, or the JSON text of one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `TypeError`           | `QrelsVarsCase` reads a `vars.expected` that is missing or not an object, or a `vars.weight` that is not a number.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `RefusedDataError`    | Qrels are out of their format: a line of JSON Lines, or the text of `JsonQrels`, that is not JSON; a JSON value of another type, such as a `true` id; an id that is the empty string, also in a `Qrels` or a `QrelsCase`; a pair listed twice; a TREC qrels line that does not have 4 fields; qrels with no query; a query with no documents; a grade that is not a safe integer, also in a `Qrels` or a `QrelsCase`. `TrecRun.parse` reads a line with under 6 fields, a score that is not a finite decimal number, a document listed twice for a query, or a line that names another run than the one it is given. `JsonLinesRun.parse` reads a line out of its format. `TrecRes.parse` reads a line that does not have 3 fields, a value that is not a finite decimal number, a measure given twice for one query, or text with no `runid all <run>` line. `parseRow` reads a line that is not JSON or not a JSON object, a blank one too. `row.id` reads an id that is the empty string or is not a string, a number or a bigint, or a row that has none of the fields. `add` of a `QrelsBuilder` gets a row with such an id, a grade that is not a safe integer or its string, or a pair graded twice; its `build` has no row. |
| `RangeError`          | `new QrelsBuilder` or `new JsonLinesQrels` gets one key for two roles, such as `score` for both the document and the grade; `new JsonLinesRun` gets one key for the query and the documents, or for the document and the score. Each of the three also refuses a key that is the empty string, with a text such as `The query key of the JSON Lines qrels is a non-empty string, not ""`, and a key given as `undefined`, with `not undefined` at its end. A key of `QrelsBuilder` or `JsonLinesQrels` that is left out gets its default.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `RangeError`          | `TrecRes.stringify` gets the measure `runid`, the query `all`, a measure with no query, a value that is not finite, or an id or run name that is empty or holds white space.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `RangeError`          | `new RiskAwareDecision` or `decideRuns` gets a rule or a list of measures that names a measure twice, a rule with no success measure and no guardrail, or a margin that is not a finite number above 0; `decide` reads a relative margin of a measure whose baseline mean is not above 0, or gets two experiments with one id (`decideRuns` with a baseline and a change that name one run); `new RelevanceEvaluator`, `compareRuns` or `byName` gets a list of measures that names one twice.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `TypeError`           | `new RiskAwareDecision` or `decideRuns` gets no score that names a measure of the rule; `decideRuns` gets no scores of its baseline or change, a run that lacks a measure of the rule, or runs over other queries.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `RefusedDataError`    | `JsonVerdicts.parse` or `JsonDecision.parse` reads text that is not JSON, with the `SyntaxError` as the `cause`; another shape; or a file that contradicts itself, such as a decision that its statuses do not give. The message of the last two names the JSON path.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

## What the package does not do

- It does not run a harness or store results. promptfoo does that. It shows them: `./report` draws a page of a run ([docs/report.md](docs/report.md), #6108).
- It has no benchmark. A benchmark, such as SOB, is a composition of scorers that its caller keeps.
- It has no LLM judge.
- `./ranking` holds no test collection. It parses and stringifies the text of qrels, runs and scores. It opens no file, reads no corpus and no query text, pools no runs and judges no pair ([Read, pool and score a test collection](#read-pool-and-score-a-test-collection)). It writes no run from an order alone: trec_eval needs a score on each line, so a host that has only an order gives each document a score that falls with its place, such as `-place`.
- It weighs no query of a run: each case of `RunSamples` weighs 1, as trec_eval's mean gives each query the same weight.
- A subpath imports no other subpath ([ADR 0001](docs/adr/0001-one-package-with-a-subpath-for-each-shape-of-answer.md)).

## The same concepts in other systems

| This package                                                                                                                                           | Other systems                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scorer (one answer), metric (many answers)                                                                                                             | Inspect AI: `@scorer` and `@metric`                                                                                                                                                                                                                                                                   |
| A subpath for each shape of answer                                                                                                                     | torchmetrics: `classification/`, `retrieval/`, `clustering/`; `@mastra/evals/scorers/prebuilt`                                                                                                                                                                                                        |
| `ClassCounts`: add, then compute                                                                                                                       | torchmetrics: `update()` and `compute()` over `tp`, `fp`, `tn`, `fn`                                                                                                                                                                                                                                  |
| `average`, `zeroDivision`, `beta`                                                                                                                      | scikit-learn: `average=`, `zero_division=`, `beta=`                                                                                                                                                                                                                                                   |
| `NormalizedDcg`, `RankedRecall` and `RankedPrecision` (`Recall` and `Precision` over `RankedMatches`), `AveragePrecision`, `ReciprocalRank`, `HitRate` | trec_eval and pytrec_eval: `ndcg_cut`, `recall`, `P`, `map_cut` and `map`, `recip_rank`, `success`; ranx: `ndcg@k`, `recall@k`, `precision@k`, `map@k`, `mrr@k`, `hit_rate@k`; ir_measures: `nDCG@k`, `R@k`, `P@k`, `AP@k`, `RR@k`, `Success@k`, the names that the measures print; MTEB: `HitRate@k` |
| `Unjudged`                                                                                                                                             | trec_eval 10.0: `unj_k`; ir_measures: `Judged@k`, its complement with other rules (of min(k, length); a negative grade is judged); BEIR: `Hole@k`, against the qrels of every query; named `Unjudged@k`, a name of its own in ir_measures' grammar                                                    |
| `BinaryPreference`, `InferredAveragePrecision`                                                                                                         | trec_eval, pytrec_eval and ir_measures: `bpref`, `infAP`; ranx: `bpref`                                                                                                                                                                                                                               |
| `relevanceLevel`                                                                                                                                       | trec_eval: `-l`; pytrec_eval: `relevance_level`, one for each evaluator; ir_measures: `rel` of each measure, `RR(rel=2)`; ranx: the suffix `-l2`, also on nDCG, where it drops the grades below the level                                                                                             |
| `judgedOnly`                                                                                                                                           | trec_eval: `-J`; pytrec_eval: `judged_docs_only_flag`; ir_measures: `judged_only`; Sakai 2007: the condensed list (AP', nDCG')                                                                                                                                                                        |
| `Qrels`                                                                                                                                                | trec_eval: the qrels file (`get_qrels.c`); pytrec_eval: `parse_qrel`, the `qrel` dict; ir_measures: `read_trec_qrels`; ranx: `Qrels`, `Qrels.from_file`; BEIR: `qrels/<split>.tsv`                                                                                                                    |
| `Run`, `ScoredDocument`                                                                                                                                | trec_eval: the run file and its `run_id` (`get_trec_results.c`); pytrec_eval: `parse_run`, the `run` dict; ir_measures: `read_trec_run`, `ScoredDoc`; ranx: `Run`, `Run.name`; BEIR: `save_runfile`                                                                                                   |
| trec_eval's order                                                                                                                                      | trec_eval: the score, then the docno (`form_res_rels.c`); ranx: `np.argsort`, reversed; ir_measures: the file's order                                                                                                                                                                                 |
| The query set, `'intersection'` or `'complete'`                                                                                                        | trec_eval: its default and `-c`; pytrec_eval: the run's queries; ranx: `make_comparable`                                                                                                                                                                                                              |
| `RunSamples`                                                                                                                                           | pytrec_eval and ranx: the value of each query, as a sample for `Totals`, `Bootstrap` and `PairedComparison`                                                                                                                                                                                           |
| `RelevanceEvaluator`, `evaluate(run)` with `scores` and `meanScores`                                                                                   | pytrec_eval: `RelevanceEvaluator(qrels, measures).evaluate(run)`; ranx: `evaluate(qrels, run, metrics)`, `run.scores` and `run.mean_scores`; BEIR: `EvaluateRetrieval.evaluate(qrels, results, k_values)`, without its `ignore_identical_ids`                                                         |
| `TrecRes`                                                                                                                                              | trec_eval: the `-q` output and its `runid` line (`m_runid.c`); trectools: `TrecRes`                                                                                                                                                                                                                   |
| `compareRuns(declared, scores, measures, coverage)`                                                                                                    | ranx: `compare(qrels, runs, metrics, stat_test)`                                                                                                                                                                                                                                                      |
| `JsonVerdicts`, `ComparisonResult`                                                                                                                     | ranx: `Report.save(path)`, `Report.to_dict()`                                                                                                                                                                                                                                                         |
| `RiskAwareDecision`, `DecisionRule`: success measures, guardrails with a margin, secondary measures                                                    | Spotify: Decision Rule 2 (arXiv 2402.11609), confidence `non_inferiority_margins=(margin, preference)`; GrowthBook: goal, guardrail and secondary metrics, statuses won, lost, neutral, safe                                                                                                          |
| `decideRuns`, `JsonDecision`                                                                                                                           | GrowthBook: decision criteria (no margin); MLflow: `MetricThreshold` (improvement only); TFX: `GenericChangeThreshold`                                                                                                                                                                                |
| `RunScorecards`                                                                                                                                        | ranx: `Run.scores`, metric → query → value, which `compare` tests                                                                                                                                                                                                                                     |
| `ScorerAssertion`: `weight`, `threshold`; the named score with the whole as its weight                                                                 | promptfoo: the weight and threshold of an assertion; `namedScores` and `namedScoreWeights` of a GradingResult; DeepEval: a metric's `threshold`                                                                                                                                                       |
| `BreakdownAssertion`: a named score for each group                                                                                                     | Inspect AI: the `grouped` metric                                                                                                                                                                                                                                                                      |
| `AssertionModule`: `file://<module>:<name>`                                                                                                            | promptfoo: a `javascript` assertion whose `value` is a file reference                                                                                                                                                                                                                                 |
| Optional peers of a subpath                                                                                                                            | torchmetrics extras, such as `torchmetrics[text]`                                                                                                                                                                                                                                                     |

## API

```ts
// @zukhruf/evals: the core

/** A part and a whole. Its value is part / whole, and 0 when the whole is 0. */
export class Ratio {
  constructor(part: number, whole: number);
  readonly part: number;
  readonly whole: number;
  get value(): number;
  /** part / whole, and undefined when the whole is 0: a ratio of no whole has no value. */
  get quotient(): number | undefined;
  times(weight: number): Ratio;
}

/** Gives one ratio for one input. It keeps no result. */
export interface Scorer<Input> {
  /** true when a higher value is a better answer; false for Unjudged and BrierScore (ADR 0015). */
  readonly higherIsBetter: boolean;
  score(input: Input): Ratio;
}

/** The hits, the actual and the expected of one input. */
export class Counts {
  constructor(counts: { hits: number; actual: number; expected: number });
  readonly hits: number;
  readonly actual: number;
  readonly expected: number;
}
/** The counts of one input that precision, recall and the F-measure read. */
export interface Matches<Input> {
  counts(input: Input): Counts;
}

export class Precision<Input> implements Scorer<Input> {
  constructor(matches: Matches<Input>);
}
export class Recall<Input> implements Scorer<Input> {
  constructor(matches: Matches<Input>);
}
/** Its part is (1 + β²) × hits and its whole is β² × expected + actual. Its value comes from its form. */
export class FBeta<Input> implements Scorer<Input> {
  constructor(
    matches: Matches<Input>,
    options: { beta: number; form?: FMeasureForm },
  );
}
/** FBeta with β = 1: its part is 2 × hits and its whole is expected + actual. */
export class F1<Input> implements Scorer<Input> {
  constructor(matches: Matches<Input>, options?: { form?: FMeasureForm });
}

/** The arithmetic of the value of an F-measure (ADR 0003). */
export interface FMeasureForm {
  of(counts: Counts, beta: number): number;
}
export class CountsForm implements FMeasureForm {}
export class PrecisionRecallForm implements FMeasureForm {}

/** A factor in [0, 1] for one input; its ratio is Ratio(factor, 1) (Template Method). */
export abstract class Penalty<Input> implements Scorer<Input> {
  abstract factor(input: Input): number;
}
/** The penalty whose factor is 1 when it holds, else 0. */
export abstract class Gate<Input> extends Penalty<Input> {
  abstract holds(input: Input): boolean;
  abstract explain(input: Input): string;
}
/** Multiplies the part of the ratio of its scorer by each factor; the whole stays (Decorator). Its direction is its scorer's. */
export class Penalized<Input> implements Scorer<Input> {
  constructor(scorer: Scorer<Input>, ...penalties: Penalty<Input>[]);
}
export class AtLeast<Input> extends Gate<Input> {
  constructor(scorer: Scorer<Input>, threshold: number);
}
/** min(1, (value / target) ** power). */
export class ShortfallPenalty<Input> extends Penalty<Input> {
  constructor(
    scorer: Scorer<Input>,
    options: { target: number; power: number },
  );
}
/** The value of its scorer over 1. Its direction is its scorer's. */
export class SampleAveraged<Input> implements Scorer<Input> {
  constructor(scorer: Scorer<Input>, options: { whenEmpty: number });
}
/** The mean of the values of its scorers, over 1. Its scorers share one direction, which is its direction. */
export class MeanOf<Input> implements Scorer<Input> {
  constructor(scorer: Scorer<Input>, ...scorers: Scorer<Input>[]);
}

/** What one test gives a scorer besides the actual answer. */
export interface Weighted {
  readonly weight: number;
}
/** Reads a case from the plain object that a runner holds for one test (Strategy). */
export interface CaseReader<Case extends Weighted> {
  from(source: Readonly<Record<string, unknown>>): Case;
}
/** Compares an actual answer with its case, and gives the input of the scorers of a family. */
export interface Comparer<Case extends Weighted, Input> {
  compare(actual: unknown, testCase: Case): Input;
}

export type Check = {
  readonly name: string;
  readonly passed: boolean;
  readonly score: number;
  readonly reason: string;
};
export type Scorecard = {
  readonly passed: boolean;
  readonly score: number;
  readonly reason: string;
  readonly checks: readonly Check[];
  readonly ratios: ReadonlyMap<string, Ratio>;
};
/** Scores one actual answer against its case and gives a scorecard. */
export interface ScorecardScorer<Case extends Weighted> {
  score(actual: unknown, testCase: Case): Scorecard;
}
/** Gives one ratio for each group of an input, such as each field or each class. */
export abstract class Grouped<Input, Group = Input> {
  constructor(scorer: Scorer<Group>);
  /** The groups of an input (Template Method): a part of it, or a projection of another type. */
  protected abstract groups(input: Input): Iterable<[string, Group]>;
  /** The ratio of the scorer on each group, under `${group} ${label}`. A group whose whole is 0 gives no ratio. */
  ratios(input: Input, label: string): [string, Ratio][];
}
export class ScorerSet<
  Case extends Weighted,
  Input,
> implements ScorecardScorer<Case> {
  constructor(
    scorers: Readonly<Record<string, Scorer<Input> | Grouped<Input, unknown>>>,
    options: { comparer: Comparer<Case, Input> },
  );
}

/** Adds ratios: the sum of the parts divided by the sum of the wholes. */
export class RatioOfSums {
  /** The ratio of sums of a list of ratios, in one call. */
  static of(ratios: Iterable<Ratio>): RatioOfSums;
  add(ratio: Ratio): void;
  get ratio(): Ratio;
  get value(): number;
}
/** The ratio of sums of each name over many scorecards. */
export class Totals {
  add(scorecard: Scorecard, weight: number): void;
  get(name: string): RatioOfSums;
  names(): IterableIterator<string>;
}
/** The tokens and the cost of one call (ADR 0007). */
export type Usage = {
  readonly input: number;
  readonly output: number;
  readonly cachedInput: number; // read from the provider's prompt cache
  readonly cost: number | undefined;
};
/** What every runner knows of a sample (ADR 0012); the weight is the case's. */
export type SampleFacts<C extends Weighted> = {
  readonly test: string;
  readonly epoch: number;
  readonly case: C; // a case with no data of its own is { weight }
  readonly scorecard: Pick<Scorecard, 'ratios'>;
  readonly metadata: Readonly<Record<string, string | number | boolean>>;
};
/** One answer of a run, to one test, in one epoch: answered or failed (ADR 0005, ADR 0007). A runner that knows more adds parts by intersection (ADR 0012). */
export type Sample<Answer, C extends Weighted> = SampleFacts<C> &
  (
    | { readonly outcome: 'answered'; readonly answer: Answer }
    | {
        readonly outcome: 'failed';
        readonly answer: null;
        readonly error: string;
      }
  );
/** A part (ADR 0012): the call to the system that gave the answer. A new call took its latency; a replay has none, as its time is a cache read. */
export type Call =
  | { readonly replayed: false; readonly latencyMs: number }
  | { readonly replayed: true; readonly latencyMs?: never }; // never: { replayed: cached, latencyMs } with a boolean cached is no Call
/** A paid call to a model, answered or failed, new or replayed (ADR 0012). A sample lists the model calls it made in its part Calls, beside its own call (ADR 0018). A replay keeps its first call's response model and usage, and spent nothing. */
export type ModelCall = Call & {
  readonly requestModel: string; // the model the call asked for (OpenTelemetry gen_ai.request.model)
  readonly responseModel: string | undefined; // the model the response names (gen_ai.response.model); undefined when it names none
  readonly usage: Usage | undefined; // undefined when the runner measured none
};
/** A part (ADR 0018): the sample's own call K, a Call or a ModelCall, and the paid model calls it made. An answer replayed whole lists only replayed model calls; a new answer may list new and replayed ones. */
export type Calls<K extends Call> =
  | {
      readonly call: Extract<K, { readonly replayed: true }>;
      readonly calls: readonly Extract<
        ModelCall,
        { readonly replayed: true }
      >[];
    }
  | {
      readonly call: Extract<K, { readonly replayed: false }>;
      readonly calls: readonly ModelCall[];
    };
/** What every runner knows of a run. A runner that knows more adds parts by intersection (ADR 0016), such as { readonly build: Call }: the one-off work before the samples, built with its time or reused. */
export type RunInfo = {
  readonly id: string;
  readonly label: string;
  readonly createdAt: Date;
};
/** The record of one run, its facts with the parts Info of their runner, such as { readonly build: Call }, and its samples with the parts Part of their runner, such as Calls<Call>. Part is inferred from the whole sample, so a part of two variants infers (ADR 0018). A RangeError for two samples of one test and epoch, or epochs of one test with cases of other weights. */
export class RunLog<
  out Answer,
  out C extends Weighted,
  out Part = unknown,
  out Info = unknown,
> {
  constructor(
    info: RunInfo & Info,
    samples: Iterable<Sample<Answer, C> & NoInfer<Part>> & Iterable<Part>,
  );
  readonly info: RunInfo & Info;
  readonly samples: readonly (Sample<Answer, C> & Part)[];
  experiment(): Experiment;
}
/** Two run logs on the same tests. A RangeError for a test of one log only, or a test with another weight. */
export class RunPair<
  out Answer,
  out C extends Weighted,
  out Part = unknown,
  out Info = unknown,
> {
  constructor(
    baseline: RunLog<Answer, C, Part, Info>,
    change: RunLog<Answer, C, Part, Info>,
  );
  readonly baseline: RunLog<Answer, C, Part, Info>;
  readonly change: RunLog<Answer, C, Part, Info>;
}
/** The interval of one name over the tests of an experiment, with the statistic of Experiment#total (@zukhruf/statistics, ADR 0010). */
export class Bootstrap {
  constructor(options: {
    nResamples: number;
    randomIndex: (n: number) => number;
    interval: ConfidenceIntervalMethod;
  });
  /** The level of its interval method, such as 0.95. */
  get level(): number;
  /** From the resamples whose tests have a whole, with their count; undefined when none has one. */
  interval(experiment: Experiment, name: string): BootstrapInterval | undefined;
}
/** The measures of a list by their names, such as the Scores of a comparison or the Measures of ./ranking; a list that names one measure twice is a RangeError that names it. */
export function byName<S extends { readonly name: string }>(
  scores: readonly S[],
): ReadonlyMap<string, S>;
/** MTEB's nAUC of the metric of each instance against its confidence, in the same order; NaN when the oracle curve is flat (ranking ADR 0003). */
export function nauc(
  confidence: readonly number[],
  metrics: readonly number[],
): number;
/** Columns and rows of cells, each a text with its tone (ADR 0008). */
export class Table {
  constructor(columns: readonly string[], rows: readonly (readonly Cell[])[]);
}
/** The charts (ADR 0008). Each one carries the table that a reader reads in its place: the Markdown draws only the table, the HTML the chart and then the table (ADR 0011). */
export class Bars {
  constructor(options: {
    bars: readonly {
      label: string;
      value: number;
      ends: Ends | undefined;
      tone: Tone;
    }[];
    scale: Ends;
    marks: readonly { label: string; at: number }[];
    table: Table;
  });
}
export class Scatter {
  constructor(options: {
    x: string;
    y: string;
    points: readonly { label: string; x: number; y: number }[];
    table: Table;
  });
}
/** A RangeError for a series with another number of values than its steps. */
export class Line {
  constructor(options: {
    steps: readonly string[];
    series: readonly {
      label: string;
      values: readonly { value: number; ends: Ends | undefined }[];
    }[];
    table: Table;
  });
}
/** A RangeError for values of another shape than its rows and columns. */
export class Heatmap {
  constructor(options: {
    rows: readonly string[];
    columns: readonly string[];
    values: readonly (readonly number[])[];
    table: Table;
  });
}
/** A count of things with a thousands separator, such as 1,271, which every section of every family writes its counts with. */
export const count: (value: number) => string;
/** A simultaneous interval as the report writes it: [+0.001, +0.049] at 97.5% (1 − alpha to one decimal, or to the fewest more at which a level below 1 does not read 100%, such as 99.96%), (−∞, ∞) at local level 0, and [0, ∞) or (−∞, 0] for a rejected score, on the side of change − baseline. */
export function simultaneousNotation(interval: SimultaneousInterval): string;

// @zukhruf/evals/promptfoo

/** The rows of one promptfoo run (afterAll context.results, or results.results of an export) as the samples of a RunLog (ADR 0009). An export of several providers is a run of each: Map.groupBy(results, ({ provider }) => provider.label ?? provider.id) gives the rows of each. */
export class PromptfooSamples<
  Answer,
  C extends Weighted,
  P extends { readonly call: Call },
> implements Iterable<Sample<Answer, C> & P> {
  constructor(
    results: readonly PromptfooResult[],
    readers: {
      readonly test: (result: PromptfooResult) => string; // promptfoo has no stable test id
      readonly cases: CaseReader<C>; // reads the case from the vars
      readonly answer: (output: unknown) => Answer;
      readonly call: { from(result: PromptfooResult): P }; // the part of the call: PromptfooCall, or PromptfooModelCall when the provider calls a model
    },
  ); // RangeError: rows of more than one prompt, two rows of one test and epoch that promptfoo cannot order, or an error row that was neither retried nor graded by a hook; UnscoredAnswerError: a row that promptfoo graded as failed with no named score
}

/** The call part of a row (ADR 0012): { call: { replayed: true } } when promptfoo answered it from its cache, else { call: { replayed: false, latencyMs: result.latencyMs } }. */
export class PromptfooCall {
  from(result: PromptfooResult): { readonly call: Call };
}
/** The part of a row whose provider calls a model (ADR 0012, ADR 0018): { call, calls: [call] }, where call is PromptfooCall's call with the two models the host reads and the usage of tokenUsage and cost (none for a row with no tokens and no cost). */
export class PromptfooModelCall {
  constructor(readers: {
    readonly requestModel: (result: PromptfooResult) => string;
    readonly responseModel: (result: PromptfooResult) => string | undefined; // promptfoo keeps no response model on a chat row: read it where the provider writes it
  });
  from(result: PromptfooResult): Calls<ModelCall>;
}

/** A run with answers that no assertion scored, since an assertion threw or failed with no score: the score of each such test is unknown (ADR 0009). */
export class UnscoredAnswerError extends Error {
  readonly tests: readonly {
    readonly test: string;
    readonly epoch: number;
    readonly reason: string; // promptfoo's reason, such as "Custom function threw error: ..." or "Custom function returned false ..."
  }[];
}

/** The part of promptfoo's GradingResult that an assertion gives. */
export type GradingResult = {
  readonly pass: boolean;
  readonly score: number;
  readonly reason: string;
  readonly namedScores: Readonly<Record<string, number>>;
  readonly namedScoreWeights: Readonly<Record<string, number>>;
};
/** One scorer with its weight and threshold. It is not a promptfoo assertion: an AssertionModule gives it to promptfoo. */
export class ScorerAssertion<Case extends Weighted, Input> {
  constructor(
    scorer: Scorer<Input>,
    options: {
      weight: number;
      threshold: number;
      metric?: string;
      comparer: Comparer<Case, Input>;
      cases: CaseReader<Case>;
    },
  );
  readonly metric: string | undefined;
  readonly weight: number;
  readonly threshold: number;
  /** The value of the ratio as the score and the named score metric, the whole as its weight; pass = value >= threshold. */
  grade(
    metric: string,
  ): (output: unknown, context: VarsContext) => GradingResult;
}
/** A Grouped scorer: one named score for each group, weighted by its whole; no weight, no threshold, and it passes. */
export class BreakdownAssertion<Case extends Weighted, Input> {
  constructor(
    grouped: Grouped<Input, unknown>,
    options: { comparer: Comparer<Case, Input>; cases: CaseReader<Case> },
  );
  /** Labels each group `${group} ${label}`. */
  grade(
    label: string,
  ): (output: unknown, context: VarsContext) => GradingResult;
}
/** A promptfoo javascript assertion that holds only JSON, with no metric. A breakdown has the weight 0 and no threshold. */
export type FileAssertion =
  | {
      readonly type: 'javascript';
      readonly weight: number;
      readonly threshold: number;
      readonly value: string; // file://<module>:<name>
    }
  | {
      readonly type: 'javascript';
      readonly weight: 0;
      readonly value: string; // file://<module>:<name>
    };
/** The vars of the test that promptfoo gives a javascript assertion of a shared defaultTest. */
export type VarsContext = {
  readonly vars: Readonly<Record<string, unknown>>;
};
/** An assertion of an assertion module: a scorer or a breakdown. */
export type ModuleAssertion =
  ScorerAssertion<Weighted, unknown> | BreakdownAssertion<Weighted, unknown>;
/** The module that promptfoo loads the function of each assertion from (structured ADR 0013 in docs/adr/structured). */
export class AssertionModule<Name extends string> {
  constructor(url: string, assertions: Readonly<Record<Name, ModuleAssertion>>);
  /** The default export of the module: the grade of each name, under the scorer's metric or the name. */
  readonly functions: Readonly<
    Record<Name, (output: unknown, context: VarsContext) => GradingResult>
  >;
  assert(...names: Name[]): FileAssertion[];
}
/** A model call that failed for its one test, also after its retries: the answer null (ADR 0005). */
export class FailedCall {
  static readonly answer = 'null';
  constructor(reason: string);
  readonly reason: string;
  /** promptfoo's ProviderResponse: the answer null, with the reason in metadata.failed. */
  response(metadata?: Readonly<Record<string, unknown>>): FailedCallResponse;
}
export type FailedCallResponse = {
  readonly output: typeof FailedCall.answer;
  readonly metadata: Readonly<Record<string, unknown>> & {
    readonly failed: string;
  };
};

// @zukhruf/evals/classification

/** A label: a number or a string, as scikit-learn reads a label. */
export type Label = number | string;

/** The expected labels of one test, and its weight. */
export class LabelCase implements Weighted {
  constructor(options: { expected: Label | readonly Label[]; weight: number });
  readonly expected: ReadonlySet<Label>;
  readonly weight: number;
}
/** Reads `vars.expected` (a label or a list of labels) and `vars.weight` (1 when none). */
export class LabelVarsCase implements CaseReader<LabelCase> {}

export class LabelComparison {
  constructor(sides: {
    actual: ReadonlySet<Label>;
    expected: ReadonlySet<Label>;
    labels: readonly Label[];
  });
  readonly actual: ReadonlySet<Label>;
  readonly expected: ReadonlySet<Label>;
  /** The class set, in the order that the caller gives. */
  labels(): Label[];
  /** The comparison of one class: its class set is [label]. */
  only(label: Label): LabelComparison;
}
/** Reads the actual labels: a label, a list of labels, a JSON array of labels, a number, or one string label. */
export class LabelComparer implements Comparer<LabelCase, LabelComparison> {
  /** labels: the class set. */
  constructor(options: { labels: readonly Label[] });
}

export class ClassMatches implements Matches<LabelComparison> {
  constructor(label: Label);
}
/** Counts only the classes of the class set of the comparison. */
export class AllClassMatches implements Matches<LabelComparison> {}
/** Holds when the actual labels are the expected labels. */
export class LabelsMatch extends Gate<LabelComparison> {}
/** A ratio for each class of the class set of the comparison. */
export class PerClass extends Grouped<LabelComparison> {
  constructor(scorer: Scorer<LabelComparison>);
}

/** The classes that an average reads: the counts of each class of the class set. */
export type Classes = {
  readonly counts: ReadonlyMap<Label, Counts>;
  readonly multilabel: boolean;
};
/** How the scores of the classes become one number (Strategy). */
export interface Average {
  of(classes: Classes, score: (counts: Counts) => number): number;
}
export class MicroAverage implements Average {}
export class MacroAverage implements Average {}
export class WeightedAverage implements Average {}
export class BinaryAverage implements Average {
  constructor(positiveLabel: Label);
}

export type ScoreOptions = {
  average: Average;
  /** 0 (the default), 1 or NaN. */
  zeroDivision?: number;
};
/** The counts of each class of the class set over many answers: true positives, predicted and true. */
export class ClassCounts {
  constructor(options: { labels: readonly Label[]; multilabel: boolean });
  static of(answers: {
    labels: readonly Label[];
    expected: readonly Label[];
    actual: readonly Label[];
    weights?: readonly number[];
  }): ClassCounts;
  static ofIndicators(answers: {
    expected: readonly (readonly number[])[];
    actual: readonly (readonly number[])[];
    weights?: readonly number[];
  }): ClassCounts;
  add(comparison: LabelComparison, weight: number): void;
  /** The class set, in the order that the caller gives. */
  labels(): Label[];
  accuracy(): number;
  precision(options: ScoreOptions): number;
  recall(options: ScoreOptions): number;
  fBeta(options: ScoreOptions & { beta: number; form?: FMeasureForm }): number;
  support(): ReadonlyMap<Label, number>;
  /** Throws for multilabel counts. */
  confusionMatrix(): ConfusionMatrix;
}
export class ConfusionMatrix {
  readonly labels: readonly Label[];
  count(expected: Label, actual: Label): number;
  rows(): number[][];
}

/** The actual probability of each class of one answer, and its expected label. */
export class ProbabilityComparison {
  readonly probabilities: ReadonlyMap<Label, number>;
  readonly expected: Label;
}
/** Reads the probability of each label from a Map, an object or its JSON text. */
export class ProbabilityComparer implements Comparer<
  LabelCase,
  ProbabilityComparison
> {}
/** The arithmetic of the Brier score of the probability p of the positive label (ADR 0003). */
export interface BrierForm {
  of(probability: number, expected: 0 | 1): number;
}
export class TwoColumnForm implements BrierForm {}
export class SquaredErrorForm implements BrierForm {}
/** A loss: a lower score is better. */
export class BrierScore implements Scorer<ProbabilityComparison> {
  readonly higherIsBetter: false;
  constructor(
    options?:
      | { positiveLabel?: undefined; form?: undefined }
      | { positiveLabel: Label; form?: BrierForm },
  );
  /** The score of a whole run, with numpy's pairwise sum. */
  mean(
    comparisons: readonly ProbabilityComparison[],
    weights?: readonly number[],
  ): number;
}
// @zukhruf/evals/ranking

/** The qrels of one query (document id → grade, a safe integer), and its weight. */
export class QrelsCase implements Weighted {
  constructor(options: {
    expected: ReadonlyMap<string, number>;
    weight: number;
  });
  readonly expected: ReadonlyMap<string, number>;
  readonly weight: number;
}
/** Reads `vars.expected` (an object of document ids and grades) and `vars.weight` (1 when none). */
export class QrelsVarsCase implements CaseReader<QrelsCase> {}

/** Whether a grade is a judgment: 0 or more. A grade below 0 is pooled but unjudged, and undefined is a document that the qrels do not hold (trec_eval). */
export function isJudged(grade: number | undefined): boolean;
/** One ranked list against the qrels of its query. A negative grade is pooled but unjudged. */
export class Ranking {
  constructor(ids: readonly string[], qrels: ReadonlyMap<string, number>);
  /** The document id at each rank, from the best: ids[i] has grades[i]. */
  readonly ids: readonly string[];
  /** The grade at each rank: undefined for a document that the qrels do not hold. */
  readonly grades: readonly (number | undefined)[];
  /** The positive grades of the qrels, from the highest: nDCG's ideal, at every level. */
  readonly ideal: readonly number[];
  /** The judged documents of the query and their grades, also those that the list does not hold. */
  readonly qrels: ReadonlyMap<string, number>;
  /** The documents of the qrels with a grade of level or more: trec_eval's num_rel at -l level. */
  relevant(level: number): number;
  /** The documents of the qrels with a grade from 0 to level - 1: bpref's N. */
  nonrelevant(level: number): number;
  /** The condensed list: the documents of grade 0 or more, in their order, against the same qrels (trec_eval's -J); its ids stay aligned with its grades. */
  judgedOnly(): Ranking;
}
/** Reads a list of ids, a list of { id, score } (trec_eval's order), or the JSON text of one. */
export class RankingComparer implements Comparer<QrelsCase, Ranking> {}

/** Query relevance judgments (trec_eval get_qrels.c, ranx Qrels). */
export class Qrels {
  constructor(grades: ReadonlyMap<string, ReadonlyMap<string, number>>);
  readonly queries: ReadonlySet<string>;
  /** The case that RankingComparer scores, with the weight 1. */
  case(query: string): QrelsCase;
}
/** A file format of qrels: stringify writes the text that parse reads back to the same qrels. */
export interface QrelsFormat {
  parse(text: string): Qrels;
  stringify(qrels: Qrels): string;
}
/** query 0 document grade */
export class TrecQrels implements QrelsFormat {}
/** a header, then query<TAB>document<TAB>grade */
export class BeirQrels implements QrelsFormat {}
/** ranx: { query: { document: grade } } */
export class JsonQrels implements QrelsFormat {}
/** One row of a file, a JSON object or a parquet row; each refusal starts with where and a colon. */
export class Row {
  constructor(where: string, fields: Readonly<Record<string, unknown>>);
  /** The place of the row, such as "corpus.jsonl: line 2", or "line 2" for text with no file. */
  readonly where: string;
  readonly fields: Readonly<Record<string, unknown>>;
  /** An own field, or undefined. */
  field(name: string): unknown;
  /** The id in the first of the fields that the row has; a number or a bigint is its string, and the empty string and any other value are each a RefusedDataError. */
  id(names: readonly string[]): string;
  /** The refusal of a field that holds value in place of what is expected. */
  fieldError(name: string, expected: string, value: unknown): RefusedValueError;
}
/** The row of a line of JSON Lines; a line that is not a JSON object, a blank one too, is a RefusedDataError that starts with where. */
export function parseRow(where: string, line: string): Row;
/** The names of the columns. The default is MTEB's: query-id, corpus-id, score. */
export type QrelsKeys = {
  readonly query: string;
  readonly document: string;
  readonly grade: string;
};
/** Builds Qrels from rows, one grade each, for a reader whose file has no text, such as parquet. */
export class QrelsBuilder {
  /** An empty key, an undefined one and a key that two roles take are each a RangeError. */
  constructor(keys?: Partial<QrelsKeys>);
  /** A row out of its format, or a pair graded twice, is a RefusedDataError that starts with row.where. */
  add(row: Row): void;
  /** The qrels of the rows so far; no row at all is an EmptyQrelsError, "the qrels hold one query or more, not none". */
  build(): Qrels;
}
/** A JSON object a line, one grade each; the keys default to MTEB's query-id, corpus-id and score. */
export class JsonLinesQrels implements QrelsFormat {
  constructor(keys?: Partial<QrelsKeys>);
}
/** One document of a run and its score (ir_measures' ScoredDoc). */
export type ScoredDocument = { readonly id: string; readonly score: number };
/** One system's scored documents for each query, and the run's name (ranx Run, trec_eval run_id). */
export class Run {
  constructor(
    documents: ReadonlyMap<string, readonly ScoredDocument[]>,
    options: { readonly name: string },
  );
  readonly name: string;
  readonly queries: ReadonlySet<string>;
  /** trec_eval's order: the score from the highest, then the greater id. */
  ranked(query: string): readonly ScoredDocument[];
}
/** A file format of runs: parse reads the text as the run of the given name (ranx Run.from_file), and stringify writes the text that parse reads back to the same run. */
export interface RunFormat {
  parse(text: string, options: { readonly name: string }): Run;
  stringify(run: Run): string;
}
/** query Q0 document rank score name; parse refuses a line that names another run and reads no line as a run that answered no query, stringify writes trec_eval's order, the rank from 1. */
export class TrecRun implements RunFormat {}
export type JsonLinesRunKeys = {
  readonly query: string;
  readonly documents: string;
  readonly document: string;
  readonly score: string;
};
/** A JSON object a line, one query each with its list of scored documents, under the keys the host names; a list with no entry leaves its query out. */
export class JsonLinesRun implements RunFormat {
  constructor(keys: JsonLinesRunKeys);
}
/** Scores runs on qrels (pytrec_eval RelevanceEvaluator): each judged query, 0 for one the run lacks (trec_eval -c). */
export class RelevanceEvaluator {
  /** Each measure under its own name; a list that names one twice is a RangeError. */
  constructor(qrels: Qrels, measures: readonly Measure[]);
  evaluate(run: Run): RunEvaluation;
}
/** The run's name and measure → query → value (trec_eval -q lines, ranx Run.scores). */
export type RunScores = {
  readonly run: string;
  readonly scores: ReadonlyMap<string, ReadonlyMap<string, number>>;
};
/** The mean of each measure over the queries through Totals (ranx Run.mean_scores). */
export type RunEvaluation = RunScores & {
  readonly meanScores: ReadonlyMap<string, number>;
};
/** trec_eval's -q output (trectools TrecRes): runid all <run>, measure query value, and each measure's all line, the plain-sum mean; parse skips the all lines. */
export class TrecRes {
  parse(text: string): RunScores;
  stringify(scores: RunScores): string;
}
/** The scorecards of a run's per-query scores: each query a test of weight 1, each measure a Ratio(value, 1), so a measure's total is its mean. */
export class RunScorecards {
  constructor(scores: RunScores);
  experiment(): Experiment;
  /** One answered sample for each query: run.ranked(query), or [] for a query the run lacks; a run of another name is a TypeError. */
  samples(run: Run): Sample<readonly ScoredDocument[], Weighted>[];
}
/** System is whatever names a run in the declaration, such as a name or a name at a revision. */
export type ManyToOneDesign<
  System = string,
  Measure extends string = string,
> = {
  readonly kind: 'many-to-one';
  readonly baseline: System;
  readonly changes: readonly [System, ...System[]];
  readonly primary: Measure;
  readonly secondaries: readonly Measure[];
};
export type AllPairsDesign<System = string, Measure extends string = string> = {
  readonly kind: 'all-pairs';
  readonly systems: readonly [System, System, ...System[]];
  readonly measures: readonly [Measure, ...Measure[]];
};
export type Declared = {
  readonly comparison: string;
  readonly evaluation: string;
  readonly test: { readonly resamples: number; readonly seed: number };
};
/** Each run's unjudged@k (trec_eval unj) by its name; k is the pool's depth. */
export type Coverage = {
  readonly k: number;
  readonly unjudged: Readonly<Record<string, number>>;
};
/** The marginal interval of each tested verdict, as scipy.stats.bootstrap names it (ADR 0022, ADR 0023): compareRuns gives { method: 'bca', level: 0.95, quantile: 'linear' }. */
export type MarginalInterval = {
  readonly method: 'bca';
  readonly level: number;
  /** The method= of numpy.quantile (QuantileMethod#name of @zukhruf/statistics). */
  readonly quantile: QuantileMethodName;
};
/** The declared resamples and seed, and the marginal interval of the verdicts. */
export type ComparisonTest = Declared['test'] & {
  readonly interval: MarginalInterval;
};
export type ManyToOneResult = Omit<Declared, 'test'> & {
  readonly test: ComparisonTest;
  readonly design: ManyToOneDesign;
  readonly coverage: Coverage;
  readonly verdicts: readonly [ChangeVerdicts, ...ChangeVerdicts[]];
};
export type AllPairsResult = Omit<Declared, 'test'> & {
  readonly test: ComparisonTest;
  readonly design: AllPairsDesign;
  readonly coverage: Coverage;
  readonly families: readonly {
    readonly measure: string;
    readonly pairs: readonly PairVerdict[];
  }[];
};
export type ComparisonResult = ManyToOneResult | AllPairsResult;
/** A declared design's strategy: its runs (a many-to-one baseline first) and measures (a primary first), read from the declaration alone, and its verdicts by a paired test. */
export interface ComparisonDesign<System, Measure extends string, Verdicts> {
  readonly systems: readonly [System, ...System[]];
  readonly measures: readonly [Measure, ...Measure[]];
  verdicts(
    comparison: PairedComparison,
    experiments: Experiments<System, Measure>,
  ): Verdicts;
}
/** The part of a result that a design gives: the declared design and its verdicts. compareRuns adds the declaration and the coverage. */
export type ManyToOneResultPart<System, Measure extends string> = {
  readonly design: ManyToOneDesign<System, Measure>;
  readonly verdicts: ManyToOneResult['verdicts'];
};
export type AllPairsResultPart<System, Measure extends string> = {
  readonly design: AllPairsDesign<System, Measure>;
  readonly families: AllPairsResult['families'];
};
/** The strategy of a declared design: the one place where a kind maps to its strategy. */
export const ComparisonDesign: {
  from<System, Measure extends string>(
    design: ManyToOneDesign<System, Measure> | AllPairsDesign<System, Measure>,
  ):
    | ComparisonDesign<System, Measure, ManyToOneResultPart<System, Measure>>
    | ComparisonDesign<System, Measure, AllPairsResultPart<System, Measure>>;
};
/** Each run of a design as an experiment and each measure in its direction, by the design's names. */
export type Experiments<System, Measure extends string> = {
  readonly experiment: (system: System) => IdentifiedExperiment;
  readonly score: (measure: Measure) => Score;
};
/** Compares runs from their per-query scores (ranx compare): one PairedComparison of declared.test.resamples, then ManyToOneVerdicts, or AllPairsVerdicts for each measure. Each verdict draws from default_rng of the SHA-256 of the JSON [declared.test.seed, baseline, change, measure]. */
export function compareRuns(
  declared: Declared & { readonly design: ManyToOneDesign | AllPairsDesign },
  scores: readonly RunScores[],
  /** The score of each measure of the design, by its name; a Measure is one. */
  measures: readonly Score[],
  coverage: Coverage,
): ComparisonResult;
/** The verdicts JSON (ranx Report.save): settings, coverage, then verdicts, a 2-space indent; parse refuses another shape, a file with no marginal interval in its test or a verdict with no means or effect size (ADR 0022), a verdict with no simultaneous interval or a two-sided one with no alpha (a level in its place is a file written before #9202), a result paired with another result's interval, and a coverage that lacks a run of the design or holds another, with a RefusedDataError naming its path. */
export class JsonVerdicts {
  parse(text: string): ComparisonResult;
  stringify(result: ComparisonResult): string;
}
export type DeclaredDecision<Measure extends string = string> = {
  readonly name: string;
  readonly evaluation: string;
  readonly baseline: string;
  readonly change: string;
  readonly rule: DecisionRule<Measure>;
  readonly test: { readonly resamples: number; readonly seed: number };
};
export type DecisionResult = Omit<DeclaredDecision, 'rule' | 'test'> & {
  readonly test: ComparisonTest;
} & Decision;
/** Decides whether the change run ships against the baseline run (RiskAwareDecision), with the PairedComparison of compareRuns. */
export function decideRuns(
  declared: DeclaredDecision,
  scores: readonly RunScores[],
  /** The score of each measure of the rule, by its name; a Measure is one. */
  measures: readonly Score[],
): DecisionResult;
/** The decision JSON: settings, decision, measures, a 2-space indent; parse refuses another shape and a status or decision that the bounds do not give, with a RefusedDataError naming its path. */
export class JsonDecision {
  parse(text: string): DecisionResult;
  stringify(result: DecisionResult): string;
}
/** The samples of a run against its qrels, for new RunLog(info, samples). */
export class RunSamples implements Iterable<
  Sample<readonly ScoredDocument[], QrelsCase>
> {
  constructor(
    run: Run,
    options: {
      readonly qrels: Qrels;
      readonly scorer: ScorecardScorer<QrelsCase>;
      /** trec_eval's default | its -c */
      readonly queries: 'intersection' | 'complete';
    },
  );
}
/** A reader of evals refuses what a file or a row holds. A family: only a leaf is thrown, and a host throws an error of its own. */
export abstract class RefusedDataError extends Error {
  abstract readonly name:
    | 'RefusedValueError'
    | 'NotJsonError'
    | 'RepeatedEntryError'
    | 'FieldCountError'
    | 'QuotedFieldError'
    | 'OtherRunError'
    | 'MissingRunNameError'
    | 'EmptyQrelsError'
    | 'ContradictoryResultError'
    | 'OutdatedFileError';
}
/** One of the ten leaves. Each has a constructor that takes the facts, and writes the sentence. Only evals makes a `ContradictoryResultError`. */
export class RefusedValueError extends RefusedDataError {
  readonly name: 'RefusedValueError';
}

/** A scorer of ranked lists that owns its name, printed as ir_measures 0.4.3 prints it and typed as that string. */
export interface Measure<N extends string = string> extends Scorer<Ranking> {
  readonly name: N;
}
/** The measure that ir_measures 0.4.3's parse_measure reads from the name, aliases too, printing its canonical name; any other name is a RangeError that names it. */
export function parseMeasure(name: string): Measure;
/** hits: relevant in the first k; actual: k; expected: relevant in the qrels. */
export class RankedMatches implements Matches<Ranking> {
  constructor(options: {
    k: number;
    judgedOnly?: boolean;
    relevanceLevel?: number;
  });
}
// Each measure below is generic over its options O, the object given to its
// constructor, and types its name as the string that it prints from the
// options that it reads: new HitRate({ k: 5, relevanceLevel: 2 }).name is
// 'Success(rel=2)@5'. An option that it does not read does not compile, also
// from a variable. MeasureName<Base, O, Reads> is that name type. To hold
// measures of any options in a field or a list, annotate with Measure, not
// with the bare class: the class's default O is its widest options (or
// NoOptions where every option is optional), so `ReciprocalRank` alone types
// only 'RR'.
/** The options of a measure that is made with none: each option that it reads is left out, so its name has no part of it. */
export type NoOptions<Allowed> = { readonly [Key in keyof Allowed]?: never };
/** trec_eval's ndcg_cut_k. The gain is the grade, at every level. Named nDCG@k, nDCG(judged_only=True)@k. */
export type NormalizedDcgOptions = { k: number; judgedOnly?: boolean };
export class NormalizedDcg<
  const O extends NormalizedDcgOptions = NormalizedDcgOptions,
> implements Measure<MeasureName<'nDCG', O, 'k' | 'judgedOnly'>> {
  constructor(options: O);
}
/** Precision over RankedMatches, trec_eval's P_k. Named P@k, P(rel=2)@k, P(rel=2,judged_only=True)@k. */
export type RankedPrecisionOptions = {
  k: number;
  judgedOnly?: boolean;
  relevanceLevel?: number;
};
export class RankedPrecision<
  const O extends RankedPrecisionOptions = RankedPrecisionOptions,
> implements Measure<
  MeasureName<'P', O, 'k' | 'relevanceLevel' | 'judgedOnly'>
> {
  constructor(options: O);
}
/** Recall over RankedMatches, trec_eval's recall_k. Named R@k, R(rel=2)@k, R(rel=2,judged_only=True)@k. */
export type RankedRecallOptions = RankedPrecisionOptions;
export class RankedRecall<
  const O extends RankedRecallOptions = RankedRecallOptions,
> implements Measure<
  MeasureName<'R', O, 'k' | 'relevanceLevel' | 'judgedOnly'>
> {
  constructor(options: O);
}
/** trec_eval's map_cut_k, and map with no k. Named AP, AP@k, AP(rel=2)@k; never MAP. */
export type AveragePrecisionOptions = {
  k?: number;
  judgedOnly?: boolean;
  relevanceLevel?: number;
};
export class AveragePrecision<
  const O extends AveragePrecisionOptions = NoOptions<AveragePrecisionOptions>,
> implements Measure<
  MeasureName<'AP', O, 'k' | 'relevanceLevel' | 'judgedOnly'>
> {
  constructor(options?: O);
}
/** Ratio(1, rank) of the first relevant document in the first k, else Ratio(0, 1); trec_eval's recip_rank with no k. Named RR, RR@k, RR(rel=2)@k; never MRR. */
export type ReciprocalRankOptions = AveragePrecisionOptions;
export class ReciprocalRank<
  const O extends ReciprocalRankOptions = NoOptions<ReciprocalRankOptions>,
> implements Measure<
  MeasureName<'RR', O, 'k' | 'relevanceLevel' | 'judgedOnly'>
> {
  constructor(options?: O);
}
/** Ratio(1, 1) when a relevant document is in the first k, else Ratio(0, 1); trec_eval's success_k. Named Success@k, Success(rel=2)@k. */
export type HitRateOptions = RankedPrecisionOptions;
export class HitRate<
  const O extends HitRateOptions = HitRateOptions,
> implements Measure<
  MeasureName<'Success', O, 'k' | 'relevanceLevel' | 'judgedOnly'>
> {
  constructor(options: O);
}
/** Unjudged documents in the first k, of k; trec_eval's unj_k. Fewer is better. Named Unjudged@k, a name of its own. */
export type UnjudgedOptions = { k: number };
export class Unjudged<
  const O extends UnjudgedOptions = UnjudgedOptions,
> implements Measure<MeasureName<'Unjudged', O, 'k'>> {
  readonly higherIsBetter: false;
  constructor(options: O);
}
/** trec_eval's bpref: N is the judged documents below the level. Named Bpref, Bpref(rel=2). */
export type BinaryPreferenceOptions = { relevanceLevel?: number };
export class BinaryPreference<
  const O extends BinaryPreferenceOptions = NoOptions<BinaryPreferenceOptions>,
> implements Measure<MeasureName<'Bpref', O, 'relevanceLevel'>> {
  constructor(options?: O);
}
/** trec_eval's infAP: a judged document below the level is nonrelevant. Named infAP, infAP(rel=2). */
export type InferredAveragePrecisionOptions = { relevanceLevel?: number };
export class InferredAveragePrecision<
  const O extends InferredAveragePrecisionOptions =
    NoOptions<InferredAveragePrecisionOptions>,
> implements Measure<MeasureName<'infAP', O, 'relevanceLevel'>> {
  constructor(options?: O);
}
/** MTEB's confidence_scores of one query from its scores in the order of the answer; 0 for each with no scores. */
export function confidenceScores(scores: readonly number[]): {
  readonly max: number;
  readonly std: number;
  readonly diff1: number;
};
```

## Who uses each part

The consumers below come from the search of 2026-11-06 (eight evals in four repositories). Each consumer changes to follow the package in its own backlog item.

| Consumer                                     | Uses                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Backlog                       |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| context-compiler, startup-credits offers     | core, `./structured` (`ByBestMatch`), `./promptfoo`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | context-compiler #3893, #3882 |
| context-compiler, startup-credits page kinds | `./classification` (accuracy, the precision and recall of each class, the confusion matrix)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | #3882 slice 2                 |
| relevance-filtering eval                     | `./classification` (`BinaryAverage`, F0.5 with `CountsForm`, `BrierScore` with `SquaredErrorForm`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | mutex #3891                   |
| relevance-filtering eval                     | `./ranking` (`AveragePrecision` with no k: the AP of each ranked list, before its own `nanmean`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | mutex #5420                   |
| event-detection eval                         | nothing yet: its MUC, B³, CEAF-e and BLANC wait for `./clustering`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | —                             |
| capricious `@capricious/report`              | core (`RunPair`, `Table`, `Call`, `Calls`, `byName` for a measure's direction), `./ranking` (the result types of a comparison), `./report` (`Page`, `AllPairs`, `Influence`, `TestScores`, `TestsMoved`, `Verdicts`, `Build`, `Latency`, `Cost`, `Throughput`) in `packages/report/src/report-page.ts`; core (`count`, `RunLog`, `Section`, as its own `Resumed` section) in `packages/report/src/resumed.ts`, which copies `duration` of `report/data-tables.ts`, which the package does not export (capricious #8511); core (`RunLog`, `Call`, `Calls`, `Weighted`) and `./ranking` (`RunScorecards#samples`, `Run`, `RunScores`, `ScoredDocument`) in `packages/report/src/timed-log.ts`, whose `timedLog` builds each run's log from its scores, its run and its speed record (since capricious d8f683b); core (`Note`, `Primitive`, `Section`, `Table`, as its own section of a slice) in `packages/report/src/slice-section.ts` | #7685                         |

The package was built in two items: mutex #3888 (the core, `./promptfoo` and the move of `./structured`) and mutex #3889 (the generic core, the F-measure form and `./classification`). `./ranking` came in mutex #5420, and its files of qrels and runs in #7501. The test-collection classes that came with them left for `@capricious/collections` in #11270.

The files of qrels and runs, and the test-collection classes until #11270, replace these copies, each in its own repo after the release (#7501). A host that has not taken the release without those classes still imports them from `./ranking`, and its row names them:

| Consumer                                                                                                                                                       | Uses                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Replaces                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| capricious `@capricious/cli/collection` (was retrieval-eval `retrieval-eval/collection`, b72d9c2)                                                              | `RefusedDataError` (`packages/declarations/src/collection-loader.ts`); `Qrels` (`packages/declarations/src/grades.ts`); `JsonQrels` (the `qrels` command of `packages/cli/src/commands.ts`, on the `FilledQrels` that `Root.qrels` of `@capricious/stages` returns)                                                                                                                                                                                                                                                                                                                                        | `CorpusFile`, `QueriesFile`, `QrelsJsonFile`, `QrelsTsvFile`, `BeirLayout`, `QrelsJsonLayout`; its `ignoreIdenticalIds` and its check of the judged documents move into `TestCollection`, which is of `@capricious/collections` since capricious cc24bfc; its `GradeScale` and its check of the grades stay with its judge (#8018, retrieval-eval #8014); since retrieval-eval ae956d5 (#7893) its snapshot is the file system's `snapshot()` |
| capricious `@capricious/run` (was retrieval-eval `packages/run`, moved in 61cf66c)                                                                             | `Run` and `ScoredDocument` (`packages/run/src/runner.ts`); core (`ModelCall`, `Usage`) in `answering.ts`, `call-scope.ts`, `model-calls.ts`, `protocol.ts`, `run-journal.ts` and `speed-record.ts`; `TrecRun` (`packages/stages/src/run-stage.ts`, `files.ts` of `@capricious/stages` since capricious 3191bc0)                                                                                                                                                                                                                                                                                            | `RunFile` (`run-file.ts:15-59`) with its copy of trec_eval's order, and its `Run` type                                                                                                                                                                                                                                                                                                                                                        |
| capricious `@capricious/stages`, the score stage (was `@capricious/cli`'s until capricious 3191bc0, and retrieval-eval's, aaabd19)                             | the type `RunEvaluation` (`packages/stages/src/score-stage.ts`); `Unjudged` and the types `Measure`, `Run` and `RunEvaluation` (`evaluated-runs.ts`); `RefusedDataError` and the type `Run` (`declared-slice.ts`), for a slice that an evaluation declares; `TrecRes` (`files.ts`); it scores with `RetrievalEvaluator` of `@capricious/collections` since capricious cc24bfc                                                                                                                                                                                                                              | `packages/score`: `RunScorer`, `ScoresFile`, `Scores`, `Scoring`; the stage keeps its refusal of runs that share a name                                                                                                                                                                                                                                                                                                                       |
| capricious `@capricious/stages` and `@capricious/assessor`, the judge stages (was `@capricious/cli`'s until capricious 3191bc0, and retrieval-eval's, aaabd19) | `Qrels` (`packages/assessor/src/filling/hole-filling.ts`, `grade-scale.ts`); the types `Measure` and `Run` (`packages/assessor/src/checking/judge-check.ts`)                                                                                                                                                                                                                                                                                                                                                                                                                                               | `packages/judge/src/pool`: its `DepthPool`, `Pool` and `Pair`, which are of `@capricious/collections` since capricious cc24bfc                                                                                                                                                                                                                                                                                                                |
| capricious `@capricious/collections`                                                                                                                           | `RelevanceEvaluator`, `Run` and the types `Measure` and `RunEvaluation` (`packages/collections/src/retrieval-evaluator.ts`); `Run` (`depth-pool.ts`); `isJudged` (`pool.ts`); `BeirQrels` (`beir-layout.ts`), `JsonQrels` (`json-qrels-layout.ts`), `QrelsBuilder` (`mteb-qrels.ts`), and the types `Qrels` and `QrelsFormat` (`layout.ts`); `Row` and `parseRow` (`json-lines-file.ts`); `Qrels` and `isJudged` (`graded-pairs.ts`), `Run` and the types `Measure` and `RunEvaluation` (`sliced-collection.ts`), and the type `Row` (`named-columns.ts`), for a slice of a collection; `RefusedDataError` | — (new); the test-collection classes that capricious took from `./ranking` until capricious cc24bfc                                                                                                                                                                                                                                                                                                                                           |
| capricious `@capricious/stages`, the compare stage (was `@capricious/cli`'s until capricious 3191bc0, and retrieval-eval's, bb6cf1d)                           | `compareRuns`, `JsonVerdicts` (`packages/stages/src/compare-stage.ts`, `files.ts`), `byName` (a measure's direction in the compare stage and the confirm stage of `confirm-stage.ts`, through `directions` in `packages/stages/src/stages.ts`), the result types                                                                                                                                                                                                                                                                                                                                           | `packages/compare`: its `RunComparison`, `VerdictsFile` and the types of `verdicts-file.ts`; the stage reads and writes the file around `parse` and `stringify`                                                                                                                                                                                                                                                                               |
| capricious `@capricious/stages`, the report stage (was `@capricious/cli`'s until capricious 3191bc0, and retrieval-eval's, bb6cf1d)                            | `JsonVerdicts` (`readVerdicts` of `packages/stages/src/files.ts`, which the report stage of `compare-stage.ts` calls); since capricious d8f683b, `timedLog` of `@capricious/report` joins `RunScorecards#samples` with each query's `ModelCall`s of the speed record, which are recorded by `@capricious/run`: `SpeedRecord`, and the call scope of `InThread` and `OnWorkers`, `packages/run/src/speed-record.ts`, `model-calls.ts`, `call-scope.ts`)                                                                                                                                                     | `ScoresLog` of `packages/report` and its strike-2 copy of `scorecards()` (retrieval-eval #7662); its samples answer with `ScoredDocument`s where `ScoresLog` answered with ids                                                                                                                                                                                                                                                                |
| agent-plugin memory-curator `eval/data.ts`                                                                                                                     | nothing yet: agent-plugin #7823 moves it to `TrecRun`, and to `BeirLayout`, which is of `@capricious/collections` now                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `readCorpus`, `readQueries`, `readQrels`, `readRun` (`data.ts:71-161`) and the single-space split of `readRun`                                                                                                                                                                                                                                                                                                                                |
| agent-plugin memory-curator `eval/run.ts`                                                                                                                      | nothing yet: agent-plugin #7823 moves it to `new Run(...)` and `TrecRun`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | the run writer of `run.ts:209-214`; it adds the call part with its own latencies to each sample                                                                                                                                                                                                                                                                                                                                               |
| agent-plugin memory-curator `eval/freeze.ts`, `eval/judge.ts`                                                                                                  | nothing yet: agent-plugin #7823 moves them to `BeirQrels`, and to the `write` of a layout of `@capricious/collections`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | the BEIR writers of `freeze.ts:55-67`, `:138-141` and `judge.ts:191-205`                                                                                                                                                                                                                                                                                                                                                                      |
| agent-plugin memory-curator `eval/score.ts`                                                                                                                    | `RankingComparer`, `QrelsCase`, `NormalizedDcg`, `RankedMatches` and `ReciprocalRank`; agent-plugin #7823 moves it to `RunSamples` with `queries: 'complete'` and to `relevanceLevel: 2`                                                                                                                                                                                                                                                                                                                                                                                                                   | its samples of the old shape (`score.ts:151-156`) and its second, 0/1 `QrelsCase` (`score.ts:137-147`)                                                                                                                                                                                                                                                                                                                                        |
| mteb `recipes/beir-keyword/beir.ts`                                                                                                                            | `BeirLayout` at each set's pinned commit, through `hf download` and `DirFileSystem` once mteb #9030 moves it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | its own download into `$BEIR_DATA` and its readline reader of the corpus, queries and qrels (mteb 3a08945)                                                                                                                                                                                                                                                                                                                                    |
| agent-backlog `apps/eval/search` (capricious root)                                                                                                             | `ReciprocalRank`, `HitRate`, `NormalizedDcg` and `RankedRecall` (`apps/eval/search/src/measures.ts`: one list for the duplicates, and one at relevance level 2 for the judged lookups); its confirmations are capricious decisions (`apps/eval/search/src/decisions/`, @capricious 0.1.25, agent-backlog 9459180), so it no longer calls `compareRuns`, `JsonVerdicts`, `TrecRes` or `RunScores` itself                                                                                                                                                                                                    | — (new); a capricious root since agent-backlog 8eee3fe (#8172); capricious writes its TREC run files                                                                                                                                                                                                                                                                                                                                          |

## Documentation

**Recipes**

- [Compare a change with a baseline run](docs/recipes/compare-a-change-with-a-baseline-run.md)
- [Compare many changes with one baseline](docs/recipes/compare-many-changes-with-one-control.md)
- [Compare every pair of runs](docs/recipes/compare-every-pair-of-runs.md)
- [Score a whole promptfoo run in an afterAll hook](docs/recipes/score-a-whole-promptfoo-run-in-an-afterall-hook.md)
- [Score a ranked list at a relevance level](docs/recipes/score-at-a-relevance-level.md)
- [Score a TREC run against its qrels](docs/recipes/score-a-trec-run-against-its-qrels.md)
- [Score runs on the qrels of a test collection](docs/recipes/score-runs-on-a-test-collection.md)
- [Compare runs from their per-query scores](docs/recipes/compare-runs-from-their-scores.md)
- [Decide whether a change ships](docs/recipes/decide-whether-a-change-ships.md)

**Decisions**

- [ADR 0001: one package, with a subpath for each shape of answer](docs/adr/0001-one-package-with-a-subpath-for-each-shape-of-answer.md)
- [ADR 0002: the core is generic over the answer](docs/adr/0002-the-core-is-generic-over-the-answer.md) (superseded in part by structured ADR 0018)
- [ADR 0003: classification follows scikit-learn, from the counts of each class](docs/adr/0003-classification-follows-scikit-learn-from-the-counts-of-each-class.md)
- [ADR 0004: two runs are compared by a paired bootstrap over their tests](docs/adr/0004-two-runs-are-compared-by-a-paired-bootstrap-over-their-tests.md) (superseded in part by ADR 0014)
- [ADR 0005: a failed call is the answer null](docs/adr/0005-a-failed-call-is-the-answer-null.md) (superseded in part by structured ADR 0018)
- [ADR 0006: classification counts only the classes that the caller gives](docs/adr/0006-classification-counts-only-the-classes-that-the-caller-gives.md)
- [ADR 0007: a run log keeps each answer of a run with its case, scorecard, metadata, usage and latency](docs/adr/0007-a-run-log-keeps-each-answer-of-a-run-with-its-case-scorecard-metadata-usage-and-latency.md) (superseded in part by ADR 0012 and ADR 0018)
- [ADR 0008: primitives are data in the core, and the renderers of `./report` visit them](docs/adr/0008-primitives-are-data-in-the-core-and-the-renderers-of-report-visit-them.md) (superseded in part by ADR 0011)
- [ADR 0009: the promptfoo adapter gives the samples of a run with the latest result of each answer](docs/adr/0009-the-promptfoo-adapter-gives-the-samples-of-a-run-with-the-latest-result-of-each-answer.md) (superseded in part by ADR 0012)
- [ADR 0010: a bootstrap resamples the tests of a run and recomputes the statistic of `Totals`](docs/adr/0010-a-bootstrap-resamples-the-tests-of-a-run-and-recomputes-the-statistic-of-totals.md)
- [ADR 0011: a chart carries the table that a reader reads in its place](docs/adr/0011-a-chart-carries-the-table-that-a-reader-reads-in-its-place.md)
- [ADR 0012: a sample is a core and the parts that its runner knows](docs/adr/0012-a-sample-is-a-core-and-the-parts-that-its-runner-knows.md) (superseded in part by ADR 0017 and ADR 0018)
- [ADR 0013: many changes are compared with one baseline as one family, whose secondary scores wait for their primary](docs/adr/0013-many-changes-are-compared-with-one-baseline-as-one-family-whose-secondary-scores-wait-for-their-primary.md) (superseded in part by ADR 0014; changed by ADR 0019)
- [ADR 0014: a verdict's p comes from the paired permutation test](docs/adr/0014-a-verdicts-p-comes-from-the-paired-permutation-test.md)
- [ADR 0015: each scorer declares whether a higher value is better](docs/adr/0015-each-scorer-declares-whether-a-higher-value-is-better.md)
- [ADR 0016: a run's facts are a core and the parts that its runner knows](docs/adr/0016-a-runs-facts-are-a-core-and-the-parts-that-its-runner-knows.md)
- [ADR 0017: the speed of runs is their build, their latency at p50, p95 and p99, and their throughput, one row per run](docs/adr/0017-the-speed-of-runs-is-their-build-their-latency-at-p50-p95-and-p99-and-their-throughput-one-row-per-run.md)
- [ADR 0018: the cost of runs is one row per run, and a sample lists its paid model calls beside its own call](docs/adr/0018-the-cost-of-runs-is-one-row-per-run-and-a-sample-lists-its-paid-model-calls-beside-its-own-call.md)
- [ADR 0019: a verdict carries a simultaneous interval compatible with its graph](docs/adr/0019-a-verdict-carries-a-simultaneous-interval-compatible-with-its-graph.md)
- [ADR 0020: a decision ships a change only when its success measures win and its guardrails hold](docs/adr/0020-a-decision-ships-a-change-only-when-its-success-measures-win-and-its-guardrails-hold.md)
- [ADR 0021: a Hugging Face dataset card is a subpath that ranking imports](docs/adr/0021-a-hugging-face-dataset-card-is-a-subpath-that-ranking-imports.md) (superseded in part by ranking ADR 0023 and hugging-face ADR 0001)
- [ADR 0022: a verdicts record carries its means, its effect size and its interval's method](docs/adr/0022-a-verdicts-record-carries-its-means-its-effect-size-and-its-intervals-method.md)
- [ADR 0023: the marginal and the simultaneous interval of a verdict is BCa](docs/adr/0023-the-marginal-and-simultaneous-interval-of-a-verdict-is-bca.md)
- [ADR 0024: a dataset folder is checked against its card by the subpath that owns the card](docs/adr/0024-a-dataset-folder-is-checked-against-its-card-by-the-subpath-that-owns-the-card.md) (superseded by hugging-face ADR 0001 and nx ADR 0037)

**Decisions of `./ranking`**

- [Ranking ADR 0001: ranking follows pytrec_eval per query, and the run takes the mean of the queries](docs/adr/ranking/0001-ranking-follows-pytrec-eval-per-query-and-the-run-takes-the-mean-of-the-queries.md) (superseded in part by ranking ADRs 0002, 0003, 0004 and 0005)
- [Ranking ADR 0002: ranking orders scored ids by the exact score, as trec_eval 10.0 does](docs/adr/ranking/0002-ranking-orders-scored-ids-by-the-exact-score-as-trec-eval-10-does.md)
- [Ranking ADR 0003: nAUC is in the core, and the confidence scores of a query in ./ranking](docs/adr/ranking/0003-nauc-is-in-the-core-and-the-confidence-scores-of-a-query-in-ranking.md)
- [Ranking ADR 0004: ranking scores incomplete qrels as trec_eval 10.0 does](docs/adr/ranking/0004-ranking-scores-incomplete-qrels-as-trec-eval-10-does.md)
- [Ranking ADR 0005: a binary measure reads its relevance level, and nDCG reads the grade](docs/adr/ranking/0005-a-binary-measure-reads-its-relevance-level-and-ndcg-reads-the-grade.md)
- [Ranking ADR 0006: test-collection files live in ./ranking, the subpath of the ranked-list answer](docs/adr/ranking/0006-test-collection-files-live-in-ranking-the-subpath-of-the-ranked-list-answer.md) (superseded in part by ranking ADR 0030)
- [Ranking ADR 0007: TREC files are read as trec_eval reads them](docs/adr/ranking/0007-trec-files-are-read-as-trec-eval-reads-them.md) (superseded in part by ranking ADR 0013)
- [Ranking ADR 0008: a BEIR folder is read as BEIR's GenericDataLoader reads it](docs/adr/ranking/0008-a-beir-folder-is-read-as-beirs-generic-data-loader-reads-it.md) (superseded in part by ranking ADR 0013, and its rule 2 in part by ranking ADR 0019; moved to `@capricious/collections`, its ADR 0001, but for rule 3 and the header of the qrels file, which stay here for `BeirQrels`)
- [Ranking ADR 0009: a TREC run is a Run, and the core's scorecard Run takes another name](docs/adr/ranking/0009-a-trec-run-is-a-run-and-the-cores-scorecard-run-takes-another-name.md) (superseded in part by ranking ADR 0013)
- [Ranking ADR 0010: qrels on disk are ranx's qrels JSON](docs/adr/ranking/0010-qrels-on-disk-are-ranxs-qrels-json.md) (superseded in part by ranking ADR 0013 and ranking ADR 0028)
- [Ranking ADR 0011: the samples of a run take a scorer and name trec_eval's query set](docs/adr/ranking/0011-the-samples-of-a-run-take-a-scorer-and-name-trec-evals-query-set.md)
- [Ranking ADR 0012: a test collection is also parsed from the texts of its corpus and its queries, and its parsed qrels](docs/adr/ranking/0012-a-test-collection-is-also-parsed-from-the-texts-of-its-corpus-and-its-queries-and-its-parsed-qrels.md) (superseded by ranking ADR 0013)
- [Ranking ADR 0013: a layout reads and writes a test collection, and a format parses and stringifies one file](docs/adr/ranking/0013-a-layout-reads-and-writes-a-test-collection-and-a-format-parses-and-stringifies-one-file.md) (superseded in part by ranking ADR 0014, ranking ADR 0021 and ranking ADR 0030)
- [Ranking ADR 0014: a test collection holds ignoreIdenticalIds and refuses a judged document its corpus lacks, and a layout reads its parts](docs/adr/ranking/0014-a-test-collection-holds-ignore-identical-ids-and-refuses-a-judged-document-its-corpus-lacks-and-a-layout-reads-its-parts.md) (superseded in part by ranking ADR 0016; moved to `@capricious/collections`, its ADR 0002)
- [Ranking ADR 0016: a relevance evaluator scores runs on a test collection, and a depth pool pools them, as the leaders of ranked lists do](docs/adr/ranking/0016-a-relevance-evaluator-scores-runs-on-a-test-collection-and-a-depth-pool-pools-them-as-the-leaders-of-ranked-lists-do.md) (superseded in part by ranking ADR 0018, ranking ADR 0026 and ranking ADR 0030)
- [Ranking ADR 0015: a Hugging Face dataset layout reads a subset and split by MTEB's config names, and writes as push_to_hub does](docs/adr/ranking/0015-a-hugging-face-dataset-layout-reads-a-subset-and-split-by-mtebs-config-names-and-writes-as-push-to-hub-does.md) (superseded in part by ranking ADR 0022 and ranking ADR 0027, amended by ranking ADR 0023; moved to `@capricious/collections`, its ADR 0003)
- [Ranking ADR 0017: runs compare from their per-query scores, and the verdicts are a JSON format, as ranx's compare and Report.save do](docs/adr/ranking/0017-runs-compare-from-their-per-query-scores-and-the-verdicts-are-a-json-format-as-ranx-compare-and-report-save-do.md)
- [Ranking ADR 0018: topics are the corpus and the queries with no grades yet, and a depth pool pools from them, as trectools does](docs/adr/ranking/0018-topics-are-the-corpus-and-the-queries-with-no-grades-yet-and-a-depth-pool-pools-from-them-as-trectools-does.md) (superseded in part by ranking ADR 0022; moved to `@capricious/collections`, its ADR 0004)
- [Ranking ADR 0019: a query is a string or a host's record, and a query format reads and writes its row](docs/adr/ranking/0019-a-query-is-a-string-or-a-hosts-record-and-a-query-format-reads-and-writes-its-row.md) (moved to `@capricious/collections`, its ADR 0005)
- [Ranking ADR 0020: a ranking measure owns its ir_measures name](docs/adr/ranking/0020-a-ranking-measure-owns-its-ir-measures-name.md) (superseded in part by ranking ADR 0025)
- [Ranking ADR 0021: a layout writes topics, and the qrels only of topics that hold qrels](docs/adr/ranking/0021-a-layout-writes-topics-and-the-qrels-only-of-topics-that-hold-qrels.md) (superseded in part by ranking ADR 0027; moved to `@capricious/collections`, its ADR 0006)
- [Ranking ADR 0022: a corpus stays on disk and is read by id or in order](docs/adr/ranking/0022-a-corpus-stays-on-disk-and-is-read-by-id-or-in-order.md) (moved to `@capricious/collections`, its ADR 0007)
- [Ranking ADR 0023: a Hugging Face dataset layout writes parquet whose schema types each column](docs/adr/ranking/0023-a-hugging-face-dataset-layout-writes-parquet-whose-schema-types-each-column.md) (superseded in part by ranking ADR 0027; moved to `@capricious/collections`, its ADR 0008)
- [Ranking ADR 0024: qrels and a run are also JSON Lines, under the keys a host names](docs/adr/ranking/0024-qrels-and-a-run-are-also-json-lines-under-the-keys-a-host-names.md) (superseded in part by ranking ADR 0028)
- [Ranking ADR 0025: a measure is also parsed from its ir_measures name](docs/adr/ranking/0025-a-measure-is-also-parsed-from-its-ir-measures-name.md)
- [Ranking ADR 0026: a relevance evaluator also scores runs on qrels alone, as pytrec_eval does](docs/adr/ranking/0026-a-relevance-evaluator-also-scores-runs-on-qrels-alone-as-pytrec-eval-does.md) (superseded in part by ranking ADR 0030)
- [Ranking ADR 0027: a Hugging Face dataset layout gives a split a queries file of its own unless its qrels judge each of its queries](docs/adr/ranking/0027-a-hugging-face-dataset-layout-gives-a-split-a-queries-file-of-its-own-unless-its-qrels-judge-each-of-its-queries.md) (moved to `@capricious/collections`, its ADR 0009)
- [Ranking ADR 0028: qrels are also built row by row, and a layout names the file of qrels that it refuses](docs/adr/ranking/0028-qrels-are-also-built-row-by-row-and-a-layout-names-the-file-of-qrels-that-it-refuses.md)
- [Ranking ADR 0029: an id is never the empty string](docs/adr/ranking/0029-an-id-is-never-the-empty-string.md)
- [Ranking ADR 0030: evals holds judgments, runs and measures, and no test collection](docs/adr/ranking/0030-evals-holds-judgments-runs-and-measures-and-no-test-collection.md)
