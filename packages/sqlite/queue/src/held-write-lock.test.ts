import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import type { Warning } from 'pg-boss';

import { Latch, untilAborted } from '@zukhruf/async';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { open } from '@zukhruf/sqlite-open';
import { waitFor } from '@zukhruf/testing/async';
import { Sqlite } from '@zukhruf/testing/sqlite';

import { type JobQueue, SqliteJobQueue } from './index.ts';
import { openQueueFile } from './testing/queue-file.ts';
import { SqliteJobQueueThread } from './thread/index.ts';

interface Write {
  readonly method: string;
  // The rows the write needs, made before the lock: the id of a job, or ''.
  readonly arrange: (queue: SqliteJobQueue) => Promise<string>;
  readonly write: (queue: SqliteJobQueue, id: string) => Promise<unknown>;
  readonly check: (
    queue: SqliteJobQueue,
    id: string,
    result: unknown,
  ) => Promise<void>;
}

const nothing = async () => '';
const queued = async (queue: SqliteJobQueue) =>
  String(await queue.send('q', { n: 1 }));
const active = async (queue: SqliteJobQueue) => {
  const id = await queued(queue);
  await queue.fetch('q');
  return id;
};
const settledOne = async (
  _queue: SqliteJobQueue,
  _id: string,
  result: unknown,
) => assert.partialDeepStrictEqual(result, { affected: 1 });

const writes: Write[] = [
  {
    method: 'updateQueue',
    arrange: nothing,
    write: (queue) => queue.updateQueue('q', { retryLimit: 5 }),
    check: async (queue) =>
      assert.equal((await queue.getQueues(['q']))[0]?.retryLimit, 5),
  },
  {
    method: 'deleteQueue',
    arrange: async (queue) => {
      await queue.createQueue('gone');
      return '';
    },
    write: (queue) => queue.deleteQueue('gone'),
    check: async (queue) =>
      assert.deepEqual(await queue.getQueues(['gone']), []),
  },
  {
    method: 'getQueueStats',
    arrange: nothing,
    write: (queue) => queue.getQueueStats('q'),
    check: async (_queue, _id, result) =>
      assert.equal(Array.isArray(result) && result.length, 1),
  },
  {
    method: 'fetch',
    arrange: queued,
    write: (queue) => queue.fetch('q'),
    check: async (_queue, id, result) =>
      assert.deepEqual(
        Array.isArray(result) && result.map((job: { id: string }) => job.id),
        [id],
      ),
  },
  {
    method: 'cancel',
    arrange: queued,
    write: (queue, id) => queue.cancel('q', id),
    check: settledOne,
  },
  {
    method: 'complete',
    arrange: active,
    write: (queue, id) => queue.complete('q', id),
    check: settledOne,
  },
  {
    method: 'touch',
    arrange: active,
    write: (queue, id) => queue.touch('q', id),
    check: settledOne,
  },
  {
    method: 'fail',
    arrange: active,
    write: (queue, id) => queue.fail('q', id),
    check: settledOne,
  },
  {
    method: 'schedule',
    arrange: nothing,
    write: (queue) => queue.schedule('q', '0 0 * * *'),
    check: async () => {},
  },
  {
    method: 'unschedule',
    arrange: async (queue) => {
      await queue.schedule('q', '0 0 * * *');
      return '';
    },
    write: (queue) => queue.unschedule('q'),
    check: async () => {},
  },
];

// pg-boss on Postgres waits for a lock with no limit (lock_timeout 0), so a
// write that meets the lock of another process waits for it here too (#4355).
// Each case has its own file, and a try never blocks the thread: the queue's
// connection has no busy timeout (ADR 0009).
describe(
  'a write lock that another process holds',
  { concurrency: true },
  () => {
    it('a send waits while another process holds the write lock, and gives the id of its job once the lock is free', async () => {
      await using dir = await new TemporaryFiles().directory('sqlite-queue-');
      const path = join(dir.path, 'queue.db');
      using connection = openQueueFile(path);
      const queue = new SqliteJobQueue(new SqliteDatabase(connection), {
        schedule: false,
        supervise: false,
      });
      try {
        await queue.start();
        await queue.createQueue('q');
        // The holder lets the lock go after 7 s by itself.
        await using _lock = await new Sqlite().writeLock(path, 7000);

        const id = await queue.send('q', { n: 1 });

        assert.equal(typeof id, 'string');
        const [job] = await queue.findJobs('q', { id: String(id) });
        assert.deepEqual(job?.data, { n: 1 });
      } finally {
        await queue.stop({ graceful: false });
      }
    });

    // pg-boss runs its create plan in locked() (plans.js:154), and the first
    // call provisions the tables as it does (docs/adr/0012).
    it("a start on a new file waits while another process holds the write lock, and makes the queue's tables once the lock is free", async () => {
      await using dir = await new TemporaryFiles().directory('sqlite-queue-');
      const path = join(dir.path, 'queue.db');
      using connection = openQueueFile(path);
      const queue = new SqliteJobQueue(new SqliteDatabase(connection), {
        schedule: false,
        supervise: false,
      });
      try {
        {
          // The holder lets the lock go after 7 s by itself.
          await using _lock = await new Sqlite().writeLock(path, 7000);
          await queue.start();
        }

        await queue.createQueue('q');

        assert.deepEqual(
          (await queue.getQueues()).map(({ name }) => name),
          ['q'],
        );
      } finally {
        await queue.stop({ graceful: false });
      }
    });

    // The first listen provisions the tables of the notifications, a write
    // that waits for the lock as start's own provision does: a listen that
    // failed would leave the workers on their poll for the life of the queue.
    void test.each(
      [
        {
          form: 'SqliteJobQueue',
          open: (path: string, warnings: Warning[]) => {
            const connection = openQueueFile(path);
            const queue = new SqliteJobQueue(new SqliteDatabase(connection), {
              schedule: false,
              supervise: false,
              useListenNotify: true,
            });
            queue.on('warning', (warning) => {
              warnings.push(warning);
            });
            return {
              queue,
              [Symbol.asyncDispose]: async () => {
                await queue.stop({ graceful: false });
                connection.close();
              },
            };
          },
        },
        {
          form: 'SqliteJobQueueThread',
          open: (path: string, warnings: Warning[]) => {
            const queue = new SqliteJobQueueThread({
              path,
              schedule: false,
              supervise: false,
              useListenNotify: true,
            });
            queue.on('warning', (warning) => {
              warnings.push(warning);
            });
            return {
              queue,
              [Symbol.asyncDispose]: () => queue[Symbol.asyncDispose](),
            };
          },
        },
      ],
      ({ form, open: openForm }) =>
        test(`a start of ${form} with useListenNotify on a file without the tables of the notifications waits while another process holds the write lock, then listens: no warning, and a send wakes a worker that polls once an hour`, async (t) => {
          // Arrange: the queue's own tables are there, so only the tables of
          // the notifications meet the lock.
          await using dir = await new TemporaryFiles().directory(
            'sqlite-queue-',
          );
          const path = join(dir.path, 'queue.db');
          {
            using connection = openQueueFile(path);
            await new SqliteJobQueue(new SqliteDatabase(connection), {
              schedule: false,
              supervise: false,
            }).getQueues();
          }
          const warnings: Warning[] = [];
          await using subject = openForm(path, warnings);
          const queue: JobQueue = subject.queue;
          const handled = Promise.withResolvers<unknown>();

          // Act: the holder lets the lock go after 500 ms by itself.
          {
            await using _lock = await new Sqlite().writeLock(path, 500);
            await queue.start();
          }

          // Assert
          assert.deepEqual(warnings, []);
          await queue.createQueue('jobs', { notify: true });
          await queue.work(
            'jobs',
            { pollingIntervalSeconds: 3600 },
            ([job]) => {
              handled.resolve(job?.data);
              return Promise.resolve();
            },
          );
          await queue.send('jobs', { n: 1 });
          assert.deepEqual(await untilAborted(handled.promise, t.signal), {
            n: 1,
          });
        }),
    );

    it('a stop ends the wait of a send, which rejects with SQLITE_BUSY while the other process still holds the lock', async () => {
      await using dir = await new TemporaryFiles().directory('sqlite-queue-');
      const path = join(dir.path, 'queue.db');
      using connection = openQueueFile(path);
      const queue = new SqliteJobQueue(new SqliteDatabase(connection), {
        schedule: false,
        supervise: false,
      });
      await queue.start();
      await queue.createQueue('q');
      // The disposal at the end of the test lets the lock go.
      await using _lock = await new Sqlite().writeLock(path, 600_000);
      const sent = queue.send('q', { n: 1 });

      await queue.stop({ graceful: false });

      await assert.rejects(sent, { code: 'ERR_SQLITE_ERROR', errcode: 5 });
    });

    // A connection that holds a read transaction gets SQLITE_BUSY at once for
    // the write lock, and a wait cannot end it: the other writer may commit
    // past its snapshot (btree.c:3770-3771).
    it('a send in a transaction of the caller fails with SQLITE_BUSY at once, while the other process still holds the lock', async () => {
      await using dir = await new TemporaryFiles().directory('sqlite-queue-');
      const path = join(dir.path, 'queue.db');
      using database = open(path);
      const queue = new SqliteJobQueue(new SqliteDatabase(database), {
        schedule: false,
        supervise: false,
      });
      try {
        await queue.start();
        await queue.createQueue('q');
        database.exec('BEGIN');
        database.prepare('SELECT count(*) FROM pgboss_job').get();
        // The disposal at the end of the test lets the lock go.
        await using _lock = await new Sqlite().writeLock(path, 600_000);

        await assert.rejects(queue.send('q', { n: 1 }), {
          code: 'ERR_SQLITE_ERROR',
          errcode: 5,
        });
      } finally {
        if (database.isTransaction) database.exec('ROLLBACK');
        await queue.stop({ graceful: false });
      }
    });

    // pg-boss runs createQueue in its locked() transaction, with SET LOCAL
    // lock_timeout = 30000 (plans.js:4704-4716).
    it('a createQueue gives up with SQLITE_BUSY once it has waited 30 s for the lock', async () => {
      await using dir = await new TemporaryFiles().directory('sqlite-queue-');
      const path = join(dir.path, 'queue.db');
      using connection = openQueueFile(path);
      const queue = new SqliteJobQueue(new SqliteDatabase(connection), {
        schedule: false,
        supervise: false,
      });
      try {
        await queue.start();
        // The disposal at the end of the test lets the lock go.
        await using _lock = await new Sqlite().writeLock(path, 600_000);
        const started = performance.now();

        await assert.rejects(queue.createQueue('q'), {
          code: 'ERR_SQLITE_ERROR',
          errcode: 5,
        });

        const waited = performance.now() - started;
        assert.ok(waited >= 30_000, `createQueue gave up after ${waited} ms`);
      } finally {
        await queue.stop({ graceful: false });
      }
    });

    void test.each(writes, ({ method, arrange, write, check }) =>
      test(`${method} waits while another process holds the write lock, and lands once the lock is free`, async () => {
        await using dir = await new TemporaryFiles().directory('sqlite-queue-');
        const path = join(dir.path, 'queue.db');
        using connection = openQueueFile(path);
        const queue = new SqliteJobQueue(new SqliteDatabase(connection), {
          schedule: false,
          supervise: false,
        });
        try {
          await queue.start();
          await queue.createQueue('q');
          const id = await arrange(queue);
          let result: unknown;
          {
            // The holder lets the lock go after 7 s by itself.
            await using _lock = await new Sqlite().writeLock(path, 7000);
            result = await write(queue, id);
          }
          await check(queue, id, result);
        } finally {
          await queue.stop({ graceful: false });
        }
      }),
    );

    it("a worker's settle waits while another process holds the write lock, and its job completes on its first attempt once the lock is free", async (t) => {
      await using dir = await new TemporaryFiles().directory('sqlite-queue-');
      const path = join(dir.path, 'queue.db');
      using connection = openQueueFile(path);
      const queue = new SqliteJobQueue(new SqliteDatabase(connection), {
        schedule: false,
        supervise: false,
      });
      const errors: unknown[] = [];
      queue.on('error', (error) => {
        errors.push(error);
      });
      try {
        await queue.start();
        await queue.createQueue('q');
        const started = new Latch();
        const finish = new Latch();
        await queue.work('q', async () => {
          started.open();
          await finish.wait();
        });
        const id = String(await queue.send('q', { n: 1 }));
        await started.wait();
        {
          await using _lock = await new Sqlite().writeLock(path, 7000);
          finish.open();

          await waitFor(
            async () => {
              const [job] = await queue.findJobs('q', { id });
              // A failed settle would fail the job and run its handler again.
              assert.partialDeepStrictEqual(job, {
                state: 'completed',
                retryCount: 0,
              });
            },
            { signal: t.signal, interval: 250 },
          );
        }
        assert.deepEqual(errors, []);
      } finally {
        await queue.stop({ graceful: false });
      }
    });

    it("a worker's fetch waits while another process holds the write lock, and its job runs once the lock is free", async (t) => {
      await using dir = await new TemporaryFiles().directory('sqlite-queue-');
      const path = join(dir.path, 'queue.db');
      using connection = openQueueFile(path);
      const queue = new SqliteJobQueue(new SqliteDatabase(connection), {
        schedule: false,
        supervise: false,
      });
      const errors: unknown[] = [];
      queue.on('error', (error) => {
        errors.push(error);
      });
      try {
        await queue.start();
        await queue.createQueue('q');
        const id = String(await queue.send('q', { n: 1 }));
        {
          // The holder lets the lock go after 7 s by itself.
          await using _lock = await new Sqlite().writeLock(path, 7000);
          await queue.work('q', async () => {});

          await waitFor(
            async () => {
              const [job] = await queue.findJobs('q', { id });
              assert.equal(job?.state, 'completed');
            },
            { signal: t.signal, interval: 250 },
          );
        }
        // A fetch that failed would be an error event of the worker.
        assert.deepEqual(errors, []);
      } finally {
        await queue.stop({ graceful: false });
      }
    });
  },
);
