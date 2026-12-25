export type PairedPermutationResult = {
  readonly statistic: number;
  readonly p: number;
  // The smallest p this test could give for these pairs, whatever their
  // arrangement. Exact: the p of the most extreme value of the null
  // distribution, which every arrangement of the pairs shares, so ties at the
  // extreme (a pair of equal values) raise it above 2 / 2^n. Drawn: the p of
  // an observed value beyond every drawn value, 2 / (kept + 1), capped at 1.
  readonly smallestP: number;
  readonly nullDistribution: readonly number[];
};

// scipy.stats.permutation_test with permutation_type='samples' and
// alternative='two-sided', for two samples paired by index. A resample swaps
// x[i] and y[i] for each pair i, or keeps them. When 2^n swap patterns are at
// most nResamples, the null distribution is every pattern, in the order of
// scipy's itertools.product, and the generator gives nothing. Else each
// resample draws randomIndex(2) for each pair, in order, resample by
// resample, and 1 swaps the pair.
export class PairedPermutation {
  readonly #nResamples: number;
  readonly #randomIndex: (n: number) => number;

  constructor({
    nResamples,
    randomIndex,
  }: {
    readonly nResamples: number;
    readonly randomIndex: (n: number) => number;
  }) {
    if (
      !(Number.isInteger(nResamples) && nResamples > 0) &&
      nResamples !== Number.POSITIVE_INFINITY
    )
      throw new RangeError(
        `nResamples is a positive whole number or Infinity, not ${nResamples}`,
      );
    this.#nResamples = nResamples;
    this.#randomIndex = randomIndex;
  }

  // The observed statistic, its two-sided p and the null distribution. A
  // resample whose statistic is undefined is left out of the null
  // distribution and of the count that divides, as IidBootstrap leaves it out.
  // scipy keeps a NaN there, which is never as extreme as the observed value
  // but still counts in n_resamples.
  test<T>(
    x: readonly T[],
    y: readonly T[],
    statistic: (x: readonly T[], y: readonly T[]) => number,
  ): PairedPermutationResult;
  test<T>(
    x: readonly T[],
    y: readonly T[],
    statistic: (x: readonly T[], y: readonly T[]) => number | undefined,
  ): PairedPermutationResult | undefined;
  test<T>(
    x: readonly T[],
    y: readonly T[],
    statistic: (x: readonly T[], y: readonly T[]) => number | undefined,
  ): PairedPermutationResult | undefined {
    if (x.length !== y.length)
      throw new RangeError(
        `x and y are paired, so they have the same length, not ${x.length} and ${y.length}`,
      );
    if (x.length < 2)
      throw new RangeError(
        `A paired permutation test needs at least two pairs, not ${x.length}`,
      );
    const observed = statistic(x, y);
    if (observed === undefined) return undefined;
    // y.slice keeps the pair typed T, where y[i] would be T | undefined.
    const pairs = x.flatMap((first, i) =>
      y.slice(i, i + 1).map((second) => [first, second] as const),
    );
    const exact = 2 ** x.length <= this.#nResamples;
    const nullDistribution: number[] = [];
    for (const swapped of exact
      ? everyPattern(x.length)
      : this.#randomPatterns(x.length)) {
      const value = statistic(
        pairs.map(([first, second], i) => (swapped[i] ? second : first)),
        pairs.map(([first, second], i) => (swapped[i] ? first : second)),
      );
      if (value !== undefined) nullDistribution.push(value);
    }
    if (nullDistribution.length === 0) return undefined;
    // scipy/stats/_resampling.py of scipy 1.18.0, lines 2118-2150: the
    // observed statistic counts as one resample only when the patterns are
    // drawn, and the null distribution holds values within 100 eps of the
    // observed one that are equal to it in exact arithmetic.
    const adjustment = exact ? 0 : 1;
    const share = (extreme: (value: number) => boolean) =>
      (nullDistribution.filter(extreme).length + adjustment) /
      (nullDistribution.length + adjustment);
    const twoSidedP = (value: number) => {
      const gamma = Math.abs(Number.EPSILON * 100 * value);
      const less = share((other) => other <= value + gamma);
      const greater = share((other) => other >= value - gamma);
      return Number.isNaN(value)
        ? Number.NaN
        : Math.min(Math.min(less, greater) * 2, 1);
    };
    return {
      statistic: observed,
      p: twoSidedP(observed),
      smallestP: exact
        ? smallestExactP(nullDistribution, twoSidedP)
        : Math.min(2 / (nullDistribution.length + 1), 1),
      nullDistribution,
    };
  }

  *#randomPatterns(n: number): Generator<readonly boolean[]> {
    for (let resample = 0; resample < this.#nResamples; resample++)
      yield Array.from({ length: n }, () => this.#swaps());
  }

  #swaps(): boolean {
    const index = this.#randomIndex(2);
    if (index !== 0 && index !== 1)
      throw new RangeError(`A random index is from 0 to 1, not ${index}`);
    return index === 1;
  }
}

// Swapping the pairs of an arrangement maps the 2^n patterns onto themselves,
// so every arrangement of the pairs has this null distribution, and its
// observed value is one of the values in it. p falls as the observed value
// moves out, so the smallest p is at the highest or the lowest value. A NaN
// value is never an extreme; with no other value the smallest p is NaN.
function smallestExactP(
  nullDistribution: readonly number[],
  twoSidedP: (value: number) => number,
): number {
  const numbers = nullDistribution.filter((value) => !Number.isNaN(value));
  const [first] = numbers;
  if (first === undefined) return Number.NaN;
  let highest = first;
  let lowest = first;
  for (const value of numbers) {
    if (value > highest) highest = value;
    if (value < lowest) lowest = value;
  }
  return Math.min(twoSidedP(highest), twoSidedP(lowest));
}

// Every swap pattern of n pairs, the last pair changing fastest, from no swap
// to every swap: the order of itertools.product over permutations([0, 1]).
function* everyPattern(n: number): Generator<readonly boolean[]> {
  const swapped = Array.from({ length: n }, () => false);
  for (;;) {
    yield [...swapped];
    const last = swapped.lastIndexOf(false);
    if (last === -1) return;
    swapped.fill(false, last + 1);
    swapped[last] = true;
  }
}
