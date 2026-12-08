import type { Ratio, Sample, Weighted } from '../index.ts';

// One answered sample of a test, with a ratio for each name, in its epoch,
// with a case of its weight and the metadata the test slices by.
export const sample = (
  testId: string,
  ratios: Record<string, Ratio>,
  {
    epoch = 0,
    weight = 1,
    metadata = {},
  }: {
    readonly epoch?: number;
    readonly weight?: number;
    readonly metadata?: Sample<string, Weighted>['metadata'];
  } = {},
): Sample<string, Weighted> => ({
  test: testId,
  epoch,
  case: { weight },
  scorecard: { ratios: new Map(Object.entries(ratios)) },
  metadata,
  outcome: 'answered',
  answer: 'an answer',
});
