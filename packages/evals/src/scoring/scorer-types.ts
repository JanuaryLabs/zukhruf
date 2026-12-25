// The types of the core that the declarations of every scorer of a family use:
// each entry with scorers exports them, so a host that imports one entry can
// name them.
export type { Ratio } from '../aggregation/ratio.ts';
export type { Scorer } from '../scorers/scorer.ts';
export type { Comparer } from './comparer.ts';
export type { CaseReader, Weighted } from './scorecard-scorer.ts';
