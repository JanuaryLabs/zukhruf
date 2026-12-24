import type { Job } from 'pg-boss';

import { Latch } from '@zukhruf/async';

// A handler that records each batch, labelled and sorted, and holds every
// batch until released.
export function holding(label: (job: Job<unknown>) => string) {
  const batches: string[][] = [];
  const released = new Latch();
  return {
    batches,
    release: () => released.open(),
    handler: async (jobs: Job<unknown>[]) => {
      batches.push(jobs.map(label).sort());
      await released.wait();
    },
  };
}
