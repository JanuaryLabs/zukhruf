import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { flush } from '../testing/flush.ts';
import { id } from '../testing/job-id.ts';
import { ParityRun } from './backends.ts';
import * as Parity from './parity.ts';

describe('fetch', () => {
  it('takes jobs by priority then creation, ignoring ignoreStartAfter', async () => {
    const observed = await Parity.assertSame(async ({ queue, clock }) => {
      await queue.start();
      await queue.createQueue('jobs');
      // Sent in this order, a millisecond apart: ids say nothing about it.
      const sends: [number, number][] = [
        [4, 0],
        [3, 1],
        [2, 0],
        [1, 1],
      ];
      for (const [index, [n, priority]] of sends.entries()) {
        await clock.setTime(Date.parse(ParityRun.start) + index);
        await queue.send('jobs', null, { id: id(n), priority });
      }
      await queue.send('jobs', null, { id: id(5), startAfter: 60 });

      const ran: string[] = [];
      await queue.work('jobs', { ignoreStartAfter: true }, async ([job]) => {
        ran.push(job?.id ?? '');
      });
      await flush(clock);
      for (let polls = 0; polls < 6; polls++) {
        await clock.tick(2000);
        await flush(clock);
      }
      return ran;
    });

    // Always `ORDER BY priority desc, created_on` (node_modules/pg-boss/dist/
    // plans.js:2538-2561); work() never forwards ignoreStartAfter
    // (manager.js:1227-1252).
    assert.deepStrictEqual(observed, [id(3), id(1), id(4), id(2)]);
  });

  it('takes only jobs within minPriority and maxPriority', async () => {
    const observed = await Parity.assertSame(async ({ queue, clock }) => {
      await queue.start();
      await queue.createQueue('jobs');
      for (const priority of [0, 1, 2, 3]) {
        await queue.send('jobs', null, { id: id(priority + 1), priority });
      }
      const ran: string[] = [];
      await queue.work(
        'jobs',
        { batchSize: 10, minPriority: 1, maxPriority: 2 },
        async (jobs) => {
          ran.push(...jobs.map((job) => job.id));
        },
      );
      await flush(clock);
      return ran.sort();
    });

    // node_modules/pg-boss/dist/plans.js:2534-2535.
    assert.deepStrictEqual(observed, [id(2), id(3)]);
  });

  it('read the options once at work()', async () => {
    const observed = await Parity.assertSame(async ({ queue, clock }) => {
      await queue.start();
      await queue.createQueue('jobs');
      for (const n of [1, 2, 3]) {
        await queue.send('jobs', null, { id: id(n) });
      }
      const batches: number[] = [];
      const options = { batchSize: 1 };
      await queue.work('jobs', options, async (jobs) => {
        batches.push(jobs.length);
      });
      // Too late: pg-boss copied and destructured the options at work().
      options.batchSize = 10;
      await flush(clock);
      for (let polls = 0; polls < 3; polls++) {
        await clock.tick(2000);
        await flush(clock);
      }
      return batches;
    });

    // attorney.js:371 copies the options and manager.js:1181 destructures
    // them.
    assert.deepStrictEqual(observed, [1, 1, 1]);
  });

  it('hand a whole batch to the handler in one call', async () => {
    const observed = await Parity.assertSame(async ({ queue, clock }) => {
      await queue.start();
      await queue.createQueue('jobs');
      for (const [index, [n, priority]] of (
        [
          [4, 0],
          [3, 1],
          [2, 0],
          [1, 1],
        ] as const
      ).entries()) {
        await clock.setTime(Date.parse(ParityRun.start) + index);
        await queue.send('jobs', null, { id: id(n ?? 0), priority });
      }
      const batches: string[][] = [];
      await queue.work('jobs', { batchSize: 10 }, async (jobs) => {
        batches.push(jobs.map((job) => job.id).sort());
      });
      await flush(clock);
      return batches;
    });

    // Sorted: pg-boss's `UPDATE ... RETURNING` has no ORDER BY
    // (node_modules/pg-boss/dist/plans.js:2610-2619), so the order inside a
    // batch is the planner's (claim order on an analyzed Postgres, id order on
    // PGlite's unanalyzed tables).
    assert.deepStrictEqual(observed, [[id(1), id(2), id(3), id(4)]]);
  });
});
