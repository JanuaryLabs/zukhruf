# The null rule is a setting of the comparison, so the alignment and every scorer read null alike

Tests changed on 2026-12-30 (#11984): `null-is-missing.test.ts` no longer holds the type test that no scorer or block takes `nullIsMissing`, and `field-errors.test.ts` and `field-diff.test.ts` no longer show the two blocks with it. The pairing of the discount and each scorer stay in `null-is-missing.test.ts`.

Status: Accepted 2026-11-29 (backlog #4004). Amends [ADR 0011](0011-one-comparison-core-alignment-per-array-and-sob-is-a-configuration.md) and [ADR 0014](0014-field-errors-have-five-classes-and-the-field-diff-pairs-items-as-the-scorer-pairs-them.md).

Decision-makers: Ezz, on the home of the rule ("Yes, into ComparisonSpec", chosen over "fix only the count") and on the null item ("No item, as Stickler", chosen over "unpaired, as before the merge" and "paired, as today"); the session that built it, on the rest from the precedents and the measurement.

An offers label writes a filler null where an offer of its kind has no such value: a support offer has no `percent` and no `value`. On 2026-11-29, 602 of the 604 labelled offers of offers-evals had a null leaf (`percent` on 529, `value` on 441). Every offers score read null as no value (`nullIsMissing: true` on each scorer and on `FieldErrors` and `FieldDiff`, 9 places). But `ByBestMatch` pairs the items of a set by the count of agreeing leaves that the walk gives (`TreeWalk.#agreeingLeaves`), and the walk read null as a value. So two filler nulls agreed, and a stated discount could pair with a support label that it shared only nulls with, while every score then read those nulls as missing.

The two readings came from the merge into one comparison core (ADR 0011, 2026-11-07). Before it, the records engine read null as no value in its walk (`hasValue`: "null and an absent key both mean that a field has no value"), and its pairing counted agreement on the same walk. The paths engine, SOB's port, read null as a value. The one core took the value model of the paths engine, and the rule of the records engine became an option of each scorer, so the pairing lost it. No ADR chose that.

A probe of 2026-11-29 scored two stored offers runs (each 921 rows, the same scores) with the pairing as it was and with a pairing that gives two nulls no weight. Of eval-kzy (Haiku), 45 rows paired otherwise, on 25 pages, and `values_recall` and `values_precision` each gained 3 values (0.8677 to 0.8687, 0.8950 to 0.8960); of eval-ove (DeepSeek), 33 rows on 25 pages, with no score change. The pairing that `FieldErrors` and `FieldDiff` show changed on all those rows.

The leading tools give a null on both sides no weight in a pairing:

- **AWS Stickler** ([structured_model.py](https://github.com/awslabs/stickler/blob/main/src/stickler/structured_object_evaluator/models/structured_model.py) at 5abd7b94d6, `StructuredModel.compare`): "A true negative is absence of evidence, not evidence that two objects match. Omit absent-on-both fields from the weighted average that Hungarian matching uses." One `NullHelper` gives the null rule of the scores and of the matching. A `None` element of a list is left out before the matching, so `[None]` against `[None]` counts as `[]` against `[]` (`hungarian_helper.py`, `classification-logic.md`).
- **DocILE** ([line_item_matching.py](https://github.com/rossumai/docile/blob/main/docile/evaluation/line_item_matching.py):31-35 at 45f1f00d18): the weight of a pair of line items is the number of their matched fields, and a field that is absent makes no match.

## Decision

1. **The null rule is a setting of `ComparisonSpec`: `new ComparisonSpec({ nullIsMissing: true })`.** Without it, a null is a value, as JSON reads it and SOB's evaluate.py compares `None == None`.
2. **Under the rule, the walk gives a null no leaf.** So `Comparison.leaves()`, the agreement count of each alignment, every scorer and both report blocks read null one way, from one place.
3. **Under the rule, a null item of an array is no item.** The alignment still pairs the items in their slots, so a null does not move the pairs after it by position. Then a pair with a null side keeps its other side as an unpaired item, and a null item with no pair goes. `[null]` against `[null]` counts as two empty arrays.
4. **The scorers and the report blocks take no null rule of their own.** `nullIsMissing` goes from `ValueMatches`, `PathMatches`, `AllMatched`, `TokenF1`, `TypePrecision`, `FieldErrors` and `FieldDiff`, and the type `LeafOptions` goes, with no alias. `Comparison.leaves()` takes no options.

## Considered Options

- **The count skips a null on both sides always.** Stickler does this, since its null rule is global. Here, SOB needs null as a value, so the pairing and the scores of a spec without the rule would read null in two ways again.
- **`ByBestMatch` takes its own null option.** It fixes the count, but the rule is then in eight places that a caller must keep equal. Rejected by Ezz.
- **The comparison spec holds the rule.** This option was selected. For the null item, "unpaired, as before the merge" counts two absences as two errors, and "paired, as today" keeps the side effect of the merge and needs a special case for items.

## Consequences

- A breaking change: a consumer moves `nullIsMissing: true` from its scorers and report blocks to the spec of its comparer. offers-evals sets it once on the comparer of offers (`apps/offers/src/scores/offers.ts`) and on the two specs of ipay that set it, after the release.
- SOB does not change: its spec sets no null rule, and it pairs by position (`sob.golden.test.ts:87`, the golden test passes unchanged).
- A stated key whose value is null keeps its path in the stated paths, as before, so `RequiredKeyRecall` does not change.
- On 2026-11-29, no label and no stored answer of offers-evals had a null item, so decision 3 changes no number of today's data.

## Confirmation

The tests of `src/structured/scorers/null-is-missing.test.ts` show both readings of each case: the pairing of a stated discount and the null leaves of its comparison (by best match), the null items by best match and by position, each scorer, and a type test that no scorer or block takes `nullIsMissing`. `scoring/scorer-set.test.ts` shows `PerField`; `report/field-errors.test.ts` and `report/field-diff.test.ts` show the two blocks, also the pairing of the discount. The write-test mutation prover broke each claim in memory, and each test caught its break, the type claims by an unused `@ts-expect-error` (TS2578).
