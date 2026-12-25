export { Ratio } from './aggregation/ratio.ts';
export { RatioOfSums } from './aggregation/ratio-of-sums.ts';
export { Counts } from './aggregation/counts.ts';
export {
  CountsForm,
  type FMeasureForm,
  PrecisionRecallForm,
} from './aggregation/f-measure-form.ts';
export type { Check, Scorecard } from './scoring/scorecard.ts';
export type {
  CaseReader,
  ScorecardScorer,
  Weighted,
} from './scoring/scorecard-scorer.ts';
export { Totals } from './scoring/totals.ts';
export { Bootstrap } from './scoring/bootstrap.ts';
export { nauc } from './scoring/nauc.ts';
export { Experiment } from './scoring/experiment.ts';
export {
  type Call,
  type Calls,
  type ModelCall,
  RunLog,
  type RunInfo,
  RunPair,
  type Sample,
  type SampleFacts,
  type Usage,
} from './scoring/run-log.ts';
export {
  type Compared,
  type Drawn,
  type EffectSize,
  type IdentifiedExperiment,
  PairedComparison,
  type TestCounts,
  type TestedVerdict,
  type UntestedVerdict,
  type Verdict,
  decide,
} from './scoring/paired-comparison.ts';
export {
  type AdjustedVerdict,
  type ChangeVerdicts,
  type ClosedGate,
  type FamilyChange,
  ManyToOneVerdicts,
  type OpenGate,
  type Score,
  type SecondaryVerdict,
  type TestedResult,
  type UntestedScore,
} from './scoring/many-to-one-verdicts.ts';
export { byName } from './scoring/by-name.ts';
export {
  AllPairsVerdicts,
  type PairVerdict,
} from './scoring/all-pairs-verdicts.ts';
export {
  type Decision,
  type DecisionMeasure,
  type DecisionRule,
  type Guardrail,
  type GuardrailOutcome,
  type Margin,
  type MeasureOutcome,
  type OneSidedBound,
  type OutcomeMeans,
  RiskAwareDecision,
  type SecondaryOutcome,
  type SuccessOutcome,
  type UntestedOutcome,
} from './scoring/risk-aware-decision.ts';
export type {
  HalfLineInterval,
  SimultaneousInterval,
  TwoSidedInterval,
} from './scoring/simultaneous-interval.ts';
export {
  Bars,
  type Cell,
  type Ends,
  Heatmap,
  Line,
  type Mark,
  Note,
  type Primitive,
  type PrimitiveVisitor,
  Scatter,
  type Section,
  Table,
  type Tone,
  type ValuePair,
  ValuePairs,
} from './presentation/primitives.ts';
export { count } from './presentation/count.ts';
export { simultaneousNotation } from './presentation/simultaneous-notation.ts';
export type { Scorer } from './scorers/scorer.ts';
export type { Matches } from './scorers/matches.ts';
export { Precision } from './scorers/precision.ts';
export { Recall } from './scorers/recall.ts';
export { FBeta } from './scorers/f-beta.ts';
export { F1 } from './scorers/f1.ts';
export { Penalty } from './scorers/penalty.ts';
export { Gate } from './scorers/gate.ts';
export { Penalized } from './scorers/penalized.ts';
export { AtLeast } from './scorers/at-least.ts';
export { ShortfallPenalty } from './scorers/shortfall-penalty.ts';
export { SampleAveraged } from './scorers/sample-averaged.ts';
export { MeanOf } from './scorers/mean-of.ts';
export type { Comparer } from './scoring/comparer.ts';
export { Grouped } from './scoring/grouped.ts';
export { ScorerSet } from './scoring/scorer-set.ts';
