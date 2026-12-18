import type { SimultaneousInterval } from '../scoring/simultaneous-interval.ts';
import { confidenceLevel, signed } from './number-formats.ts';

/**
 * The simultaneous interval of a verdict in its family (ADR 0019) as the
 * report writes it, so that a host that prints verdicts writes the same:
 * `[+0.001, +0.049] at 97.5%` for a hypothesis that the graph does not
 * reject, at its local level alpha 0.025: the confidence level 1 − alpha, to
 * one decimal or to the fewest more at which a level below 1 does not read
 * 100% (`99.96%` for 1 − 0.05 / 128); `(−∞, ∞)` for
 * one at local level 0; and for a rejected one the half-line from 0 on the
 * side of change − baseline: `[0, ∞)` above 0, `(−∞, 0]` below, so a better
 * score that is lower-is-better reads `(−∞, 0]`.
 */
export const simultaneousNotation = (interval: SimultaneousInterval) => {
  if (interval.bounds === 'low') return '[0, ∞)';
  if (interval.bounds === 'high') return '(−∞, 0]';
  if (interval.bounds === 'none') return '(−∞, ∞)';
  const { low, high, alpha } = interval;
  return `[${signed(low)}, ${signed(high)}] at ${confidenceLevel(1 - alpha)}`;
};
