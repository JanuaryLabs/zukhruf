// The types of the core that the declarations of a comparison's verdicts use:
// each entry that gives or draws verdicts exports them, so a host that imports
// one entry can name them.
export type { PairVerdict } from './all-pairs-verdicts.ts';
export type {
  AdjustedVerdict,
  ChangeVerdicts,
  ClosedGate,
  FamilyChange,
  OpenGate,
  SecondaryVerdict,
  TestedResult,
  UntestedScore,
} from './many-to-one-verdicts.ts';
export type {
  EffectSize,
  TestCounts,
  TestedVerdict,
  UntestedVerdict,
} from './paired-comparison.ts';
export type {
  HalfLineInterval,
  TwoSidedInterval,
} from './simultaneous-interval.ts';
