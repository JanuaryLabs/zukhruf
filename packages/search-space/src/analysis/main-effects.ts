import { LeastSquares, RankDeficientError } from '@zukhruf/statistics';

import { type Slot, branches } from '../designs/branches.ts';
import { nth } from '../nth.ts';
import {
  type Configuration,
  type Factors,
  type Scalar,
  type SearchSpace,
  SearchSpaceError,
  quoted,
} from '../space.ts';

/** One estimate of the fit: its value, its standard error and its t interval at the level asked for. */
export type Estimate = {
  readonly estimate: number;
  readonly standardError: number;
  readonly interval: { readonly low: number; readonly high: number };
};

/** The main effects of one branch (ADR 0015): how far each level of each free factor moves the response from the branch's mean. */
export type MainEffects = {
  /** The fixed levels of the branch (ADR 0011); `{}` for a flat space. */
  readonly branch: Readonly<Record<string, Scalar>>;
  /** The intercept of the sum-coded model: the mean of the level means. */
  readonly mean: Estimate;
  /** Each free factor in declaration order, with the values the responses hold, in declaration or ascending order. */
  readonly factors: readonly {
    readonly name: string;
    readonly levels: readonly {
      readonly value: Scalar;
      readonly effect: Estimate;
    }[];
  }[];
  /** The residual degrees of freedom of the fit: the runs less the estimated parameters. */
  readonly residualDf: number;
};

/** One measured run: a configuration and its response. Replicates are several responses of one configuration. */
export type Response<F extends Factors> = {
  readonly configuration: Configuration<F>;
  readonly value: number;
};

/** What `mainEffects` takes. */
export type MainEffectsOptions = {
  /** The level of each confidence interval, 0.95 by default. */
  readonly level?: number;
};

// A free factor of a branch coded by the values its responses hold: L − 1 sum-coded columns, the last
// value the reference level.
type Coded = { readonly name: string; readonly values: readonly Scalar[] };

/**
 * The main effects of each branch of `space` that holds a response, in grid order (ADR 0015). Each branch
 * gets its own least-squares model with sum (deviation) coding, so an effect is a level's departure from
 * the branch's mean; in a balanced orthogonal array it is the level's mean minus the grand mean.
 * Throws `SearchSpaceError` when a response is not a configuration of `space` or the runs cannot
 * separate the effects of some factors, and `RangeError` when a branch leaves no residual degrees of
 * freedom.
 */
export function mainEffects<F extends Factors>(
  space: SearchSpace<F>,
  responses: readonly Response<F>[],
  { level = 0.95 }: MainEffectsOptions = {},
): MainEffects[] {
  const all = branches(space.factors, 'owners');
  const grouped = Map.groupBy(
    responses.map((response) => run(space, response)),
    ({ values }) =>
      // A configuration holds a value for every owner its levels choose, and two branches differ at an
      // owner, so it matches one branch.
      all.findIndex((slots) =>
        slots.every(
          (slot) =>
            slot.kind !== 'fixed' || values.get(slot.name) === slot.value,
        ),
      ),
  );
  return all.flatMap((slots, index) => {
    const group = grouped.get(index);
    return group === undefined ? [] : [fitBranch(slots, group, level)];
  });
}

// A response with the values of its configuration by factor name.
type Run = {
  readonly values: ReadonlyMap<string, Scalar>;
  readonly value: number;
};

function run<F extends Factors>(
  space: SearchSpace<F>,
  { configuration, value }: Response<F>,
): Run {
  if (!Number.isFinite(value))
    throw new RangeError(
      `The response of ${JSON.stringify(configuration.values)} is ${value}, not a finite number`,
    );
  // Throws as space.configuration does for values that are not a configuration of the space, and gives
  // a step's value within float error as the step's value.
  const checked = space.configuration(configuration.values);
  return { values: new Map(Object.entries(checked.values)), value };
}

function fitBranch(
  slots: readonly Slot[],
  runs: readonly Run[],
  level: number,
): MainEffects {
  const branch = Object.fromEntries(
    slots.flatMap((slot) =>
      slot.kind === 'fixed' ? [[slot.name, slot.value]] : [],
    ),
  );
  const coded = slots.flatMap((slot): Coded[] => {
    // A factor declared with one level has no effect to estimate: its one value is part of the
    // branch's mean. A range always declares two values at least, since its low is below its high.
    if (
      slot.kind === 'fixed' ||
      (slot.kind === 'levels' && slot.values.length === 1)
    )
      return [];
    const held = new Set(runs.map(({ values }) => values.get(slot.name)));
    const values =
      slot.kind === 'levels'
        ? slot.values.filter((value) => held.has(value))
        : [...held]
            .filter((value) => typeof value === 'number')
            .sort((a, b) => a - b);
    return [{ name: slot.name, values }];
  });
  const constant = coded.filter(({ values }) => values.length < 2);
  if (constant.length > 0)
    throw new SearchSpaceError(
      `The runs of the branch ${JSON.stringify(branch)} hold one value of ${quoted(constant.map(({ name }) => name))}, so their effects cannot be separated from the mean; run at least two values of each factor.`,
    );

  // The factor of each column after the intercept.
  const factorOf = coded.flatMap(({ name, values }) =>
    values.slice(1).map(() => name),
  );
  const x = runs.map(({ values: row }) => [
    1,
    ...coded.flatMap(({ name, values }) => {
      const held = row.get(name);
      const at = values.findIndex((value) => value === held);
      const reference = values.length - 1;
      return values
        .slice(0, reference)
        .map((_, column) => (at === reference ? -1 : at === column ? 1 : 0));
    }),
  ]);
  const fit = fitModel(
    x,
    runs.map(({ value }) => value),
    branch,
    factorOf,
  );

  const estimate = (value: number, standardError: number): Estimate => {
    const { low, high } = fit.interval(value, standardError, level);
    return { estimate: value, standardError, interval: { low, high } };
  };
  let column = 1;
  const factors = coded.map(({ name, values }) => {
    const first = column;
    const reference = values.length - 1;
    column += reference;
    const columns = Array.from({ length: reference }, (_, at) => first + at);
    const levels = values.slice(0, reference).map((value, at) => ({
      value,
      effect: estimate(
        nth(fit.coefficients, first + at),
        nth(fit.standardErrors, first + at),
      ),
    }));
    // The reference level's effect is −Σ of the others; its variance is 1ᵀCᵢ1, the sum of the factor's
    // block of the covariance.
    const sum = columns.reduce(
      (total, at) => total + nth(fit.coefficients, at),
      0,
    );
    const variance = columns.reduce(
      (total, row) =>
        total +
        columns.reduce(
          (inner, at) => inner + nth(nth(fit.covariance, row), at),
          0,
        ),
      0,
    );
    return {
      name,
      levels: [
        ...levels,
        {
          value: nth(values, reference),
          effect: estimate(-sum, Math.sqrt(variance)),
        },
      ],
    };
  });
  return {
    branch,
    mean: estimate(nth(fit.coefficients, 0), nth(fit.standardErrors, 0)),
    factors,
    residualDf: fit.residualDf,
  };
}

function fitModel(
  x: readonly (readonly number[])[],
  y: readonly number[],
  branch: Readonly<Record<string, Scalar>>,
  factorOf: readonly string[],
): LeastSquares {
  try {
    return new LeastSquares(x, y);
  } catch (error) {
    if (error instanceof RankDeficientError) {
      const aliased = [
        ...new Set(
          error.dependentColumns.map((column) => nth(factorOf, column - 1)),
        ),
      ];
      throw new SearchSpaceError(
        `The runs of the branch ${JSON.stringify(branch)} cannot separate the effects of ${quoted(aliased)} from the effects of the factors declared before them; run a design that varies them independently, such as screening.`,
        { cause: error },
      );
    }
    // LeastSquares refuses fewer rows than columns, and as many rows as columns, which leave the fit no
    // residual degrees of freedom to estimate the standard errors.
    const parameters = nth(x, 0).length;
    if (error instanceof RangeError && x.length <= parameters)
      throw new RangeError(
        x.length === parameters
          ? `The ${x.length} runs of the branch ${JSON.stringify(branch)} estimate its ${parameters} parameters exactly and leave no residual degrees of freedom; replicate the design to estimate the standard errors.`
          : `The ${x.length} runs of the branch ${JSON.stringify(branch)} are fewer than its ${parameters} parameters; run at least ${parameters} configurations, such as a screening design, and replicate the design to estimate the standard errors.`,
        { cause: error },
      );
    throw error;
  }
}
