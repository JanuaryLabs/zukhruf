import { sum } from '../sum/sum.ts';
import { ndtr } from './ndtr.ts';

export type KendallTauBResult = {
  readonly statistic: number;
  readonly p: number;
};

// Kendall's tau-b of two lists paired by index, such as the grades of a
// judge and of a person for the same items, and its two-sided p-value:
// scipy.stats.kendalltau(x, y) of SciPy 1.18.0 with its defaults
// (variant="b", method="auto", alternative="two-sided"). The statistic and
// the exact p-value are SciPy's to the last bit; the asymptotic p-value is
// within 4 ULP of SciPy's, as ndtr is.
// tau-b is (concordant - discordant) / sqrt((n0 - n1)(n0 - n2)), where n0 is
// the count of pairs and n1 and n2 the pairs tied in x and in y (Kendall
// 1945). The p-value is exact when no value is tied and n <= 33 or at most
// one pair is out of order (or in order), and asymptotic otherwise, as
// scipy's method="auto" chooses. It is undefined when x or y has one value
// only (every pair tied in it), or with fewer than two pairs, where scipy
// gives NaN (ADR 0008).
export function kendallTauB(
  x: readonly number[],
  y: readonly number[],
): KendallTauBResult | undefined {
  if (x.length !== y.length)
    throw new RangeError(
      `x and y are paired, so they have the same length, not ${x.length} and ${y.length}`,
    );
  for (const [name, values] of [
    ['x', x],
    ['y', y],
  ] as const) {
    const index = values.findIndex((value) => Number.isNaN(value));
    if (index !== -1)
      throw new RangeError(`${name} has NaN at index ${index}, not a value`);
  }
  const n = x.length;
  const pairs = x.flatMap((first, i) =>
    y.slice(i, i + 1).map((second) => ({ x: first, y: second })),
  );
  // Sorted by x, then by y: pairs tied in x come in the order of y, so
  // only pairs out of order in both x and y are inversions of y.
  const byX = pairs.toSorted(
    (a, b) => ascending(a.x, b.x) || ascending(a.y, b.y),
  );
  const xTies = ties(byX.map((pair) => pair.x));
  const yTies = ties(y.toSorted(ascending));
  const jointTies = tiedPairs(runs(byX, (a, b) => a.x === b.x && a.y === b.y));
  const total = (n * (n - 1)) / 2;
  if (xTies.pairs === total || yTies.pairs === total) return undefined;
  const discordant = inversions(byX.map((pair) => pair.y));
  const difference =
    total - xTies.pairs - yTies.pairs + jointTies - 2 * discordant;
  const tau =
    difference /
    Math.sqrt(total - xTies.pairs) /
    Math.sqrt(total - yTies.pairs);
  const statistic = Math.min(1, Math.max(-1, tau));
  const exact =
    xTies.pairs === 0 &&
    yTies.pairs === 0 &&
    (n <= 33 || Math.min(discordant, total - discordant) <= 1);
  const p = exact
    ? exactP(n, total - discordant)
    : asymptoticP(n, difference, xTies, yTies);
  return { statistic, p };
}

type Ties = {
  // The pairs tied in the values, and x0 and x1 of scipy's count_rank_tie:
  // the sums of t(t - 1)(t - 2) and t(t - 1)(2t + 5) over the groups of t
  // tied values, added as floats in NumPy's order and cut to whole numbers.
  readonly pairs: number;
  readonly triples: number;
  readonly spread: number;
};

// count_rank_tie of scipy's _kendalltau, for sorted values.
function ties(sorted: readonly number[]): Ties {
  const groups = runs(sorted, (a, b) => a === b).filter((count) => count > 1);
  return {
    pairs: tiedPairs(groups),
    triples: Math.trunc(sum(groups.map((t) => t * (t - 1) * (t - 2)))),
    spread: Math.trunc(sum(groups.map((t) => t * (t - 1) * (2 * t + 5)))),
  };
}

// The order of two numbers for a sort, with Infinity equal to Infinity.
function ascending(a: number, b: number): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function tiedPairs(groups: readonly number[]): number {
  return groups.reduce((total, t) => total + (t * (t - 1)) / 2, 0);
}

// The length of each run of equal neighbours.
function runs<T>(
  sorted: readonly T[],
  equal: (a: T, b: T) => boolean,
): number[] {
  const lengths: number[] = [];
  for (const [index, value] of sorted.entries()) {
    const before = sorted[index - 1];
    if (index > 0 && before !== undefined && equal(before, value))
      lengths[lengths.length - 1] = (lengths.at(-1) ?? 0) + 1;
    else lengths.push(1);
  }
  return lengths;
}

// The pairs i < j with values[i] > values[j], by merge sort: the discordant
// pairs that scipy's _kendall_dis counts.
function inversions(values: readonly number[]): number {
  if (values.length < 2) return 0;
  const middle = Math.floor(values.length / 2);
  const left = values.slice(0, middle);
  const right = values.slice(middle);
  let count = inversions(left) + inversions(right);
  const leftSorted = left.toSorted(ascending);
  let below = 0;
  for (const value of right.toSorted(ascending)) {
    while (below < leftSorted.length && (leftSorted[below] ?? 0) <= value)
      below++;
    count += leftSorted.length - below;
  }
  return count;
}

// _kendall_p_exact of scipy.stats._mstats_basic, two-sided, for n values
// with no ties and c concordant pairs (Kendall 1970). The way for n >= 171
// with more than one pair out of order (or in order) is left out: scipy's
// method="auto" takes the asymptotic p-value there.
function exactP(n: number, concordant: number): number {
  const c = Math.min(concordant, (n * (n - 1)) / 2 - concordant);
  if (n <= 2) return 1;
  if (c === 0) return n < 171 ? 2 / factorial(n) : 0;
  if (c === 1) return n < 172 ? 2 / factorial(n - 1) : 0;
  if (4 * c === n * (n - 1)) return 1;
  // The count of permutations of j values with each count of inversions up
  // to c, for j from 2 to n, as numpy.cumsum and the subtraction give it.
  let counts = Array.from({ length: c + 1 }, (_, k): number => (k < 2 ? 1 : 0));
  for (let j = 3; j <= n; j++) {
    let running = 0;
    const cumulative = counts.map((value) => (running += value));
    counts = cumulative.map((value, k) =>
      j <= c && k >= j ? value - (cumulative[k - j] ?? 0) : value,
    );
  }
  return Math.min(Math.max((2 * sum(counts)) / factorial(n), 0), 1);
}

// n! rounded once to the nearest float, as Python divides by
// math.factorial(n).
function factorial(n: number): number {
  let product = 1n;
  for (let k = 2n; k <= BigInt(n); k++) product *= k;
  return Number(product);
}

// The asymptotic p-value of scipy's _kendalltau: the difference of
// concordant and discordant pairs is about normal with the variance of
// Kendall (1970) with ties, and p = 2 * ndtr(-|z|). Python multiplies the
// whole numbers exactly and rounds the product once to a float; the factors
// here are whole floats, so one float product rounds the same.
function asymptoticP(n: number, difference: number, x: Ties, y: Ties): number {
  const m = n * (n - 1);
  const variance =
    (m * (2 * n + 5) - x.spread - y.spread) / 18 +
    (2 * x.pairs * y.pairs) / m +
    (x.triples * y.triples) / (9 * m * (n - 2));
  const z = difference / Math.sqrt(variance);
  return 2 * ndtr(-Math.abs(z));
}
