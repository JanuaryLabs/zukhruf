import type { ConfidenceInterval } from '@zukhruf/statistics';

// The interval of change − baseline of one hypothesis of a family, compatible
// with the graph that decided it (ADR 0019): a two-sided adaptation of
// simConfint of gMCP 0.8-17, the compatible simultaneous confidence intervals
// of Strassburger and Bretz (2008). It targets a joint coverage of 0.95 for
// the intervals of a family, where each marginal 95% interval covers its own
// difference alone. The 2008 theorem proves that coverage for gMCP's
// one-sided form only, not for this adaptation: the graph tests two-sided p
// and reads the direction from the sign, and stepwise procedures do not
// control directional errors in general (Shaffer 1980 proves it for Holm
// under independence; Finner 1999), and the bootstrap cut is not the dual of
// the permutation test that decides. No interval is ±Infinity, which JSON
// cannot hold: an open end is its own variant.
export type SimultaneousInterval = TwoSidedInterval | HalfLineInterval;

// A hypothesis that the graph does not reject.
export type TwoSidedInterval =
  // The percentile interval at the local level α_j > 0 of the hypothesis in
  // the graph, alpha, such as 0.025: its confidence level is 1 − alpha
  // (97.5%). A test whose smallestP is above alpha cannot reject it.
  | {
      readonly bounds: 'both';
      readonly alpha: number;
      readonly low: number;
      readonly high: number;
    }
  // (−∞, ∞): the local level is 0, such as a secondary score behind a
  // closed gate.
  | { readonly bounds: 'none' };

// A hypothesis that the graph rejects, on the side of 0 that change −
// baseline lies on.
export type HalfLineInterval =
  // [0, ∞): change − baseline above 0.
  | { readonly bounds: 'low'; readonly low: 0 }
  // (−∞, 0]: change − baseline below 0.
  | { readonly bounds: 'high'; readonly high: 0 };

// The interval of a hypothesis that the graph does not reject, from its local
// level α_j in the graph (GraphicalBonferroni#test's levels): the bootstrap
// distribution cut at α_j / 2 and 1 − α_j / 2 (cut), with alpha α_j. At
// α_j = 0 the cut would be the whole real line, so it has no bound.
export const twoSidedInterval = (
  alpha: number,
  cut: (alpha: number) => ConfidenceInterval,
): TwoSidedInterval => {
  if (alpha === 0) return { bounds: 'none' };
  const { low, high } = cut(alpha);
  return { bounds: 'both', alpha, low, high };
};

// The interval of a hypothesis that the graph rejects, as simConfint's branch
// for an interval function returns it, c(mu, Inf) or c(-Inf, mu), whatever the
// local level: a half-line from 0 on the side of the sign of change −
// baseline. A score better on a lower-is-better name lies below 0.
export const halfLineInterval = (observed: number): HalfLineInterval =>
  observed > 0 ? { bounds: 'low', low: 0 } : { bounds: 'high', high: 0 };
