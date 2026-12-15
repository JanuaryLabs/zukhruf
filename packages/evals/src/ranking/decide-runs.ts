import { RiskAwareDecision } from '../scoring/risk-aware-decision.ts';
import type { DecisionResult, DeclaredDecision } from './decision-result.ts';
import { runExperiments, seededComparison } from './paired-runs.ts';
import type { RunScores } from './run-scores.ts';

/**
 * Decides whether the change run ships against the baseline run, from their
 * per-query scores, under the declared rule (ADR 0020): each run's
 * `RunScorecards` an `Experiment`, and one `RiskAwareDecision` with the
 * `PairedComparison` of `compareRuns`, each measure drawn from its own NumPy
 * generator of the declaration's seed, its two runs and its name (#8224). So a
 * measure draws the same bootstrap resamples in a decision and in a comparison
 * of the same runs and seed, and declaring another measure moves no other
 * outcome.
 *
 * A run with no scores, a measure with no direction in `measures`, a run that
 * lacks a measure of the rule, and runs over other queries for a measure are
 * each a TypeError that names them; a baseline and a change that name one
 * run, a measure named twice in the rule, a margin that is not a finite
 * number above 0, and a relative margin of a measure whose baseline mean is
 * not above 0 are a RangeError.
 */
export function decideRuns(
  declared: DeclaredDecision,
  scores: readonly RunScores[],
  measures: Readonly<Record<string, { readonly higherIsBetter: boolean }>>,
): DecisionResult {
  const { name, evaluation, baseline, change, rule, test } = declared;
  const decision = new RiskAwareDecision({
    rule,
    measures,
    comparison: seededComparison(test),
  });
  const experiment = runExperiments(
    name,
    scores,
    [baseline, change],
    [
      ...rule.success,
      ...rule.guardrails.map(({ measure }) => measure),
      ...rule.secondaries,
    ],
  );
  return {
    name,
    evaluation,
    test,
    ...decision.decide({
      baseline: experiment(baseline),
      change: experiment(change),
    }),
  };
}
