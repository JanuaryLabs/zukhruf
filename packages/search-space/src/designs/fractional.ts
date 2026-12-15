import {
  type Configuration,
  type FactorNode,
  type Factors,
  type Scalar,
  type SearchSpace,
  compiledTree,
} from '../space.ts';
import { ReductionTooLargeError, gsd } from './gsd.ts';

// A factor of a branch in grid order: fixed at the level the branch chose, or free over its values.
type Slot =
  | { readonly kind: 'fixed'; readonly name: string; readonly value: Scalar }
  | {
      readonly kind: 'free';
      readonly name: string;
      readonly values: readonly Scalar[];
    };

// A branch: one level chosen for every factor that owns factors; the rest is a flat full factorial.
type Branch = readonly Slot[];

const ownsFactors = (factor: FactorNode) =>
  factor.kind === 'levels' &&
  factor.levels.some((level) => level.factors.length > 0);

// The branches of a list of factors, in grid order: the first factor varies slowest (ADR 0004).
function splitIntoBranches(factors: readonly FactorNode[]): Branch[] {
  return factors.reduce<Branch[]>(
    (prefixes, factor) =>
      prefixes.flatMap((prefix) =>
        branchesUnder(factor).map((slots) => [...prefix, ...slots]),
      ),
    [[]],
  );
}

function branchesUnder(factor: FactorNode): Branch[] {
  if (factor.kind === 'steps')
    return [
      [
        {
          kind: 'free',
          name: factor.name,
          values: Array.from({ length: Number(factor.size) }, (_, step) =>
            factor.valueAt(step),
          ),
        },
      ],
    ];
  if (!ownsFactors(factor))
    return [
      [
        {
          kind: 'free',
          name: factor.name,
          values: factor.levels.map((level) => level.value),
        },
      ],
    ];
  return factor.levels.flatMap((level) =>
    splitIntoBranches(level.factors).map((slots) => [
      { kind: 'fixed', name: factor.name, value: level.value } as const,
      ...slots,
    ]),
  );
}

// Every row of level indices of a flat full factorial, the last factor fastest.
const fullFactorial = (counts: readonly number[]): number[][] =>
  counts.reduce<number[][]>(
    (rows, count) =>
      rows.flatMap((row) =>
        Array.from({ length: count }, (_, level) => [...row, level]),
      ),
    [[]],
  );

// pyDOE3 builds every complementary design and fails when one is empty; the first is never empty,
// but the port keeps pyDOE3's failure, so a branch too small to reduce is taken whole.
function subsetRows(counts: readonly number[], reduction: number): number[][] {
  const gridSize = counts.reduce((product, count) => product * count, 1);
  if (counts.length < 2 || gridSize < reduction) return fullFactorial(counts);
  try {
    return gsd(counts, reduction)[0]!;
  } catch (error) {
    if (error instanceof ReductionTooLargeError) return fullFactorial(counts);
    throw error;
  }
}

export type FractionalOptions = {
  readonly reduction: number; // a whole number of at least 2
};

/**
 * A generalized subset design (ADR 0011): in each branch, pyDOE3's first GSD subset of the branch's
 * flat full factorial, so each level appears equally often inside its branch when `reduction`
 * divides its count. A branch smaller than `reduction` is taken whole; a configuration a ban
 * refuses is dropped. Branches come in grid order, then rows in GSD order.
 */
export function fractional<const F extends Factors>(
  space: SearchSpace<F>,
  options: FractionalOptions,
): Configuration<F>[] {
  const { reduction } = options;
  if (!Number.isInteger(reduction) || reduction < 2)
    throw new RangeError(
      `reduction is a whole number of at least 2, not ${reduction}.`,
    );
  const { factors } = compiledTree(space);
  return splitIntoBranches(factors).flatMap((branch) => {
    const free = branch.filter((slot) => slot.kind === 'free');
    return subsetRows(
      free.map((slot) => slot.values.length),
      reduction,
    ).flatMap((row) => {
      const values: Record<string, Scalar> = {};
      let column = 0;
      for (const slot of branch)
        values[slot.name] =
          slot.kind === 'fixed' ? slot.value : slot.values[row[column++]!]!;
      return space.contains(values) ? [space.configuration(values)] : [];
    });
  });
}
