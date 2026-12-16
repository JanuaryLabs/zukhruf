import {
  type Configuration,
  type Factors,
  type Scalar,
  type SearchSpace,
  Steps,
  compiledTree,
  isContinuous,
} from '../space.ts';
import { branches } from './branches.ts';
import { ReductionTooLargeError, gsd } from './gsd.ts';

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
  compiledTree(space); // refuses a continuous range, which has no grid
  // A branch fixes only the factors that own factors; every other factor is free.
  return branches(space.factors, 'owners').flatMap((branch) => {
    const free = branch.flatMap((slot): (readonly Scalar[])[] => {
      if (slot.kind === 'fixed') return [];
      if (slot.kind === 'levels') return [slot.values];
      if (isContinuous(slot.range))
        throw new TypeError(
          'compiledTree refuses a space with a continuous range.',
        );
      return [new Steps(slot.range).values()];
    });
    return subsetRows(
      free.map((values) => values.length),
      reduction,
    ).flatMap((row) => {
      const values: Record<string, Scalar> = {};
      let column = 0;
      for (const slot of branch)
        values[slot.name] =
          slot.kind === 'fixed' ? slot.value : free[column]![row[column++]!]!;
      return space.contains(values) ? [space.configuration(values)] : [];
    });
  });
}
