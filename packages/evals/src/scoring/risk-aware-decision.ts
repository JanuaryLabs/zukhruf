import type { ConfidenceInterval } from '@zukhruf/statistics';

import { byName } from './by-name.ts';
import type { Score } from './many-to-one-verdicts.ts';
import {
  ALPHA,
  type Drawn,
  type IdentifiedExperiment,
  type PairedComparison,
  assertOwnIds,
} from './paired-comparison.ts';

/**
 * The largest loss of a guardrail measure that a change may have and still
 * ship, a finite number above 0: in the measure's own units, or as a share of
 * the baseline's mean, which must then be above 0, as the
 * `non_inferiority_margins` of Spotify's confidence 4.1.0 are
 * (`nims_and_mdes.py`: the null hypothesis of the difference is −margin × the
 * control's mean when an increase is preferred, and +margin × that mean when a
 * decrease is).
 */
export type Margin =
  | { readonly absolute: number; readonly relative?: never }
  | { readonly relative: number; readonly absolute?: never };

/** A measure that the change must not make worse by more than its margin. */
export type Guardrail<Measure extends string = string> = {
  readonly measure: Measure;
  readonly margin: Margin;
};

/**
 * What a decision declares before it sees the runs (ADR 0020): the success
 * measures, which the change sets out to improve; the guardrails, which it
 * must not hurt beyond their margins; and the secondary measures, which it
 * reports and which never decide. It declares a success measure or a
 * guardrail, or both. Each measure's direction is its scorer's
 * `higherIsBetter`, never the rule's. A host narrows Measure to its own
 * names.
 */
export type DecisionRule<Measure extends string = string> =
  | {
      readonly success: readonly [Measure, ...Measure[]];
      readonly guardrails: readonly Guardrail<Measure>[];
      readonly secondaries: readonly Measure[];
    }
  | {
      readonly success: readonly Measure[];
      readonly guardrails: readonly [
        Guardrail<Measure>,
        ...Guardrail<Measure>[],
      ];
      readonly secondaries: readonly Measure[];
    };

/**
 * A one-sided bound of change − baseline at its level, from the bootstrap
 * distribution, and the threshold that its test reads it against: a `low`
 * bound claims change − baseline above the threshold, a `high` one below it.
 * The test rejects its null hypothesis when the bound lies strictly beyond
 * the threshold.
 */
export type OneSidedBound =
  | {
      readonly level: number;
      readonly threshold: number;
      readonly low: number;
      readonly high?: never;
    }
  | {
      readonly level: number;
      readonly threshold: number;
      readonly high: number;
      readonly low?: never;
    };

// A measure of the decision, in its direction: the tests in both
// experiments, and those whose value is the same in both.
export type DecisionMeasure = {
  readonly measure: string;
  readonly higherIsBetter: boolean;
  readonly paired: number;
  readonly ties: number;
};

// The ratio of sums of the measure over each experiment's paired tests, the
// tested verdict's means, and change − baseline, the observed statistic of the
// bootstrap.
export type OutcomeMeans = {
  readonly baseline: number;
  readonly change: number;
  readonly difference: number;
};

// A measure that PairedComparison leaves untested: it has no bound.
export type UntestedOutcome = { readonly status: 'untested' };

/**
 * A success measure: won when its superiority test rejects at α / |success|,
 * lost when its deterioration test rejects at α / (|success| + |guardrails|),
 * else neutral; untested when `PairedComparison` leaves it untested.
 */
export type SuccessOutcome = DecisionMeasure & { readonly role: 'success' } & (
    | (OutcomeMeans & {
        readonly status: 'won' | 'lost' | 'neutral';
        readonly superiority: OneSidedBound;
        readonly deterioration: OneSidedBound;
      })
    | UntestedOutcome
  );

/**
 * A guardrail: lost when its deterioration test rejects at
 * α / (|success| + |guardrails|), else safe when its non-inferiority test
 * rejects at α, else neutral; untested when `PairedComparison` leaves it
 * untested.
 */
export type GuardrailOutcome = DecisionMeasure & {
  readonly role: 'guardrail';
  readonly margin: Margin;
} & (
    | (OutcomeMeans & {
        readonly status: 'safe' | 'lost' | 'neutral';
        readonly nonInferiority: OneSidedBound;
        readonly deterioration: OneSidedBound;
      })
    | UntestedOutcome
  );

/**
 * A secondary measure: reported with its difference and its marginal two-sided
 * interval at 1 − α, and never part of the decision.
 */
export type SecondaryOutcome = DecisionMeasure & {
  readonly role: 'secondary';
} & (
    | (OutcomeMeans & {
        readonly status: 'reported';
        readonly interval: {
          readonly level: number;
          readonly low: number;
          readonly high: number;
        };
      })
    | UntestedOutcome
  );

export type MeasureOutcome =
  SuccessOutcome | GuardrailOutcome | SecondaryOutcome;

/**
 * The decision on one change against its baseline under a rule declared in
 * advance: `ship` when a success measure won (or the rule declares none),
 * every guardrail is safe, and no success measure lost; else `dont-ship`.
 * Each measure's status is its reason. The measures are in the rule's order:
 * its success measures, its guardrails, then its secondary measures.
 */
export type Decision = {
  readonly baseline: string;
  readonly change: string;
  readonly rule: DecisionRule;
  readonly decision: 'ship' | 'dont-ship';
  readonly measures: readonly MeasureOutcome[];
};

// The level of a superiority test: Bonferroni over the success measures
// (Spotify Decision Rule 2, Prop 3.1).
export const superiorityAlpha = (rule: DecisionRule): number =>
  ALPHA / rule.success.length;

// The level of each deterioration test: Bonferroni over every deterioration
// test, one for each success measure and guardrail (Spotify Prop 4.1, with
// α⁻ = α, ADR 0020).
export const deteriorationAlpha = (rule: DecisionRule): number =>
  ALPHA / (rule.success.length + rule.guardrails.length);

// Does a one-sided test reject its null hypothesis: does its bound lie
// strictly beyond its threshold?
export const rejects = (bound: OneSidedBound): boolean =>
  bound.low === undefined
    ? bound.high < bound.threshold
    : bound.low > bound.threshold;

// The threshold of a guardrail's non-inferiority test, on change − baseline:
// −margin for a measure where higher is better, +margin for one where lower
// is. A relative margin is a share of the baseline's mean, which must be
// above 0: a share of a mean of 0 or less is no loss (a RangeError that names
// the measure).
export const nonInferiorityThreshold = (
  { measure, margin }: Guardrail,
  baseline: number,
  higherIsBetter: boolean,
): number => {
  if (margin.relative !== undefined && !(baseline > 0))
    throw new RangeError(
      `The relative margin of ${measure} is a share of the baseline's mean, and that mean is ${baseline}, not above 0: declare an absolute margin`,
    );
  const value =
    margin.relative === undefined
      ? margin.absolute
      : margin.relative * baseline;
  return higherIsBetter ? 0 - value : value;
};

export const successStatus = ({
  superiority,
  deterioration,
}: {
  readonly superiority: OneSidedBound;
  readonly deterioration: OneSidedBound;
}): 'won' | 'lost' | 'neutral' => {
  if (rejects(deterioration)) return 'lost';
  return rejects(superiority) ? 'won' : 'neutral';
};

export const guardrailStatus = ({
  nonInferiority,
  deterioration,
}: {
  readonly nonInferiority: OneSidedBound;
  readonly deterioration: OneSidedBound;
}): 'safe' | 'lost' | 'neutral' => {
  if (rejects(deterioration)) return 'lost';
  return rejects(nonInferiority) ? 'safe' : 'neutral';
};

// Spotify Decision Rule 2 on the statuses: a success measure won, or there is
// none; every guardrail is safe; no success measure lost.
export const applyDecisionRule = (
  measures: readonly MeasureOutcome[],
): Decision['decision'] => {
  const success = measures.filter((measure) => measure.role === 'success');
  const guardrails = measures.filter((measure) => measure.role === 'guardrail');
  const ship =
    (success.length === 0 ||
      success.some((measure) => measure.status === 'won')) &&
    success.every((measure) => measure.status !== 'lost') &&
    guardrails.every((measure) => measure.status === 'safe');
  return ship ? 'ship' : 'dont-ship';
};

// The bound of change − baseline on the side that claims the change is better
// than the threshold, at 1 − alpha: the alpha quantile for a measure where
// higher is better, the 1 − alpha quantile for one where lower is. The cut at
// 2 alpha puts alpha in each tail.
const betterThan = (
  cut: (alpha: number) => ConfidenceInterval,
  alpha: number,
  threshold: number,
  higherIsBetter: boolean,
): OneSidedBound => {
  const { low, high } = cut(2 * alpha);
  return higherIsBetter
    ? { level: 1 - alpha, threshold, low }
    : { level: 1 - alpha, threshold, high };
};

// The bound that claims the change is worse than the baseline, at 1 − alpha.
const worseThanBaseline = (
  cut: (alpha: number) => ConfidenceInterval,
  alpha: number,
  higherIsBetter: boolean,
): OneSidedBound => betterThan(cut, alpha, 0, !higherIsBetter);

/**
 * Does one change ship against its baseline? Spotify's risk-aware decision
 * rule (arXiv 2402.11609, Decision Rule 2), read from the bootstrap
 * distribution of `PairedComparison` (ADR 0020): each success measure gets a
 * one-sided superiority test at α / |success|, each guardrail a one-sided
 * non-inferiority test against its margin at α, uncorrected, and every
 * success measure and guardrail a one-sided deterioration test at
 * α / (|success| + |guardrails|) (Prop 4.1). α is the package's 0.05. Each
 * measure draws from its own stream, so its resamples do not depend on the
 * other measures of the rule (#8224); only the number of success measures sets
 * the level of a superiority test.
 *
 * Each measure takes the direction of the score of `measures` that has its
 * name. A measure named twice in the rule or in `measures`, a rule with no
 * success measure and no guardrail, a margin that is not a finite number above
 * 0, a relative margin of a measure whose baseline mean is not above 0, and two
 * experiments with one id are a RangeError; a measure of the rule that no score
 * names is a TypeError.
 */
export class RiskAwareDecision {
  readonly #rule: DecisionRule;
  readonly #measures: ReadonlyMap<string, Score>;
  readonly #comparison: PairedComparison;

  constructor({
    rule,
    measures,
    comparison,
  }: {
    readonly rule: DecisionRule;
    readonly measures: readonly Score[];
    readonly comparison: PairedComparison;
  }) {
    const names = [
      ...rule.success,
      ...rule.guardrails.map(({ measure }) => measure),
      ...rule.secondaries,
    ];
    const twice = names.filter((name, at) => names.indexOf(name) !== at);
    if (twice.length > 0)
      throw new RangeError(
        `A decision rule names each measure once, in one role; named again: ${[...new Set(twice)].join(', ')}`,
      );
    if (rule.success.length === 0 && rule.guardrails.length === 0)
      throw new RangeError(
        `A decision rule has a success measure or a guardrail, not ${JSON.stringify(rule)}`,
      );
    for (const { measure, margin } of rule.guardrails) {
      const value = margin.relative ?? margin.absolute;
      if (!(Number.isFinite(value) && value > 0))
        throw new RangeError(
          `The margin of ${measure} is a finite number above 0, not ${value}`,
        );
    }
    const named = byName(measures);
    const directionless = names.filter((name) => !named.has(name));
    if (directionless.length > 0)
      throw new TypeError(
        `A decision reads each measure in its direction; no direction is of ${directionless.join(', ')}; directions: ${[...named.keys()].join(', ')}`,
      );
    this.#rule = rule;
    this.#measures = named;
    this.#comparison = comparison;
  }

  decide({
    baseline,
    change,
  }: {
    readonly baseline: IdentifiedExperiment;
    readonly change: IdentifiedExperiment;
  }): Decision {
    assertOwnIds([baseline, change]);
    const rule = this.#rule;
    const drawn = (measure: string) => {
      const higherIsBetter = this.#higherIsBetter(measure);
      const draw: Drawn = this.#comparison.draw(baseline, change, measure, {
        higherIsBetter,
      });
      const { verdict } = draw;
      const measured: DecisionMeasure = {
        measure,
        higherIsBetter,
        paired: verdict.tests,
        ties: verdict.ties,
      };
      if (!('cut' in draw)) return { measured };
      const tested = {
        cut: draw.cut,
        means: {
          ...draw.verdict.means,
          difference: draw.verdict.difference.observed,
        },
      };
      return { measured, tested };
    };
    const success = rule.success.map((measure): SuccessOutcome => {
      const { measured, tested } = drawn(measure);
      if (tested === undefined)
        return { role: 'success', ...measured, status: 'untested' };
      const { higherIsBetter } = measured;
      const bounds = {
        superiority: betterThan(
          tested.cut,
          superiorityAlpha(rule),
          0,
          higherIsBetter,
        ),
        deterioration: worseThanBaseline(
          tested.cut,
          deteriorationAlpha(rule),
          higherIsBetter,
        ),
      };
      return {
        role: 'success',
        ...measured,
        ...tested.means,
        status: successStatus(bounds),
        ...bounds,
      };
    });
    const guardrails = rule.guardrails.map((guardrail): GuardrailOutcome => {
      const { measure, margin } = guardrail;
      const { measured, tested } = drawn(measure);
      if (tested === undefined)
        return { role: 'guardrail', ...measured, margin, status: 'untested' };
      const { higherIsBetter } = measured;
      const bounds = {
        nonInferiority: betterThan(
          tested.cut,
          ALPHA,
          nonInferiorityThreshold(
            guardrail,
            tested.means.baseline,
            higherIsBetter,
          ),
          higherIsBetter,
        ),
        deterioration: worseThanBaseline(
          tested.cut,
          deteriorationAlpha(rule),
          higherIsBetter,
        ),
      };
      return {
        role: 'guardrail',
        ...measured,
        margin,
        ...tested.means,
        status: guardrailStatus(bounds),
        ...bounds,
      };
    });
    const secondaries = rule.secondaries.map((measure): SecondaryOutcome => {
      const { measured, tested } = drawn(measure);
      if (tested === undefined)
        return { role: 'secondary', ...measured, status: 'untested' };
      const { low, high } = tested.cut(ALPHA);
      return {
        role: 'secondary',
        ...measured,
        ...tested.means,
        status: 'reported',
        interval: { level: 1 - ALPHA, low, high },
      };
    });
    const measures = [...success, ...guardrails, ...secondaries];
    return {
      baseline: baseline.id,
      change: change.id,
      rule,
      decision: applyDecisionRule(measures),
      measures,
    };
  }

  #higherIsBetter(measure: string): boolean {
    const direction = this.#measures.get(measure);
    if (direction === undefined)
      throw new TypeError(`No direction is of ${measure}`);
    return direction.higherIsBetter;
  }
}
