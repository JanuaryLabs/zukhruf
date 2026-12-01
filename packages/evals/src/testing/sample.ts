import type { Ratio, Sample } from '../index.ts';

// One answered sample of a test, with a ratio for each name, in its epoch,
// with the weight of its case and the metadata the test slices by.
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
    readonly metadata?: Sample<string, null>['metadata'];
  } = {},
): Sample<string, null> => ({
  test: testId,
  epoch,
  weight,
  case: null,
  scorecard: { ratios: new Map(Object.entries(ratios)) },
  metadata,
  latencyMs: 0,
  call: { replayed: false, usage: undefined, responseModel: undefined },
  outcome: 'answered',
  answer: 'an answer',
});
