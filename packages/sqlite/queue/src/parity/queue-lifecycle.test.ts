import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { type Clock, PgBoss, type UpdateQueueOptions } from 'pg-boss';

import { TemporaryFiles } from '@zukhruf/fs';
import { open } from '@zukhruf/sqlite-open';

import { SqliteJobQueue } from '../index.ts';
import { Parity } from './parity.ts';

// { retryLimit: undefined }, which pg-boss's types cannot hold under
// exactOptionalPropertyTypes.
const onlyUndefined = (): UpdateQueueOptions => {
  const options: UpdateQueueOptions = {};
  Reflect.set(options, 'retryLimit', undefined);
  return options;
};

// What a call did: resolved, or the error class and message it rejected with,
// plus a driver error's SQLSTATE (pg-boss's validation throws AssertionError,
// its other guards Error).
async function outcome(call: () => Promise<unknown>) {
  try {
    await call();
    return 'resolved';
  } catch (error) {
    if (!Error.isError(error)) {
      return String(error);
    }
    const code =
      error.name === 'error' && 'code' in error ? ` (${error.code})` : '';
    return `${error.name}: ${error.message}${code}`;
  }
}

describe('queue lifecycle', () => {
  it('rejects a clock missing any method at construction, as pg-boss does', () => {
    // Each clock arrives untyped, the way a JavaScript caller passes one.
    const clocks = {
      empty: JSON.parse('{}'),
      nowOnly: Object.assign(JSON.parse('{}'), { now: () => 0 }),
      noIntervals: Object.assign(JSON.parse('{}'), {
        now: () => 0,
        setTimeout: () => 0,
        clearTimeout: () => {},
      }),
    };
    const thrown = (construct: () => unknown) => {
      try {
        construct();
        return 'constructed';
      } catch (error) {
        return Error.isError(error)
          ? `${error.name}: ${error.message}`
          : String(error);
      }
    };
    const observe = (construct: (clock: Clock) => unknown) =>
      Object.fromEntries(
        Object.entries(clocks).map(([label, clock]) => [
          label,
          thrown(() => construct(clock)),
        ]),
      );

    // pg-boss checks the clock while reading its configuration, before it
    // touches a database (node_modules/pg-boss/dist/attorney.js:433-442).
    const pgBoss = observe(
      (clock) =>
        new PgBoss({
          connectionString: 'postgres://unused',
          clock,
        }),
    );
    const sqlite = observe(
      (clock) =>
        new SqliteJobQueue({ path: 'unused.sqlite', schedule: false, clock }),
    );

    assert.deepStrictEqual(sqlite, pgBoss);
    assert.deepStrictEqual(pgBoss, {
      empty: 'AssertionError: configuration assert: clock must implement now()',
      nowOnly:
        'AssertionError: configuration assert: clock must implement setTimeout()',
      noIntervals:
        'AssertionError: configuration assert: clock must implement setInterval()',
    });
  });

  it('accepts each call before start on the database that its host installed, as pg-boss with migrate: false does', async () => {
    const observed = await Parity.assertSameOnTheMainThread(
      'The thread form owns its file and opens it at start(), so a call before start() meets "Database not opened", as pg-boss with its own connection does (the test "refuses SQL before start … when it owns its database").',
      async ({ queue }) => ({
        createQueue: await outcome(() => queue.createQueue('early')),
        send: typeof (await queue.send('early', { n: 1 })),
        findJobs: (await queue.findJobs('early')).length,
        work: typeof (await queue.work('early', {}, async () => {})),
      }),
    );

    assert.deepStrictEqual(observed, {
      createQueue: 'resolved',
      send: 'string',
      findJobs: 1,
      work: 'string',
    });
  });

  it('rejects or accepts each call around start and stop as pg-boss does', async () => {
    const observed = await Parity.assertSame(async ({ queue }) => {
      const started = await queue.start();
      const startedAgain = await queue.start();
      await queue.createQueue('jobs');
      await queue.stop({ graceful: true, close: false });
      const afterStop = {
        send: await outcome(() => queue.send('jobs', { n: 1 })),
        work: await outcome(() => queue.work('jobs', {}, async () => {})),
      };
      return {
        startReturnsQueue: started === queue && startedAgain === queue,
        afterStop,
      };
    });

    assert.deepStrictEqual(observed, {
      startReturnsQueue: true,
      afterStop: {
        send: 'resolved',
        work: 'Error: Workers are disabled. pg-boss is stopped',
      },
    });
  });

  // No in-process oracle runs pg-boss on its own connection (that needs a
  // Postgres server), so this pins pg-boss 12.39.0's message for it by
  // citation: node_modules/pg-boss/dist/db.js:112.
  it('refuses SQL before start and after a closing stop when it owns its database, and reopens it on restart', async () => {
    await using dir = await new TemporaryFiles().directory('queue-owned-');
    {
      using installing = open(join(dir.path, 'queue.sqlite'));
      SqliteJobQueue.install(installing, { rows: 'keep' });
    }
    const queue = new SqliteJobQueue({
      path: join(dir.path, 'queue.sqlite'),
      schedule: false,
    });
    try {
      const beforeStart = await outcome(() => queue.createQueue('jobs'));
      await queue.start();
      await queue.createQueue('jobs');
      const whileStarted = await outcome(() => queue.send('jobs', { n: 1 }));
      // A bare stop() closes it: pg-boss's close defaults to true
      // (node_modules/pg-boss/dist/index.js:273).
      await queue.stop();
      const afterClose = await outcome(() => queue.send('jobs', { n: 1 }));
      await queue.start();
      const afterRestart = await outcome(() => queue.send('jobs', { n: 2 }));
      // Stopped without closing, a later closing stop still closes it
      // (node_modules/pg-boss/dist/index.js:278-286).
      await queue.stop({ close: false });
      const afterKeepOpen = await outcome(() => queue.send('jobs', { n: 3 }));
      await queue.stop();
      const afterLateClose = await outcome(() => queue.send('jobs', { n: 4 }));

      const notOpened =
        'AssertionError: Database not opened. Call start() before using pg-boss, or again after stop().';
      assert.deepStrictEqual(
        {
          beforeStart,
          whileStarted,
          afterClose,
          afterRestart,
          afterKeepOpen,
          afterLateClose,
        },
        {
          beforeStart: notOpened,
          whileStarted: 'resolved',
          afterClose: notOpened,
          afterRestart: 'resolved',
          afterKeepOpen: 'resolved',
          afterLateClose: notOpened,
        },
      );
    } finally {
      await queue.stop({ graceful: false, close: true });
    }
  });

  // pg-boss returns its #startingPromise to a start that comes while one
  // runs (node_modules/pg-boss/dist/index.js:141-146).
  it('rejects a start that comes during a failing start with the same error', async () => {
    await using dir = await new TemporaryFiles().directory('queue-start-');
    const queue = new SqliteJobQueue({
      path: join(dir.path, 'missing', 'queue.sqlite'),
      schedule: false,
    });
    try {
      const [first, second] = await Promise.all([
        outcome(() => queue.start()),
        outcome(() => queue.start()),
      ]);

      assert.notEqual(first, 'resolved');
      assert.equal(second, first);
    } finally {
      await queue.stop({ graceful: false, close: true });
    }
  });

  it('checks start() attempts before anything else, as pg-boss does', async () => {
    const observed = await Parity.assertSame(async ({ queue }) => {
      // As an untyped caller sends them.
      const start = (attempts: unknown) =>
        outcome(() => Reflect.apply(queue.start, queue, [{ attempts }]));
      return {
        zero: await start(0),
        fraction: await start(1.5),
        text: await start('2'),
        three: await start(3),
      };
    });

    // index.js:133-135 (12.37.0)
    const refused =
      'AssertionError: start() attempts must be an integer of 1 or more';
    assert.deepStrictEqual(observed, {
      zero: refused,
      fraction: refused,
      text: refused,
      three: 'resolved',
    });
  });

  // index.js:162-197, 260-265 (12.37.0): PGlite cannot fail a start without an
  // assertion, so this has no pg-boss run beside it.
  it('tries start() again after a failure that is not an assertion, warns once, and stop() ends the wait', async () => {
    await using dir = await new TemporaryFiles().directory('queue-start-');
    const path = join(dir.path, 'missing', 'queue.sqlite');
    const exhausted = new SqliteJobQueue({ path, schedule: false });
    const warnings: unknown[] = [];
    exhausted.on('warning', (warning) => warnings.push(warning));
    const stopped = new SqliteJobQueue({ path, schedule: false });
    try {
      const started = performance.now();
      const twice = await outcome(() => exhausted.start({ attempts: 2 }));
      const waited = performance.now() - started;

      // The stop comes with the warning of the first failed attempt, before
      // its wait, and the folder exists after it: a second attempt would
      // open the file, so only the stop's cancel keeps the start failed. A
      // stop that came after the folder would race the real 1 s wait (#7349).
      const stopping = Promise.withResolvers<void>();
      stopped.on('warning', () => {
        stopped
          .stop({ graceful: false, close: true })
          .then(stopping.resolve, stopping.reject);
      });
      const waiting = outcome(() => stopped.start({ attempts: 5 }));
      await stopping.promise;
      await mkdir(join(dir.path, 'missing'));
      const cancelled = await waiting;

      assert.notEqual(twice, 'resolved');
      assert.ok(waited >= 900, `waited ${waited} ms between the attempts`);
      assert.deepStrictEqual(
        warnings.map((warning) => Reflect.get(Object(warning), 'data')),
        [
          {
            type: 'start_retry',
            attempts: 2,
            error: twice.replace(/^\w+: /, ''),
          },
        ],
      );
      assert.equal(cancelled, twice);
    } finally {
      await exhausted.stop({ graceful: false, close: true });
      await stopped.stop({ graceful: false, close: true });
    }
  });

  it('validates updateQueue options the way pg-boss does', async () => {
    // pg-boss's UpdateQueueOptions type omits policy and partition; an
    // untyped caller can still pass them, which is what pg-boss guards.
    const withPolicy = { policy: 'exclusive', retryLimit: 1 };
    const withPartition = { partition: true, retryLimit: 1 };

    const observed = await Parity.assertSame(async ({ queue }) => {
      await queue.start();
      await queue.createQueue('jobs');
      return {
        policy: await outcome(() => queue.updateQueue('jobs', withPolicy)),
        partition: await outcome(() =>
          queue.updateQueue('jobs', withPartition),
        ),
        empty: await outcome(() => queue.updateQueue('jobs', {})),
        onlyUndefined: await outcome(() =>
          queue.updateQueue('jobs', onlyUndefined()),
        ),
        missingQueue: await outcome(() =>
          queue.updateQueue('missing', { retryLimit: 1 }),
        ),
      };
    });

    assert.deepStrictEqual(observed, {
      policy: 'Error: queue policy cannot be changed after creation',
      partition: 'Error: queue partitioning cannot be changed after creation',
      empty: 'AssertionError: no properties found to update',
      onlyUndefined: 'AssertionError: retryLimit must be an integer >= 0',
      missingQueue: 'resolved',
    });
  });

  it('applies a valid updateQueue to jobs sent afterwards', async () => {
    const job = '00000000-0000-4000-8000-000000000001';

    const observed = await Parity.assertSame(async ({ queue }) => {
      await queue.start();
      await queue.createQueue('jobs', { retryLimit: 1 });
      await queue.updateQueue('jobs', { retryLimit: 4 });
      const notifyOnly = await outcome(() =>
        queue.updateQueue('jobs', { notify: true }),
      );
      await queue.send('jobs', { n: 1 }, { id: job });
      const [sent] = await queue.findJobs('jobs', { id: job });
      return { notifyOnly, retryLimit: sent?.retryLimit };
    });

    assert.deepStrictEqual(observed, { notifyOnly: 'resolved', retryLimit: 4 });
  });

  it('keeps or clears each queue setting an updateQueue null names, as pg-boss does', async () => {
    const settings = {
      retryLimit: 4,
      retryDelay: 6,
      retryBackoff: true,
      retryDelayMax: 50,
      expireInSeconds: 120,
      retentionSeconds: 500,
      deleteAfterSeconds: 30,
      heartbeatSeconds: 40,
      deadLetter: 'dlq',
      warningQueueSize: 7,
      notify: true,
    };

    const observed = await Parity.assertSame(async ({ queue }) => {
      await queue.start();
      await queue.createQueue('dlq');
      const results: Record<string, unknown> = {};
      for (const [n, key] of Object.keys(settings).entries()) {
        const name = `q-${key}`;
        await queue.createQueue(name, settings);
        // The null arrives as an untyped caller sends it: as parsed JSON,
        // since most option types do not admit null.
        const update = await outcome(() =>
          queue.updateQueue(name, JSON.parse(`{"${key}":null}`)),
        );
        const id = `00000000-0000-4000-8000-${String(n + 1).padStart(12, '0')}`;
        await queue.send(name, null, { id });
        const [job] = await queue.findJobs(name, { id });
        results[key] = {
          update,
          job: job && {
            retryLimit: job.retryLimit,
            retryDelay: job.retryDelay,
            retryBackoff: job.retryBackoff,
            retryDelayMax: job.retryDelayMax,
            expireInSeconds: job.expireInSeconds,
            retentionSeconds:
              (job.keepUntil.getTime() - job.startAfter.getTime()) / 1000,
            deleteAfterSeconds: job.deleteAfterSeconds,
            heartbeatSeconds: job.heartbeatSeconds,
            deadLetter: job.deadLetter,
          },
        };
      }
      return results;
    });

    // updateQueue COALESCEs every column but three to its stored value, so a
    // null that passes validation (deleteAfterSeconds, warningQueueSize)
    // keeps it; retryDelayMax, heartbeatSeconds and deadLetter take a present
    // key's value, so null clears them
    // (node_modules/pg-boss/dist/plans.js:1584-1606; attorney.js:91-102).
    // warningQueueSize reaches no job, so only its update is observed.
    const { warningQueueSize, notify, ...onJob } = settings;
    const kept = { update: 'resolved', job: onJob };
    const rejected = (message: string) => ({
      update: `AssertionError: ${message}`,
      job: onJob,
    });
    const cleared = (key: string) => ({
      update: 'resolved',
      job: { ...onJob, [key]: null },
    });
    assert.deepStrictEqual(observed, {
      retryLimit: rejected('retryLimit must be an integer >= 0'),
      retryDelay: rejected('retryDelay must be an integer >= 0'),
      retryBackoff: rejected('retryBackoff must be either true or false'),
      retryDelayMax: cleared('retryDelayMax'),
      expireInSeconds: rejected(
        'configuration assert: expireInSeconds must be at least every second',
      ),
      retentionSeconds: rejected(
        'configuration assert: retentionSeconds must be at least every second',
      ),
      deleteAfterSeconds: kept,
      heartbeatSeconds: cleared('heartbeatSeconds'),
      deadLetter: cleared('deadLetter'),
      warningQueueSize: kept,
      notify: rejected('notify must be a boolean'),
    });
  });

  it('validates every queue option the way pg-boss does', async () => {
    // Wrongly typed values arrive the way an untyped caller sends them: as
    // parsed JSON, which the option types cannot reject at compile time.
    const invalid = {
      retryDelay: '{"retryDelay":-1}',
      retryLimit: '{"retryLimit":1.5}',
      retryBackoff: '{"retryBackoff":"yes"}',
      retryDelayMaxWithoutBackoff: '{"retryDelayMax":5}',
      retryDelayMaxNegative: '{"retryBackoff":true,"retryDelayMax":-1}',
      expireInSecondsZero: '{"expireInSeconds":0}',
      expireInSecondsOverTwoWeeks: '{"expireInSeconds":1209601}',
      retentionSeconds: '{"retentionSeconds":0}',
      deleteAfterSeconds: '{"deleteAfterSeconds":-1}',
      heartbeatSeconds: '{"heartbeatSeconds":5}',
      notify: '{"notify":"yes"}',
      deadLetterType: '{"deadLetter":5}',
      deadLetterName: '{"deadLetter":"bad name!"}',
    };

    const observed = await Parity.assertSame(async ({ queue }) => {
      await queue.start();
      const results: Record<string, string> = {};
      for (const [label, config] of Object.entries(invalid)) {
        results[label] = await outcome(() =>
          queue.createQueue(`q-${label}`, JSON.parse(config)),
        );
      }
      return results;
    });

    for (const [label, result] of Object.entries(observed)) {
      assert.match(result, /^AssertionError: /, label);
    }
  });

  it('rejects invalid queue names on every method the way pg-boss does', async () => {
    const observed = await Parity.assertSame(async ({ queue }) => {
      await queue.start();
      const byMethod = async (name: string) => ({
        send: await outcome(() => queue.send(name, { n: 1 })),
        work: await outcome(() => queue.work(name, {}, async () => {})),
        findJobs: await outcome(() => queue.findJobs(name)),
        cancel: await outcome(() =>
          queue.cancel(name, '00000000-0000-4000-8000-000000000001'),
        ),
        fail: await outcome(() =>
          queue.fail(name, '00000000-0000-4000-8000-000000000001'),
        ),
        deleteQueue: await outcome(() => queue.deleteQueue(name)),
        schedule: await outcome(() => queue.schedule(name, '* * * * *')),
        unschedule: await outcome(() => queue.unschedule(name)),
      });
      return {
        empty: await byMethod(''),
        invalid: await byMethod('bad name!'),
      };
    });

    const invalid =
      'AssertionError: Name can only contain alphanumeric characters, underscores, hyphens, periods, or forward slashes';
    assert.deepStrictEqual(observed, {
      empty: {
        send: 'AssertionError: boss requires all jobs to have a queue name',
        work: 'AssertionError: queue name is required',
        findJobs: 'AssertionError: Name is required',
        cancel: 'AssertionError: Name is required',
        fail: 'AssertionError: Name is required',
        deleteQueue: 'AssertionError: Name is required',
        schedule: 'AssertionError: boss requires all jobs to have a queue name',
        unschedule: 'resolved',
      },
      invalid: {
        send: invalid,
        work: 'resolved',
        findJobs: invalid,
        cancel: invalid,
        fail: invalid,
        deleteQueue: invalid,
        schedule: 'error: Queue bad name! not found (23503)',
        unschedule: 'resolved',
      },
    });
  });

  it('validates createQueue and deleteQueue the way pg-boss does', async () => {
    const job = '00000000-0000-4000-8000-000000000001';
    const partitioned = '00000000-0000-4000-8000-000000000002';
    const withBogusPolicy = { policy: 'bogus' };

    const observed = await Parity.assertSame(async ({ queue }) => {
      await queue.start();
      const results = {
        invalidName: await outcome(() => queue.createQueue('bad name!')),
        invalidPolicy: await outcome(() =>
          queue.createQueue('a', withBogusPolicy),
        ),
        invalidRetryLimit: await outcome(() =>
          queue.createQueue('b', { retryLimit: -1 }),
        ),
        deadLetterItself: await outcome(() =>
          queue.createQueue('c', { deadLetter: 'c' }),
        ),
        deadLetterMissing: await outcome(() =>
          queue.createQueue('d', { deadLetter: 'nowhere' }),
        ),
        partitioned: await outcome(() =>
          queue.createQueue('e', { partition: true }),
        ),
        createdTwice: await outcome(async () => {
          await queue.createQueue('f', { retryLimit: 1 });
          await queue.createQueue('f', { retryLimit: 5 });
        }),
        deleteMissing: await outcome(() => queue.deleteQueue('nowhere')),
        sendAfterDelete: await outcome(async () => {
          await queue.createQueue('g');
          await queue.deleteQueue('g');
          await queue.send('g', { n: 1 });
        }),
      };
      await queue.send('f', { n: 1 }, { id: job });
      const [created] = await queue.findJobs('f', { id: job });
      const partitionedJob = await queue.send(
        'e',
        { n: 1 },
        { id: partitioned },
      );
      return {
        ...results,
        keptFirstOptions: created?.retryLimit,
        partitionedQueueTakesJobs: partitionedJob,
      };
    });

    assert.deepStrictEqual(observed, {
      invalidName:
        'AssertionError: Name can only contain alphanumeric characters, underscores, hyphens, periods, or forward slashes',
      invalidPolicy: 'AssertionError: bogus is not a valid queue policy',
      invalidRetryLimit: 'AssertionError: retryLimit must be an integer >= 0',
      deadLetterItself: 'AssertionError: deadLetter cannot be itself',
      deadLetterMissing: 'Error: Queue nowhere does not exist',
      partitioned: 'resolved',
      createdTwice: 'resolved',
      deleteMissing: 'resolved',
      sendAfterDelete: 'Error: Queue g does not exist',
      keptFirstOptions: 1,
      partitionedQueueTakesJobs: partitioned,
    });
  });
});
