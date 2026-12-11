import { Holm } from '@zukhruf/statistics';

import type {
  AdjustedVerdict,
  IdentifiedExperiment,
  Score,
  UntestedScore,
} from './many-to-one-verdicts.ts';
import { type PairedComparison, decide } from './paired-comparison.ts';

// The verdict of second against first: the paired difference is second − first.
export type PairVerdict = {
  readonly first: string;
  readonly second: string;
} & (AdjustedVerdict | UntestedScore);

// Does each experiment differ from each other experiment beyond chance on one
// score? The family is the pairs that have a p, one for each measure as Sakai's
// randomised Tukey HSD and ranx's "tukey" test form it, corrected with Holm at
// 0.05 (ADR 0013, point 10 and its #7867 note). It has
// no baseline, no primary score and no gate: a host that wants a second score
// makes a second AllPairsVerdicts.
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
  // (0, 2), ..., (1, 2), and so on, drawn in that order: for each pair the
  // bootstrap's draws, then the permutation test's. Two experiments with one id
  // are a RangeError.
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
        verdict: this.#comparison.verdict(
          first.experiment,
          second.experiment,
          this.#score.name,
          {
            higherIsBetter: this.#score.higherIsBetter,
          },
        ),
      })),
    );
    const tested = drawn.flatMap(({ verdict }) =>
      verdict.result === 'untested' ? [] : [verdict],
    );
    const adjusted = new Holm().adjust(tested.map(({ p }) => p));
    // Holm gives one adjusted p-value for each p-value, in their order.
    const adjustedOf = new Map(
      tested.flatMap((verdict, at) =>
        adjusted.slice(at, at + 1).map((value) => [verdict, value] as const),
      ),
    );
    return drawn.map(({ first, second, verdict }): PairVerdict => {
      if (verdict.result === 'untested')
        return { first, second, verdict, result: 'untested' };
      const value = adjustedOf.get(verdict) ?? 1;
      return {
        first,
        second,
        verdict,
        adjusted: value,
        result: decide(
          value,
          verdict.difference.observed,
          this.#score.higherIsBetter,
        ),
      };
    });
  }
}
