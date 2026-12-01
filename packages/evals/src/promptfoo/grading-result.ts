// The part of promptfoo's GradingResult that an assertion of the package
// gives (promptfoo 0.126.0, src/types/index.ts). The package does not depend
// on promptfoo: promptfoo reads the plain object. promptfoo adds each named
// score over the rows as the sum of value × weight over the sum of the
// weights (namedMetrics.ts:43-56), so a named score weighted by the whole of
// its ratio adds up to the ratio of sums.
export type GradingResult = {
  readonly pass: boolean;
  readonly score: number;
  readonly reason: string;
  readonly namedScores: Readonly<Record<string, number>>;
  readonly namedScoreWeights: Readonly<Record<string, number>>;
};
