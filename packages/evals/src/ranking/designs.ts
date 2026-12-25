import { AllPairsVerdicts } from '../scoring/all-pairs-verdicts.ts';
import {
  ManyToOneVerdicts,
  type Score,
} from '../scoring/many-to-one-verdicts.ts';
import type {
  IdentifiedExperiment,
  PairedComparison,
} from '../scoring/paired-comparison.ts';
import type {
  AllPairsDesign,
  AllPairsResult,
  ManyToOneDesign,
  ManyToOneResult,
} from './comparison-result.ts';

/**
 * What a design's verdicts are of: each run that the design compares as an
 * experiment, and each measure that it compares in its direction, both by the
 * design's own names. Each throws a TypeError that names what it cannot find.
 */
export type Experiments<System, Measure extends string> = {
  readonly experiment: (system: System) => IdentifiedExperiment;
  readonly score: (measure: Measure) => Score;
};

/**
 * A comparison design (Strategy, #8245): the runs and the measures that a
 * declared design compares, read from the declaration alone, and its verdicts
 * on their experiments by a paired test. `compareRuns` asks it and never reads
 * the design's kind, and a host reads from it which runs a declaration
 * compares. System is whatever names a run in the declaration.
 */
export interface ComparisonDesign<System, Measure extends string, Verdicts> {
  // The runs in the design's order; each one's queries are checked against the
  // first's.
  readonly systems: readonly [System, ...System[]];
  readonly measures: readonly [Measure, ...Measure[]];
  verdicts(
    comparison: PairedComparison,
    experiments: Experiments<System, Measure>,
  ): Verdicts;
}

// The part of a result that a design gives: the declared design and its
// verdicts. compareRuns adds the declaration and the coverage.
export type ManyToOneResultPart<System, Measure extends string> = {
  readonly design: ManyToOneDesign<System, Measure>;
  readonly verdicts: ManyToOneResult['verdicts'];
};

export type AllPairsResultPart<System, Measure extends string> = {
  readonly design: AllPairsDesign<System, Measure>;
  readonly families: AllPairsResult['families'];
};

// One baseline and its changes, one ManyToOneVerdicts family: the primary
// measure gates the secondary ones.
class ManyToOne<System, Measure extends string> implements ComparisonDesign<
  System,
  Measure,
  ManyToOneResultPart<System, Measure>
> {
  readonly systems: readonly [System, ...System[]];
  readonly measures: readonly [Measure, ...Measure[]];
  readonly #design: ManyToOneDesign<System, Measure>;

  constructor(design: ManyToOneDesign<System, Measure>) {
    this.systems = [design.baseline, ...design.changes];
    this.measures = [design.primary, ...design.secondaries];
    this.#design = design;
  }

  verdicts(
    comparison: PairedComparison,
    { experiment, score }: Experiments<System, Measure>,
  ): ManyToOneResultPart<System, Measure> {
    const { baseline, changes, primary, secondaries } = this.#design;
    const [change, ...more] = changes;
    return {
      design: this.#design,
      verdicts: new ManyToOneVerdicts({
        primary: score(primary),
        secondaries: secondaries.map(score),
        comparison,
      }).verdicts({
        baseline: experiment(baseline),
        changes: [experiment(change), ...more.map(experiment)],
      }),
    };
  }
}

// Every pair of the runs, one AllPairsVerdicts family for each measure.
class AllPairs<System, Measure extends string> implements ComparisonDesign<
  System,
  Measure,
  AllPairsResultPart<System, Measure>
> {
  readonly systems: readonly [System, ...System[]];
  readonly measures: readonly [Measure, ...Measure[]];
  readonly #design: AllPairsDesign<System, Measure>;

  constructor(design: AllPairsDesign<System, Measure>) {
    this.systems = design.systems;
    this.measures = design.measures;
    this.#design = design;
  }

  verdicts(
    comparison: PairedComparison,
    { experiment, score }: Experiments<System, Measure>,
  ): AllPairsResultPart<System, Measure> {
    const [one, two, ...more] = this.#design.systems;
    const experiments: readonly [
      IdentifiedExperiment,
      IdentifiedExperiment,
      ...IdentifiedExperiment[],
    ] = [experiment(one), experiment(two), ...more.map(experiment)];
    return {
      design: this.#design,
      families: this.#design.measures.map((measure) => ({
        measure,
        pairs: new AllPairsVerdicts({
          score: score(measure),
          comparison,
        }).verdicts(experiments),
      })),
    };
  }
}

export const ComparisonDesign = {
  /**
   * The strategy of a declared design: the one place where a kind maps to its
   * strategy.
   */
  from<System, Measure extends string>(
    design: ManyToOneDesign<System, Measure> | AllPairsDesign<System, Measure>,
  ):
    | ComparisonDesign<System, Measure, ManyToOneResultPart<System, Measure>>
    | ComparisonDesign<System, Measure, AllPairsResultPart<System, Measure>> {
    switch (design.kind) {
      case 'many-to-one':
        return new ManyToOne(design);
      case 'all-pairs':
        return new AllPairs(design);
    }
  },
};
