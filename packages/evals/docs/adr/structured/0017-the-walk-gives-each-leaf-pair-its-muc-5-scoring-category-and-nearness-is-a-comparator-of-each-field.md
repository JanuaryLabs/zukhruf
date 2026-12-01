# The walk gives each leaf pair its MUC-5 scoring category, and nearness is a comparator of each field

Status: Accepted 2026-12-01 (backlog #6277). Supersedes in part [ADR 0014](0014-field-errors-have-five-classes-and-the-field-diff-pairs-items-as-the-scorer-pairs-them.md).

Decision-makers: Ezz (AskUserQuestion, 2026-12-01): "Per field in spec" for where nearness is set, and "Add them" for MUC-5's recall and precision that credit a partial as half; the session b993136b on the rest, from the probe of the leading tools.

[ADR 0014](0014-field-errors-have-five-classes-and-the-field-diff-pairs-items-as-the-scorer-pairs-them.md) gave a leaf one of five classes: correct, partial, incorrect, missed and spurious. Two blocks held the rule: `FieldErrors.#leafClass` and `FieldDiff.#leafClass`, a copy on the record in `docs/copied-code.md` (backlog #6277). A `LeafPair` with both sides held `agrees`, the answer of the comparator of its field, and each block derived partial again: the two sides disagree and share a word (`BagOfWords.of(expected).shared(BagOfWords.of(actual)).hits > 0`). The scores never saw partial.

ADR 0014 named the five classes the words of SemEval 2013 task 9.1. They are older. MUC-5's scoring program (Chinchor and Sundheim 1993, ACL M93-1007) reports "the basic scoring categories" COR, PAR, INC, MIS and SPU (line 34 of the paper's text), and Table 1 names them Scoring Categories (line 152). Its partial is a near match: "If the response and the key are judged to be a near match, the category is partial (PAR)" (line 47). Its possible is "the sum of the correct, partial, incorrect, and missing", its actual "the sum of the correct, partial, incorrect, and spurious" (lines 92-93), and Table 5 gives recall = (correct + partial × 0.5) / possible and precision = (correct + partial × 0.5) / actual (lines 341-351). Its error measures count a partial as half wrong too (`wrong = INC + PAR/2 + MIS + SPU`, line 210).

What is near differs by field. The probe of 2026-12-01 found nearness as a Strategy in each leading tool: nervaluate 1.2.1's evaluation strategies take a `min_overlap_percentage` from 1 to 100 (`src/nervaluate/strategies.py:7-19`), and AWS Stickler counts a pair of two present values below the threshold of its field as a False Discovery (`docs/docs/Advanced/classification-logic.md:13-17`, the threshold per field at line 46); DocILE 0.3.5 has no partial (`pcc_field_matching.py:21-47`, from the probe's agent report). In the package, a text shares words, but two numbers share a word only when they are the same text, so 5000 and 5100 are incorrect by the old rule, where an amount field may call them near.

## Decision

1. **The walk gives each leaf pair its scoring category.** `LeafPair` is a union on `category`: `correct`, `partial` or `incorrect` with both sides, `missed` with the expected side alone, `spurious` with the actual side alone. `ScoringCategory` names the five and `PairedCategory` the three of a pair with both sides. The `agrees` field is gone; a reader asks `category === 'correct'`.
2. **A pair is correct when the comparator of its field agrees, else partial when the nearness of its field agrees, else incorrect.** The comparator comes first, so a nearness never turns a correct pair into a partial one.
3. **Nearness is a `Comparator` of the `ComparisonSpec`, set as the comparators are set.** `near` is the nearness of every field, and `nearFields` the nearness of one field, keyed by the same JSONPath queries as `fields`; `nearOf(field)` gives it. The default `near` is `SharesAWord`: two leaves of any kind share a word of `BagOfWords`, over `str()` of each value, the rule of ADR 0014. `TokenOverlapAtLeast` takes text only, so it would class 5000 against "5000" otherwise.
4. **`PartialCreditMatches` credits a correct pair 1, a partial pair 0.5 and an incorrect pair 0.** `new Recall(new PartialCreditMatches())` is MUC-5's recall, `new Precision(new PartialCreditMatches())` its precision and `new F1(new PartialCreditMatches())` its F-measure with β = 1: the expected leaves are possible, the actual leaves actual. `LeafMatches` asks each subclass for the credit of a pair (`credit(pair): number`, Template Method), in place of a hit.
5. **`FieldErrors` and `FieldDiff` read `pair.category`.** Neither holds a rule of its own, and the copy is gone from the ledger. `FieldErrors.#itemClass` stays: it classes an item by the categories of the leaves under it.

## Considered Options

- **A `ScoringCategories(near)` class that classes a pair after the walk, with nearness set once per block.** Each reader would build it with the same nearness, so the scores and the reports could disagree on partial. Rejected: the spec holds the comparator of each field, and its nearness belongs beside it.
- **Nearness per block, set once in the spec, with no per-field nearness.** It cannot call two amounts within a tolerance near while text keeps sharing words. Rejected by Ezz for per-field nearness.
- **Partial changes no score, as ADR 0014 said.** MUC-5's own recall and precision credit a partial as half, so a package that names its categories after MUC-5 gives its metrics too. Rejected by Ezz.
- **New `MucRecall` and `MucPrecision` classes.** `Recall`, `Precision` and `F1` already take any `Matches`; only the credit differs. Rejected.

## Consequences

- A breaking change with no alias: a host that read `LeafPair.agrees` reads `category`.
- The numbers of `ValueMatches`, `PathMatches`, `AllMatched` and the alignments stay as they were: each counts correct pairs, or pairs with both sides, as before.
- The walk asks the nearness only for the leaf pairs it gives. `ByBestMatch` scores each candidate pair of items by its correct leaves alone, and that walk asks no nearness: asking it there made a best-match walk of 20 offers 3 times slower (1.1 to 3.0 ms) and of 60 offers 3.2 times (6.1 to 19.6 ms); with the agreement alone it is 1.0 and 5.1 ms (benchmark of 2026-12-01, four leaves per offer, text that shares words).
- The classes of `FieldErrors` and the marks of `FieldDiff` follow the nearness of the spec of the eval, so a host that sets `nearFields` sees its partial in the reports and in `PartialCreditMatches` alike.

## Confirmation

- `src/structured/comparison/scoring-category.test.ts`: the walk gives partial or incorrect by the default nearness, by `nearFields` both ways, by `near` in place of the default, correct by the comparator when the nearness disagrees, and missed and spurious for a leaf of one side.
- `src/structured/scorers/partial-credit-matches.test.ts`: 1 correct, 1 partial, 1 incorrect, 1 missed and 2 spurious leaves give REC 1.5/4, PRE 1.5/5 and F 3/9, where `ValueMatches` gives 1/4 and 1/5.
- The tests of `FieldErrors` and `FieldDiff` pass with no change, so the default nearness is the rule of ADR 0014.
- The write-test mutation prover (mutants in memory, 2026-12-01) broke the source 13 ways, and each was CAUGHT: the nearness asked before the comparator, a correct pair made incorrect when its nearness disagrees, partial never given, partial and incorrect swapped, `nearOf` ignoring `nearFields`, the `near` option ignored, `SharesAWord` needing two shared words, missed and spurious swapped each way, a partial credited 1, an incorrect credited 0.5, the credits not summed, and `ValueMatches` crediting a partial pair.
- The 689 tests of `evals:test` before the new tests pass after the change of `LeafPair`, with no change to a test of `FieldErrors`, `FieldDiff` or a scorer.
