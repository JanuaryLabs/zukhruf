import {
  type Configuration,
  type Factors,
  type Level,
  type Range,
  type Scalar,
  type SearchSpace,
  SearchSpaceError,
  Steps,
  isContinuous,
  isRange,
} from '../space.ts';
import { grid } from './grid.ts';

/** A seeded source of random numbers, such as `@zukhruf/random`'s `Generator` (ADR 0006). */
export interface Random {
  /** `size` integers in `[low, high)`. */
  integers(low: number, high: number, size: number): number[];
  /** `size` floats in `[0, 1)`. */
  random(size: number): number[];
}

// Draws in a row that add no configuration before a sample changes how it fills (ADR 0006).
const PATIENCE = 1_000;

// The largest grid a stalled sample lists to fill from. Measured 2026-12-15 on Node 26.14: listing a
// grid with contains() costs 0.6 µs an index when bans make most indices holes (1e6 indices, 1e4
// legal: 0.6 s) and 7.4 to 8.3 µs an index when every index is legal and hashed (1e6 indices: 7.3 to
// 8.3 s). 200,000 indices list in at most about 1.7 s.
const LISTABLE = 200_000;

const count = (value: number | bigint) => value.toLocaleString('en-US');

// A range on a log scale is drawn evenly in its logarithm. An int range is widened by half a step on
// each side and the draw rounded, as Optuna's IntDistribution(log=True) does (optuna/_transform.py):
// each integer owns the half step on either side of it, the end values included.
function drawLog(range: Range, random: Random): number {
  const [low, high] =
    range.type === 'int'
      ? [range.low - 0.5, range.high + 0.5]
      : [range.low, range.high];
  const [unit] = random.random(1);
  const drawn = Math.exp(
    Math.log(low) + unit! * (Math.log(high) - Math.log(low)),
  );
  const value = range.type === 'int' ? Math.round(drawn) : drawn;
  // exp(log(x)) can land an ulp outside [low, high], which contains() would reject.
  return Math.min(range.high, Math.max(range.low, value));
}

// A range is drawn evenly over its values, or evenly in [low, high], on the log scale when it has one.
function drawRange(range: Range, random: Random): number {
  if ('log' in range) return drawLog(range, random);
  if (!isContinuous(range)) {
    const steps = new Steps(range);
    const [step] = random.integers(0, Number(steps.size), 1);
    return steps.valueAt(step!);
  }
  const [unit] = random.random(1);
  return range.low + unit! * (range.high - range.low);
}

// The levels of a factor that a draw chooses among.
type Choices = (levels: readonly Level[]) => readonly Level[];

const everyLevel: Choices = (levels) => levels;

const holdsContinuous = (factors: Factors): boolean =>
  Object.values(factors).some((factor) =>
    isRange(factor)
      ? isContinuous(factor)
      : factor.some(
          (level) =>
            level.factors !== undefined && holdsContinuous(level.factors),
        ),
  );

// The levels whose branch holds a continuous range, where a factor has some; every level elsewhere.
function continuousLevels(): Choices {
  const choices = new Map<readonly Level[], readonly Level[]>();
  return (levels) => {
    let chosen = choices.get(levels);
    if (chosen === undefined) {
      const holding = levels.filter(
        (level) =>
          level.factors !== undefined && holdsContinuous(level.factors),
      );
      chosen = holding.length > 0 ? holding : levels;
      choices.set(levels, chosen);
    }
    return chosen;
  };
}

// Branch-uniform: each factor's level with equal chance among its choices, then the factors of the chosen level.
function draw(
  factors: Factors,
  random: Random,
  choices: Choices,
  into: Record<string, Scalar>,
): void {
  for (const [name, factor] of Object.entries(factors)) {
    if (isRange(factor)) {
      into[name] = drawRange(factor, random);
      continue;
    }
    const levels = choices(factor);
    const [index] = random.integers(0, levels.length, 1);
    const level = levels[index!]!;
    into[name] = level.value;
    if (level.factors) draw(level.factors, random, choices, into);
  }
}

// Draws until `chosen` holds n configurations or PATIENCE draws in a row add none.
function drawInto<F extends Factors>(
  space: SearchSpace<F>,
  n: number,
  random: Random,
  choices: Choices,
  chosen: Map<string, Configuration<F>>,
): void {
  for (let misses = 0; chosen.size < n && misses < PATIENCE;) {
    const values: Record<string, Scalar> = {};
    draw(space.factors, random, choices, values);
    const configuration = space.contains(values)
      ? space.configuration(values)
      : undefined;
    if (!configuration || chosen.has(configuration.id)) misses++;
    else {
      chosen.set(configuration.id, configuration);
      misses = 0;
    }
  }
}

function shuffle<T>(items: T[], random: Random): void {
  for (let last = items.length - 1; last >= 1; last--) {
    const [other] = random.integers(0, last + 1, 1);
    [items[last], items[other!]] = [items[other!]!, items[last]!];
  }
}

/**
 * `n` distinct configurations drawn at random; the whole legal space, in a random order, when `n` is at
 * least its size. A `SearchSpaceError` when the draws stop adding configurations and the space cannot
 * give the rest: a grid of more than LISTABLE indices, or bans that reject the draws from the continuous ranges.
 */
export function sample<const F extends Factors>(
  space: SearchSpace<F>,
  n: number,
  random: Random,
): Configuration<F>[] {
  if (!Number.isInteger(n) || n < 1)
    throw new RangeError(
      `A sample holds a positive whole number of configurations, not ${n}.`,
    );
  const chosen = new Map<string, Configuration<F>>();
  drawInto(space, n, random, everyLevel, chosen);
  if (chosen.size === n) return [...chosen.values()];
  const bans =
    space.bans.length === 0
      ? ''
      : ` Bans: ${space.bans.map((ban) => `"${ban.source}"`).join(', ')}.`;
  if (space.size.kind === 'infinite') {
    // Only a continuous range gives new configurations without end, so draw its branches alone.
    drawInto(space, n, random, continuousLevels(), chosen);
    if (chosen.size === n) return [...chosen.values()];
    throw new SearchSpaceError(
      space.bans.length === 0
        ? `${chosen.size} of ${n} configurations: ${count(PATIENCE)} draws in a row from the continuous ranges added none.`
        : `${chosen.size} of ${n} configurations: the bans reject the draws from the continuous ranges.${bans}`,
    );
  }
  if (space.size.count > BigInt(LISTABLE))
    throw new SearchSpaceError(
      `${chosen.size} of ${n} configurations after ${count(PATIENCE)} draws in a row added none; the grid of ${count(space.size.count)} is too large to list.${bans}`,
    );
  const rest = [...grid(space)].filter(
    (configuration) => !chosen.has(configuration.id),
  );
  shuffle(rest, random);
  return [...chosen.values(), ...rest.slice(0, n - chosen.size)];
}
