import type { Factors, Range, Scalar } from '../space.ts';
import { isRange } from '../space.ts';

type Fixed = {
  readonly kind: 'fixed';
  readonly name: string;
  readonly value: Scalar;
};
type Free = {
  readonly kind: 'levels';
  readonly name: string;
  readonly values: readonly Scalar[];
};
type Ranged = {
  readonly kind: 'range';
  readonly name: string;
  readonly range: Range;
};

/** A factor of a branch: fixed at one level, or free over its levels or its range. */
export type Slot = Fixed | Free | Ranged;

/**
 * The branches of `factors` in grid order (ADR 0004): the first factor varies slowest, and a level's own
 * factors come right after it. A range is always free.
 * - `'owners'` fixes only the factors whose levels own factors, one branch per level; the other factors of
 *   levels are free, so each branch is a flat full factorial.
 * - `'levels'` fixes every factor of levels, so each branch is one combination of levels over its ranges.
 */
export function branches(factors: Factors, fix: 'owners'): (readonly Slot[])[];
export function branches(
  factors: Factors,
  fix: 'levels',
): (readonly (Fixed | Ranged)[])[];
export function branches(
  factors: Factors,
  fix: 'owners' | 'levels',
): (readonly Slot[])[] {
  return split(factors, fix);
}

function split(
  factors: Factors,
  fix: 'owners' | 'levels',
): (readonly Slot[])[] {
  let result: (readonly Slot[])[] = [[]];
  for (const [name, factor] of Object.entries(factors)) {
    const alternatives: (readonly Slot[])[] = isRange(factor)
      ? [[{ kind: 'range', name, range: factor }]]
      : fix === 'levels' || factor.some((level) => level.factors)
        ? factor.flatMap((level) =>
            (level.factors ? split(level.factors, fix) : [[]]).map(
              (rest): readonly Slot[] => [
                { kind: 'fixed', name, value: level.value },
                ...rest,
              ],
            ),
          )
        : [
            [
              {
                kind: 'levels',
                name,
                values: factor.map(({ value }) => value),
              },
            ],
          ];
    result = result.flatMap((prefix) =>
      alternatives.map((alternative) => [...prefix, ...alternative]),
    );
  }
  return result;
}
