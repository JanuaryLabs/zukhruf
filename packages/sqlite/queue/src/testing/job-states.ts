import type { JobQueue } from '../index.ts';

// Each job's id and state, in id order.
export async function jobStates(queue: JobQueue, name: string) {
  return (await queue.findJobs(name))
    .map((job) => ({ id: job.id, state: job.state }))
    .sort((a, b) => a.id.localeCompare(b.id));
}
