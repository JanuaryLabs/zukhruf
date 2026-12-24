import assert from 'node:assert/strict';
import { describe } from 'node:test';

import { PGlite } from '@electric-sql/pglite';
import { type Clock, PgBoss, fromPglite, systemClock } from 'pg-boss';

import { Latch, untilAborted } from '@zukhruf/async';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { it } from '@zukhruf/parameterized-test';
import { open } from '@zukhruf/sqlite-open';

import { type JobQueue, SqliteJobQueue } from '../index.ts';
import { callUntyped } from '../testing/call-untyped.ts';
import { flush } from '../testing/flush.ts';
import { id } from '../testing/job-id.ts';
import { outcome } from '../testing/outcome.ts';
import { ParityRun } from './backends.ts';
import * as Observe from './observe.ts';
import * as Parity from './parity.ts';

describe('workers', () => {
  it('validate work arguments the way pg-boss does, before the stopped check', async () => {
    // Wrongly typed values arrive the way an untyped caller sends them: as
    // parsed JSON, which the option types cannot reject at compile time.
    const invalid = {
      nullOptions: 'null',
      notAnObject: '"fast"',
      pollingTooFast: '{"pollingIntervalSeconds":0.4}',
      notifyTooFast: '{"notifyPollingIntervalSeconds":0.4}',
      notifyBelowPolling:
        '{"pollingIntervalSeconds":2,"notifyPollingIntervalSeconds":1}',
      burstWhenReadyExceeds: '{"burstWhenReadyExceeds":0}',
      burstWhenBatchFull: '{"burstWhenBatchFull":"yes"}',
      batchSizeZero: '{"batchSize":0}',
      batchSizeFraction: '{"batchSize":1.5}',
      includeMetadata: '{"includeMetadata":"yes"}',
      localConcurrencyZero: '{"localConcurrency":0}',
      localConcurrencyInfinite: '{"localConcurrency":1e400}',
      perJobResults: '{"perJobResults":"yes"}',
      transactional: '{"transactional":"yes"}',
      minPriority: '{"minPriority":1.5}',
      priorityRange: '{"minPriority":5,"maxPriority":1}',
      bothGroupLimits: '{"groupConcurrency":1,"localGroupConcurrency":1}',
      groupConcurrency: '{"groupConcurrency":0}',
      groupTiers: '{"groupConcurrency":{"default":1,"tiers":{"a":0}}}',
      localGroupOverLocal: '{"localGroupConcurrency":3,"localConcurrency":2}',
      heartbeatRefresh: '{"heartbeatRefreshSeconds":0}',
      timeoutWithoutTransaction: '{"transactionTimeoutSeconds":5}',
      transactionalPerJob: '{"transactional":true,"perJobResults":true}',
    };

    const observed = await Parity.assertSame(async ({ queue }) => {
      await queue.start();
      await queue.createQueue('jobs');
      const handler = async () => {};
      const results: Record<string, string> = {};
      for (const [label, options] of Object.entries(invalid)) {
        results[label] = await outcome(() =>
          callUntyped(queue, 'work', 'jobs', JSON.parse(options), handler),
        );
      }
      results.noHandler = await outcome(() =>
        callUntyped(queue, 'work', 'jobs', {}, null),
      );
      await queue.stop({ graceful: false, close: false });
      results.invalidWhenStopped = await outcome(() =>
        callUntyped(
          queue,
          'work',
          'jobs',
          JSON.parse(invalid.pollingTooFast),
          handler,
        ),
      );
      results.validWhenStopped = await outcome(() =>
        queue.work('jobs', {}, handler),
      );
      return results;
    });

    // node_modules/pg-boss/dist/attorney.js:307-401, 639-661, run before
    // work() checks whether the instance is stopped (manager.js:1176-1180).
    const rejects = (message: string) => `AssertionError: ${message}`;
    assert.deepStrictEqual(observed, {
      nullOptions: 'resolved',
      notAnObject: rejects('expected config to be an object'),
      pollingTooFast: rejects(
        'configuration assert: pollingIntervalSeconds must be at least every 500ms',
      ),
      notifyTooFast: rejects(
        'configuration assert: notifyPollingIntervalSeconds must be at least every 500ms',
      ),
      notifyBelowPolling: rejects(
        'configuration assert: notifyPollingIntervalSeconds must be at least pollingIntervalSeconds',
      ),
      burstWhenReadyExceeds: rejects(
        'configuration assert: burstWhenReadyExceeds must be an integer >= 1',
      ),
      burstWhenBatchFull: rejects(
        'configuration assert: burstWhenBatchFull must be a boolean',
      ),
      batchSizeZero: rejects('batchSize must be an integer > 0'),
      batchSizeFraction: rejects('batchSize must be an integer > 0'),
      includeMetadata: rejects('includeMetadata must be a boolean'),
      localConcurrencyZero: rejects('localConcurrency must be an integer >= 1'),
      localConcurrencyInfinite: rejects(
        'localConcurrency must be an integer >= 1',
      ),
      perJobResults: rejects('perJobResults must be a boolean'),
      transactional: rejects('transactional must be a boolean'),
      minPriority: rejects('minPriority must be an integer'),
      priorityRange: rejects('minPriority must be <= maxPriority'),
      bothGroupLimits: rejects(
        'cannot specify both groupConcurrency and localGroupConcurrency - choose one',
      ),
      groupConcurrency: rejects('groupConcurrency must be an integer >= 1'),
      groupTiers: rejects(
        'groupConcurrency.tiers["a"] must be an integer >= 1',
      ),
      localGroupOverLocal: rejects(
        'localGroupConcurrency (3) cannot exceed localConcurrency (2)',
      ),
      heartbeatRefresh: rejects('heartbeatRefreshSeconds must be a number > 0'),
      timeoutWithoutTransaction: rejects(
        'transactionTimeoutSeconds requires transactional',
      ),
      transactionalPerJob: rejects(
        'transactional cannot be combined with perJobResults',
      ),
      noHandler: rejects('expected callback to be a function'),
      invalidWhenStopped: rejects(
        'configuration assert: pollingIntervalSeconds must be at least every 500ms',
      ),
      validWhenStopped: 'Error: Workers are disabled. pg-boss is stopped',
    });
  });

  it('fetch again only when their polling interval comes due', async () => {
    const observed = await Parity.assertSame(async ({ queue, clock }) => {
      await queue.start();
      const ran: Record<string, string[]> = { standard: [], fast: [] };
      for (const [n, name] of ['standard', 'fast'].entries()) {
        await queue.createQueue(name);
        await queue.send(name, null, { id: id(10 * n + 1) });
      }
      // A later created_on puts each second job behind the first.
      await clock.setTime(Date.parse('2026-01-01T00:00:00.001Z'));
      for (const [n, name] of ['standard', 'fast'].entries()) {
        await queue.send(name, null, { id: id(10 * n + 2) });
      }

      await queue.work('standard', {}, async ([job]) => {
        ran.standard?.push(job?.id ?? '');
      });
      // The first fetch lands after work() resolves, as database I/O does.
      const ranWhenWorkResolved = ran.standard?.length;
      await queue.work('fast', { pollingIntervalSeconds: 1 }, async ([job]) => {
        ran.fast?.push(job?.id ?? '');
      });
      const snapshot = () => structuredClone(ran);
      await flush(clock);
      const registered = snapshot();
      await clock.tick(999);
      await flush(clock);
      const beforeASecond = snapshot();
      await clock.tick(1);
      await flush(clock);
      const afterASecond = snapshot();
      await clock.tick(1000);
      await flush(clock);
      const afterTwoSeconds = snapshot();
      return {
        ranWhenWorkResolved,
        registered,
        beforeASecond,
        afterASecond,
        afterTwoSeconds,
      };
    });

    // A worker fetches when it registers, then waits out its polling
    // interval, 2s unless set (node_modules/pg-boss/dist/worker.js:58-101,
    // attorney.js:641-643).
    assert.deepStrictEqual(observed, {
      ranWhenWorkResolved: 0,
      registered: { standard: [id(1)], fast: [id(11)] },
      beforeASecond: { standard: [id(1)], fast: [id(11)] },
      afterASecond: { standard: [id(1)], fast: [id(11), id(12)] },
      afterTwoSeconds: { standard: [id(1), id(2)], fast: [id(11), id(12)] },
    });
  });

  it('fetch again at once after a full batch only with burstWhenBatchFull and a batch above one', async () => {
    const workers = {
      burst: { batchSize: 2, burstWhenBatchFull: true },
      single: { burstWhenBatchFull: true },
      plain: { batchSize: 2 },
    };
    const observed = await Parity.assertSame(async ({ queue, clock }) => {
      await queue.start();
      const batches: Record<string, string[][]> = {};
      for (const [n, name] of Object.keys(workers).entries()) {
        await queue.createQueue(name);
        for (const job of [1, 2, 3]) {
          await clock.setTime(Date.parse(ParityRun.start) + job);
          await queue.send(name, null, { id: id(10 * n + job) });
        }
      }
      for (const [name, options] of Object.entries(workers)) {
        batches[name] = [];
        await queue.work(name, options, async (jobs) => {
          batches[name]?.push(jobs.map((job) => job.id).sort());
        });
      }
      await flush(clock);
      return batches;
    });

    // A full batch skips the wait only when burstWhenBatchFull asks and the
    // batch holds more than one job (node_modules/pg-boss/dist/manager.js:
    // 1196-1203).
    assert.deepStrictEqual(observed, {
      burst: [[id(1), id(2)], [id(3)]],
      single: [[id(11)]],
      plain: [[id(21), id(22)]],
    });
  });

  it('claim as the first fetch is issued, ahead of a statement issued after work() resolves', async () => {
    const observed = await Parity.assertSame(async ({ queue }) => {
      await queue.start();
      await queue.createQueue('jobs');
      await queue.send('jobs', null, { id: id(1) });
      const held = new Latch();
      await queue.work('jobs', async () => {
        await held.wait();
      });
      try {
        return (await queue.findJobs('jobs')).map((job) => job.state);
      } finally {
        held.open();
      }
    });

    // PGlite runs statements in the order they arrive, so the claim lands
    // before findJobs reads even though its result is still on its way back
    // (node_modules/pg-boss/dist/manager.js:2099-2101).
    assert.deepStrictEqual(observed, ['active']);
  });

  it('drain a burst of full batches inside one tick, with no real-time wait', async () => {
    const observed = await Parity.assertSame(async ({ queue, clock }) => {
      await queue.start();
      await queue.createQueue('jobs');
      for (const n of [1, 2, 3, 4, 5, 6, 7]) {
        await clock.setTime(Date.parse(ParityRun.start) + n);
        await queue.send('jobs', null, { id: id(n) });
      }
      const batches: string[][] = [];
      await queue.work(
        'jobs',
        { batchSize: 2, burstWhenBatchFull: true },
        async (jobs) => {
          batches.push(jobs.map((job) => job.id).sort());
        },
      );
      await clock.tick(0);
      return [...batches];
    });

    // The attached clock waits for every statement the burst starts before
    // tick() returns (node_modules/pg-boss/dist/clock.js:88-117,
    // activity.js:78-94), each fetch starting as the last batch settles.
    assert.deepStrictEqual(observed, [
      [id(1), id(2)],
      [id(3), id(4)],
      [id(5), id(6)],
      [id(7)],
    ]);
  });

  it('count the time a batch took against the wait before the next fetch', async () => {
    const observed = await Parity.assertSame(async ({ queue, clock }) => {
      await queue.start();
      await queue.createQueue('jobs');
      await queue.send('jobs', null, { id: id(1) });
      await clock.setTime(Date.parse(ParityRun.start) + 1);
      await queue.send('jobs', null, { id: id(2) });
      const ran: string[] = [];
      const release = new Latch();
      await queue.work('jobs', {}, async ([job]) => {
        ran.push(job?.id ?? '');
        if (job?.id === id(1)) {
          await release.wait();
        }
      });
      await flush(clock);
      // The batch runs 1.5s of the 2s interval.
      await clock.tick(1500);
      release.open();
      await flush(clock);
      await clock.tick(499);
      await flush(clock);
      const before = [...ran];
      await clock.tick(1);
      await flush(clock);
      return { before, after: [...ran] };
    });

    // The worker waits `interval - duration` (worker.js:90-100).
    assert.deepStrictEqual(observed, {
      before: [id(1)],
      after: [id(1), id(2)],
    });
  });

  it('fetch one polling interval after a batch during which the clock was set back a day', async (t) => {
    // pg-boss times the round on real time, so the set-back cannot stretch
    // the wait by a day (12.38.1, #990, #987). A parity run's Date.now
    // follows its TestClock, which would hide that, so each engine gets a
    // clock of real time and real timers here, as pg-boss's own test does.
    const fetchedNext = async (
      queue: JobQueue,
      setBack: () => void,
    ): Promise<string> => {
      await queue.start();
      try {
        await queue.createQueue('jobs');
        await queue.send('jobs', null, { id: id(1) });
        const next = Promise.withResolvers<string>();
        await queue.work(
          'jobs',
          { pollingIntervalSeconds: 0.5 },
          async ([job]) => {
            if (job?.id === id(1)) {
              setBack();
              // Sent after the set-back, so it is due on both engines:
              // SQLite reads the clock, Postgres its own now().
              await queue.send('jobs', null, { id: id(2) });
            } else {
              next.resolve('fetched');
            }
          },
        );
        return await untilAborted(next.promise, t.signal);
      } finally {
        await queue.stop({ graceful: false, close: true });
      }
    };
    const settableClock = () => {
      let offset = 0;
      const clock: Clock = {
        ...systemClock,
        now: () => systemClock.now() + offset,
      };
      return {
        clock,
        setBack: () => {
          offset = -86_400_000;
        },
      };
    };

    const pgBossClock = settableClock();
    await using pglite = new PGlite();
    const pgBoss = await fetchedNext(
      new PgBoss({
        backend: 'pglite',
        db: fromPglite(pglite),
        clock: pgBossClock.clock,
        schedule: false,
        supervise: false,
      }),
      pgBossClock.setBack,
    );
    const sqliteClock = settableClock();
    using database = open(':memory:');
    const sqlite = await fetchedNext(
      new SqliteJobQueue(new SqliteDatabase(database), {
        clock: sqliteClock.clock,
        schedule: false,
        supervise: false,
      }),
      sqliteClock.setBack,
    );

    assert.deepStrictEqual(
      { pgBoss, sqlite },
      {
        pgBoss: 'fetched',
        sqlite: 'fetched',
      },
    );
  });

  it('hold a worker whose handler outran its expiry until the handler returns, with one handler_overrun warning', async () => {
    const observed = await Parity.assertSame(
      async ({ queue, clock, warnings }) => {
        await queue.start();
        await queue.createQueue('jobs', { expireInSeconds: 1, retryLimit: 1 });
        await queue.send('jobs', null, { id: id(1) });
        const runs: number[] = [];
        const release = new Latch();
        await queue.work('jobs', {}, async () => {
          runs.push(clock.now() - Date.parse(ParityRun.start));
          // Ignores job.signal, so it outruns the 1 s expiry.
          await release.wait();
        });
        try {
          await flush(clock);
          await clock.tick(1000);
          // Without the hold the worker would fetch the retry at 2000.
          await clock.tick(5000);
          const [job] = await queue.findJobs('jobs', { id: id(1) });
          return {
            runs: [...runs],
            state: job?.state,
            warnings: warnings.map(({ at, message, data }) => ({
              at,
              message,
              data: { ...data, instance: typeof data['instance'] },
            })),
          };
        } finally {
          release.open();
        }
      },
    );

    // manager.js:792-822, 1237-1252 (12.38.0)
    assert.deepStrictEqual(observed, {
      runs: [0],
      state: 'retry',
      warnings: [
        {
          at: 1000,
          message:
            'a handler on queue jobs is still running after exceeding 1s. Its jobs were failed and their signals aborted, and this worker fetches nothing until it returns. Stop the handler on job.signal.',
          data: {
            type: 'handler_overrun',
            instance: 'string',
            queue: 'jobs',
            jobs: [id(1)],
            expireInSeconds: 1,
          },
        },
      ],
    });
  });

  it('end the hold of an overrunning handler when the worker stops, leaving the handler running', async () => {
    const observed = await Parity.assertSame(async ({ queue, clock }) => {
      await queue.start();
      await queue.createQueue('jobs', { expireInSeconds: 1 });
      await queue.send('jobs', null, { id: id(1) });
      let settled = false;
      const release = new Latch();
      const workId = await queue.work('jobs', {}, async () => {
        await release.wait();
        settled = true;
      });
      try {
        await flush(clock);
        await clock.tick(1000);
        // offWork waits for the worker to stop, which only its stop signal
        // lets it do while the handler runs (worker.js:121-128); the handler
        // is still running when offWork returns.
        await queue.offWork('jobs', { id: workId, wait: true });
        return { handlerSettled: settled };
      } finally {
        release.open();
      }
    });

    assert.deepStrictEqual(observed, { handlerSettled: false });
  });

  it('keep the local group slot of a handler a stop abandoned until that handler settles', async () => {
    const observed = await Parity.assertSame(async ({ queue, clock }) => {
      await queue.start();
      await queue.createQueue('jobs', { expireInSeconds: 1 });
      await queue.send('jobs', null, { id: id(1), group: { id: 'g' } });
      const release = new Latch();
      const first = await queue.work(
        'jobs',
        { localGroupConcurrency: 1 },
        async () => {
          await release.wait();
        },
      );
      const later: string[][] = [];
      try {
        await flush(clock);
        await clock.tick(1000);
        await queue.offWork('jobs', { id: first, wait: true });
        await queue.send('jobs', null, { id: id(2), group: { id: 'g' } });
        await queue.work('jobs', { localGroupConcurrency: 1 }, async (jobs) => {
          later.push(jobs.map((job) => job.id));
        });
        await flush(clock);
        await clock.tick(4000);
        const whileRunning = [...later];
        release.open();
        await flush(clock);
        await clock.tick(2000);
        return { whileRunning, afterSettling: later.length > 0 };
      } finally {
        release.open();
      }
    });

    // manager.js:1279-1292 (12.38.0): g's count drops when the abandoned
    // handler settles, not when the stop ended the wait for it.
    assert.deepStrictEqual(observed, {
      whileRunning: [],
      afterSettling: true,
    });
  });

  it('let a graceful stop wait for the handler in flight', async () => {
    const observed = await Parity.assertSame(async ({ queue, clock }) => {
      await queue.start();
      await queue.createQueue('jobs');
      await queue.send('jobs', null, { id: id(1) });
      const release = new Latch();
      let finished = false;
      await queue.work('jobs', {}, async () => {
        await release.wait();
        finished = true;
      });
      await flush(clock);
      setTimeout(() => release.open(), 50);
      await queue.stop({ graceful: true, close: false });
      return { finished };
    });

    // node_modules/pg-boss/dist/index.js:350-361.
    assert.deepStrictEqual(observed, { finished: true });
  });

  it('take a handler alone as work(name, handler), with default options', async () => {
    const observed = await Parity.assertSame(async ({ queue, clock }) => {
      await queue.start();
      await queue.createQueue('jobs');
      await queue.send('jobs', { n: 1 }, { id: id(1) });
      const ran: unknown[] = [];
      await queue.work('jobs', async ([job]) => {
        ran.push(job?.data);
      });
      await flush(clock);
      return ran;
    });

    // attorney.js:360-363 reads a single argument as the handler.
    assert.deepStrictEqual(observed, [{ n: 1 }]);
  });

  it('wake on a send only through a notify queue, and only for a job due now', async () => {
    const observed = await Parity.assertSame(async ({ queue, clock }) => {
      await queue.start();
      await queue.createQueue('plain');
      await queue.createQueue('notified', { notify: true });
      await queue.createQueue('deferred', { notify: true });
      const ran: Record<string, string[]> = {
        plain: [],
        notified: [],
        deferred: [],
      };
      for (const name of Object.keys(ran)) {
        await queue.work(name, {}, async (jobs) => {
          ran[name]?.push(...jobs.map((job) => job.id));
        });
      }
      await flush(clock);
      await queue.send('plain', null, { id: id(1) });
      await queue.send('notified', null, { id: id(2) });
      await queue.send('deferred', null, { id: id(3), startAfter: 1 });
      await flush(clock);
      const atSend = structuredClone(ran);
      await clock.tick(2000);
      await flush(clock);
      const afterAPoll = structuredClone(ran);
      return { atSend, afterAPoll };
    });

    // A notify queue's send wakes its workers at once when a stored job is due
    // now (node_modules/pg-boss/dist/plans.js:2991-3083, manager.js:1583-1589);
    // other jobs wait for the poll, 30s on a notify queue (attorney.js:654).
    assert.deepStrictEqual(observed, {
      atSend: { plain: [], notified: [id(2)], deferred: [] },
      afterAPoll: { plain: [id(1)], notified: [id(2)], deferred: [] },
    });
  });

  // Each case: the work() options, how many sends follow it back to back, and
  // whether a tick settles the first fetch before them.
  void it.each(
    [
      { label: 'one job a batch, two sends', options: {}, sends: 2 },
      { label: 'one job a batch, three sends', options: {}, sends: 3 },
      {
        label: 'two loops of one job, four sends',
        options: { localConcurrency: 2 },
        sends: 4,
      },
      {
        label: 'two loops of five jobs, three sends',
        options: { batchSize: 5, localConcurrency: 2 },
        sends: 3,
      },
      {
        label: 'two loops of five jobs, three sends after a settled fetch',
        options: { batchSize: 5, localConcurrency: 2 },
        sends: 3,
        settleFirst: true,
      },
      {
        label: 'one loop of five jobs, three sends after a settled fetch',
        options: { batchSize: 5 },
        sends: 3,
        settleFirst: true,
      },
    ],
    ({ label, options, sends, settleFirst }) =>
      it(`run every job sent to a notify queue right after work() within the tick (${label})`, async () => {
        const ids = Array.from({ length: sends }, (_, index) => id(index + 1));
        const observed = await Parity.assertSame(async ({ queue, clock }) => {
          await queue.start();
          await queue.createQueue('jobs', { notify: true });
          const ran: string[] = [];
          await queue.work('jobs', options, async (jobs) => {
            ran.push(...jobs.map((job) => job.id));
          });
          if (settleFirst) {
            await clock.tick(0);
          }
          for (const job of ids) {
            await queue.send('jobs', null, { id: job });
          }
          await clock.tick(0);
          const inTick = ran.toSorted();
          await clock.tick(30000);
          return { inTick, afterBackstop: ran.toSorted() };
        });

        // Each insert raises its NOTIFY as it runs (PGlite's src/pglite.ts:
        // 980-992), and a wake during a fetch makes the loop fetch again
        // (worker.js:97, 107-111), so none waits for the 30s backstop. Which
        // batch takes which job follows PGlite's microtask depth, so only the
        // jobs that ran are compared.
        assert.deepStrictEqual(observed, { inTick: ids, afterBackstop: ids });
      }),
  );

  it('leave a worker waiting out its notify poll when the sent job is not due yet', async () => {
    const observed = await Parity.assertSame(async ({ queue, clock }) => {
      await queue.start();
      await queue.createQueue('jobs', { notify: true });
      const ran: string[] = [];
      await queue.work('jobs', {}, async (jobs) => {
        ran.push(...jobs.map((job) => job.id));
      });
      await flush(clock);
      // Ten seconds into the worker's 30s wait, send a job due in ten more.
      await clock.tick(10_000);
      await queue.send('jobs', null, { id: id(1), startAfter: 10 });
      await flush(clock);
      await clock.tick(20_000);
      await flush(clock);
      return ran;
    });

    // No NOTIFY for a job not due now (plans.js:3002), so the worker keeps
    // its wait and finds the job when that wait ends; a wake would have
    // restarted the 30s wait.
    assert.deepStrictEqual(observed, [id(1)]);
  });

  it('poll a notify queue every 30s, or every notifyPollingIntervalSeconds', async () => {
    const observed = await Parity.assertSame(async ({ queue, clock }) => {
      await queue.start();
      const ran: Record<string, string[]> = { backstop: [], custom: [] };
      for (const name of Object.keys(ran)) {
        await queue.createQueue(name, { notify: true });
      }
      await queue.work('backstop', {}, async (jobs) => {
        ran.backstop?.push(...jobs.map((job) => job.id));
      });
      await queue.work(
        'custom',
        { notifyPollingIntervalSeconds: 10 },
        async (jobs) => {
          ran.custom?.push(...jobs.map((job) => job.id));
        },
      );
      await flush(clock);
      // Jobs due in five seconds wake no one; each waits for its queue's poll.
      await queue.send('backstop', null, { id: id(1), startAfter: 5 });
      await queue.send('custom', null, { id: id(2), startAfter: 5 });
      const at = async (ms: number) => {
        await clock.tick(ms);
        await flush(clock);
        return structuredClone(ran);
      };
      return {
        beforeTen: await at(9_999),
        atTen: await at(1),
        beforeThirty: await at(19_999),
        atThirty: await at(1),
      };
    });

    // notifyPollingIntervalSeconds defaults to max(30s, the base poll)
    // (node_modules/pg-boss/dist/attorney.js:644-656).
    assert.deepStrictEqual(observed, {
      beforeTen: { backstop: [], custom: [] },
      atTen: { backstop: [], custom: [id(2)] },
      beforeThirty: { backstop: [], custom: [id(2)] },
      atThirty: { backstop: [id(1)], custom: [id(2)] },
    });
  });

  it('wake on a send as updateQueue turns notify on or off', async () => {
    const observed = await Parity.assertSame(async ({ queue, clock }) => {
      await queue.start();
      await queue.createQueue('on');
      await queue.updateQueue('on', { notify: true });
      await queue.createQueue('off', { notify: true });
      await queue.updateQueue('off', { notify: false });
      const ran: Record<string, string[]> = { on: [], off: [] };
      for (const name of Object.keys(ran)) {
        await queue.work(name, {}, async (jobs) => {
          ran[name]?.push(...jobs.map((job) => job.id));
        });
      }
      await flush(clock);
      await queue.send('on', null, { id: id(1) });
      await queue.send('off', null, { id: id(2) });
      await flush(clock);
      return ran;
    });

    // updateQueue writes notify like every other queue option
    // (plans.js:1601); a caller that sets up its queues on each start turns
    // it on this way, when createQueue finds the queue already there.
    assert.deepStrictEqual(observed, { on: [id(1)], off: [] });
  });

  it('retry a failed job at the next poll, since fail wakes no worker', async () => {
    const observed = await Parity.assertSame(async ({ queue, clock }) => {
      await queue.start();
      await queue.createQueue('jobs', { retryLimit: 1 });
      let attempts = 0;
      await queue.work('jobs', {}, async () => {
        attempts++;
        throw new Error('handler failed');
      });
      await flush(clock);
      await queue.send('jobs', null, { id: id(1) });
      await flush(clock);
      const afterSend = attempts;
      await clock.tick(2000);
      await flush(clock);
      const afterFirstPoll = attempts;
      await clock.tick(2000);
      await flush(clock);
      return { afterSend, afterFirstPoll, afterSecondPoll: attempts };
    });

    // Only inserts and updates NOTIFY (plans.js:3002, 4014); a failed job's
    // retry is found by the next poll.
    assert.deepStrictEqual(observed, {
      afterSend: 0,
      afterFirstPoll: 1,
      afterSecondPoll: 2,
    });
  });

  it('hand a handler the minimal job, or every column with includeMetadata', async () => {
    const observed = await Parity.assertSame(async ({ queue, clock }) => {
      await queue.start();
      const seen: Record<string, unknown> = {};
      for (const [n, name] of ['plain', 'metadata'].entries()) {
        await queue.createQueue(name);
        await queue.send(name, { n }, { id: id(n + 1), singletonKey: 'k' });
        // The plain worker omits the option, so its default is what runs.
        await queue.work(
          name,
          name === 'metadata' ? { includeMetadata: true } : {},
          async ([job]) => {
            seen[name] = job && {
              keys: Object.keys(job).sort(),
              job: Observe.job(job),
            };
          },
        );
      }
      await flush(clock);
      return seen;
    });

    // JOB_COLUMNS_MIN unless includeMetadata asks for JOB_COLUMNS_ALL
    // (node_modules/pg-boss/dist/plans.js:907-936, 2619), plus the signal
    // the worker adds (manager.js:618).
    const minimal = [
      'data',
      'expireInSeconds',
      'groupId',
      'groupTier',
      'heartbeatSeconds',
      'id',
      'name',
      'retryCount',
    ];
    assert.deepStrictEqual(observed, {
      plain: {
        keys: [...minimal, 'signal'].sort(),
        job: {
          data: { n: 0 },
          expireInSeconds: 900,
          groupId: null,
          groupTier: null,
          heartbeatSeconds: null,
          id: id(1),
          name: 'plain',
          retryCount: 0,
        },
      },
      metadata: {
        keys: [
          ...minimal,
          'signal',
          'blocked',
          'blocking',
          'completedOn',
          'createdOn',
          'deadLetter',
          'deleteAfterSeconds',
          'heartbeatOn',
          'keepUntil',
          'output',
          'pendingDependencies',
          'policy',
          'priority',
          'retryBackoff',
          'retryDelay',
          'retryDelayMax',
          'retryLimit',
          'singletonKey',
          'singletonOn',
          'sourceCreatedOn',
          'sourceId',
          'sourceName',
          'sourceOutput',
          'sourceRetryCount',
          'sourceRootId',
          'startAfter',
          'startedOn',
          'state',
        ].sort(),
        job: {
          blocked: false,
          blocking: false,
          completedOn: null,
          createdOn: 0,
          data: { n: 1 },
          deadLetter: null,
          deleteAfterSeconds: 604800,
          expireInSeconds: 900,
          groupId: null,
          groupTier: null,
          heartbeatOn: 0,
          heartbeatSeconds: null,
          id: id(2),
          keepUntil: 1209600000,
          name: 'metadata',
          output: null,
          pendingDependencies: 0,
          policy: 'standard',
          priority: 0,
          retryBackoff: false,
          retryCount: 0,
          retryDelay: 0,
          retryDelayMax: null,
          retryLimit: 2,
          singletonKey: 'k',
          singletonOn: null,
          sourceCreatedOn: null,
          sourceId: null,
          sourceName: null,
          sourceOutput: null,
          sourceRetryCount: null,
          sourceRootId: null,
          startAfter: 0,
          startedOn: 0,
          state: 'active',
        },
      },
    });
  });

  it('stop every loop of one work() call by its id, or a queue by name once its handlers finish, with offWork', async () => {
    const observed = await Parity.assertSame(async ({ queue, clock }) => {
      await queue.start();
      await queue.createQueue('jobs');
      let claimed = 0;
      let finished = 0;
      const finish = new Latch();
      const first = await queue.work(
        'jobs',
        { localConcurrency: 2 },
        async (jobs) => {
          claimed += jobs.length;
        },
      );
      await queue.work('jobs', {}, async (jobs) => {
        claimed += jobs.length;
        await finish.wait();
        finished += jobs.length;
      });
      await flush(clock);
      // Both of the first call's loops stop: only the second call's single
      // loop takes one of the two jobs at the next poll.
      await queue.offWork('jobs', { id: first });
      await queue.send('jobs', null, { id: id(1) });
      await queue.send('jobs', null, { id: id(2) });
      await clock.tick(2000);
      const claimedAfterOnePoll = claimed;
      // Waits by default for the handler still running, which finishes only
      // once offWork has done all it can do beside it.
      const stopped = queue.offWork('jobs').then(() => finished);
      await flush(clock);
      finish.open();
      return {
        claimedAfterOnePoll,
        finishedWhenOffWorkReturned: await stopped,
      };
    });

    // offWork matches a work() call's id against every loop it started and
    // waits unless told not to (manager.js:1427-1457).
    assert.deepStrictEqual(observed, {
      claimedAfterOnePoll: 1,
      finishedWhenOffWorkReturned: 1,
    });
  });
});
