# Reports: `@zukhruf/evals/report`

> **Design for review (#6108), built in parts.** Built: `Bootstrap` over an experiment (ADR 0010), `Holm` of `@zukhruf/statistics`, `RunLog`, `Sample`, `Usage`, `Call`, `ModelCall`, `Calls` and `RunPair` of the core with the parts of a run, such as its build (ADR 0007, ADR 0012, ADR 0016, ADR 0018), `PromptfooSamples` of `./promptfoo` (ADR 0009), the primitives and `Section` of the core (ADR 0008), `Page`, `HtmlRenderer` and `MarkdownRenderer` of `./report` (report ADR 0003), with a unique HTML id for each section of a page (report ADR 0008, #7794), `Summary`, `Slices` and `ValidityGap` of `./report`, on `Experiment#total` and `Bootstrap` (report ADR 0004), `RepeatSpread` of `./report` (report ADR 0005), `Latency`, `Build`, `Throughput` and `Cost` of `./report` (core ADR 0007, point 5, core ADR 0012, ADR 0016, ADR 0017, ADR 0018), `Verdicts` of `./report`, the first building block of a run pair, which renders the verdicts of one change of `ManyToOneVerdicts` of the core (core ADR 0013, #7631, #7746), `TestsMoved` of `./report`, the second (report ADR 0002, 0003), `Trend` of `./report`, the first building block of many runs (report ADR 0002, 0004), `AllPairs` of `./report`, the second, which renders the verdicts of one `AllPairsVerdicts` (report ADR 0009, #7795), `Cutoffs` and `TestScores` of `./report`, a score at each cut-off and each test's score in two runs (report ADR 0007, #6112), `Influence` of `./report`, the test that moves a score most when it is left out, of one run and of a `RunPair` (report ADR 0006, offers-evals #4282, #6462), `FieldErrors` of `./structured` (structured ADR 0014), and `FieldDiff` of `./structured`, of one run and of a `RunPair` (structured ADR 0014). Every building block of the table below is built. Ezz ruled on the shape on 2026-11-27 (by input; a page that the host composes; primitives drawn by renderers; an adapter that gives samples; the gaps of the statistics first; five classes of field error). The ADRs: [core 0007](adr/0007-a-run-log-keeps-each-answer-of-a-run-with-its-case-scorecard-metadata-usage-and-latency.md), [core 0008](adr/0008-primitives-are-data-in-the-core-and-the-renderers-of-report-visit-them.md), [core 0009](adr/0009-the-promptfoo-adapter-gives-the-samples-of-a-run-with-the-latest-result-of-each-answer.md), [core 0011](adr/0011-a-chart-carries-the-table-that-a-reader-reads-in-its-place.md), [report 0001](adr/report/0001-a-host-composes-a-page-of-sections-and-each-section-is-built-from-its-input.md) to [report 0009](adr/report/0009-an-all-pairs-family-shows-each-run-with-the-runs-it-is-better-than-and-each-pair-with-its-holm-adjusted-p.md), and [structured 0014](adr/structured/0014-field-errors-have-five-classes-and-the-field-diff-pairs-items-as-the-scorer-pairs-them.md).

A runner runs the tests and stores what each answer scored. A report reads one stored run, two runs on the same tests, or many runs, and shows on one page what the numbers say. promptfoo is the runner of every eval (Ezz, 2026-11-27), and its web viewer is not the report (Ezz, 2026-11-24). This page replaces the line "It does not … show them" of the README.

## The parts

| Part                                                                                                                                                                              | Import path                 | Job                                                                                                                                                           |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RunLog`, `RunInfo`, `Sample`, `Call`, `ModelCall`, `Calls`, `Usage`                                                                                                              | `@zukhruf/evals`            | The record of one run: each answer with its test, epoch, case, scorecard and metadata, and the parts of its runner, of each answer and of the run (ADR 0016). |
| `RunPair`                                                                                                                                                                         | `@zukhruf/evals`            | Two run logs on the same tests. A pair of runs with other tests cannot be built.                                                                              |
| `ManyToOneVerdicts`, `ChangeVerdicts`                                                                                                                                             | `@zukhruf/evals`            | The verdicts of one or more changes against one baseline: one family, the secondary scores behind their primary score.                                        |
| `AllPairsVerdicts`, `PairVerdict`                                                                                                                                                 | `@zukhruf/evals`            | The verdicts of every pair of two or more runs on one score: one Holm family.                                                                                 |
| `Section`                                                                                                                                                                         | `@zukhruf/evals`            | What a building block gives: a claim and the primitives that show its numbers.                                                                                |
| `Table`, `Bars`, `Scatter`, `Line`, `Heatmap`, `ValuePairs`, `Note`                                                                                                               | `@zukhruf/evals`            | The primitives: data to draw, with no HTML. Each chart carries the table that a reader reads in its place (ADR 0011).                                         |
| `PromptfooSamples`, `PromptfooCall`, `PromptfooModelCall`                                                                                                                         | `@zukhruf/evals/promptfoo`  | Adapts the results of a promptfoo run (`afterAll` or `promptfoo export`) into the samples of a run log.                                                       |
| `Page`, `HtmlRenderer`, `MarkdownRenderer`                                                                                                                                        | `@zukhruf/evals/report`     | A page of sections, and the renderers that draw each primitive.                                                                                               |
| `Summary`, `ValidityGap`, `Slices`, `RepeatSpread`, `Latency`, `Cost`, `Build`, `Throughput`, `Influence`, `Verdicts`, `AllPairs`, `TestsMoved`, `Trend`, `Cutoffs`, `TestScores` | `@zukhruf/evals/report`     | The building blocks of every family.                                                                                                                          |
| `FieldErrors`, `FieldDiff`                                                                                                                                                        | `@zukhruf/evals/structured` | The building blocks of structured answers.                                                                                                                    |

`./report` imports only the core ([ADR 0001](adr/0001-one-package-with-a-subpath-for-each-shape-of-answer.md)); only `./ranking` imports another subpath, the dataset card of `./hugging-face` ([ADR 0021](adr/0021-a-hugging-face-dataset-card-is-a-subpath-that-ranking-imports.md)). A family builds its sections from the primitives of the core, so `./report` never imports a family, and a family never imports `./report`. The host puts the sections of `./report` and of its family on one page.

`./report` needs three peers, `mdast-util-to-markdown`, `mdast-util-gfm-table` and `@types/mdast`. They are required peers of `@zukhruf/evals`, so npm installs them with the package. The index of `./report` exports `MarkdownRenderer`, which imports them at module scope, so a user of `HtmlRenderer` alone needs them too ([report ADR 0003](adr/report/0003-a-page-is-html-or-markdown-text-in-the-base-layer.md)).

## The building blocks

Two surveys of 2026-11-27 read what structured-output evals show (26 kinds from about 30 sources) and where libraries keep the code of their reports (11 libraries). Ezz chose the kinds below. Each one is a building block, and its input says when it can be built ([report ADR 0001](adr/report/0001-a-host-composes-a-page-of-sections-and-each-section-is-built-from-its-input.md)).

| Building block | Input                    | Question                                                                | Who shows it                                                                                                                       |
| -------------- | ------------------------ | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `Summary`      | `RunLog`                 | How good is this run on each score, and does it meet a bar?             | SOB Table 2 (each metric with its 95% interval); Braintrust summary; Inspect AI's headline                                         |
| `ValidityGap`  | `RunLog`                 | Does a valid answer hide wrong values?                                  | SOB Figure 2 (JSON pass rate beside value accuracy); ExtractBench Table 5                                                          |
| `Slices`       | `RunLog`                 | Where does a score drop?                                                | SOB by schema complexity; ExtractBench by domain; Kleister by length                                                               |
| `RepeatSpread` | `RunLog`                 | Do the epochs of a test agree?                                          | Inspect AI epochs; Braintrust "Group by input"; Kleister ± SD over 3 runs                                                          |
| `Latency`      | `RunLog`s of calls       | How long does an answer take in each run?                               | Braintrust Duration metric; Phoenix; VectorDBBench and ann-benchmarks (p50, p95, p99; ADR 0017)                                    |
| `Cost`         | `RunLog`s of model calls | What does each run cost?                                                | Braintrust Tokens and Cost metrics; Inspect AI `model_usage`                                                                       |
| `Build`        | `RunLog` of a build      | What did each run do once before its samples, and how long did it take? | ann-benchmarks build_time; MTEB evaluation_time; lm-evaluation-harness total_evaluation_time_seconds                               |
| `Throughput`   | `RunLog`s of a wall time | How many answers does each run give in a second?                        | VectorDBBench qps; OpenSearch Benchmark throughput; Qdrant rps (ADR 0017)                                                          |
| `Influence`    | `RunLog` or `RunPair`    | Does one test carry a score?                                            | R boot's `jack.after.boot` (Efron 1992); statsmodels' `OLSInfluence` (leave one observation out)                                   |
| `FieldErrors`  | `RunLog`                 | Which fields and items fail, and how?                                   | nervaluate (correct, incorrect, partial, missed, spurious); Kleister per field; LLMStructBench (MK, MV, WV)                        |
| `FieldDiff`    | `RunLog` or `RunPair`    | What exactly is wrong in this answer?                                   | SOB Table 10 (by hand). No surveyed tool has a diff that knows the fields; each one diffs text.                                    |
| `Verdicts`     | `RunPair`                | Is the change better than the baseline beyond chance?                   | Braintrust improvements and regressions; Miller 2024 (paired difference with its interval)                                         |
| `TestsMoved`   | `RunPair`                | Which tests moved, and how far?                                         | Weave's scatter of two runs; Braintrust's diff of each row                                                                         |
| `AllPairs`     | many `RunLog`s           | Which runs are better than which beyond chance?                         | ranx's `compare` report (each run with the runs it beats); PyTerrier's `Experiment` with a correction (each p and its corrected p) |
| `Trend`        | many `RunLog`s           | Where do the scores go over the runs?                                   | Phoenix's chart strip; LangSmith; HELM                                                                                             |
| `Cutoffs`      | `RunLog` or `RunPair`    | How does a score grow as a reader reads further down the list?          | the depth view of the deleted `@zukhruf/mteb/report` (recall at each k); trec_eval's measure at each cut-off                       |
| `TestScores`   | `RunPair`                | How does each test score in each run?                                   | the query-by-query heatmap of the deleted `@zukhruf/mteb/report`                                                                   |

Later: a page of more than two runs side by side, a source view that marks each value in the input (Google LangExtract; it needs a quote or an offset in each answer), and clusters of errors. Never: a server, a viewer app, a runner, a store, or an LLM judge.

## Read a promptfoo run

```ts
import { RunLog } from '@zukhruf/evals';
import { PromptfooModelCall, PromptfooSamples } from '@zukhruf/evals/promptfoo';

// In an afterAll extension of promptfoo: context.results.
// After a run: the results.results of `promptfoo export eval <id> -o run.json`.
const log = new RunLog(
  {
    id: evalId,
    label: 'claude-haiku-5-5',
    createdAt,
  },
  new PromptfooSamples(results, {
    // The test id (ADR 0004, point 1). promptfoo's description is optional,
    // so a config whose tests all have one refuses a test without it.
    test: ({ testCase: { description } }) => {
      if (description === undefined)
        throw new RangeError('Each test of the config has a description');
      return description;
    },
    cases: pages, // the CaseReader of the eval reads the case from the vars
    answer: (output) => JsonValue.from(output), // the stored output as the comparer reads it
    // The provider calls a model, so each sample's call is a ModelCall (ADR
    // 0012) and the answer's one model call, calls: [call], which Cost reads
    // (ADR 0018); a provider that calls none gives new PromptfooCall().
    call: new PromptfooModelCall({
      requestModel: () => 'anthropic/claude-haiku-5-5', // the model the run asked for
      // The model that generated the answer, where the provider writes it:
      // promptfoo keeps none on a chat row.
      responseModel: ({ response }) => {
        const model = response?.metadata?.['model'];
        return typeof model === 'string' ? model : undefined;
      },
    }),
  }),
);
```

`PromptfooSamples` is an iterable of samples. It keeps the newest result of each test and epoch, so a run after `--retry-errors` has one sample per answer ([core ADR 0009](adr/0009-the-promptfoo-adapter-gives-the-samples-of-a-run-with-the-latest-result-of-each-answer.md)). The ratio of each name is `namedScores[name] × namedScoreWeights[name]` over `namedScoreWeights[name]`, the ratio as the scorer gave it, and each sample's case has its weight, which `Experiment` applies once. So when every case weighs 1, `Experiment#total` is the number that promptfoo's column header shows; promptfoo's own metric does not weigh the cases. A failed call is a sample whose answer is null, with its error ([ADR 0005](adr/0005-a-failed-call-is-the-answer-null.md)). `RunLog` takes any iterable of samples, so a reader of another runner gives its own: the core of a sample (test, epoch, case, scorecard, metadata and outcome), and the parts its runner knows, such as a `call` ([core ADR 0012](adr/0012-a-sample-is-a-core-and-the-parts-that-its-runner-knows.md)).

## A page of one run

```ts
import {
  HtmlRenderer,
  Influence,
  Page,
  RepeatSpread,
  Slices,
  Summary,
} from '@zukhruf/evals/report';
import { FieldDiff, FieldErrors } from '@zukhruf/evals/structured';

// The three bars of offers' pass-bar.md.
const scores = [
  { name: 'values_recall', higherIsBetter: true, bar: { atLeast: 0.88 } },
  {
    name: 'values_precision',
    higherIsBetter: true,
    bar: { atLeast: 0.88, slice: ['page', 'offers'] },
  },
  {
    name: 'values_f1',
    higherIsBetter: true,
    bar: { atLeast: 0.95, slice: ['page', 'empty'] },
  },
];
const slices = [
  { name: 'labels', key: (sample) => String(sample.metadata.labels) },
  // The host knows what an empty page is: here, an expected value with no offer.
  {
    name: 'page',
    key: (sample) => (hasNoOffer(sample.case) ? 'empty' : 'offers'),
  },
];

const page = new Page('offers · eval-ove', [
  new Summary(log, { scores, slices, bootstrap }),
  new Influence(log, { scores, slices }),
  new Slices(log, { scores, slices, bootstrap }),
  new RepeatSpread(log, { scores, widest: 20 }),
  // The comparer of offers' scorers, so a leaf is classed as they count it.
  new FieldErrors(log, { comparer }),
  new FieldDiff(log, { comparer, worst: 20 }),
]);
await writeFile(`reports/${log.info.id}.html`, new HtmlRenderer().render(page));
```

`Summary` gives one primitive, its bars, which carry the table of the scores (ADR 0011). It shows each score with its interval (its header names the level of the caller's interval method, such as "95% interval") and, when the score has a bar, whether the interval is above, across or below it. The interval resamples tests, with all epochs of a test, and recomputes the statistic of the score: a ratio of sums for a score per item, a mean for a score per row; a resample with no whole is left out, and a table cell names the resamples an interval kept when they are fewer than the bootstrap drew, such as "from 1271 of 2000 resamples" (#6267; [report ADR 0004](adr/report/0004-a-summary-interval-bootstraps-the-statistic-of-the-score-and-verdicts-of-many-scores-are-corrected-with-holm.md); built after #4234). `Slices` gives a table for each slice: a row for each key, in number order, with its tests and each score's value and interval on the key's samples; it reads no bar, since a bar holds for the population it was set on, and its claim names the key where the first score is worst. `ValidityGap` takes the name of a gate's ratio, such as SOB's schema compliance, and gives the share of valid answers (the gate held), each score over all answers and over the valid ones, and how many valid answers have a wrong value of the score. `Influence` takes the scores and slices that `Summary` takes and gives a row for each of its rows: the test whose leaving out moves the row's value most, with its share of the row's whole, its own value, the value without it and the change, so a reader sees when one test carries a score ([report ADR 0006](adr/report/0006-influence-shows-the-test-that-moves-a-score-most-when-it-is-left-out-not-the-heaviest-test.md)). It ranks the tests by the change, not by the share: on offers' eval-kzy the heaviest page, `help.clerky.com` (13.4% of `values_recall`'s whole), moves recall by −0.019, and `firstbase.io/rewards` (5.2%) by +0.030, past the bar. The value without a test is the run's sums less the test's unit, exact, with no resamples. `RepeatSpread` lists the tests whose score is not the same in each epoch, widest first ([report ADR 0005](adr/report/0005-repeat-spread-reads-the-scores-of-the-epochs-not-the-pass-flags-of-promptfoo.md)). `Latency` shows the p50, p95 and p99 latency of the new calls of each run, one row per run, of any system, a model or not, since a replay's latency is the time of a cache read; `Build` shows each run's build, and `Throughput` each run's answers per second at its concurrency (ADR 0017). `Cost` shows the samples, tokens and cost of the answers beside those of the new calls, which are what the run spent.

## A page of two runs

```ts
const pair = new RunPair(baseline, change); // a RangeError when the tests differ
const [verdicts] = new ManyToOneVerdicts({
  primary: { name: 'values_f1', higherIsBetter: true },
  secondaries,
  comparison,
}).verdicts({
  baseline: {
    id: pair.baseline.info.id,
    experiment: pair.baseline.experiment(),
  },
  changes: [{ id: pair.change.info.id, experiment: pair.change.experiment() }],
});

const page = new Page('Haiku and DeepSeek on 7eea4f3', [
  new Verdicts(pair, { verdicts }),
  new Influence(pair, { scores, slices }),
  new TestsMoved(pair, { scores, widest: 20 }),
  new FieldDiff(pair, { comparer, worst: 20 }),
]);
```

`ManyToOneVerdicts` of the core gives the verdict of each score from `PairedComparison` (ADR 0004, ADR 0014), for one or more changes against one baseline, as one family ([core ADR 0013](adr/0013-many-changes-are-compared-with-one-baseline-as-one-family-whose-secondary-scores-wait-for-their-primary.md), which supersedes point 3 of [report ADR 0004](adr/report/0004-a-summary-interval-bootstraps-the-statistic-of-the-score-and-verdicts-of-many-scores-are-corrected-with-holm.md)). The primary score, chosen before the runs, starts with 0.05 / k; the secondary scores of a change can pass only when its primary score is better, and with one change they are corrected with Holm at 0.05. A score passes when the graph rejects it at 0.05, as graphicalMCP decides: its adjusted p, rounded to 10 decimals, is at most 0.05 (statistics ADR 0005), so a p of 0.05 whose adjusted p the sweep's floating point puts a few ulps above 0.05 still passes. `Verdicts` renders the verdicts of one change with each run's label from the pair, a tested score's two means from its verdict, whose difference is the row's difference, and an untested score's run totals from the pair (core ADR 0022), so a host can compute them once, keep them and render them later (#7631); a pair whose log ids are not the ids of the verdicts is a `RangeError`. Its claim names the change and the baseline by their labels, as `TestsMoved` heads its columns with them, and, for a tested primary score, the family when it holds more than one change: "deepseek is better than haiku beyond chance on values_f1, corrected for 3 changes: +0.222, simultaneous [0, ∞)", "No difference of deepseek over haiku beyond chance on values_f1 (+0.011, simultaneous [-0.005, +0.027] at 95%)" or "values_f1 is untested for deepseek against haiku: no resample gave it a whole in both runs" ([report ADR 0002](adr/report/0002-each-section-title-is-a-claim-that-its-numbers-give.md), #6402, #8971); the interval of the claim is the primary score's simultaneous interval, which agrees with the family's verdict ([core ADR 0019](adr/0019-a-verdict-carries-a-simultaneous-interval-compatible-with-its-graph.md)). Each row shows the raw p, the adjusted p and two intervals, labelled: the marginal one of the score alone, and the simultaneous one, such as `[-0.039, +0.273] at 97.5%` for a score that does not pass, the half-line `[0, ∞)` or `(−∞, 0]` for one that passes, and `(−∞, ∞)` for one that never got weight. A score that does not pass and whose permutation test cannot give a p at or below its local level, its `smallestP` above its interval's `alpha`, gets a note below the table, such as "values_f1: this test cannot give a p below 0.2000, above its local level 0.0500, so it cannot reject: it needs more queries, or more resamples when its p is drawn" (#9202); one behind a closed gate, whose local level is 0, gets none, since no number of queries opens the gate. A secondary score behind a closed gate shows its numbers and reads "no difference", and the claim says why: "the other 2 scores are not beyond chance: the primary score did not pass". An untested secondary score is counted apart: "of the other 2 scores, 1 not beyond chance and 1 untested: the primary score did not pass". A score that no resample gives a whole in both runs, or a pair of fewer than two tests, has an untested verdict: its row reads untested with no difference and no p, and it leaves the family (#6267). `RunPair` refuses two logs with different tests, so no building block of a pair checks it again. `Influence` of a pair gives, for each row of `Summary`, the difference that `Verdicts` tests and the test whose leaving out of both runs moves it most, so a reader sees when one test carries a lead: on offers' eval-kzy and eval-ove, `firstbase.io/rewards` holds 107 of the 140 values of DeepSeek's lead in recall, and without it the lead is +0.012, not +0.046 (#6462). `TestsMoved` shows a scatter for each score (one point for each test with a value in both runs, the mean of its epochs, the baseline on x and the change on y), which carries the table of its points, and a table of the tests that moved, largest move first, at most `widest` rows; a test whose mean has no whole has no value, so it has no point and does not move. `FieldDiff` of a pair shows the two answers of a test beside its case.

## A page of a score at each cut-off

A ranked list is scored at cut-offs: `R@1`, `R@10`, as the measures of `./ranking` name themselves, in ir_measures' names ([ranking ADR 0020](adr/ranking/0020-a-ranking-measure-owns-its-ir-measures-name.md)). `Cutoffs` draws a score at each cut-off, and `TestScores` draws each test's score in two runs ([report ADR 0007](adr/report/0007-cutoffs-draws-a-score-at-each-cut-off-and-test-scores-draws-each-tests-score-in-two-runs.md), #6112). Two runs of three queries, each sample a scorecard of `R@1`, `R@10` and `nDCG@10`:

```ts
const pair = new RunPair(bm25, e5);

const page = new Page('bm25 and e5 on three queries', [
  new Cutoffs(pair, { score: 'R', cutoffs: [1, 10], bootstrap }),
  new TestScores(pair, { score: 'nDCG@10' }),
]);
console.log(new MarkdownRenderer().render(page));
```

```md
# bm25 and e5 on three queries

## e5 has a higher R than bm25 at 2 of 2 cut-offs and a lower one at 0; at @10, 0.833 \[0.500, 1.000] against 0.500 \[0.000, 1.000]

| cut-off | bm25                  | e5                    |
| ------- | --------------------- | --------------------- |
| @1      | 0.167 \[0.000, 0.500] | 0.333 \[0.000, 0.500] |
| @10     | 0.500 \[0.000, 1.000] | 0.833 \[0.500, 1.000] |

## e5 scores higher than bm25 on nDCG@10 on 2 of 3 tests, lower on 0 and the same on 1

| test | bm25  | e5    | moved  |
| ---- | ----- | ----- | ------ |
| q1   | 0.390 | 1.000 | +0.610 |
| q3   | 0.000 | 0.430 | +0.430 |
| q2   | 0.920 | 0.920 | 0.000  |
```

`Cutoffs` takes one run or a `RunPair`. Its line has a step for each cut-off, `@k`, in the order given, and a series for each run, the baseline first; each value is `Experiment#total` of `${score}@${k}`, ir_measures' name of the measure at the cut-off, with the `Bootstrap`'s interval, as `Summary` measures a score. No out-of-reach area is drawn: the recall of a perfect ranking is the score of a run that a host can score ([report ADR 0007](adr/report/0007-cutoffs-draws-a-score-at-each-cut-off-and-test-scores-draws-each-tests-score-in-two-runs.md), point 2). `TestScores` takes a `RunPair`. Its heatmap has a row for each test, from the largest gain of the change to the largest loss, and the two runs as its columns; a test with no value of the score in a run has an empty cell, and goes last. A test moved when its two values differ at all, as in `TestsMoved`, which shows only the tests that moved and how far; `TestScores` shows every test and its level in each run. On the HTML page, the line and the heatmap are drawn above their tables.

## A page of many runs

```ts
const page = new Page('offers over the climb', [
  new Trend([first, second, third], { scores, slices, bootstrap }),
]);
```

`Trend` keeps the order that the caller gives, and takes two runs or more (a tuple type). It takes the scores and slices that `Summary` takes, so a host passes both the same values. It gives one primitive, its line, which carries the table of the runs (ADR 0011). Each score shows its value and its interval in each run, over all its samples. A score whose bar is on a slice also gets a series right after its own, from each run's samples of that key, named as `Summary` names that row, such as `values_precision · page = offers` (#6410). A run with no sample of the key has no value in that series: a gap in the line and a dash in the table. The claim reads the first score over the whole run. A test that only some runs have counts in each run that has it, and the page says how many tests each run has.

`AllPairs` shows the verdicts of one `AllPairsVerdicts` over the runs of the logs, in the order of the logs: a table of each run with its total and the runs it is better than beyond chance, as ranx's `compare` report marks them, and a table of each pair with its difference and marginal interval, p, Holm-adjusted p, simultaneous interval in the Holm graph (core ADR 0019) and verdict, as PyTerrier's `Experiment` adds a corrected p ([report ADR 0009](adr/report/0009-an-all-pairs-family-shows-each-run-with-the-runs-it-is-better-than-and-each-pair-with-its-holm-adjusted-p.md), [recipe](recipes/compare-every-pair-of-runs.md)). A pair that does not pass and whose test cannot give a p at or below its local level, its `smallestP` above its interval's `alpha`, gets a note below the tables in the words of `Verdicts`, led by the pair, such as "unicode61 against bm25: this test cannot give a p below 1.0000, above its local level 0.0167, …" (#9202). Logs whose pairs are not the verdicts' are a `RangeError`.

```ts
const verdicts = new AllPairsVerdicts({
  score: { name: 'nDCG@10', higherIsBetter: true },
  comparison: paired,
}).verdicts([identified(bm25), identified(unicode61), identified(porter)]);
const page = new Page('tokenizers', [
  new AllPairs([bm25, unicode61, porter], { verdicts }),
]);
```

## When each page is written

A building block can be built when its input exists, so the input sets when a page can be written ([report ADR 0001](adr/report/0001-a-host-composes-a-page-of-sections-and-each-section-is-built-from-its-input.md)). The host decides which blocks go on a page, and where the page goes.

| Input       | When                                     | promptfoo seam                                                     |
| ----------- | ---------------------------------------- | ------------------------------------------------------------------ |
| a `RunLog`  | at the end of each run                   | an `afterAll` extension (`context.results`), as SOB's summary does |
| a `RunPair` | when both runs exist, such as two models | `promptfoo export eval <id>` of each run, in a script of the host  |
| many runs   | when the reader asks                     | `promptfoo export eval <id>` of each run                           |

promptfoo has no reporter API: its only reporter class prints the progress of a CI run, and `afterAll` returns nothing that promptfoo keeps ("intended for side effects"). Its viewer and its `-o html` output belong to the runner.

## The page

`new HtmlRenderer().render(page)` gives one page with no `<html>`, `<head>` or `<body>`: a browser opens it, and an artifact on claude.ai wraps it. `new MarkdownRenderer().render(page)` gives the same sections as Markdown, for a commit message or a doc such as offers' `pass-bar.md`. A chart carries the table that a reader reads in its place: the HTML page draws the chart, then its table, in one figure, and the Markdown draws the table only, so each number prints once ([ADR 0011](adr/0011-a-chart-carries-the-table-that-a-reader-reads-in-its-place.md)). Each section title is a claim that comes from its numbers, such as "No difference of deepseek over haiku beyond chance on values_recall (+4.6, simultaneous [-0.6, +12.7] at 95%)" ([report ADR 0002](adr/report/0002-each-section-title-is-a-claim-that-its-numbers-give.md)). The page is text in the base layer, with no UI framework ([report ADR 0003](adr/report/0003-a-page-is-html-or-markdown-text-in-the-base-layer.md)). Each HTML section has its section's id as its own id, unique on the page: a page with one `Verdicts` for each of three changes writes `verdicts`, `verdicts-1` and `verdicts-2`, as pandoc and GitHub number a repeated heading ([report ADR 0008](adr/report/0008-a-repeated-section-id-takes-the-first-free-number-as-pandoc-and-github-slugger-number-a-repeated-heading.md), #7794).

## The patterns, and why

| Part                                                      | Pattern                  | Why this one                                                                                                                                                                                                                                |
| --------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RunLog`, `Sample`, `RunPair`                             | Value objects            | They hold facts and never change. `RunPair` checks its two logs when it is built, so a pair with other tests is a state that no code can reach (Make Illegal States Unrepresentable).                                                       |
| `PromptfooSamples`                                        | Adapter, and an Iterator | It adapts promptfoo's `EvaluateResult` rows to the `Sample` that the core knows. As an iterable, it lets `RunLog` take the samples of any runner.                                                                                           |
| the test id, the answer reader, `CaseReader`, a slice key | Strategy                 | The host knows them, not the package. `CaseReader` is the strategy that the assertions already take.                                                                                                                                        |
| `Page` and the building blocks                            | Composite                | The host composes a page at the call site and sees each part of it (Ezz: no helper that hides its parts). A building block is a leaf; a page is the composite.                                                                              |
| the primitives and the renderers                          | Visitor                  | The primitives are a closed set, and the formats grow (HTML, Markdown, later others). Each primitive has `accept(visitor)`; a renderer has one method for each primitive, so a new primitive does not compile until each renderer draws it. |
| no static factory                                         | —                        | Each part is built in memory, at once, with `new`. `@zukhruf/mteb/report` had `Report.from` because it read its results from files, and a constructor cannot be async.                                                                      |

## Field errors and the field diff

`FieldErrors` and `FieldDiff` of `./structured` compare each answer again with the comparer of the eval (the `TreeWalk` with the spec of its scores), because promptfoo stores the ratios but not the pairs. They make no model call. A field error is one of five classes, the scoring categories of MUC-5 that the walk gives each leaf pair ([structured ADR 0014](adr/structured/0014-field-errors-have-five-classes-and-the-field-diff-pairs-items-as-the-scorer-pairs-them.md), [ADR 0017](adr/structured/0017-the-walk-gives-each-leaf-pair-its-muc-5-scoring-category-and-nearness-is-a-comparator-of-each-field.md)):

| Class     | A leaf                                                                                                  | An item of an array                           |
| --------- | ------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| correct   | both sides have it, and they agree                                                                      | paired, and every leaf is correct             |
| partial   | both sides have it, they disagree, and the nearness of the field agrees (by default, they share a word) | paired, with some leaves correct and some not |
| incorrect | both sides have it, they disagree, and the nearness of the field disagrees                              | paired, and no leaf is correct                |
| missed    | only the expected side has it                                                                           | an unpaired expected item                     |
| spurious  | only the answer has it                                                                                  | an unpaired actual item                       |

The field diff pairs the items as the scorer pairs them. jsondiffpatch 0.7.7 pairs by position, or by a hash of each item: on two offers in the other order and one wrong amount, it reported 6 changed fields where `ByBestMatch` finds 1 (probe of 2026-11-27).

## Why no package from npm

Searched on 2026-11-27: stdlib-js (`report`, `diff`), npm ("llm eval report html", "eval results report structured output", "json diff html formatter", "evaluation leaderboard report"), Node 26's built-ins.

| Candidate                     | Version, release    | Weekly downloads | Why it does not do the job                                                                        |
| ----------------------------- | ------------------- | ---------------- | ------------------------------------------------------------------------------------------------- |
| promptfoo (viewer, `-o html`) | 0.126.0, 2026-11-18 | 1,107,449        | The runner's own view: means of rows, no intervals, no verdicts, no field errors; rejected by Ezz |
| `@vitest-evals/report-ui`     | 0.18.1, 2026-11-07  | 224,671          | Reads only vitest-evals artifacts                                                                 |
| evalite                       | 0.19.0, 2025-11-06  | 475,764          | Its own runner and UI                                                                             |
| allure-js-commons             | 3.15.0, 2026-11-17  | 3,203,588        | Test reports: passed and failed, no scores                                                        |
| jsondiffpatch                 | 0.7.7, 2026-10-29   | 3,137,612        | A diff only, and it pairs items in another way than the scorer                                    |
| `@deepagents/evals`           | 7.51.0, 2026-11-27  | 11,789           | Its own runner and store; means, no intervals; to be retired (#3881)                              |
| Node 26 `util.diff`           | built in            | —                | A Myers diff of strings or arrays, by position                                                    |

## Where reports live in other libraries

| Pattern                                         | Libraries                                                                                                                                         | This package                                 |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| A display beside its metric                     | scikit-learn (`classification_report`, `sklearn/metrics/_plot`), torchmetrics (`Metric.plot`), nervaluate                                         | `FieldErrors`, `FieldDiff` in `./structured` |
| A reporting part over the core and a run format | .NET `Microsoft.Extensions.AI.Evaluation.Reporting` (references only the core), Go benchstat over `benchfmt` and `benchmath`, HELM `presentation` | `./report` over `RunLog`                     |
| A run record that reports read                  | Inspect AI `EvalLog` and its `analysis` frames, .NET `ScenarioRunResult`, Go `benchfmt.Result`                                                    | `RunLog` in the core                         |
| Data that a renderer draws                      | HELM `Table` and `Cell` (drawn by its frontend), Inspect AI `ViewerConfig`                                                                        | the primitives of the core                   |
| The runner shows its runs                       | promptfoo, lm-evaluation-harness, the Inspect AI viewer, the MTEB leaderboard                                                                     | not taken: promptfoo's view was rejected     |

In each library, the report imports the result types of the scorers or the run format, and no scorer imports the report.

## What changes for a caller

| Before                                                                                                       | After                                                                              |
| ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| README: "It does not run a harness, load a dataset, store results or show them."                             | It does not run a harness, load a dataset or store results. `./report` shows them. |
| CONTEXT.md, Runner: "…stores the results, shows them…"                                                       | The runner runs and stores; a page shows.                                          |
| Each eval reads promptfoo rows by hand (offers' `climb.ts` and `held-out-compare.ts`, SOB's `scored-row.ts`) | `PromptfooSamples` (#6110); the copies go (offers-evals #4593, #6115)              |
| Holm is in `@zukhruf/mteb` only                                                                              | `@zukhruf/statistics` (#6111)                                                      |
| #3881 (2026-11-06): borrow the reporters and the viewer from promptfoo                                       | The pages are this package's; promptfoo stays the runner                           |

## The order of the work

Ezz, 2026-11-27: the gaps of the statistics come first, so no page ever shows a wrong interval.

1. Done: `Bootstrap` takes the statistic of `Totals` (#4234, 0b542c02).
2. Done: Holm in `@zukhruf/statistics`, and mteb imports it (#6111, f1ba7079).
3. Done: `RunLog`, `Sample`, `RunPair` in the core (#6109).
4. Done: `PromptfooSamples` in `./promptfoo` (#6110).
5. The primitives in the core (done: 036f7232, its message fixed forward by d570241a), then `./report`: `Page` and the renderers (done), the building blocks (#6108): `Summary` (done), `Slices` (done), `RepeatSpread` (done), `ValidityGap` (done) and `CostAndLatency` (done; split into `Latency` and `Cost` by core ADR 0012), on `Experiment#total` of the core, the value whose interval `Bootstrap` gives; then the building blocks of a run pair: `Verdicts` (done), on `PairedBootstrap` (now `PairedComparison`, #7757) and `Holm`, and `TestsMoved` (done), on the mean of each test's epochs; then the building blocks of many runs: `Trend` (done), on `Experiment#total` and `Bootstrap` of each run, and `AllPairs` (done), on `AllPairsVerdicts` and `Holm`.
6. `FieldErrors` (done) and `FieldDiff` in `./structured` (#6108): `FieldDiff` of one run and of a `RunPair` (done).
7. Done: offers-evals moves onto them. SOB reads its runs through `PromptfooSamples` (offers-evals #6115, 3b1213d) and has a page of one run (#6347, 777b971); the climb builds its rows from `PromptfooSamples` (#4593, b454d32); offers has the page of one run, of a run pair and of many runs, `nx run offers:report` (#6390, a6b926a, fea29fa, 61eb34f).

## The gaps this design depends on

| Gap                                                                                                       | Item                             |
| --------------------------------------------------------------------------------------------------------- | -------------------------------- |
| `Bootstrap` averages the value of each scorecard, so the interval of a score per item is not its interval | done: #4234 (offers-evals #4286) |
| No run record in the core                                                                                 | done: #6109                      |
| `./promptfoo` cannot read a run                                                                           | done: #6110                      |
| No multiple-comparison correction in `@zukhruf/statistics`                                                | done: #6111                      |

`Latency` takes one `RunLog` or more whose samples each have a `call: Call` (ADR 0017), a model call included, and `Cost` one `RunLog` or more whose samples each list their paid model calls in `calls`, beside their own `call`, the part `Calls<Call>` (ADR 0018); a log with no call does not type-check for `Latency`, nor a log with no `calls`, with calls of no model, or with an answer replayed whole that lists a new model call, for `Cost` ([core ADR 0012](adr/0012-a-sample-is-a-core-and-the-parts-that-its-runner-knows.md)). An LLM eval's sample lists its one model call, `calls: [call]`, as `PromptfooModelCall` gives it; a search with an embedder and a reranker lists both, and a BM25 search none. `Cost` shows one row per run. A replayed call cost nothing this time, but its answer had a cost. So `Cost` shows both, as promptfoo keeps a cached answer's tokens and counts its incurred tokens and cost apart (`incurredTokenUsage`, `incurredCost`): what each run's answers cost (the tokens and `cost` of every model call, a replay with the usage of the call that first made it), what the run spent (`spent`, its model calls that were not replayed), and how many model calls were replayed (offers-evals #6114: offers' provider reports the stored usage of a replay). A call with no usage, or with no cost, does not count as zero, since a claim never says more than its numbers ([report ADR 0002](adr/report/0002-each-section-title-is-a-claim-that-its-numbers-give.md)). A cell of a column is the sum when every call of the column knows its value, "—" when none does, and the sum with the calls it covers when only some do, such as "$0.50 (1 of 3 calls)". The claim names what the new calls spent when each has a price, says "at a price that the run does not know" when none has, and otherwise names the sum over the priced calls: "3 of 4 model calls were new, which spent $0.50 on the 1 of 3 new calls with a known price".

## Who uses each part

| Consumer                   | Uses                                                                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| offers-evals `apps/offers` | `PromptfooSamples`, `RunLog`, `RunPair`, `Page` with every building block (Haiku and DeepSeek on each commit), `FieldErrors`, `FieldDiff`   |
| offers-evals `apps/sob`    | `PromptfooSamples` (in place of `rowOf`), and a page of `Summary`, `ValidityGap`, `Slices` beside SOB's own summary, which stays SOB's port |
