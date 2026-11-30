import { defaultRng } from '@zukhruf/random';
import { Linear, PercentileInterval } from '@zukhruf/statistics';

import { Bootstrap } from '../index.ts';

// A bootstrap of 200 resamples drawn by a generator of the seed, with the 95%
// percentile interval, so two of one seed draw the same intervals.
export const seeded = (seed: number) => {
  const generator = defaultRng(seed);
  return new Bootstrap({
    nResamples: 200,
    randomIndex: (n) => generator.integers(0, n, 1)[0] ?? Number.NaN,
    interval: new PercentileInterval({
      low: 0.025,
      high: 0.975,
      method: new Linear(),
    }),
  });
};
