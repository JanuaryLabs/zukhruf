import type { MultipleTestCorrection } from './multiple-test-correction.ts';

// The tolerance of R's all.equal, sqrt(.Machine$double.eps) = 2^-26, about
// 1.49e-8. graph_create of graphicalMCP 0.3.1 takes a weight, a transition or
// a sum that all.equal finds equal to 0 or 1, so a graph that it takes is
// taken here. all.equal of a target 0 or 1 and one value x is |x − target|
// <= 2^-26 (R 4.5.3, all.equal.numeric).
const TOLERANCE = 2 ** -26;

function near(value: number, target: number): boolean {
  return Math.abs(value - target) <= TOLERANCE;
}

function outOfUnit(value: number): boolean {
  return !(value >= 0 && value <= 1) && !near(value, 0) && !near(value, 1);
}

function above1(sum: number): boolean {
  return sum > 1 && !near(sum, 1);
}

// The sequentially rejective graphical procedure of Bretz, Maurer, Brannath
// and Posch (2009), with weighted Bonferroni tests: graph_test_shortcut of R's
// graphicalMCP 0.3.1 (ADR 0004). weights[i] is the share of alpha that
// hypothesis i holds at the start. transitions[i][j] is the share of the
// weight of hypothesis i that goes to hypothesis j when i is rejected. The
// constructor checks the graph as graph_create checks it and keeps a copy.
export class GraphicalBonferroni implements MultipleTestCorrection {
  readonly #weights: readonly number[];
  readonly #transitions: readonly (readonly number[])[];

  constructor(graph: {
    readonly weights: readonly number[];
    readonly transitions: readonly (readonly number[])[];
  }) {
    const weights = [...graph.weights];
    const transitions = graph.transitions.map((row) => [...row]);
    const n = weights.length;
    if (n === 0) throw new RangeError('A graph needs at least one hypothesis');
    if (transitions.length !== n)
      throw new RangeError(
        `A graph of ${n} weights needs ${n} rows of transitions, not ${transitions.length}`,
      );
    for (const [from, row] of transitions.entries())
      if (row.length !== n)
        throw new RangeError(
          `Row ${from + 1} of the transitions has ${row.length} values, not ${n}`,
        );
    for (const [hypothesis, weight] of weights.entries())
      if (outOfUnit(weight))
        throw new RangeError(
          `A weight is from 0 to 1, not ${weight} (hypothesis ${hypothesis + 1})`,
        );
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    if (above1(total))
      throw new RangeError(
        `The weights of a graph sum to at most 1, not ${total}`,
      );
    for (const [from, row] of transitions.entries())
      for (const [to, transition] of row.entries())
        if (outOfUnit(transition))
          throw new RangeError(
            `A transition is from 0 to 1, not ${transition} (from hypothesis ${from + 1} to hypothesis ${to + 1})`,
          );
    for (const [hypothesis, row] of transitions.entries()) {
      const itself = row[hypothesis] ?? 0;
      if (!near(itself, 0))
        throw new RangeError(
          `A hypothesis passes no weight to itself, not ${itself} (hypothesis ${hypothesis + 1})`,
        );
    }
    for (const [from, row] of transitions.entries()) {
      const sum = row.reduce((total, transition) => total + transition, 0);
      if (above1(sum))
        throw new RangeError(
          `The transitions from hypothesis ${from + 1} sum to at most 1, not ${sum}`,
        );
    }
    this.#weights = weights;
    this.#transitions = transitions;
  }

  // The adjusted p-value of each hypothesis, in the order of the weights
  // (Bretz et al. 2011): the smallest alpha at which the procedure rejects
  // it. The sweep takes, among the hypotheses left, the one with the smallest
  // p / w, the first one on a tie (R's which.min). Its adjusted p-value is the
  // largest p / w met so far, capped at 1. The sweep then deletes it and
  // updates the graph. A hypothesis whose weight is 0 has p / w = Infinity,
  // also when p is 0, so its adjusted p-value is 1 until it gets weight.
  adjust(pValues: readonly number[]): number[] {
    return this.#sweep(pValues).adjusted.map((p) => Math.min(p, 1));
  }

  // The decision of graph_test_shortcut of graphicalMCP 0.3.1 at the level
  // alpha, in the order of the weights: the adjusted p-values, as adjust gives
  // them, and whether each hypothesis is rejected. A hypothesis is rejected
  // when its adjusted p-value before the cap at 1, rounded to 10 decimals, is
  // at most alpha (graph_test_shortcut.R:162). The sweep carries weight over
  // edges such as 1/3 in doubles, so an adjusted p-value that is alpha in
  // theory can come out a few ulps above it, and it is still rejected
  // (graphicalMCP, graph_test_closure.R:315-319; ADR 0004). alpha is checked
  // as graphicalMCP checks it: from 0 to 1, after the p-values.
  //
  // levels[i] is the local level of hypothesis i, as simConfint of gMCP 0.8-17
  // takes it for its simultaneous confidence intervals (Strassburger and Bretz
  // 2008; ADR 0007): alpha times the weight of i in the graph after the
  // rejected hypotheses leave it, or in the first graph when every hypothesis
  // is rejected. A rejected hypothesis has left the graph, so its level is 0
  // unless all are rejected. The rejected hypotheses leave in the order of the
  // sweep; gMCP takes them in its own order, so a level can differ from
  // gMCP's in its last bits.
  test(
    pValues: readonly number[],
    { alpha }: { readonly alpha: number },
  ): { adjusted: number[]; rejected: boolean[]; levels: number[] } {
    const { adjusted: uncapped, order } = this.#sweep(pValues);
    if (!(alpha >= 0 && alpha <= 1))
      throw new RangeError(`Alpha is from 0 to 1, not ${alpha}`);
    const rejected = uncapped.map((p) => roundTo10Decimals(p) <= alpha);
    let weights = this.#weights;
    let transitions = this.#transitions;
    const leaving = rejected.every(Boolean)
      ? []
      : order.filter((hypothesis) => rejected[hypothesis]);
    for (const hypothesis of leaving)
      [weights, transitions] = deleted(weights, transitions, hypothesis);
    return {
      adjusted: uncapped.map((p) => Math.min(p, 1)),
      rejected,
      levels: weights.map((weight) => weight * alpha),
    };
  }

  // The uncapped adjusted p-value of each hypothesis, and the hypotheses in
  // the order that the sweep deletes them.
  #sweep(pValues: readonly number[]): { adjusted: number[]; order: number[] } {
    const n = this.#weights.length;
    if (pValues.length !== n)
      throw new RangeError(
        `A graph of ${n} hypotheses adjusts ${n} p-values, not ${pValues.length}`,
      );
    for (const [hypothesis, p] of pValues.entries())
      if (!(p >= 0 && p <= 1))
        throw new RangeError(
          `A p-value is from 0 to 1, not ${p} (hypothesis ${hypothesis + 1})`,
        );
    let weights = this.#weights;
    let transitions = this.#transitions;
    const left = new Set(pValues.keys());
    const adjusted: number[] = Array.from({ length: n });
    const order: number[] = [];
    let running = 0;
    while (left.size > 0) {
      let chosen = -1;
      let smallest = Number.POSITIVE_INFINITY;
      for (const hypothesis of left) {
        const weight = weights[hypothesis] ?? 0;
        const ratio =
          weight === 0
            ? Number.POSITIVE_INFINITY
            : (pValues[hypothesis] ?? 1) / weight;
        if (chosen === -1 || ratio < smallest) {
          chosen = hypothesis;
          smallest = ratio;
        }
      }
      running = Math.max(running, smallest);
      adjusted[chosen] = running;
      order.push(chosen);
      left.delete(chosen);
      [weights, transitions] = deleted(weights, transitions, chosen);
    }
    return { adjusted, order };
  }
}

// R's round(x, 10) (R 4.0.0 and later, src/nmath/fround.c) for an x of 0 or
// more: of x * 10^10 rounded down and up, each divided by 10^10, the one
// nearer to x, and the one rounded down when that is even and the two are as
// near. fround returns an x of about 10^5 or more as it is, which this port
// may change in its last digits; such an x is above every alpha either way.
// It is not Math.round(x * 1e10) / 1e10: the double 0.05000000005 rounds to
// 0.05 in R and to 0.0500000001 with Math.round. 10^10 is a double exactly,
// as R_pow_di computes it.
function roundTo10Decimals(x: number): number {
  const scaled = x * 1e10;
  const down = Math.floor(scaled);
  const lower = down / 1e10;
  const upper = Math.ceil(scaled) / 1e10;
  const toUpper = upper - x;
  const toLower = x - lower;
  return toUpper < toLower || (down % 2 === 1 && toUpper === toLower)
    ? upper
    : lower;
}

// The graph after hypothesis j leaves it (Bretz et al. 2009, Algorithm 1),
// with the expressions and the order of graph_update of graphicalMCP 0.3.1:
//   w_l <- w_l + w_j * g_jl
//   g_lm <- (g_lm + g_lj * g_jm) / (1 - g_lj * g_jl), or 0 when l = m or
//           the denominator is 0 or less;
// then w_j, row j and column j become 0. Each value is read from the graph
// before the update.
function deleted(
  weights: readonly number[],
  transitions: readonly (readonly number[])[],
  rejected: number,
): [number[], number[][]] {
  const fromRejected = transitions[rejected] ?? [];
  const rejectedWeight = weights[rejected] ?? 0;
  const nextWeights = weights.map(
    (weight, target) => weight + rejectedWeight * (fromRejected[target] ?? 0),
  );
  const nextTransitions = transitions.map((row, source) => {
    const toRejected = row[rejected] ?? 0;
    const denominator = 1 - toRejected * (fromRejected[source] ?? 0);
    return row.map((transition, target) =>
      source === target || denominator <= 0
        ? 0
        : (transition + toRejected * (fromRejected[target] ?? 0)) / denominator,
    );
  });
  nextWeights[rejected] = 0;
  for (const [source, row] of nextTransitions.entries()) {
    row[rejected] = 0;
    if (source === rejected) row.fill(0);
  }
  return [nextWeights, nextTransitions];
}
