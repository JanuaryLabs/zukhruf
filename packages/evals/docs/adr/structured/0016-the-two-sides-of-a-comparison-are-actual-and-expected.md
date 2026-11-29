# The two sides of a comparison are actual and expected

Status: Accepted 2026-11-10 (backlog #4247). Amends [core ADR 0002](../0002-the-core-is-generic-over-the-answer.md) and [core ADR 0006](../0006-classification-counts-only-the-classes-that-the-caller-gives.md).

Decision-makers: Ezz, on the name ("the two sides are actual and expected", 2026-11-10) and on the time ("do the rename before ./ranking", 2026-11-29); the session b50c7ffa, on the rest.

A comparison has two sides: the answer of the harness and the case that a person labelled. The package named the side of the answer `stated` and the side of the case `expected`. So `Counts` had `{ hits, stated, expected }`, a `Match` had `canPair(stated, expected)`, and a `Comparison`, an `ItemPairs`, a `LeafPair` and a `LabelComparison` each had a `stated` member. One package name was not in the pair: `FieldDiff` already marked a leaf of the answer alone as `only-actual`, and its `ValuePair` had an `actual` member. offers-evals renamed its own code to `actual` and added a lint rule for it, but read `stated` from the package in 4 places. On 2026-11-30 the package used the word 476 times in 83 files of `src`.

The leading tools name the two sides `actual` and `expected`. Node's `assert.strictEqual(actual, expected)` throws an `AssertionError` with the members `actual` and `expected` (probe on Node v26.13.1: `strictEqual(3, 2)` gives `actual` 3 and `expected` 2). DeepEval's `LLMTestCase` has `actual_output` and `expected_output` ([llm_test_case.py](https://github.com/confident-ai/deepeval/blob/main/deepeval/test_case/llm_test_case.py):183-184, 355-359 at 3dd592026f).

## Decision

1. **The side of the answer is `actual`, and the side of the case is `expected`.** Each name of the package that held `stated` holds `actual`: `Counts({ hits, actual, expected })`, `Match.canPair(actual, expected)`, `Comparison.actual` and `Comparison.actualPaths`, `ItemPairs.actual` and `ItemPairs.unpairedActual`, `LeafPair.actual`, `LabelComparison.actual`, `ClassCounts.of({ labels, expected, actual, weights })`, `ClassCounts.ofIndicators({ expected, actual, weights })`, `RequiredKeyRecall({ actualItemsOnly })`, and the parameters, locals and private members of the same side.
2. **The reasons and the error messages name the side `actual`.** `AllMatched` gives `$.b: expected 2, actual 3` and `2 pairs of 2 expected and 3 actual items`.
3. **No alias stays.** A consumer reads the new names after the release.

## Considered Options

- **Keep `stated`.** It is no word of the leading tools, and `FieldDiff` already says `actual`, so the package had two names for one side.
- **`predicted`, as scikit-learn's `y_pred`.** The glossary avoids "prediction": a record of the harness is no prediction. scikit-learn's `y_true` is also no name of the package.
- **`output`.** The glossary avoids it as a runner word.
- **`actual`.** This option was selected (Ezz).

## Consequences

- A breaking change with no alias. offers-evals drops its 4 reads of `stated` (`payments.stated`, `offers.stated`, and `{ stated: actual }` in its two quote-length reports) after the release. context-compiler's frozen startup-credits keeps its pinned version.
- A host that matches the text of a reason or an error message reads `actual` in place of `stated`.
- The English verb stays: an answer still "states" a value ("One of the two expected values is stated").
- The ADRs before this one keep the word `stated` in their text.

## Confirmation

A semantic rename through the TypeScript language service (`findRenameLocations` of ts-morph 28.0.0 on TypeScript 6.0.2) renamed 443 identifier locations in 60 files in one pass. The rename locations were the same set as the identifier tokens that held the word, and a check of each location found no name `actual` that the new name would shadow or meet in the same type (a control run with the name `expected` found 300). A prose pass changed the comments, the test titles, the reasons and the docs. The 556 tests of `evals:test` pass, the same count as before. `git grep -wE 'stated|unpairedStated|statedPaths|statedFields' -- packages/evals ':!packages/evals/docs/adr/**'` lists only the verb (the answer "states" a value) and the glossary's `_Avoid_: prediction, stated`.
