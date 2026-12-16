import {
  type Configuration,
  type Factor,
  type Factors,
  type SearchSpace,
  SearchSpaceError,
  Steps,
  chosen,
  isContinuous,
  isRange,
} from '../space.ts';

// The values of `factors` under the levels they choose, in grid order (ADR 0004). A factor takes its
// value from `from`; a factor `from` does not hold, and every factor a level of `changed` owns, takes
// its first declared level, or its `low` (ADR 0014).
function settle(
  factors: Factors,
  from: ReadonlyMap<string, unknown> | undefined,
  changed: string,
  into: Record<string, unknown>,
): void {
  for (const [name, factor] of Object.entries(factors)) {
    const value = from?.has(name)
      ? from.get(name)
      : isRange(factor)
        ? factor.low
        : factor[0].value;
    into[name] = value;
    if (isRange(factor)) continue;
    const level = factor.find((candidate) => candidate.value === value);
    if (level?.factors)
      settle(level.factors, name === changed ? undefined : from, changed, into);
  }
}

// The other values of `factor`: its other levels in declared order, or the step below and the step
// above `value`, each left out past a bound.
function others(name: string, factor: Factor, value: unknown): unknown[] {
  if (!isRange(factor))
    return factor
      .filter((level) => level.value !== value)
      .map((level) => level.value);
  if (isContinuous(factor))
    throw new SearchSpaceError(
      `The factor "${name}" is a continuous range, which has no next step; give it a step to change it in a neighbourhood.`,
    );
  const steps = new Steps(factor);
  // The configuration is in the space, so the value of a range is a number on its steps.
  const step = steps.index(Number(value));
  return [step - 1, step + 1]
    .filter((other) => other >= 0 && BigInt(other) < steps.size)
    .map((other) => steps.valueAt(other));
}

/**
 * The neighbourhood of `configuration` (ADR 0014): each configuration that changes one of its factors,
 * in grid order. A factor of levels takes each of its other levels; a stepped or `int` range takes the
 * step below and the step above. A level that owns factors starts them at their first level (a range:
 * its `low`). A neighbour a ban rejects is left out, and the configuration itself is not in the result.
 * A `SearchSpaceError` when the configuration is not in the space, or a factor of it is a continuous range.
 */
export function neighbourhood<const F extends Factors>(
  space: SearchSpace<F>,
  configuration: Configuration<F>,
): Configuration<F>[] {
  const centre = new Map<string, unknown>(
    Object.entries(space.configuration(configuration.values).values),
  );
  const factors = new Map<string, Factor>();
  chosen(space.factors, centre, factors);
  const changes = [...factors].map(
    ([name, factor]) => [name, others(name, factor, centre.get(name))] as const,
  );
  const result: Configuration<F>[] = [];
  for (const [name, alternatives] of changes)
    for (const value of alternatives) {
      const values: Record<string, unknown> = {};
      settle(space.factors, new Map(centre).set(name, value), name, values);
      if (space.contains(values)) result.push(space.configuration(values));
    }
  return result;
}
