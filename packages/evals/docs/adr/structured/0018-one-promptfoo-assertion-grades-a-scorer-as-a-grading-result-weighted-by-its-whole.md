# One promptfoo assertion grades a scorer as a GradingResult weighted by its whole, and a breakdown is its own assertion

Changed 2026-12-10, #7501 step 0: Run is Experiment. The scorecard class `Run` is `Experiment`, Braintrust's and LangSmith's word for one scored pass over a dataset, so that "run" can mean the TREC run (test-collections design ADR 0007). `IdentifiedRun` is `IdentifiedExperiment`, whose field is `experiment`, `RunLog#run()` is `RunLog#experiment()`, and `src/scoring/run.ts` is `src/scoring/experiment.ts`. The text below keeps the names of its date.

Status: Accepted 2026-12-01 (backlog #6809). Supersedes in part [ADR 0006](0006-with-promptfoo-each-metric-is-one-assertion-that-reads-the-vars-of-its-test.md), [ADR 0007](0007-a-metric-assertion-is-a-promptfoo-assertion-object-in-a-typescript-config.md) and [ADR 0013](0013-a-scorer-assertion-reaches-promptfoo-as-a-file-reference-to-a-function-of-its-assertion-module.md).

Decision-makers: Ezz (AskUserQuestion, 2026-12-01): "Rename + delete" for `ConfigCase` and `LabelConfigCase`; "Yes, as shown" for `ScorerAssertion` as a GradingResult with whole weights and its own threshold, `BreakdownAssertion` for a `Grouped` scorer, no `average` option, and one `AssertionModule` for each app; "no retirement. no backward compatibility or legacy code. use remove code skill protocol" for `PromptfooAssertion`. The session b993136b on the rest, from the probe of promptfoo 0.126.0.

`./promptfoo` had two assertions. `PromptfooAssertion` adapted a scorer set: it read the case from the `config` of the assertion, and gave each ratio as a named score with its whole as the weight, so promptfoo showed the ratio of sums. `ScorerAssertion` adapted one scorer: it read the case from the vars of the test, and gave a number, so promptfoo showed the mean of the rows. A micro average needed `PromptfooAssertion`, and a config that `defaultTest` shares needed `ScorerAssertion`. offers-evals wrote a third form, `Score` (`packages/score/src/score.ts`, backlog #4250): a scorer set of one scorer or one `Grouped` scorer, a GradingResult with the weights "per item" (the whole) or "per row" (1), and a threshold of its own.

The probe of 2026-12-01 read promptfoo 0.126.0 at 4993336 (notes in the session's scratch, `evals-leaders/4250/notes.txt`):

- A named score of a row adds over the rows as the sum of value × weight over the sum of the weights (`namedMetrics.ts`:43-56, 80-87). A named score weighted by the whole of its ratio thus adds up to the ratio of sums.
- An assertion with a `metric` replaces the named score of that key with the score of the assertion times its weight (`assertionsResult.ts`:276-283). Of a GradingResult, only the other keys keep their `namedScoreWeights` (:281-296), so a `metric` drops the whole.
- promptfoo checks a number against the `threshold` of its assertion, but not a GradingResult (`scriptResultNormalization.ts`:163-171, 174-184).
- An assertion with the weight 0 adds nothing to the score of the test, and promptfoo passes it (`assertionsResult.ts`:275, `applyAssertionWeight` in `dist/src/evaluator-5tUcjTs8.js`:5515-5520). Its named scores keep their weights: the weight 0 counts as 1 for them (`dist/src/evaluator-5tUcjTs8.js`:1518).
- A `Score` that held only a `Grouped` scorer scored 0 and passed: `ScorerSet` leaves a `Grouped` scorer out of the mean, so the score was 0 of 0, 0, and it reached the threshold 0.
- The 35 "per row" `Score` files of offers-evals all have the whole 1 (a `SampleAveraged` scorer, or a gate: `Penalty.score` is `Ratio(factor, 1)`), so the whole as the weight gives them the same numbers as "per row".

The leading tools give one score with a name for one row and add the rows in the runner: Inspect AI's `Score` has a value and no weight (`_metric.py`:230-251), and its `grouped` metric groups the samples by a metadata key (`_metrics/grouped.py`:15-75); DeepEval passes a row when its score reaches the threshold of the metric (`base_metric.py`:172-179).

## Decision

1. **`ScorerAssertion` grades a row as a promptfoo GradingResult.** `grade(metric)` gives the function `(output, { vars }) => GradingResult`: `score` is the value of the ratio, `namedScores` is `{ [metric]: value }`, `namedScoreWeights` is `{ [metric]: whole }`, `pass` is `value >= threshold`, and `reason` names the value and the threshold, with the explanation of a gate that fails. A plain scorer adds up over a run as the ratio of sums (the micro average), and a `SampleAveraged` scorer, whose whole is 1, as the mean of the rows.
2. **The class applies the threshold.** promptfoo does not check a GradingResult against the `threshold` of its assertion.
3. **The weight of the case is not in the stored weight.** `Run` applies it once (core ADR 0009, #6359).
4. **`BreakdownAssertion` holds a `Grouped` scorer.** `grade(label)` gives one named score for each group, under `${group} ${label}`, with the whole of the group as the weight. It has no weight, no threshold and no score of its own: its assertion has the weight 0, and it passes, with the score 1 that promptfoo gives a script that returns `true`.
5. **`AssertionModule` holds both.** `ModuleAssertion` is `ScorerAssertion | BreakdownAssertion`. `functions[name]` is `grade(metric ?? name)` of a scorer assertion and `grade(name)` of a breakdown. `assert(...names)` gives `FileAssertion`s with no `metric`: the weight and the threshold of a scorer assertion, or the weight 0 and no threshold of a breakdown.
6. **`PromptfooAssertion` and `AssertionContext` are deleted**, with no alias. `GradingResult` moves to `src/promptfoo/grading-result.ts`; `namedScores` and `namedScoreWeights` are required, since each assertion gives both, and `componentResults`, which only `PromptfooAssertion` gave, is gone.

## Considered Options

- **Keep `PromptfooAssertion` beside `ScorerAssertion`.** Two assertions for one job, and the case in the `config` of a per-row assertion does not fit a shared `defaultTest`. Rejected by Ezz.
- **An `average` option, "per item" or "per row", as offers-evals' `Score`.** Every "per row" consumer has the whole 1, so the option changes no number of theirs. A mean of the rows of a plain scorer is a `SampleAveraged` scorer, a decision of the scorer. Rejected.
- **A `Grouped` scorer as a `ScorerAssertion`.** A breakdown has no value of its own, so its score, weight and threshold would be filler; the `Score` that held one scored 0 and passed. Rejected: a breakdown is its own class, with no weight and no threshold.
- **Keep `metric` in the `FileAssertion`.** promptfoo would replace the named score with the score times the weight, and the whole would be lost. Rejected.

## Consequences

- A change a caller sees: a `ScorerAssertion` of a plain scorer adds up over a run as the ratio of sums, not as the mean of the rows (approved by Ezz). A scorer whose whole is 1 gives the same numbers: mteb's 42 scores are `SampleAveraged`, and its tests pass unchanged.
- A breaking change with no alias: `PromptfooAssertion`, `AssertionContext`, `ScorerAssertion.value` and `GradingResult.componentResults` are gone. context-compiler's startup-credits moves its two assertions to an `AssertionModule` after the release, with its case in the vars (#6812); offers-evals deletes `packages/score` (#4250).
- With no `PromptfooAssertion`, no assertion reads the config of an assertion, so the readers named for it go (Ezz, AskUserQuestion 2026-12-01, "Rename + delete"): `ConfigCase` becomes `ValueVarsCase`, which reads `vars.expected` as a JavaScript value, as a TypeScript promptfoo config writes it, and `vars.weight` (1 when absent), as `TextVarsCase` and `LabelVarsCase` read the weight; `LabelConfigCase` is deleted, since `LabelVarsCase` gives a test with no weight the weight 1.
- An `afterEach` hook that grades a failed call cannot write `namedScoreWeights`, so it fits only scorers whose whole is 1 (README, "A failed call").

## Confirmation

The tests run the real promptfoo 0.126.0 CLI (`PromptfooFolder` of `@zukhruf/testing/promptfoo`):

- `src/promptfoo/scorer-assertion.test.ts`: a run of two rows, recall 1 of 2 and 1 of 1, gives 2/3 for a plain scorer and 3/4 for a `SampleAveraged` scorer; a row of value 1/2 passes the threshold 0.5 and fails 0.6 (`test.each`), with 1/2 as its score; a failed gate gives its explanation in the reason.
- `src/promptfoo/breakdown-assertion.test.ts`: a breakdown of `PerField` recall adds `$.a recall` (1, weight 1) and `$.b[*] recall` (1/2, weight 2), and the test keeps the score 0 of its exact match and passes.
- `src/promptfoo/assertion-module.test.ts`: a row that `promptfoo eval --retry-errors` runs again gets its named scores and their wholes as weights (`key_recall` weight 2) from the file references of the stored config.

Mutations in memory (`mutate.mjs` of the write-test skill, 2026-12-01): 11 of 12 CAUGHT — the whole as the weight (in the run and after a retry), `metric` back in the `FileAssertion`, `>` for `>=`, no threshold, the whole as the score, no gate explanation, the weight 1 for a breakdown, the weight 1 for each group, the name for the metric after a retry, and a file reference with no function name. `pass: false` of a breakdown SURVIVED: promptfoo passes an assertion of the weight 0 (`applyAssertionWeight`), so the weight 0 is what keeps a breakdown from failing a test, and its mutation is CAUGHT. `case-readers.test.ts`: `ValueVarsCase` reads `vars.weight`, weighs a test with no weight 1, and refuses a weight that is not a number or a missing `vars.expected` (4 mutations, all CAUGHT). `evals:test` passes 699 of 699 (698 before: 4 tests of `PromptfooAssertion` deleted, 5 added), and `mteb:test` 335 of 335, the same count as before.
