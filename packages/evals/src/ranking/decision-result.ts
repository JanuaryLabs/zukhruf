import type { Decision, DecisionRule } from '../scoring/risk-aware-decision.ts';
import type { ComparisonTest, Declared } from './comparison-result.ts';

/**
 * What a decision of runs declares before it sees them: its name, the name of
 * the evaluation that scored the runs, the baseline run and the change run,
 * the rule, and the resamples and the seed of its test. A host narrows
 * Measure to its own names.
 */
export type DeclaredDecision<Measure extends string = string> = {
  readonly name: string;
  readonly evaluation: string;
  readonly baseline: string;
  readonly change: string;
  readonly rule: DecisionRule<Measure>;
  readonly test: Declared['test'];
};

/**
 * What `decideRuns` gives and `JsonDecision` writes and reads: the declared
 * test with the marginal interval its bounds are cut from, as a comparison's
 * (ADR 0023).
 */
export type DecisionResult = Omit<DeclaredDecision, 'rule' | 'test'> & {
  readonly test: ComparisonTest;
} & Decision;
