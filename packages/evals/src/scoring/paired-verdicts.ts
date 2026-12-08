import { Holm } from '@zukhruf/statistics';

import {
  type PairedBootstrap,
  type TestedVerdict,
  type UntestedVerdict,
  decide,
} from './paired-bootstrap.ts';
import type { Run } from './run.ts';

// The primary score's verdict: a tested verdict with the result that its raw
// p gives (tested alone), or an untested verdict, which has no p and no result
// of one.
export type PrimaryVerdict =
  | {
      readonly verdict: TestedVerdict;
      readonly result: TestedVerdict['result'];
    }
  | { readonly verdict: UntestedVerdict; readonly result: 'untested' };

// Another score's verdict: a tested verdict with its Holm-adjusted p and the
// result that gives (the other scores adjusted as one family), or an untested
// verdict, which has no p, no adjusted p and no result of one.
export type CorrectedVerdict =
  | {
      readonly verdict: TestedVerdict;
      readonly holm: number;
      readonly result: TestedVerdict['result'];
    }
  | { readonly verdict: UntestedVerdict; readonly result: 'untested' };

// The verdicts of a comparison: the primary score's, then each other score's
// in the order of the scores. Each verdict names its score.
export type ComparisonVerdicts = {
  readonly primary: PrimaryVerdict;
  readonly others: readonly CorrectedVerdict[];
};

type Score = { readonly name: string; readonly higherIsBetter: boolean };

// Is the change better than the baseline beyond chance, on each score? Each
// verdict is PairedBootstrap's on the two runs, in the order of the scores,
// since the caller's generator keeps its state between them. The primary score,
// chosen before the runs, is tested alone at 0.05; the p-values of the other
// scores are adjusted together with Holm, so the chance of one false "better"
// or "worse" among them stays at 0.05 (report ADR 0004, point 3). A score that
// no resample gave a whole in both runs is untested: it has no p, and Holm
// corrects only the scores that have a p, so an untested score neither joins
// the family nor widens its correction.
export class PairedVerdicts {
  readonly #scores: readonly Score[];
  readonly #primary: string;
  readonly #bootstrap: PairedBootstrap;

  constructor({
    scores,
    primary,
    bootstrap,
  }: {
    readonly scores: readonly Score[];
    readonly primary: string;
    readonly bootstrap: PairedBootstrap;
  }) {
    this.#scores = scores;
    this.#primary = primary;
    this.#bootstrap = bootstrap;
  }

  verdicts(baseline: Run, change: Run): ComparisonVerdicts {
    const verdicts = this.#scores.map((score) => ({
      score,
      verdict: this.#bootstrap.verdict(baseline, change, score.name, {
        higherIsBetter: score.higherIsBetter,
      }),
    }));
    const primaryVerdict = verdicts.find(
      ({ score }) => score.name === this.#primary,
    );
    if (primaryVerdict === undefined)
      throw new RangeError(
        `The primary score is one of the scores, and "${this.#primary}" is not: ${this.#scores.map(({ name }) => name).join(', ')}`,
      );
    const { score: primaryScore, verdict: leadVerdict } = primaryVerdict;
    const primary: PrimaryVerdict =
      leadVerdict.result === 'untested'
        ? { verdict: leadVerdict, result: 'untested' }
        : {
            verdict: leadVerdict,
            result: decide(
              leadVerdict.p,
              leadVerdict.difference.observed,
              primaryScore.higherIsBetter,
            ),
          };
    const family = verdicts.filter((entry) => entry !== primaryVerdict);
    const tested = family.flatMap(
      ({ score, verdict }): { score: Score; verdict: TestedVerdict }[] =>
        verdict.result === 'untested' ? [] : [{ score, verdict }],
    );
    const adjusted = new Holm().adjust(tested.map(({ verdict }) => verdict.p));
    // Holm gives one adjusted p-value for each p-value, in their order.
    const corrected = tested.flatMap((test, index) =>
      adjusted.slice(index, index + 1).map((holm) => ({
        score: test.score,
        verdict: test.verdict,
        holm,
        result: decide(
          holm,
          test.verdict.difference.observed,
          test.score.higherIsBetter,
        ),
      })),
    );
    const others = family.flatMap(({ score, verdict }): CorrectedVerdict[] =>
      verdict.result === 'untested'
        ? [{ verdict, result: 'untested' }]
        : corrected
            .filter((test) => test.score === score)
            .map(({ verdict: tested, holm, result }) => ({
              verdict: tested,
              holm,
              result,
            })),
    );
    return { primary, others };
  }
}
