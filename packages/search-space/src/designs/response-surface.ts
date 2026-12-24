import { nth } from '../nth.ts';
import {
  type Configuration,
  type Factors,
  type Range,
  type Scalar,
  type SearchSpace,
  SearchSpaceError,
  Steps,
  isContinuous,
} from '../space.ts';
import { branches } from './branches.ts';
import { fullFactorial } from './full-factorial.ts';

type Coded = -1 | 0 | 1;

// The 2^k ±1 points, the last factor fastest, as pyDOE3's ff2n: level 0 is −1 and level 1 is +1.
const corners = (k: number): Coded[][] =>
  fullFactorial(new Array<number>(k).fill(2)).map((row) =>
    row.map((level) => (level === 0 ? -1 : 1)),
  );

const centre = (k: number): Coded[] => new Array<Coded>(k).fill(0);

// Corners, then the face centres (−1 then +1 of each factor, as pyDOE3's star), then the centre.
function faceCentered(k: number): Coded[][] {
  const faces = Array.from({ length: k }, (_, factor) =>
    ([-1, 1] as const).map((code) => centre(k).with(factor, code)),
  ).flat();
  return [...corners(k), ...faces, centre(k)];
}

// For each pair of factors in declaration order, its four ±1 corners with the others at 0, as
// pyDOE3's bbdesign; then the centre.
function boxBehnken(k: number): Coded[][] {
  const points: Coded[][] = [];
  for (let first = 0; first < k - 1; first++)
    for (let second = first + 1; second < k; second++)
      for (const corner of corners(2))
        points.push(
          centre(k).with(first, nth(corner, 0)).with(second, nth(corner, 1)),
        );
  return [...points, centre(k)];
}

// The value of a coded point: −1 is low, +1 is high and 0 the middle on the range's own scale. A
// finite range's middle takes its nearest step, so an int range takes an integer; a middle halfway
// between two steps takes the one above, counted in steps so float error cannot pick the side.
function natural(range: Range, code: Coded): number {
  if (code === -1) return range.low;
  if (code === 1) return range.high;
  if ('log' in range) {
    const middle = Math.sqrt(range.low) * Math.sqrt(range.high);
    return isContinuous(range) ? middle : new Steps(range).nearest(middle);
  }
  if (isContinuous(range)) return (range.low + range.high) / 2;
  const steps = new Steps(range);
  return steps.valueAt(Number(steps.size / 2n));
}

const DESIGNS = {
  'face-centered': faceCentered,
  'box-behnken': boxBehnken,
} as const;

/** The response-surface design to build (ADR 0012). */
export type ResponseSurfaceOptions = {
  readonly design: 'face-centered' | 'box-behnken';
};

/**
 * A response-surface design over the range factors (ADR 0012): `'face-centered'` runs the corners,
 * the face centres and the centre; `'box-behnken'` runs the ±1 corners of each pair of ranges with
 * the others at their middle, and the centre. Every other factor is crossed: the design runs once
 * per combination of levels, in grid order. A point a ban rejects is dropped, and points that snap
 * to one configuration are kept once.
 */
export function responseSurface<const F extends Factors>(
  space: SearchSpace<F>,
  options: ResponseSurfaceOptions,
): Configuration<F>[] {
  const chosen = new Map<string, Configuration<F>>();
  // Every factor of levels is fixed, so a branch is one combination of levels over its ranges.
  for (const combination of branches(space.factors, 'levels')) {
    const ranges = combination.filter((slot) => slot.kind === 'range');
    const named = () =>
      JSON.stringify(
        Object.fromEntries(
          combination.flatMap((slot) =>
            slot.kind === 'fixed' ? [[slot.name, slot.value]] : [],
          ),
        ),
      );
    if (ranges.length === 0)
      throw new SearchSpaceError(
        `The combination ${named()} has no range factor; a response surface varies ranges.`,
      );
    if (options.design === 'box-behnken' && ranges.length < 3)
      throw new SearchSpaceError(
        `The combination ${named()} has ${ranges.length} range factors (${ranges.map((slot) => `"${slot.name}"`).join(' and ')}); a Box-Behnken design needs at least 3.`,
      );
    for (const point of DESIGNS[options.design](ranges.length)) {
      const values: Record<string, Scalar> = {};
      let range = 0;
      for (const slot of combination)
        values[slot.name] =
          slot.kind === 'fixed'
            ? slot.value
            : natural(slot.range, nth(point, range++));
      if (!space.contains(values)) continue;
      const configuration = space.configuration(values);
      if (!chosen.has(configuration.id))
        chosen.set(configuration.id, configuration);
    }
  }
  return [...chosen.values()];
}
