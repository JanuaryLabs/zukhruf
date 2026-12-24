import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Latch, untilAborted } from '@zukhruf/async';

import { flush } from '../testing/flush.ts';
import { id } from '../testing/job-id.ts';
import * as Parity from './parity.ts';

describe('batches', () => {
  it('fail a handler that outlives its expireInSeconds, and abort every job signal once the batch settles', async () => {
    const observed = await Parity.assertSame(async ({ queue, clock }) => {
      await queue.start();
      await queue.createQueue('slow');
      await queue.createQueue('quick');
      await queue.send('slow', null, {
        id: id(1),
        expireInSeconds: 1,
        retryLimit: 0,
      });
      await queue.send('quick', null, { id: id(2) });
      // Watched through abort listeners, as a handler watches its signal.
      const aborts: Record<string, number> = { slow: 0, quick: 0 };
      const watch = (name: string, signal: AbortSignal | undefined) =>
        signal?.addEventListener('abort', () => {
          aborts[name] = (aborts[name] ?? 0) + 1;
        });
      await queue.work('slow', {}, async ([job]) => {
        watch('slow', job?.signal);
        await new Promise<never>(() => undefined);
      });
      await queue.work('quick', {}, async ([job]) => {
        watch('quick', job?.signal);
      });
      await flush(clock);
      const beforeDeadline = structuredClone(aborts);
      await clock.tick(1000);
      await flush(clock);
      const [slow] = await queue.findJobs('slow', { id: id(1) });
      const [quick] = await queue.findJobs('quick', { id: id(2) });
      // Only the message until slice 4g stores pg-boss's whole serialized
      // error (name, message, stack).
      const output = slow?.output;
      return {
        beforeDeadline,
        afterDeadline: aborts,
        slow: {
          state: slow?.state,
          message:
            typeof output === 'object' && output !== null && 'message' in output
              ? output.message
              : output,
        },
        quick: quick?.state,
      };
    });

    // The handler races a deadline of the batch's largest expireInSeconds,
    // on an abort controller every job's signal follows, which the race
    // aborts when it settles (node_modules/pg-boss/dist/manager.js:598-618,
    // 606; tools.js:69-80).
    assert.deepStrictEqual(observed, {
      beforeDeadline: { slow: 0, quick: 1 },
      afterDeadline: { slow: 1, quick: 1 },
      slow: { state: 'failed', message: 'handler execution exceeded 1s' },
      quick: 'completed',
    });
  });

  it('give a batch the deadline of its longest expireInSeconds', async () => {
    const observed = await Parity.assertSame(async ({ queue, clock }) => {
      await queue.start();
      await queue.createQueue('jobs');
      await queue.send('jobs', null, { id: id(1), expireInSeconds: 1 });
      await queue.send('jobs', null, { id: id(2), expireInSeconds: 900 });
      await queue.work('jobs', { batchSize: 2 }, async () => {
        await new Promise<never>(() => undefined);
      });
      await flush(clock);
      await clock.tick(1000);
      await flush(clock);
      return (await queue.findJobs('jobs')).map((job) => job.state);
    });

    // maxExpiration is the batch's largest (manager.js:598).
    assert.deepStrictEqual(observed, ['active', 'active']);
  });

  it('fail the jobs still running when stopping, then abort their handlers', async (t) => {
    const observed = await Parity.assertSame(async ({ queue, clock }) => {
      await queue.start();
      await queue.createQueue('jobs', { retryLimit: 1 });
      for (const n of [1, 2, 3, 4]) {
        await queue.send('jobs', null, { id: id(n) });
      }
      let aborted = 0;
      // Two loops, each holding a two-job batch.
      await queue.work(
        'jobs',
        { batchSize: 2, localConcurrency: 2 },
        async (jobs) => {
          for (const job of jobs) {
            job.signal.addEventListener('abort', () => {
              aborted++;
            });
          }
          await new Promise<never>(() => undefined);
        },
      );
      await flush(clock);
      await queue.stop({ graceful: false, close: false });
      // A worker whose batch was abandoned finishes stopping; one still
      // stuck in its handler never would, and the test's limit ends the wait.
      await untilAborted(queue.offWork('jobs'), t.signal);
      const jobs = await queue.findJobs('jobs');
      return {
        states: jobs.map((job) => job.state),
        outputs: jobs.map((job) => job.output),
        aborted,
        stopAgain: await queue.stop({ close: false }).then(() => 'resolved'),
        workAfter: await queue
          .work('jobs', {}, async () => {})
          .then(
            () => 'resolved',
            (error: unknown) =>
              Error.isError(error) ? error.message : String(error),
          ),
      };
    });

    // node_modules/pg-boss/dist/manager.js:1145-1175 fails each worker's jobs,
    // then aborts its batch; index.js:287-289 makes a second stop a no-op.
    const shutDown = { value: 'pg-boss shut down while active' };
    assert.deepStrictEqual(observed, {
      states: ['retry', 'retry', 'retry', 'retry'],
      outputs: [shutDown, shutDown, shutDown, shutDown],
      aborted: 4,
      stopAgain: 'resolved',
      workAfter: 'Workers are disabled. pg-boss is stopped',
    });
  });

  it('wait for handlers on a graceful stop only until its timeout, at least a second', async () => {
    const observed = await Parity.assertSame(async ({ queue, clock }) => {
      await queue.start();
      await queue.createQueue('jobs');
      await queue.send('jobs', null, { id: id(1) });
      await queue.work('jobs', {}, async () => {
        await new Promise<never>(() => undefined);
      });
      await flush(clock);
      const started = performance.now();
      // Below the floor: pg-boss waits at least a second (index.js:290).
      await queue.stop({ graceful: true, close: false, timeout: 10 });
      const waited = performance.now() - started;
      const [job] = await queue.findJobs('jobs', { id: id(1) });
      return {
        waitedAtLeastASecond: waited >= 900,
        state: job?.state,
      };
    });

    // The graceful wait runs on real time, never the configured clock, then
    // the stop fails what is still running (index.js:350-361).
    assert.deepStrictEqual(observed, {
      waitedAtLeastASecond: true,
      state: 'retry',
    });
  });

  it('stop gracefully by default, returning once handlers finish, and share one stop between callers', async () => {
    const observed = await Parity.assertSame(async ({ queue, clock }) => {
      await queue.start();
      await queue.createQueue('jobs');
      await queue.send('jobs', null, { id: id(1) });
      const finish = new Latch();
      await queue.work('jobs', {}, () => finish.wait());
      await flush(clock);
      const started = performance.now();
      const stops = Promise.all([
        queue.stop({ close: false }).then(() => 'resolved'),
        queue.stop({ close: false }).then(() => 'resolved'),
      ]);
      // The handler finishes only once both stops have done all they can do
      // beside it, so a stop that does not wait for it fails its job.
      await flush(clock);
      finish.open();
      const [first, second] = await stops;
      const waited = performance.now() - started;
      const [job] = await queue.findJobs('jobs', { id: id(1) });
      return {
        first,
        second,
        returnedEarly: waited < 20_000,
        state: job?.state,
      };
    });

    // graceful defaults to true and its wait ends when the workers do, well
    // before the 30s timeout; a stop already under way is shared
    // (index.js:270-273, 350-361).
    assert.deepStrictEqual(observed, {
      first: 'resolved',
      second: 'resolved',
      returnedEarly: true,
      state: 'completed',
    });
  });

  it('ignore a stop before start, and still take work afterwards', async () => {
    const observed = await Parity.assertSame(async ({ queue }) => {
      const stopped = await queue.stop({ close: false }).then(() => 'resolved');
      const work = await queue
        .work('jobs', {}, async () => {})
        .then(
          () => 'resolved',
          (error: unknown) =>
            Error.isError(error) ? error.message : String(error),
        );
      // Started afterwards so the harness can stop it: PGlite never closes
      // under a pg-boss that took work() and never started.
      await queue.start();
      return { stopped, work };
    });

    // index.js:287-289: an instance that never started is already stopped.
    assert.deepStrictEqual(observed, { stopped: 'resolved', work: 'resolved' });
  });
});
