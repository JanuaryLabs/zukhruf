import { Gate } from '../scorers/gate.ts';
import type { Scorer } from '../scorers/scorer.ts';
import type { Comparer } from '../scoring/comparer.ts';
import type { CaseReader, Weighted } from '../scoring/scorecard-scorer.ts';
import type { VarsContext } from './assertion-module.ts';
import type { GradingResult } from './grading-result.ts';

// One scorer with the rule of its promptfoo assertion (ADR 0007, structured
// ADR 0013, structured ADR 0018): how much it counts in the score of the test
// (weight: the score is the sum of value × weight over the sum of the
// weights), when it passes (threshold), and the metric it reports under when
// that is not its name in its assertion module (metric: a metric in the sense
// of ADR 0009). It is not a promptfoo assertion: promptfoo stores a config as
// JSON, so a config gets a file reference from its AssertionModule, and
// promptfoo loads grade from the module.
//
// grade gives the value of the ratio as the score of the row and as its named
// score, weighted by the whole of the ratio: promptfoo adds the named score
// over the rows as the sum of value × weight over the sum of the weights
// (namedMetrics.ts:43-56), so the run gives the ratio of sums, and a
// SampleAveraged scorer, whose whole is 1, the mean of the rows. The weight of
// the case is not in it: Experiment applies it once (ADR 0009, #6359).
// promptfoo does not check a GradingResult against the threshold of its
// assertion (scriptResultNormalization.ts:174-184), so grade applies it. The
// case comes from the vars of the test, as its case reader reads them: an
// assertion that defaultTest shares gets only the vars of each test.
export class ScorerAssertion<Case extends Weighted, Input> {
  readonly metric: string | undefined;
  readonly weight: number;
  readonly threshold: number;
  readonly #scorer: Scorer<Input>;
  readonly #comparer: Comparer<Case, Input>;
  readonly #cases: CaseReader<Case>;

  constructor(
    scorer: Scorer<Input>,
    {
      weight,
      threshold,
      metric,
      comparer,
      cases,
    }: {
      readonly weight: number;
      readonly threshold: number;
      readonly metric?: string;
      readonly comparer: Comparer<Case, Input>;
      readonly cases: CaseReader<Case>;
    },
  ) {
    this.metric = metric;
    this.weight = weight;
    this.threshold = threshold;
    this.#scorer = scorer;
    this.#comparer = comparer;
    this.#cases = cases;
  }

  // The function that promptfoo calls for each row, which reports the ratio
  // under metric. A failed gate gives its explanation in the reason.
  grade(
    metric: string,
  ): (output: unknown, context: VarsContext) => GradingResult {
    return (output, { vars }) => {
      const input = this.#comparer.compare(output, this.#cases.from(vars));
      const ratio = this.#scorer.score(input);
      const pass = ratio.value >= this.threshold;
      const scored = `${metric} ${ratio.value} ${pass ? '>=' : '<'} threshold ${this.threshold}`;
      return {
        pass,
        score: ratio.value,
        reason:
          !pass && this.#scorer instanceof Gate
            ? `${scored}: ${this.#scorer.explain(input)}`
            : scored,
        namedScores: { [metric]: ratio.value },
        namedScoreWeights: { [metric]: ratio.whole },
      };
    };
  }
}
