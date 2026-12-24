// One worker of factor P of round 2 (README.md): its own read-only connection
// and its own engine, running its share of the batch of queries with the
// `limit` statement each time the bench asks.
import { parentPort, workerData } from 'node:worker_threads';

import { type Engine, type Source, connect, limit } from './round-2-search.ts';

/** What the bench gives each worker. */
export type Job = {
  readonly source: Source;
  readonly engine: Engine;
  readonly queries: readonly Uint8Array[];
};

/** What the bench asks: `lists` to check the ranks, `count` when it times. */
export type Ask = 'lists' | 'count';

export type Answer =
  | { readonly kind: 'ready' }
  | { readonly kind: 'lists'; readonly lists: readonly string[][] }
  | { readonly kind: 'count'; readonly count: number };

const port = parentPort;
if (port === null) throw new Error('The worker runs under worker_threads');
const isJob = (data: unknown): data is Job =>
  typeof data === 'object' &&
  data !== null &&
  'source' in data &&
  'engine' in data &&
  'queries' in data;
const job: unknown = workerData;
if (!isJob(job)) throw new Error('The bench gave the worker no job');
const database = connect(job.source, job.engine);
const run = (): string[][] =>
  job.queries.map((query) =>
    limit(database, job.source, query, 'vec_distance_cosine'),
  );
// One warm-up query before the bench starts its clock.
if (job.queries[0] !== undefined) {
  limit(database, job.source, job.queries[0], 'vec_distance_cosine');
}
port.on('message', (ask: Ask) => {
  const lists = run();
  const answer: Answer =
    ask === 'lists'
      ? { kind: 'lists', lists }
      : { kind: 'count', count: lists.length };
  port.postMessage(answer);
});
port.postMessage({ kind: 'ready' } satisfies Answer);
