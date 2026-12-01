import type { Comparer } from '../scoring/comparer.ts';
import type { Grouped } from '../scoring/grouped.ts';
import type { CaseReader, Weighted } from '../scoring/scorecard-scorer.ts';
import type { VarsContext } from './assertion-module.ts';
import type { GradingResult } from './grading-result.ts';

// A Grouped scorer as a promptfoo assertion (structured ADR 0018): one named
// score for each group, under the label `${group} ${label}`, weighted by the
// whole of its ratio, so promptfoo adds each group over the rows as its ratio
// of sums. A breakdown is not a score of its own, as in a ScorerSet: it has no
// weight and no threshold, and its AssertionModule writes its assertion with
// the weight 0: promptfoo adds it to no score of the test and passes it
// (applyAssertionWeight, promptfoo 0.126.0). grade passes too, with the score
// 1 that promptfoo gives a script that returns true
// (normalizeScriptAssertionResult).
export class BreakdownAssertion<Case extends Weighted, Input> {
  readonly #grouped: Grouped<Input, unknown>;
  readonly #comparer: Comparer<Case, Input>;
  readonly #cases: CaseReader<Case>;

  constructor(
    grouped: Grouped<Input, unknown>,
    {
      comparer,
      cases,
    }: {
      readonly comparer: Comparer<Case, Input>;
      readonly cases: CaseReader<Case>;
    },
  ) {
    this.#grouped = grouped;
    this.#comparer = comparer;
    this.#cases = cases;
  }

  // The function that promptfoo calls for each row, which labels each group
  // with label.
  grade(
    label: string,
  ): (output: unknown, context: VarsContext) => GradingResult {
    return (output, { vars }) => {
      const ratios = this.#grouped.ratios(
        this.#comparer.compare(output, this.#cases.from(vars)),
        label,
      );
      return {
        pass: true,
        score: 1,
        reason: `${label}: ${ratios.length} groups`,
        namedScores: Object.fromEntries(
          ratios.map(([name, ratio]) => [name, ratio.value]),
        ),
        namedScoreWeights: Object.fromEntries(
          ratios.map(([name, ratio]) => [name, ratio.whole]),
        ),
      };
    };
  }
}
