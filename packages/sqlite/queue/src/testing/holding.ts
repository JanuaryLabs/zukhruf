import type { Job } from 'pg-boss';

// A handler that records each batch, labelled and sorted, and holds every
// batch until released.
export function holding(label: (job: Job<unknown>) => string) {
  const batches: string[][] = [];
  const release = Promise.withResolvers<void>();
  return {
    batches,
    release: () => release.resolve(),
    handler: async (jobs: Job<unknown>[]) => {
      batches.push(jobs.map(label).sort());
      await release.promise;
    },
  };
}
