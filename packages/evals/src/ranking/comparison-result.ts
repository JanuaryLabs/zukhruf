import type { QuantileMethodName } from '@zukhruf/statistics';

import type { PairVerdict } from '../scoring/all-pairs-verdicts.ts';
import type { ChangeVerdicts } from '../scoring/many-to-one-verdicts.ts';

/**
 * One baseline and its changes, as `ManyToOneVerdicts` compares them: the
 * primary measure gates the secondary ones. A host that declares comparisons
 * names each run by its own System, such as a name and a revision, and narrows
 * Measure to its own names.
 */
export type ManyToOneDesign<
  System = string,
  Measure extends string = string,
> = {
  readonly kind: 'many-to-one';
  readonly baseline: System;
  readonly changes: readonly [System, ...System[]];
  readonly primary: Measure;
  readonly secondaries: readonly Measure[];
};

/** Every pair of the runs, one family for each measure, as `AllPairsVerdicts` compares them. */
export type AllPairsDesign<System = string, Measure extends string = string> = {
  readonly kind: 'all-pairs';
  readonly systems: readonly [System, System, ...System[]];
  readonly measures: readonly [Measure, ...Measure[]];
};

/**
 * What a comparison declares beside its design: its name, the name of the
 * evaluation that scored the runs, and the resamples and the seed of its test.
 */
export type Declared = {
  readonly comparison: string;
  readonly evaluation: string;
  readonly test: { readonly resamples: number; readonly seed: number };
};

/**
 * Each compared run's unjudged@k (trec_eval's unj, the complement of
 * Judged@k): the share of its top k that no one graded, by its name. k is the
 * pool's depth. It changes no verdict: a run outside the pool is scored with
 * its holes as not relevant, and its coverage shows it beside the verdicts, as
 * Anserini's tables put J@10 beside nDCG@10.
 */
export type Coverage = {
  readonly k: number;
  readonly unjudged: Readonly<Record<string, number>>;
};

/**
 * The marginal interval of each tested verdict, as `scipy.stats.bootstrap`
 * names it: its `method`, `'percentile'`, its `confidence_level`, and the
 * `method=` of `numpy.quantile` that reads its two quantiles.
 */
export type MarginalInterval = {
  readonly method: 'percentile';
  readonly level: number;
  readonly quantile: QuantileMethodName;
};

/**
 * The test of a comparison's verdicts: the declared resamples and seed, and the
 * marginal interval that `compareRuns` gives each tested verdict.
 */
export type ComparisonTest = Declared['test'] & {
  readonly interval: MarginalInterval;
};

export type ManyToOneResult = Omit<Declared, 'test'> & {
  readonly test: ComparisonTest;
  readonly design: ManyToOneDesign;
  readonly coverage: Coverage;
  readonly verdicts: readonly [ChangeVerdicts, ...ChangeVerdicts[]];
};

export type AllPairsResult = Omit<Declared, 'test'> & {
  readonly test: ComparisonTest;
  readonly design: AllPairsDesign;
  readonly coverage: Coverage;
  readonly families: readonly {
    readonly measure: string;
    readonly pairs: readonly PairVerdict[];
  }[];
};

/** What `compareRuns` gives and `JsonVerdicts` writes and reads: ranx's `Report`. */
export type ComparisonResult = ManyToOneResult | AllPairsResult;
