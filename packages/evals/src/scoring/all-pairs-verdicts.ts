import { GraphicalBonferroni } from '@zukhruf/statistics';

import {
  type AdjustedVerdict,
  type Score,
  type Tested,
  type UntestedScore,
  adjustedVerdict,
  outside,
} from './many-to-one-verdicts.ts';
import {
  ALPHA,
  type IdentifiedExperiment,
  type PairedComparison,
  type TestedVerdict,
} from './paired-comparison.ts';

// The verdict of second against first: the paired difference is second − first.
export type PairVerdict = {
  readonly first: string;
  readonly second: string;
} & (AdjustedVerdict | UntestedScore);

// The Holm graph of m hypotheses (Bretz et al. 2009, Figure 2;
// graphicalMCP's bonferroni_holm): each starts with 1 / m and passes
// 1 / (m − 1) to each other one. Its adjusted p-values and decisions are
// Holm's (statistics, graphical-bonferroni.test.ts), and it gives each
// hypothesis its local level for a simultaneous interval.
const holmGraph = (m: number) =>
  new GraphicalBonferroni({
    weights: Array.from({ length: m }, () => 1 / m),
    transitions: Array.from({ length: m }, (_, from) =>
      Array.from({ length: m }, (_, to) => (from === to ? 0 : 1 / (m - 1))),
    ),
  });

// Does each experiment differ from each other experiment beyond chance on one
// score? The family is the pairs that have a p, one for each measure as Sakai's
// randomised Tukey HSD and ranx's "tukey" test form it, corrected with Holm at
// 0.05 (ADR 0013, point 10 and its #7867 note), as the Holm graph of
// GraphicalBonferroni, so that each pair also has the simultaneous interval of
// that graph (ADR 0019). It has no baseline, no primary score and no gate: a
// host that wants a second score makes a second AllPairsVerdicts.
export class AllPairsVerdicts {
  readonly #score: Score;
  readonly #comparison: PairedComparison;

  constructor({
    score,
    comparison,
  }: {
    readonly score: Score;
    readonly comparison: PairedComparison;
  }) {
    this.#score = score;
    this.#comparison = comparison;
  }

  // The pairs (i, j) with i < j in the order of the experiments: (0, 1),
  // (0, 2), ..., (1, 2), and so on. Each pair draws from its own stream
  // (PairedComparison), so its verdict does not depend on the other experiments
  // (#8224). Two experiments with one id are a RangeError.
  verdicts(
    experiments: readonly [
      IdentifiedExperiment,
      IdentifiedExperiment,
      ...IdentifiedExperiment[],
    ],
  ): readonly PairVerdict[] {
    const seen = new Set<string>();
    for (const { id } of experiments) {
      if (seen.has(id))
        throw new RangeError(
          `Two experiments have the id "${id}": each experiment of a comparison has its own id`,
        );
      seen.add(id);
    }
    const drawn = experiments.flatMap((first, at) =>
      experiments.slice(at + 1).map((second) => ({
        first: first.id,
        second: second.id,
        drawn: this.#comparison.draw(first, second, this.#score.name, {
          higherIsBetter: this.#score.higherIsBetter,
        }),
      })),
    );
    const tested = drawn.flatMap(({ drawn: each }) =>
      'cut' in each ? [each.verdict] : [],
    );
    const family =
      tested.length === 0
        ? { adjusted: [], rejected: [], levels: [] }
        : holmGraph(tested.length).test(
            tested.map(({ p }) => p),
            { alpha: ALPHA },
          );
    // The graph gives one value of each kind for each p-value, in their order.
    const testedOf = new Map(
      tested.map((verdict, at): readonly [TestedVerdict, Tested] => [
        verdict,
        {
          adjusted: family.adjusted[at] ?? 1,
          rejected: family.rejected[at] ?? false,
          alpha: family.levels[at] ?? 0,
        },
      ]),
    );
    return drawn.map(({ first, second, drawn: each }): PairVerdict => {
      if (!('cut' in each))
        return { first, second, verdict: each.verdict, result: 'untested' };
      return {
        first,
        second,
        ...adjustedVerdict(
          each,
          testedOf.get(each.verdict) ?? outside,
          this.#score.higherIsBetter,
        ),
      };
    });
  }
}
