import { nth } from '../nth.ts';
import {
  Configuration,
  type FactorNode,
  type Factors,
  type Scalar,
  type SearchSpace,
  SearchSpaceError,
  type Size,
  compiledTree,
  whyRefused,
} from '../space.ts';

/** The full factorial design: every configuration of a finite space, in index order (ADRs 0004, 0006). */
export interface Grid<F extends Factors> extends Iterable<Configuration<F>> {
  /** The index range of `at(i)`: 0 to `length − 1`, holes included. */
  readonly length: number;
  readonly size: Exclude<Size, { kind: 'infinite' }>;
  /** The configuration at `index`; a `RangeError` outside the range or on a hole. */
  at(index: number): Configuration<F>;
}

// Mixed-radix decoding, last factor fastest (ADR 0004); keys come out in declaration order. Each size
// is at most the grid's length, which grid() checked is a safe integer, so it decodes in numbers.
function decode(
  factors: readonly FactorNode[],
  index: number,
  into: Record<string, Scalar>,
): void {
  const digits = new Array<number>(factors.length);
  let rest = index;
  for (let position = factors.length - 1; position >= 0; position--) {
    const radix = Number(nth(factors, position).size);
    digits[position] = rest % radix;
    rest = Math.floor(rest / radix);
  }
  factors.forEach((factor, position) => {
    let digit = nth(digits, position);
    if (factor.kind === 'steps') {
      into[factor.name] = factor.valueAt(digit);
      return;
    }
    for (const level of factor.levels) {
      const size = Number(level.size);
      if (digit < size) {
        into[factor.name] = level.value;
        decode(level.factors, digit, into);
        return;
      }
      digit -= size;
    }
  });
}

/**
 * The grid of a finite space, decoded by index without listing it. A `SearchSpaceError` when the space
 * holds more configurations than a number indexes exactly.
 */
export function grid<const F extends Factors>(space: SearchSpace<F>): Grid<F> {
  const { factors, size } = compiledTree(space);
  if (size.count > BigInt(Number.MAX_SAFE_INTEGER))
    throw new SearchSpaceError(
      `The space holds ${size.count} configurations, more than a grid can index: an index is a number, exact up to ${Number.MAX_SAFE_INTEGER}.`,
    );
  const length = Number(size.count);
  const valuesAt = (index: number) => {
    const values: Record<string, Scalar> = {};
    decode(factors, index, values);
    return values;
  };
  return {
    length,
    size,
    at(index) {
      if (!Number.isInteger(index) || index < 0 || index >= length)
        throw new RangeError(
          `The index ${index} is outside the grid of ${length} configurations (0 to ${length - 1}).`,
        );
      const values = valuesAt(index);
      // A hole is an index whose values the space does not contain; bans make them (ADR 0008).
      if (!space.contains(values))
        throw new RangeError(
          `The index ${index} is a hole in the grid: ${String(whyRefused(space, values))}.`,
        );
      return new Configuration<F>(values);
    },
    *[Symbol.iterator]() {
      for (let index = 0; index < length; index++) {
        const values = valuesAt(index);
        if (space.contains(values)) yield new Configuration<F>(values);
      }
    },
  };
}
