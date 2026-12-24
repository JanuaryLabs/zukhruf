import { AssertionError } from 'node:assert';
import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type SuiteContext,
  type TestContext,
  describe,
  getTestContext,
} from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { type Clock, TestClock, systemClock } from 'pg-boss';

import { Latch, untilAborted } from '@zukhruf/async';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { TemporaryFiles } from '@zukhruf/fs';
import { it } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';
import { omittedFields } from '@zukhruf/rpc';
import { SchemaDriftError } from '@zukhruf/schema-drift';
import { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';
import { QueueFullError } from '@zukhruf/sqlite-notify';
import { SQLITE_BUSY, open, sqliteResultCode } from '@zukhruf/sqlite-open';
import { waitFor } from '@zukhruf/testing/async';
import { Sqlite } from '@zukhruf/testing/sqlite';

import {
  DatabaseError,
  type JobQueue,
  SqliteJobQueue,
  SqliteJobQueueWarning,
  UnsupportedStartAfterError,
} from '../index.ts';
import { ofWorker } from '../testing/of-worker.ts';
import { openQueueFile } from '../testing/queue-file.ts';
import { SqliteJobQueueThread } from './index.ts';

/** What an attachable clock is given: pg-boss names the type but does not export it. */
type Target = Parameters<TestClock['attach']>[0];

const timeoutsOfTest = new WeakMap<SuiteContext | TestContext, Set<number>>();
const ownerOfTimeout = new Map<number, Set<number>>();
createHook({
  init(asyncId, type) {
    if (type !== 'Timeout') return;
    const t = getTestContext();
    if (!t) return;
    const timeouts = timeoutsOfTest.get(t) ?? new Set<number>();
    timeoutsOfTest.set(t, timeouts);
    timeouts.add(asyncId);
    ownerOfTimeout.set(asyncId, timeouts);
  },
  destroy(asyncId) {
    ownerOfTimeout.get(asyncId)?.delete(asyncId);
    ownerOfTimeout.delete(asyncId);
  },
}).enable();

/**
 * The timers of the host that the code of test `t` arms and that still wait.
 * The process's count would hold the timers of the tests that run beside it
 * (@zukhruf/nx ADR 0026), so a timer belongs to the test that
 * getTestContext() names where it is armed. A timer that fired or was
 * cleared leaves at its destroy, which comes a turn later, so `live()` waits
 * one turn first.
 */
function watchTimeouts(t: TestContext): { live(): Promise<number> } {
  return {
    async live() {
      await setImmediate();
      return timeoutsOfTest.get(t)?.size ?? 0;
    },
  };
}

/** What a caller reads of a thrown value: its class, its text and its own fields. */
function seen(thrown: unknown) {
  if (!Error.isError(thrown)) return { value: thrown };
  const fields = Object.fromEntries(
    Object.getOwnPropertyNames(thrown)
      .filter((key) => key !== 'stack')
      .map((key) => [key, Reflect.get(thrown, key)]),
  );
  return {
    class: thrown.constructor.name,
    name: thrown.name,
    message: thrown.message,
    fields,
    resultCode: sqliteResultCode(thrown),
  };
}

/**
 * Runs `scenario` in a host process of its own, from a file: a host started
 * with --eval cannot start a thread of a file, since the thread inherits its
 * --input-type. The scenario writes its report as a JSON line of stdout.
 */
async function startHost(
  dir: string,
  scenario: string,
  execArgv: string[] = [],
) {
  const file = join(dir, 'host.mjs');
  await writeFile(
    file,
    `
      import { mkdir, rm } from 'node:fs/promises';
      import { join } from 'node:path';
      import { setTimeout as delay } from 'node:timers/promises';
      import { TestClock } from ${JSON.stringify(import.meta.resolve('pg-boss'))};
      import { SqliteJobQueueThread } from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};
      const dir = ${JSON.stringify(dir)};
      const outcome = (promise) => promise.then(
        (value) => ({ value }),
        (error) => ({ name: error.name, message: error.message }),
      );
      const report = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
      ${scenario}
    `,
  );
  const host = await new Command(process.execPath, [...execArgv, file], {
    name: 'host',
    env: process.env,
    clock: globalThis,
  }).start({ stdin: 'ignore' });
  return {
    async report(signal: AbortSignal): Promise<unknown> {
      const next = await untilAborted(
        host.lines()[Symbol.asyncIterator]().next(),
        signal,
      );
      if (next.done === true)
        throw new Error(
          `The host ended before its report: ${host.stderrTail()}`,
        );
      return JSON.parse(next.value);
    },
    /** How the host ended by itself, and what it wrote to stderr. */
    async ended(signal: AbortSignal) {
      return {
        end: await untilAborted(host.ended, signal),
        stderr: host.stderrTail(),
      };
    },
    [Symbol.asyncDispose]: () => host[Symbol.asyncDispose](),
  };
}

describe('SqliteJobQueueThread', () => {
  // #4984: node:sqlite is synchronous, so a send that waited for the write
  // lock on the host's thread would stop every timer of the host until the
  // lock frees. The other process lets the lock go only after a timer of the
  // host has fired, so a host that waits for the lock sees the lock gone (at
  // the holder's own end) or its send settled, by the time its timer runs.
  // An order, not a duration: the tests that run beside this one (@zukhruf/nx
  // ADR 0026) and the load of the machine only delay the timer (#7034).
  it("runs the host's timers while a send waits for another process's write lock", async (t) => {
    // Arrange: another process holds the write lock, for 60 s at most.
    await using dir = await new TemporaryFiles().directory('sqlite-queue-');
    const path = join(dir.path, 'queue.db');
    await using queue = new SqliteJobQueueThread({
      path,
      schedule: false,
      supervise: false,
    });
    await queue.start();
    await queue.createQueue('jobs');
    using writer = open(path, { timeout: 0 });
    const lockHeld = () => {
      try {
        writer.exec('BEGIN IMMEDIATE');
      } catch (error) {
        if (sqliteResultCode(error)?.code === SQLITE_BUSY) return true;
        throw error;
      }
      writer.exec('ROLLBACK');
      return false;
    };
    await using lock = await new Sqlite().writeLock(path, 60_000);

    // Act: a timer of the host is due while the send waits for the lock.
    let sendSettled = false;
    let timerFired = false;
    setTimeout(() => {
      timerFired = true;
    }, 1);
    const sent = queue.send('jobs', { n: 1 });
    const settled = () => {
      sendSettled = true;
    };
    sent.then(settled, settled);
    // A read waits for no lock, and the thread takes the calls in their order:
    // once it answers, it has tried the send, which waits for the lock.
    const jobs = await untilAborted(queue.findJobs('jobs'), t.signal);
    await waitFor(() => assert.ok(timerFired), { signal: t.signal });
    const atTimer = { lockHeld: lockHeld(), sendSettled };
    await lock[Symbol.asyncDispose]();
    const id = await untilAborted(sent, t.signal);

    // Assert
    assert.deepEqual(jobs, []);
    assert.deepEqual(atTimer, { lockHeld: true, sendSettled: false });
    const [job] = await queue.findJobs('jobs', { id: id ?? '' });
    assert.deepEqual(job?.data, { n: 1 });
  });

  describe('when its thread runs out of memory', () => {
    // A thread with a small heap gets a send larger than the heap, so it
    // ends while the send is in flight. V8's flags are the process's, so a
    // --max-old-space-size in NODE_OPTIONS overrides every thread's
    // resourceLimits: the host runs in a process whose own flag unsets it.
    const host = (dir: string, scenario: string) =>
      startHost(
        dir,
        `
          const errors = [];
          const tooLarge = { items: Array.from({ length: 4_000_000 }, (_, i) => ({ i })) };
          const small = { resourceLimits: { maxOldGenerationSizeMb: 32 } };
          ${scenario}
        `,
        ['--max-old-space-size=0'],
      );
    const queueOn = (clock = '') => `
      const queue = new SqliteJobQueueThread({
        path: join(dir, 'db', 'queue.db'),
        schedule: false,
        supervise: false,
        useListenNotify: true,
        ...small,
        ${clock}
      });
      queue.on('error', (error) => { errors.push(error.code ?? error.name); });
      await mkdir(join(dir, 'db'));
      await queue.start();
    `;

    it("rejects the call in flight with ConnectionLostError caused by the thread's ERR_WORKER_OUT_OF_MEMORY, reports the end, and does not send the call again", async (t) => {
      // Arrange
      await using dir = await new TemporaryFiles().directory('sqlite-queue-');

      // Act
      await using child = await host(
        dir.path,
        `
          ${queueOn()}
          await queue.createQueue('jobs');
          const lost = await queue.send('jobs', tooLarge).then(
            (value) => ({ value }),
            (error) => ({ name: error.name, message: error.message, cause: error.cause?.code }),
          );
          // The next call waits for the new thread, which a send sent again would reach first.
          await queue.send('jobs', { n: 2 });
          const after = await queue.findJobs('jobs');
          report({ lost, jobs: after.map((job) => job.data), errors });
          await queue[Symbol.asyncDispose]();
        `,
      );
      const report = await child.report(t.signal);

      // Assert
      assert.deepEqual(report, {
        lost: {
          name: 'ConnectionLostError',
          message: 'The connection was lost before the call was answered.',
          // rpc ADR 0007: the loss names the error that ended the thread.
          cause: 'ERR_WORKER_OUT_OF_MEMORY',
        },
        jobs: [{ n: 2 }],
        errors: ['ERR_WORKER_OUT_OF_MEMORY'],
      });
    });

    it('starts a new thread that registers each work() of the lost one again, fetches at once, listens again and maps the ids of work()', async (t) => {
      // Arrange
      await using dir = await new TemporaryFiles().directory('sqlite-queue-');

      // Act: two workers on notify queues poll once an hour, so only a fetch
      // at the restart, or a notification, reaches them in the test.
      await using child = await host(
        dir.path,
        `
          ${queueOn()}
          await queue.createQueue('a', { notify: true });
          await queue.createQueue('b', { notify: true });
          const handled = [];
          const arrived = (expected) => new Promise((resolve) => {
            const check = setInterval(() => {
              if (handled.length >= expected) { clearInterval(check); resolve(); }
            }, 20);
          });
          const work = (name) => queue.work(name, { pollingIntervalSeconds: 3600 }, async ([job]) => {
            handled.push(name + ':' + job.data.n);
          });
          await work('a');
          const b = await work('b');
          // Due after the restart's wait of 1 s: only the restart's fetch finds it.
          await queue.send('b', { n: 1 }, { startAfter: 1 });
          await outcome(queue.send('a', tooLarge));
          const next = await outcome(queue.send('a', { n: 2 }));
          await arrived(2);
          await queue.offWork('b', { id: b });
          await queue.send('b', { n: 3 });
          await queue.send('a', { n: 4 });
          await arrived(3);
          const [b3] = await queue.findJobs('b', { data: { n: 3 } });
          report({ next: typeof next.value, handled: handled.toSorted(), b3: b3?.state });
          await queue[Symbol.asyncDispose]();
        `,
      );
      const report = await child.report(t.signal);

      // Assert
      assert.deepEqual(report, {
        next: 'string',
        handled: ['a:2', 'a:4', 'b:1'],
        b3: 'created',
      });
    });

    it('of a TestClock, a tick past the 1 s backoff waits for the restart that opens a new thread', async (t) => {
      // Arrange
      await using dir = await new TemporaryFiles().directory('sqlite-queue-');

      // Act: a send made while the thread is lost waits for the restart.
      await using child = await host(
        dir.path,
        `
          const clock = new TestClock('2026-01-01T00:00:00.000Z');
          ${queueOn('clock,')}
          await queue.createQueue('jobs');
          await outcome(queue.send('jobs', tooLarge));
          let answered = false;
          const sent = queue.send('jobs', { n: 1 }).then(() => {
            answered = true;
          });
          await clock.tick(1000);
          const afterTick = answered;
          await sent;
          report({ afterTick, errors });
          await queue[Symbol.asyncDispose]();
        `,
      );
      const report = await child.report(t.signal);

      // Assert
      assert.deepEqual(report, {
        afterTick: true,
        errors: ['ERR_WORKER_OUT_OF_MEMORY'],
      });
    });

    it("waits 1 s, doubling up to 30 s, on the queue's clock before each attempt, gives each failed attempt to 'error' and to the calls that waited for it", async (t) => {
      // Arrange
      await using dir = await new TemporaryFiles().directory('sqlite-queue-');

      // Act: the file's folder is gone, so each attempt fails to open it,
      // until the folder comes back.
      await using child = await host(
        dir.path,
        `
          const clock = new TestClock('2026-01-01T00:00:00.000Z');
          ${queueOn('clock,')}
          await queue.createQueue('jobs');
          await outcome(queue.send('jobs', tooLarge));
          await rm(join(dir, 'db'), { recursive: true });
          const waiting = outcome(queue.send('jobs', { n: 1 }));
          const failed = () => errors.filter((code) => code === 'MissingError').length;
          // An attempt takes real time to fail: a thread starts and opens the file.
          // An early attempt would fail within the shorter wait.
          const attempted = async (count, budget) => {
            for (let waited = 0; waited < budget && failed() < count; waited += 20) await delay(20);
            return failed() >= count;
          };
          const waits = [];
          for (const ms of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
            const count = failed();
            await clock.tick(ms - 1);
            const early = await attempted(count + 1, 500);
            await clock.tick(1);
            waits.push({ ms, early, due: await attempted(count + 1, 30000) });
          }
          // The folder is new, so the thread makes the tables again at its
          // first call.
          await mkdir(join(dir, 'db'));
          const later = outcome(queue.getQueues());
          await clock.tick(30000);
          report({
            waits,
            waiting: await waiting,
            later: await later,
          });
          await queue[Symbol.asyncDispose]();
        `,
      );
      const report = await child.report(t.signal);

      // Assert
      const waits = [1000, 2000, 4000, 8000, 16000, 30000, 30000];
      assert.deepEqual(report, {
        waits: waits.map((ms) => ({ ms, early: false, due: true })),
        waiting: {
          name: 'MissingError',
          message: `The database at ${JSON.stringify(join(dir.path, 'db', 'queue.db'))} cannot be opened: the file, or a folder on its path, is not there. Check the path, or make the database first.`,
        },
        later: { value: [] },
      });
    });
  });

  describe('gives each error of the engine as the main thread gives it', () => {
    void it.each(
      [
        {
          error: 'an AssertionError of a bad argument',
          kind: AssertionError,
          act: (queue: JobQueue) => queue.fetch('jobs', { batchSize: 0 }),
        },
        {
          error: 'a QueueFullError of the notifications with its code',
          kind: QueueFullError,
          act: async (queue: JobQueue, path: string) => {
            await queue.createQueue('notified', { notify: true });
            await queue.send('notified', null);
            // No operation puts a listener that far behind.
            using own = open(path);
            own.exec(`INSERT INTO zukhruf_notify_listener (id, address, position, process_id)
              VALUES ('behind', 'nowhere', -2000000, 0)`);
            return await queue.send('notified', null);
          },
        },
        {
          error:
            'a SchemaDriftError of the notifications with the objects it names',
          kind: SchemaDriftError,
          act: async (queue: JobQueue, path: string) => {
            {
              // The version table that the install of 0.8.x recorded, with
              // its row: no operation of this release makes it.
              using own = open(path);
              new SqliteDeclaration(
                [
                  `CREATE TABLE zukhruf_notify_version (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    version TEXT NOT NULL
  ) STRICT`,
                ],
                { name: '@zukhruf/sqlite-notify/schema' },
              ).apply(own, { rows: 'keep' });
              own.exec(
                `INSERT INTO zukhruf_notify_version VALUES (1, '0.8.70')`,
              );
            }
            await queue.createQueue('notified', { notify: true });
            return await queue.send('notified', null);
          },
        },
        {
          error: 'a DatabaseError with its code',
          kind: DatabaseError,
          act: (queue: JobQueue) =>
            queue.send('jobs', null, { id: 'not a uuid' }),
        },
        {
          error: 'an UnsupportedStartAfterError with its startAfter',
          kind: UnsupportedStartAfterError,
          act: (queue: JobQueue) =>
            queue.send('jobs', null, { startAfter: 'next tuesday' }),
        },
        {
          error: "node:sqlite's error with its errcode and errstr",
          kind: Error,
          drop: true,
          act: (queue: JobQueue) => queue.send('jobs', null),
        },
      ],
      ({ error, kind, drop = false, act }) =>
        it(error, async (t) => {
          // Arrange: one queue of each form, each on its own file.
          await using dir = await new TemporaryFiles().directory(
            'sqlite-queue-',
          );
          const onFile = async (name: string, queue: JobQueue) => {
            await queue.start();
            await queue.createQueue('jobs');
            if (drop) {
              using own = open(join(dir.path, name));
              own.exec('DROP TABLE pgboss_job');
            }
            return queue;
          };
          const options = { schedule: false, supervise: false } as const;
          using mainConnection = openQueueFile(join(dir.path, 'main.db'));
          const main = await onFile(
            'main.db',
            new SqliteJobQueue(new SqliteDatabase(mainConnection), options),
          );
          await using thread = new SqliteJobQueueThread({
            ...options,
            path: join(dir.path, 'thread.db'),
          });
          await onFile('thread.db', thread);
          try {
            // Act
            const onMain: unknown = await act(
              main,
              join(dir.path, 'main.db'),
            ).catch((thrown: unknown) => thrown);
            const onThread: unknown = await untilAborted<unknown>(
              act(thread, join(dir.path, 'thread.db')),
              t.signal,
            ).catch((thrown: unknown) => thrown);

            // Assert
            assert.ok(onMain instanceof kind, String(onMain));
            assert.ok(onThread instanceof kind, String(onThread));
            assert.ok(Error.isError(onThread), 'It must be a native error');
            if (drop) {
              assert.equal(sqliteResultCode(onThread)?.code, 1, 'SQLITE_ERROR');
            }
            assert.deepEqual(seen(onThread), seen(onMain));
          } finally {
            await main.stop();
          }
        }),
    );
  });

  void it.each(
    [
      {
        claim: 'aborts the signal, with the reason of the engine',
        reasonOf: (reason: unknown): Record<string, unknown> => ({
          message: Reflect.get(Object(reason), 'message'),
        }),
        expected: { message: 'This operation was aborted' },
      },
      {
        claim:
          'gives the reason as the DOMException named AbortError that the main thread gives',
        reasonOf: (reason: unknown): Record<string, unknown> => ({
          domException: reason instanceof DOMException,
          name: Reflect.get(Object(reason), 'name'),
        }),
        expected: { domException: true, name: 'AbortError' },
      },
    ],
    ({ claim, reasonOf, expected }) =>
      it(`when the engine gives up on a job, ${claim}`, async (t) => {
        // Arrange: the job may run for a second of the clock.
        await using dir = await new TemporaryFiles().directory('sqlite-queue-');
        const clock = new TestClock('2026-01-01T00:00:00.000Z');
        await using queue = new SqliteJobQueueThread({
          path: join(dir.path, 'queue.db'),
          schedule: false,
          supervise: false,
          clock,
        });
        await queue.start();
        await queue.createQueue('jobs');
        await queue.send('jobs', null, { expireInSeconds: 1 });
        const running = Promise.withResolvers<AbortSignal>();
        await queue.work('jobs', ([job]) => {
          if (job) running.resolve(job.signal);
          return new Promise<void>((resolve) =>
            job?.signal.addEventListener('abort', () => resolve()),
          );
        });
        const signal = await untilAborted(running.promise, t.signal);
        const beforeExpiry = signal.aborted;

        // Act
        await clock.tick(1000);
        await waitFor(() => assert.ok(signal.aborted), { signal: t.signal });

        // Assert
        assert.equal(beforeExpiry, false);
        assert.deepEqual(reasonOf(signal.reason), expected);
      }),
  );

  it("rejects a call with a value that the port cannot clone with the port's DataCloneError, and the same thread answers the next call", async (t) => {
    // Arrange: a restart would wait its backoff of 1 s on this clock, which never moves.
    await using dir = await new TemporaryFiles().directory('sqlite-queue-');
    await using queue = new SqliteJobQueueThread({
      path: join(dir.path, 'queue.db'),
      schedule: false,
      supervise: false,
      clock: new TestClock('2026-01-01T00:00:00.000Z'),
    });
    await queue.start();
    await queue.createQueue('jobs');

    // Act: the structured clone refuses a WeakMap.
    const refused = untilAborted(
      queue.send('jobs', { map: new WeakMap() }),
      t.signal,
    );
    await assert.rejects(
      refused,
      (error) =>
        error instanceof DOMException && error.name === 'DataCloneError',
    );
    const next = await untilAborted(queue.send('jobs', { n: 2 }), t.signal);

    // Assert
    const jobs = await untilAborted(queue.findJobs('jobs'), t.signal);
    assert.deepEqual(
      jobs.map((job) => ({ id: job.id, data: job.data })),
      [{ id: next, data: { n: 2 } }],
    );
  });

  it('rejects a send whose data has a toJSON that throws an error with a function field with that error, without the field', async (t) => {
    // Arrange
    await using dir = await new TemporaryFiles().directory('sqlite-queue-');
    await using queue = new SqliteJobQueueThread({
      path: join(dir.path, 'queue.db'),
      schedule: false,
      supervise: false,
    });
    await queue.start();
    await queue.createQueue('jobs');
    const data = {
      toJSON() {
        throw Object.assign(new TypeError('The order has no JSON form.'), {
          code: 'ERR_ORDER_JSON',
          retry: () => {},
        });
      },
    };

    // Act
    const thrown: unknown = await untilAborted<unknown>(
      queue.send('jobs', data),
      t.signal,
    ).catch((error: unknown) => error);

    // Assert
    assert.ok(thrown instanceof TypeError, String(thrown));
    assert.equal(thrown.message, 'The order has no JSON form.');
    assert.equal(Reflect.get(thrown, 'code'), 'ERR_ORDER_JSON');
    assert.deepEqual(omittedFields(thrown), ['retry']);
  });

  describe('on a clock', () => {
    it("of pg-boss's TestClock, a tick during start() waits for the first thread to open and the engine to start", async () => {
      // Arrange
      await using dir = await new TemporaryFiles().directory('sqlite-queue-');
      const clock = new TestClock('2026-01-01T00:00:00.000Z');
      await using queue = new SqliteJobQueueThread({
        path: join(dir.path, 'queue.db'),
        schedule: false,
        supervise: false,
        clock,
      });

      // Act
      let started = false;
      const starting = queue.start().then(() => {
        started = true;
      });
      await clock.tick(0);
      const afterTick = started;
      await starting;

      // Assert
      assert.equal(afterTick, true);
    });

    it("of pg-boss's TestClock, settles each tick across the thread and stamps the jobs with the clock's time", async (t) => {
      // Arrange
      await using dir = await new TemporaryFiles().directory('sqlite-queue-');
      const clock = new TestClock('2026-01-01T00:00:00.000Z');
      await using queue = new SqliteJobQueueThread({
        path: join(dir.path, 'queue.db'),
        schedule: false,
        supervise: false,
        clock,
      });
      await queue.start();
      await queue.createQueue('jobs');
      const handled: unknown[] = [];
      await queue.work('jobs', { pollingIntervalSeconds: 1 }, async ([job]) => {
        handled.push(job?.data);
      });
      await clock.tick(500);
      const id = await queue.send('jobs', { n: 1 });

      // Act: the poll is due within the second.
      await clock.tick(1000);

      // Assert: what the tick fired has finished when the tick returns.
      assert.deepEqual(handled, [{ n: 1 }]);
      const [job] = await untilAborted(
        queue.findJobs('jobs', { id: id ?? '' }),
        t.signal,
      );
      assert.deepEqual(
        { state: job?.state, createdOn: job?.createdOn.toISOString() },
        { state: 'completed', createdOn: '2026-01-01T00:00:00.500Z' },
      );
    });

    it("of pg-boss's TestClock, a tick waits for each call that the answer of an earlier call made, as a statement's caller makes the next one on the main thread", async () => {
      // Arrange
      await using dir = await new TemporaryFiles().directory('sqlite-queue-');
      const clock = new TestClock('2026-01-01T00:00:00.000Z');
      await using queue = new SqliteJobQueueThread({
        path: join(dir.path, 'queue.db'),
        schedule: false,
        supervise: false,
        clock,
      });
      await queue.start();
      await queue.createQueue('jobs');
      let sent = 0;
      const send = async (): Promise<void> => {
        await queue.send('jobs', { n: sent });
        sent++;
        if (sent < 50) await send();
      };

      // Act
      const sending = send();
      await clock.tick(0);
      const afterTick = sent;
      await sending;

      // Assert
      assert.equal(afterTick, 50);
    });

    it("of pg-boss's TestClock, an idle() that the clock asks as the dispose detaches the queue settles quiet, though the thread ends before it answers", async (t) => {
      // Arrange: a settle of the clock that runs beside the stop.
      await using dir = await new TemporaryFiles().directory('sqlite-queue-');
      let asked: Promise<boolean> | undefined;
      const clock = new (class extends TestClock {
        override async attach(target: Target): Promise<AsyncDisposable> {
          const attachment = await super.attach(target);
          return {
            [Symbol.asyncDispose]: async () => {
              asked = target.idle?.();
              await attachment[Symbol.asyncDispose]();
            },
          };
        }
      })('2026-01-01T00:00:00.000Z');
      await using queue = new SqliteJobQueueThread({
        path: join(dir.path, 'queue.db'),
        schedule: false,
        supervise: false,
        clock,
      });
      await queue.start();

      // Act
      await queue[Symbol.asyncDispose]();
      assert.ok(asked, 'The dispose detaches the queue from the clock');
      const answer = await untilAborted(asked, t.signal);

      // Assert
      assert.equal(answer, false);
    });

    it("of pg-boss's TestClock, holds the queue's idle() while it runs and none after the dispose", async () => {
      // Arrange
      await using dir = await new TemporaryFiles().directory('sqlite-queue-');
      const clock = new (class extends TestClock {
        readonly targets = new Set<Target>();
        override async attach(target: Target): Promise<AsyncDisposable> {
          const attachment = await super.attach(target);
          this.targets.add(target);
          return {
            [Symbol.asyncDispose]: async () => {
              this.targets.delete(target);
              await attachment[Symbol.asyncDispose]();
            },
          };
        }
      })('2026-01-01T00:00:00.000Z');
      await using queue = new SqliteJobQueueThread({
        path: join(dir.path, 'queue.db'),
        schedule: false,
        supervise: false,
        clock,
      });
      await queue.start();
      const whileRunning = [...clock.targets].filter((t) => t.idle).length;

      // Act
      await queue[Symbol.asyncDispose]();

      // Assert
      assert.deepEqual(
        { whileRunning, after: clock.targets.size },
        { whileRunning: 1, after: 0 },
      );
    });

    it('that is not systemClock, arms every timer of the engine on it and leaves none armed after the dispose', async () => {
      // Arrange: a clock over the system's timers that counts what is armed.
      await using dir = await new TemporaryFiles().directory('sqlite-queue-');
      const armed = new Set<unknown>();
      const clock: Clock = {
        now: () => Date.UTC(2026, 0, 1) + performance.now(),
        setTimeout: (callback, ms) => {
          const timer = setTimeout(() => {
            armed.delete(timer);
            callback();
          }, ms);
          armed.add(timer);
          return timer;
        },
        clearTimeout: (timer) => {
          armed.delete(timer);
          systemClock.clearTimeout(timer);
        },
        setInterval: (callback, ms) => {
          const timer = setInterval(callback, ms);
          armed.add(timer);
          return timer;
        },
        clearInterval: (timer) => {
          armed.delete(timer);
          systemClock.clearInterval(timer);
        },
      };
      await using queue = new SqliteJobQueueThread({
        path: join(dir.path, 'queue.db'),
        schedule: false,
        supervise: false,
        clock,
      });

      // Act
      await queue.start();
      await queue.createQueue('jobs');
      await queue.work('jobs', async () => {});
      const whileRunning = armed.size;
      await queue[Symbol.asyncDispose]();

      // Assert
      assert.ok(
        whileRunning > 0,
        'The engine must arm its timers on the clock',
      );
      assert.equal(armed.size, 0);
    });

    it("of systemClock, leaves the engine's timers in its thread", async (t) => {
      // Arrange
      await using dir = await new TemporaryFiles().directory('sqlite-queue-');
      const timeouts = watchTimeouts(t);
      const before = await timeouts.live();
      await using queue = new SqliteJobQueueThread({
        path: join(dir.path, 'queue.db'),
        schedule: false,
        supervise: false,
        clock: systemClock,
      });

      // Act
      await queue.start();
      await queue.createQueue('jobs');
      await queue.work('jobs', async () => {});

      // Assert
      assert.equal(await timeouts.live(), before);
    });
  });

  // The engine reacts to an 'error' that nobody hears: a stop that fails to
  // fail a worker's jobs then warns the process (index.ts #failWip). The
  // thread hears the engine's 'error' only while the host has a listener.
  describe("follows the host's 'error' listeners", () => {
    void it.each(
      [
        { listeners: 'none', hears: 'a process warning' },
        { listeners: 'one added after the start', hears: "an 'error' event" },
        {
          listeners: 'one removed after the start',
          hears: 'a process warning',
        },
      ] as const,
      ({ listeners, hears }) =>
        it(`with ${listeners}, a stop that fails to fail a worker's jobs gives ${hears}`, async (t) => {
          // Arrange: the queue is deleted under the worker's running job, so
          // the stop's fail of that job finds no queue.
          await using dir = await new TemporaryFiles().directory(
            'sqlite-queue-',
          );
          const warnings: Error[] = [];
          const onWarning = (warning: Error) => {
            if (warning.name === 'SqliteJobQueueWarning')
              warnings.push(warning);
          };
          const errors: unknown[] = [];
          const heard = new Latch();
          const onError = (error: unknown) => {
            errors.push(error);
            heard.open();
          };
          process.on('warning', onWarning);
          const release = new Latch();
          await using queue = new SqliteJobQueueThread({
            path: join(dir.path, 'queue.db'),
            schedule: false,
            supervise: false,
          });
          try {
            if (listeners === 'one removed after the start') {
              queue.on('error', onError);
            }
            await queue.start();
            if (listeners === 'one added after the start') {
              queue.on('error', onError);
            }
            if (listeners === 'one removed after the start') {
              queue.off('error', onError);
            }
            await queue.createQueue('jobs');
            await queue.send('jobs', { n: 1 });
            const started = new Latch();
            const worker = await queue.work('jobs', async () => {
              started.open();
              await release.wait();
            });
            await untilAborted(started.wait(), t.signal);
            await queue.deleteQueue('jobs');
            const ours = () => ofWorker(warnings, worker);

            // Act
            await queue.stop({ graceful: false, close: false });
            if (hears === "an 'error' event") {
              await untilAborted(heard.wait(), t.signal);
              // A warning of the thread comes in a later message than its
              // error; the answer of a call comes after every message the
              // thread posted before it.
              await queue.getQueues();
            } else {
              await waitFor(() => assert.notEqual(ours().length, 0), {
                signal: t.signal,
              });
            }

            // Assert
            if (hears === 'a process warning') {
              const [warning] = ours();
              assert.deepEqual(errors, []);
              assert.ok(warning instanceof SqliteJobQueueWarning);
              assert.deepEqual(
                Object.assign({}, warning, { message: warning.message }),
                {
                  name: 'SqliteJobQueueWarning',
                  code: 'ZUKHRUF_SQLITE_QUEUE_STOP_FAIL_UNHEARD',
                  detail: `queue: jobs\nworker: ${worker}`,
                  message:
                    "The fail of a worker's active jobs at stop failed, and nobody listens for 'error': Queue jobs does not exist",
                },
              );
            } else {
              assert.deepEqual(ours(), []);
              // The stop's error comes first; the worker's poll of the
              // deleted queue may fail after it.
              const [first] = errors;
              const reported: Record<string, unknown> = {
                message: Reflect.get(Object(first), 'message'),
                queue: Reflect.get(Object(first), 'queue'),
                worker: Reflect.get(Object(first), 'worker'),
              };
              assert.deepEqual(reported, {
                message: 'Queue jobs does not exist',
                queue: 'jobs',
                worker,
              });
            }
          } finally {
            release.open();
            process.off('warning', onWarning);
          }
        }),
    );
  });

  describe('in a host process', () => {
    it('rejects a start that cannot open the file, leaves no thread, and refuses the next call', async (t) => {
      // Arrange
      await using dir = await new TemporaryFiles().directory('sqlite-queue-');

      // Act
      await using child = await startHost(
        dir.path,
        `
          const queue = new SqliteJobQueueThread({ path: join(dir, 'missing', 'queue.db') });
          const start = await outcome(queue.start());
          const send = await outcome(queue.send('jobs', null));
          report({ start: start.name, send });
        `,
      );
      const report = await child.report(t.signal);
      const ended = await child.ended(t.signal);

      // Assert
      assert.deepEqual(report, {
        start: 'MissingError',
        send: {
          name: 'AssertionError',
          message:
            'Database not opened. Call start() before using pg-boss, or again after stop().',
        },
      });
      assert.deepEqual(ended, { end: { exitCode: 0 }, stderr: '' });
    });

    it('exits by itself once the queue is disposed, with its thread ended and not started again', async (t) => {
      // Arrange
      await using dir = await new TemporaryFiles().directory('sqlite-queue-');

      // Act
      await using child = await startHost(
        dir.path,
        `
          const queue = new SqliteJobQueueThread({ path: join(dir, 'queue.db') });
          await queue.start();
          await queue.createQueue('jobs');
          const handled = Promise.withResolvers();
          await queue.work('jobs', { pollingIntervalSeconds: 0.5 }, async ([job]) => handled.resolve(job.data));
          await queue.send('jobs', { n: 1 });
          const data = await handled.promise;
          await queue[Symbol.asyncDispose]();
          report({ data });
        `,
      );
      const report = await child.report(t.signal);
      const ended = await child.ended(t.signal);

      // Assert
      assert.deepEqual(report, { data: { n: 1 } });
      assert.deepEqual(ended, { end: { exitCode: 0 }, stderr: '' });
    });

    void it.each(
      [
        { flags: [], printed: 1, times: 'once' },
        { flags: ['--no-warnings'], printed: 0, times: 'never' },
      ],
      ({ flags, printed, times }) =>
        it(`prints a warning of the thread ${times} under the host's flags ${JSON.stringify(flags)}`, async (t) => {
          // Arrange
          await using dir = await new TemporaryFiles().directory(
            'sqlite-queue-',
          );

          // Act: a stop fails to fail a worker's job, and nobody listens for
          // 'error', so the engine warns its process.
          await using child = await startHost(
            dir.path,
            `
              const queue = new SqliteJobQueueThread({ path: join(dir, 'queue.db'), schedule: false, supervise: false });
              const warned = Promise.withResolvers();
              process.on('warning', (warning) => {
                if (warning.name === 'SqliteJobQueueWarning') warned.resolve();
              });
              await queue.start();
              await queue.createQueue('jobs');
              await queue.send('jobs', { n: 1 });
              const started = Promise.withResolvers();
              const release = Promise.withResolvers();
              await queue.work('jobs', async () => {
                started.resolve();
                await release.promise;
              });
              await started.promise;
              await queue.deleteQueue('jobs');
              await queue.stop({ graceful: false, close: false });
              await warned.promise;
              release.resolve();
              await queue[Symbol.asyncDispose]();
              report({ warned: true });
            `,
            flags,
          );
          await child.report(t.signal);
          const { stderr } = await child.ended(t.signal);

          // Assert
          assert.equal(
            stderr.split('SqliteJobQueueWarning').length - 1,
            printed,
            stderr,
          );
        }),
    );
  });
});
