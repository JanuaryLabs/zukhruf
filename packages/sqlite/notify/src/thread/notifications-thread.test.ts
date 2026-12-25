import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import { subscribe } from 'node:diagnostics_channel';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  type SuiteContext,
  type TestContext,
  describe,
  getTestContext,
} from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

import { createClock } from '@sinonjs/fake-timers';

import { type Clock, untilAborted } from '@zukhruf/async';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { TemporaryFiles } from '@zukhruf/fs';
import { it } from '@zukhruf/parameterized-test';
import { PipeAddress } from '@zukhruf/pipes';
import { Command } from '@zukhruf/process';
import { ConnectionLostError, ServerWarning } from '@zukhruf/rpc';
import {
  SQLITE_BUSY,
  WriteAheadLog,
  open,
  sqliteResultCode,
} from '@zukhruf/sqlite-open';
import { waitFor } from '@zukhruf/testing/async';
import { Sqlite } from '@zukhruf/testing/sqlite';

import {
  DisposedError,
  MissingError,
  Notifications,
  QueueFullError,
} from '../index.ts';
import {
  first,
  hear,
  listenerAddresses,
  startProgram,
} from '../testing/program.ts';
import { NotificationsThread } from './index.ts';
import { errors } from './protocol.ts';

/**
 * The main thread's form over a connection of its own to the file, which its
 * dispose closes after the notifications, as a host closes the connection
 * that it built after the dispose of its store.
 */
class ConnectionClosingNotifications extends Notifications {
  readonly #connection: DatabaseSync;

  constructor(
    path: string,
    options: {
      readonly clock: Clock;
      readonly maxQueuedNotifications?: number;
    },
  ) {
    const connection = open(path, {
      journal: new WriteAheadLog({ synchronous: 'full' }),
    });
    super(new SqliteDatabase(connection), options);
    this.#connection = connection;
  }

  override async [Symbol.asyncDispose](): Promise<void> {
    await super[Symbol.asyncDispose]();
    if (this.#connection.isOpen) this.#connection.close();
  }
}

/** A form of the notifications: the main thread's, or the thread's. */
interface Form {
  readonly name: string;
  make(options: {
    path: string;
    clock: Clock;
    maxQueuedNotifications?: number;
  }): Notifications | NotificationsThread;
}

const forms: readonly Form[] = [
  {
    name: 'main thread',
    make: ({ path, ...options }) =>
      new ConnectionClosingNotifications(path, options),
  },
  { name: 'thread', make: (options) => new NotificationsThread(options) },
];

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

const threadsOfTest = new WeakMap<SuiteContext | TestContext, Worker[]>();
subscribe('worker_threads', (message) => {
  const worker: unknown = Reflect.get(Object(message), 'worker');
  const t = getTestContext();
  if (!(worker instanceof Worker) || !t) return;
  const workers = threadsOfTest.get(t) ?? [];
  threadsOfTest.set(t, workers);
  workers.push(worker);
});

/**
 * The worker threads that the code of test `t` starts. The channel is the
 * whole process's, and the tests of this file run at the same time
 * (@zukhruf/nx ADR 0026), so a thread belongs to the test that
 * getTestContext() names where it starts, as a restart after a lost thread
 * does too. Nothing a caller does ends a thread, so a test that needs a lost
 * thread ends it with `Worker.terminate()`, as a crash of the thread would
 * end it.
 */
function watchThreads(t: TestContext): { readonly workers: Worker[] } {
  const workers = threadsOfTest.get(t) ?? [];
  threadsOfTest.set(t, workers);
  return { workers };
}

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

/**
 * A sinon clock that the threads attach their idle() to, and that settles as
 * pg-boss's TestClock does before each move (clock.js:191-200): it repeats a
 * turn of the event loop and every target's idle() until none waited in the
 * same pass.
 */
function attachable(clock: ReturnType<typeof createClock>) {
  const targets = new Set<() => Promise<boolean>>();
  const idle = async (): Promise<boolean> => {
    const waited = await Promise.all([...targets].map((target) => target()));
    return waited.includes(true);
  };
  return Object.assign(clock, {
    targets,
    async attach(target: {
      idle?: () => Promise<boolean>;
    }): Promise<AsyncDisposable> {
      const { idle: own } = target;
      if (own) targets.add(own);
      return {
        [Symbol.asyncDispose]: async () => {
          if (own) targets.delete(own);
        },
      };
    },
    /** One pass: whether a target had to wait. */
    idle,
    async settle(): Promise<void> {
      for (;;) {
        await setImmediate();
        if (!(await idle())) return;
      }
    },
  });
}

/** Whether the promise has settled, read at once. */
function settledFlag(promise: Promise<unknown>): { readonly settled: boolean } {
  const flag = { settled: false };
  void Promise.allSettled([promise]).then(() => {
    flag.settled = true;
  });
  return flag;
}

/**
 * Runs `scenario` in a host process of its own, from a file: a host started
 * with --eval cannot start a thread of a file, since the thread inherits its
 * --input-type. The scenario writes its report as a JSON line of stdout.
 * `flags` are Node.js flags of the host, which its threads inherit.
 */
async function startHost(dir: string, scenario: string, ...flags: string[]) {
  const file = join(dir, 'host.mjs');
  await writeFile(
    file,
    `
      import { join } from 'node:path';
      import { DatabaseSync } from 'node:sqlite';
      import { SqliteDatabase } from ${JSON.stringify(import.meta.resolve('@zukhruf/database/sqlite'))};
      import { Notifications } from ${JSON.stringify(new URL('../index.ts', import.meta.url).href)};
      import { NotificationsThread } from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};
      const dir = ${JSON.stringify(dir)};
      const outcome = (promise) => promise.then(
        (value) => ({ value }),
        (error) => ({ name: error.name, message: error.message }),
      );
      const report = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
      ${scenario}
    `,
  );
  // As fork() does, the host gets the Node.js flags of this process.
  const host = await new Command(
    process.execPath,
    [...process.execArgv, ...flags, file],
    {
      name: 'host',
      env: process.env,
      clock: globalThis,
    },
  ).start({ stdin: 'ignore' });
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

describe('NotificationsThread', () => {
  // #4984: node:sqlite is synchronous, so a notify that waited for the write
  // lock on the host's thread would stop every timer of the host until the
  // lock frees. The other process lets the lock go only after a timer of the
  // host has fired, so a host that waits for the lock sees the lock gone (at
  // the holder's own end) or its notify settled, by the time its timer runs.
  // An order, not a duration: the tests that run beside this one (@zukhruf/nx
  // ADR 0026) and the load of the machine only delay the timer (#7980). The
  // thread cannot say that it waits, as SQLite holds it, but a held thread
  // gives its event loop no idle time, and the host reads that.
  it("runs the host's timers while a notify waits for another process's write lock", async (t) => {
    // Arrange: another process holds the write lock, for 60 s at most.
    await using folder = await new TemporaryFiles().directory('notify-');
    const path = join(folder.path, 'app.sqlite');
    await using notifications = new NotificationsThread({
      path,
      clock: globalThis,
    });
    const heard = hear(notifications);
    await notifications.listen('jobs');
    const [thread] = watchThreads(t).workers;
    assert.ok(thread);
    const idleTime = () => thread.performance.eventLoopUtilization().idle;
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

    // Act: a timer of the host is due while the notify waits for the lock.
    const sent = notifications.notify('jobs', 'email');
    const notify = settledFlag(sent);
    let idle = idleTime();
    await waitFor(
      () => {
        const last = idle;
        idle = idleTime();
        assert.ok(notify.settled || idle === last, 'nothing holds the thread');
      },
      { signal: t.signal },
    );
    let timerFired = false;
    setTimeout(() => {
      timerFired = true;
    }, 1);
    await waitFor(() => assert.ok(timerFired), { signal: t.signal });
    const atTimer = {
      lockHeld: lockHeld(),
      notifySettled: notify.settled,
      threadIdle: idleTime() - idle,
    };
    await lock[Symbol.asyncDispose]();
    await untilAborted(sent, t.signal);

    // Assert
    assert.deepEqual(atTimer, {
      lockHeld: true,
      notifySettled: false,
      threadIdle: 0,
    });
    assert.deepEqual(await heard.count(1, { signal: t.signal }), [
      { processId: process.pid, channel: 'jobs', payload: 'email' },
    ]);
  });

  it('starts again at the next call after a first call whose thread could not open the file', async (t) => {
    // Arrange: the file's folder is missing at the first call.
    await using folder = await new TemporaryFiles().directory('notify-');
    const dir = join(folder.path, 'db');
    await using notifications = new NotificationsThread({
      path: join(dir, 'app.sqlite'),
      clock: createClock(),
    });
    const heard = hear(notifications);
    const first = await untilAborted(
      notifications.listen('jobs'),
      t.signal,
    ).catch((error: unknown) => error);
    await mkdir(dir);

    // Act
    await untilAborted(notifications.listen('jobs'), t.signal);
    await untilAborted(notifications.notify('jobs', 'email'), t.signal);

    // Assert
    assert.ok(first instanceof MissingError, String(first));
    assert.deepEqual(
      (await heard.count(1, { signal: t.signal })).map((n) => n.payload),
      ['email'],
    );
    assert.deepEqual(heard.errors, []);
  });

  describe('when its thread ends', () => {
    it('rejects the call in flight with ConnectionLostError caused by the exit of the thread, and does not send it again', async (t) => {
      // Arrange: the lock keeps the notify from committing until the thread is gone.
      await using folder = await new TemporaryFiles().directory('notify-');
      const path = join(folder.path, 'app.sqlite');
      const clock = createClock();
      const threads = watchThreads(t);
      await using notifications = new NotificationsThread({
        path,
        clock,
      });
      await using listener = await startProgram(path, { signal: t.signal });
      listener.do({ do: 'listen', channel: 'jobs' });
      await listener.printedOne((p) => p.event === 'listened');
      // The first call spawns the thread: an unlisten of a channel that it
      // never listened on changes nothing.
      await notifications.unlisten('none');
      const holder = open(path);
      try {
        holder.exec('BEGIN IMMEDIATE');

        // Act
        const lost = notifications.notify('jobs', 'lost');
        const [thread] = threads.workers;
        assert.ok(thread);
        void thread.terminate();
        const outcome: unknown = await untilAborted(lost, t.signal).catch(
          (error: unknown) => error,
        );
        holder.exec('COMMIT');
        await clock.tickAsync(1000);
        // The next call waits for the new thread, which a notify sent again would reach first.
        await untilAborted(notifications.notify('jobs', 'next'), t.signal);

        // Assert
        assert.ok(outcome instanceof ConnectionLostError);
        // rpc ADR 0007: terminate() ends a thread with exit code 1, and the loss names it.
        assert.ok(Error.isError(outcome.cause));
        assert.equal(
          outcome.cause.message,
          'The worker thread exited with code 1.',
        );
        assert.deepEqual(
          (await listener.heard(1)).map((n) => n.payload),
          ['next'],
        );
      } finally {
        if (holder.isTransaction) holder.exec('COMMIT');
        holder.close();
      }
    });

    it('starts a new thread 1 s later on its clock that listens again on each channel, and misses the notifications of the gap', async (t) => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('notify-');
      const path = join(folder.path, 'app.sqlite');
      const clock = createClock();
      const threads = watchThreads(t);
      await using notifications = new NotificationsThread({
        path,
        clock,
      });
      const heard = hear(notifications);
      for (const channel of ['a', 'b', 'left']) {
        await notifications.listen(channel);
      }
      await notifications.unlisten('left');
      await using sender = await startProgram(path, { signal: t.signal });
      const [thread] = threads.workers;
      assert.ok(thread);

      // Act
      await thread.terminate();
      sender.do({ do: 'notify', channel: 'a', payloads: ['in the gap'] });
      await sender.printedOne((p) => p.event === 'sent');
      await clock.tickAsync(999);
      const early = threads.workers.length;
      await clock.tickAsync(1);
      // A call during the restart waits for the new thread and its listens.
      await untilAborted(notifications.notify('a', 'own'), t.signal);
      for (const channel of ['a', 'b', 'left']) {
        sender.do({ do: 'notify', channel, payloads: [`to ${channel}`] });
      }
      await notifications.listen('marker');
      sender.do({ do: 'notify', channel: 'marker', payloads: ['marker'] });

      // Assert
      assert.equal(early, 1);
      assert.equal(threads.workers.length, 2);
      assert.deepEqual(
        (await heard.count(4, { signal: t.signal })).map((n) => n.payload),
        ['own', 'to a', 'to b', 'marker'],
      );
      assert.deepEqual(heard.errors, []);
    });

    it("waits 1 s, doubling up to 30 s, on its clock before each attempt, gives each failed attempt to 'error' and to the calls that waited for it", async (t) => {
      // Arrange: the file's folder is gone, so each attempt fails to open it,
      // until the folder comes back.
      await using folder = await new TemporaryFiles().directory('notify-');
      const dir = join(folder.path, 'db');
      await mkdir(dir);
      const path = join(dir, 'app.sqlite');
      const clock = createClock();
      const threads = watchThreads(t);
      await using notifications = new NotificationsThread({
        path,
        clock,
      });
      const heard = hear(notifications);
      // The first call spawns the thread: an unlisten of a channel that it
      // never listened on changes nothing.
      await notifications.unlisten('none');
      const [thread] = threads.workers;
      assert.ok(thread);
      await thread.terminate();
      await rm(dir, { recursive: true });
      const failed = () =>
        heard.errors.filter((error) => error instanceof MissingError).length;

      // Act
      const waiting = untilAborted(
        notifications.notify('jobs', 'waits'),
        t.signal,
      ).catch((error: unknown) => error);
      const waits: unknown[] = [];
      for (const ms of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
        const spawned = threads.workers.length;
        const count = failed();
        // An attempt spawns its thread in the turn its wait ends.
        await clock.tickAsync(ms - 1);
        await setImmediate();
        const early = threads.workers.length > spawned;
        await clock.tickAsync(1);
        // The next wait starts when the attempt has failed.
        await waitFor(() => assert.equal(failed(), count + 1), {
          signal: t.signal,
        });
        waits.push({ ms, early, due: threads.workers.length === spawned + 1 });
      }
      await mkdir(dir);
      await clock.tickAsync(30000);
      const later = await untilAborted(
        notifications.notify('jobs', 'later'),
        t.signal,
      ).then((value: unknown) => value);

      // Assert
      const expected = [1000, 2000, 4000, 8000, 16000, 30000, 30000];
      assert.deepEqual(
        waits,
        expected.map((ms) => ({ ms, early: false, due: true })),
      );
      assert.ok((await waiting) instanceof MissingError, String(await waiting));
      assert.equal(later, undefined);
    });

    it('waits 1 s again before the restart after a restart that opened the file', async (t) => {
      // Arrange: one failed attempt, then one that opens the file.
      await using folder = await new TemporaryFiles().directory('notify-');
      const dir = join(folder.path, 'db');
      await mkdir(dir);
      const clock = createClock();
      const threads = watchThreads(t);
      await using notifications = new NotificationsThread({
        path: join(dir, 'app.sqlite'),
        clock,
      });
      const heard = hear(notifications);
      // The first call spawns the thread: an unlisten of a channel that it
      // never listened on changes nothing.
      await notifications.unlisten('none');
      await threads.workers.at(-1)?.terminate();
      await rm(dir, { recursive: true });
      await clock.tickAsync(1000);
      await waitFor(() => assert.equal(heard.errors.length, 1), {
        signal: t.signal,
      });
      await mkdir(dir);
      await clock.tickAsync(2000);
      await untilAborted(notifications.notify('jobs', 'opened'), t.signal);
      const spawned = threads.workers.length;

      // Act
      await threads.workers.at(-1)?.terminate();
      await clock.tickAsync(999);
      await setImmediate();
      const early = threads.workers.length;
      await clock.tickAsync(1);
      // An attempt spawns its thread in the turn its wait ends.
      await setImmediate();
      const due = threads.workers.length;

      // Assert
      assert.deepEqual({ early, due }, { early: spawned, due: spawned + 1 });
      await untilAborted(notifications.notify('jobs', 'again'), t.signal);
    });

    it('rejects a call that waits for a restart with DisposedError when the dispose overtakes the restart, and leaves no thread', async (t) => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('notify-');
      const clock = createClock();
      const threads = watchThreads(t);
      await using notifications = new NotificationsThread({
        path: join(folder.path, 'app.sqlite'),
        clock,
      });
      await notifications.listen('jobs');
      await threads.workers.at(-1)?.terminate();
      const waiting = untilAborted(
        notifications.notify('jobs', 'waits'),
        t.signal,
      ).catch((error: unknown) => error);

      try {
        // Act: the new thread has started and opens the file.
        await clock.tickAsync(1000);
        const spawned = threads.workers.length;
        await notifications[Symbol.asyncDispose]();

        // Assert
        assert.equal(spawned, 2);
        assert.ok(
          (await waiting) instanceof DisposedError,
          String(await waiting),
        );
        // Node gives an exited thread the id -1.
        assert.deepEqual(
          threads.workers.map((worker) => worker.threadId),
          [-1, -1],
        );
      } finally {
        // A thread that the dispose left would keep the test process alive.
        await Promise.all(threads.workers.map((worker) => worker.terminate()));
      }
    });

    it('does not listen again on a channel whose listen failed', async (t) => {
      // Arrange: the lock outlasts the busy timeout of the listen.
      await using folder = await new TemporaryFiles().directory('notify-');
      const path = join(folder.path, 'app.sqlite');
      const clock = createClock();
      const threads = watchThreads(t);
      await using notifications = new NotificationsThread({
        path,
        clock,
      });
      const heard = hear(notifications);
      await notifications.listen('kept');
      const holder = open(path);
      holder.exec('BEGIN IMMEDIATE');
      let failed: unknown;
      try {
        failed = await untilAborted(
          notifications.listen('jobs'),
          t.signal,
        ).catch((error: unknown) => error);
      } finally {
        holder.exec('COMMIT');
        holder.close();
      }

      // Act: the restart listens again on each wanted channel.
      await threads.workers.at(-1)?.terminate();
      await clock.tickAsync(1000);
      await untilAborted(notifications.notify('jobs', 'unheard'), t.signal);
      await untilAborted(notifications.notify('kept', 'marker'), t.signal);

      // Assert
      assert.equal(sqliteResultCode(failed)?.code, 5, 'SQLITE_BUSY');
      assert.deepEqual(
        (await heard.count(1, { signal: t.signal })).map((n) => n.payload),
        ['marker'],
      );
    });
  });

  describe('gives each error as the main thread gives it', () => {
    void it.each<{
      error: string;
      kind: abstract new (...args: never[]) => Error;
      act: (form: Form, path: string) => Promise<unknown>;
    }>(
      [
        {
          error: 'a QueueFullError with its code',
          kind: QueueFullError,
          act: async (form: Form, path: string) => {
            await using notifications = form.make({
              path,
              clock: createClock(),
              maxQueuedNotifications: 1,
            });
            // The trim of the first wakes the listener of another channel,
            // which reads it. Nothing wakes it for the second, so the third
            // finds the queue full.
            await notifications.listen('other');
            await notifications.notify('jobs', 'first');
            await notifications.notify('jobs', 'second');
            await notifications.notify('jobs', 'third');
          },
        },
        {
          error: 'a MissingError of a file that cannot be opened',
          kind: MissingError,
          act: async (form: Form, path: string) => {
            await using notifications = form.make({
              path: join(path, '..', 'missing', 'app.sqlite'),
              clock: createClock(),
            });
            await notifications.listen('jobs');
          },
        },
        {
          error: 'a TypeError of a database in memory',
          kind: TypeError,
          act: async (form: Form) => {
            await using notifications = form.make({
              path: ':memory:',
              clock: createClock(),
            });
            await notifications.listen('jobs');
          },
        },
        {
          error: "node:sqlite's error with its errcode and errstr",
          kind: Error,
          act: async (form: Form, path: string) => {
            await using notifications = form.make({
              path,
              clock: createClock(),
            });
            await notifications.notify('jobs', 'provisions');
            using own = open(path);
            own.exec('DROP TABLE zukhruf_notify_queue');
            await notifications.notify('jobs', 'nowhere');
          },
        },
        {
          error: 'a RangeError of a limit',
          kind: RangeError,
          act: async (form: Form, path: string) => {
            await using notifications = form.make({
              path,
              clock: createClock(),
            });
            await notifications.notify('');
          },
        },
        {
          error: 'a DisposedError after the dispose',
          kind: DisposedError,
          act: async (form: Form, path: string) => {
            const notifications = form.make({
              path,
              clock: createClock(),
            });
            await notifications[Symbol.asyncDispose]();
            await notifications.listen('jobs');
          },
        },
      ],
      ({ error, kind, act }) =>
        it(error, async (t) => {
          // Arrange: one file for each form.
          await using folder = await new TemporaryFiles().directory('notify-');

          // Act
          const outcomes: unknown[] = [];
          for (const form of forms) {
            const path = join(folder.path, `${form.name}.sqlite`);
            const outcome = await untilAborted<unknown>(
              Promise.try(() => act(form, path)),
              t.signal,
            ).catch((thrown: unknown) => thrown);
            outcomes.push(outcome);
          }

          // Assert
          const [onMain, onThread] = outcomes;
          assert.ok(onMain instanceof kind, String(onMain));
          assert.ok(onThread instanceof kind, String(onThread));
          assert.deepEqual(seen(onThread), seen(onMain));
        }),
    );

    it("gives an error of its listener's read to 'error' with its class and fields", async (t) => {
      // Arrange: a listener of each form, each on its own file.
      await using folder = await new TemporaryFiles().directory('notify-');
      const errors: unknown[] = [];
      for (const form of forms) {
        const path = join(folder.path, `${form.name}.sqlite`);
        await using notifications = form.make({ path, clock: createClock() });
        const heard = hear(notifications);
        await notifications.listen('jobs');
        // The table goes under the listener, which no operation does.
        using own = open(path);
        own.exec('DROP TABLE zukhruf_notify_queue');

        // Act: a connection wakes the listener, which reads the queue.
        await using _sender = await new PipeAddress(
          first(listenerAddresses(path, process.pid)),
        ).connect();
        await waitFor(() => assert.equal(heard.errors.length, 1), {
          signal: t.signal,
        });
        errors.push(heard.errors[0]);
      }

      // Assert
      const [onMain, onThread] = errors;
      assert.equal(sqliteResultCode(onThread)?.code, 1, 'SQLITE_ERROR');
      assert.deepEqual(seen(onThread), seen(onMain));
    });

    void it.each<{ event: 'error' | 'warning'; sql: string; message: string }>(
      [
        {
          event: 'error',
          // The wake cannot read the queue.
          sql: 'DROP TABLE zukhruf_notify_queue',
          message: 'no such table: zukhruf_notify_queue',
        },
        {
          event: 'warning',
          // The wake reads the row, and then cannot write its position. The
          // dispose needs the same table, so it rejects after the report.
          sql: `
            INSERT INTO zukhruf_notify_queue (channel, payload, process_id) VALUES ('jobs', 'provisions', 1);
            DROP TABLE zukhruf_notify_listener;
          `,
          message: 'no such table: zukhruf_notify_listener',
        },
      ],
      ({ event, sql, message }) =>
        it(`gives an error with a function field to '${event}' with its class and message, and names the field as omitted`, async (t) => {
          // Arrange: a host whose thread gets a function field on each error of
          // node:sqlite, as an instrumentation of the driver can add one.
          await using folder = await new TemporaryFiles().directory('notify-');
          const preload = join(folder.path, 'preload.mjs');
          await writeFile(
            preload,
            `
              import { DatabaseSync, StatementSync } from 'node:sqlite';
              import { isMainThread } from 'node:worker_threads';
              const addField = (prototype, method) => {
                const original = prototype[method];
                prototype[method] = function (...args) {
                  try {
                    return original.apply(this, args);
                  } catch (error) {
                    throw Object.assign(error, { retry() {} });
                  }
                };
              };
              if (!isMainThread) {
                for (const method of ['prepare', 'exec']) addField(DatabaseSync.prototype, method);
                for (const method of ['all', 'get', 'run']) addField(StatementSync.prototype, method);
              }
            `,
          );

          // Act: the table goes under the listener, and a byte on a connection to
          // its address, as a sender writes, wakes it.
          await using child = await startHost(
            folder.path,
            `
              import { PipeAddress } from ${JSON.stringify(import.meta.resolve('@zukhruf/pipes'))};
              import { omittedFields } from ${JSON.stringify(import.meta.resolve('@zukhruf/rpc'))};
              const path = join(dir, 'app.sqlite');
              await using notifications = new NotificationsThread({ path, clock: globalThis });
              const failed = Promise.withResolvers();
              for (const event of ['error', 'warning'])
                notifications.on(event, (error) => failed.resolve({ event, error }));
              await notifications.listen('jobs');
              using own = new DatabaseSync(path, { timeout: 5000 });
              const { address } = own.prepare('SELECT address FROM zukhruf_notify_listener').get();
              own.exec(${JSON.stringify(sql)});
              await using sender = await new PipeAddress(address).connect();
              sender.write('\\0');
              const { event, error } = await failed.promise;
              report({
                event,
                class: error.constructor.name,
                message: error.message,
                code: error.code,
                omitted: omittedFields(error),
              });
            `,
            '--import',
            pathToFileURL(preload).href,
          );
          const report = await child.report(t.signal);

          // Assert
          assert.deepEqual(report, {
            event,
            class: 'Error',
            message,
            code: 'ERR_SQLITE_ERROR',
            omitted: ['retry'],
          });
        }),
    );

    it("gives a DOMException of the thread to 'error' as a DOMException with its name", async (t) => {
      // Arrange: a real 'error' message of the thread, captured on its port.
      // No operation makes the thread's notifications give a DOMException, so
      // the captured message carries one in place of its error, encoded as the
      // thread encodes each error, and comes again from the thread's Worker.
      await using folder = await new TemporaryFiles().directory('notify-');
      const path = join(folder.path, 'app.sqlite');
      const threads = watchThreads(t);
      await using notifications = new NotificationsThread({
        path,
        clock: createClock(),
      });
      const heard = hear(notifications);
      await notifications.listen('jobs');
      const [thread] = threads.workers;
      assert.ok(thread);
      const sent: unknown[] = [];
      thread.on('message', (message: unknown) => {
        sent.push(message);
      });
      using own = open(path);
      own.exec('DROP TABLE zukhruf_notify_queue');
      // A connection wakes the listener, whose read then fails.
      await using _sender = await new PipeAddress(
        first(listenerAddresses(path, process.pid)),
      ).connect();
      await waitFor(() => assert.equal(heard.errors.length, 1), {
        signal: t.signal,
      });
      const isError = (message: unknown) =>
        Reflect.get(Object(message), 'method') === 'error';
      const errorIn = (envelope: unknown): unknown =>
        typeof envelope === 'object' && envelope !== null
          ? Object.values(envelope).find(isError)
          : undefined;
      const captured = sent.find((envelope) => errorIn(envelope) !== undefined);
      if (captured === undefined)
        throw new Error('The thread sent no error on the port');
      const forged = structuredClone(captured);
      const message: unknown = errorIn(forged);
      Reflect.set(Object(message), 'params', [
        errors.encode(
          new DOMException('This operation was aborted', 'AbortError'),
        ),
      ]);
      const warnings: unknown[] = [];
      const warned = (warning: Error) => {
        if (warning instanceof ServerWarning) warnings.push(warning);
      };
      process.on('warning', warned);
      try {
        // Act
        thread.emit('message', forged);
        await waitFor(
          () => assert.equal(heard.errors.length + warnings.length, 2),
          { signal: t.signal },
        );

        // Assert
        assert.deepEqual(warnings, []);
        const [, error] = heard.errors;
        assert.ok(error instanceof DOMException, String(error));
        assert.equal(error.name, 'AbortError');
        assert.equal(error.message, 'This operation was aborted');
      } finally {
        process.off('warning', warned);
      }
    });
  });

  describe('takes the calls of one turn in their order', () => {
    void it.each(forms, (form) =>
      it(`${form.name}: a listen and an unlisten of one turn leave no listener`, async (t) => {
        // Arrange
        await using folder = await new TemporaryFiles().directory('notify-');
        const path = join(folder.path, 'app.sqlite');
        await using notifications = form.make({
          path,
          clock: createClock(),
        });

        // Act
        await untilAborted(
          Promise.all([
            notifications.listen('jobs'),
            notifications.unlisten('jobs'),
          ]),
          t.signal,
        );

        // Assert
        assert.deepEqual(listenerAddresses(path, process.pid), []);
      }),
    );

    void it.each(forms, (form) =>
      it(`${form.name}: a notify before a listen of the same turn does not come to it`, async (t) => {
        // Arrange
        await using folder = await new TemporaryFiles().directory('notify-');
        await using notifications = form.make({
          path: join(folder.path, 'app.sqlite'),
          clock: createClock(),
        });
        const heard = hear(notifications);

        // Act
        const sent = Promise.try(() => notifications.notify('jobs', 'before'));
        await untilAborted(notifications.listen('jobs'), t.signal);
        await sent;
        await notifications.notify('jobs', 'after');

        // Assert
        assert.deepEqual(
          (await heard.count(1, { signal: t.signal })).map((n) => n.payload),
          ['after'],
        );
      }),
    );
  });

  it('stops a channel at unlisten, also for a notification that the thread sent before it heard the unlisten', async (t) => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('notify-');
    const path = join(folder.path, 'app.sqlite');
    await using notifications = new NotificationsThread({
      path,
      clock: globalThis,
    });
    const heard = hear(notifications);
    await notifications.listen('jobs');
    await notifications.listen('marker');
    await using sender = await startProgram(path, { signal: t.signal });

    using reader = open(path, { readOnly: true });
    // The listener writes its position after the read that sent the row's
    // notification to the host.
    const read = reader.prepare(
      'SELECT count(*) AS read FROM zukhruf_notify_queue q JOIN zukhruf_notify_listener l ON l.position >= q.id WHERE q.payload = ? AND l.process_id = ?',
    );
    const pause = new Int32Array(new SharedArrayBuffer(4));

    // Act: the host's loop is held while the sender notifies and the thread
    // reads, so the notification waits in the host's port.
    sender.do({ do: 'notify', channel: 'jobs', payloads: ['left'] });
    const until = performance.now() + 10_000;
    while (read.get('left', process.pid)?.['read'] === 0) {
      assert.ok(performance.now() < until, 'The thread never read the row');
      Atomics.wait(pause, 0, 0, 50);
    }
    const unlistened = notifications.unlisten('jobs');
    await untilAborted(unlistened, t.signal);
    sender.do({ do: 'notify', channel: 'marker', payloads: ['marker'] });

    // Assert: a notification of "jobs" would come before the marker.
    assert.deepEqual(
      (await heard.count(1, { signal: t.signal })).map((n) => n.payload),
      ['marker'],
    );
  });

  describe('on a clock', () => {
    it('of globalThis, leaves the timers in its thread', async (t) => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('notify-');
      const timeouts = watchTimeouts(t);
      const before = await timeouts.live();
      await using notifications = new NotificationsThread({
        path: join(folder.path, 'app.sqlite'),
        clock: globalThis,
      });

      // Act
      await notifications.listen('jobs');

      // Assert
      assert.equal(await timeouts.live(), before);
    });

    it('that is not globalThis, holds no timer on it while it listens, nor after the dispose', async () => {
      // Arrange: a clock over the system's timers that counts what is armed.
      await using folder = await new TemporaryFiles().directory('notify-');
      const armed = new Set<NodeJS.Timeout>();
      const clock: Clock = {
        performance,
        setTimeout: (callback, ms) => {
          const timer = setTimeout(() => {
            armed.delete(timer);
            callback();
          }, ms);
          armed.add(timer);
          return timer;
        },
        clearTimeout: (timer) => {
          for (const each of armed) {
            if (each !== timer) continue;
            armed.delete(each);
            clearTimeout(each);
          }
        },
      };
      await using notifications = new NotificationsThread({
        path: join(folder.path, 'app.sqlite'),
        clock,
      });

      // Act
      await notifications.listen('jobs');
      const whileListening = armed.size;
      await notifications[Symbol.asyncDispose]();

      // Assert
      assert.equal(whileListening, 0);
      assert.equal(armed.size, 0);
    });

    describe("that has attach, as pg-boss's TestClock", () => {
      it('attaches nothing at its construction, and from its first call waits in idle() for the first thread that the call opens', async () => {
        // Arrange
        await using folder = await new TemporaryFiles().directory('notify-');
        const clock = attachable(createClock());
        await using notifications = new NotificationsThread({
          path: join(folder.path, 'app.sqlite'),
          clock,
        });
        const constructed = clock.targets.size;

        // Act
        const listening = settledFlag(notifications.listen('jobs'));
        const waited = await clock.idle();
        const listened = listening.settled;

        // Assert
        assert.deepEqual(
          { constructed, waited, listened },
          { constructed: 0, waited: true, listened: true },
        );
      });

      it('waits in idle() for a listen that is out, says it waited, and then says it is quiet', async () => {
        // Arrange
        await using folder = await new TemporaryFiles().directory('notify-');
        const clock = attachable(createClock());
        await using notifications = new NotificationsThread({
          path: join(folder.path, 'app.sqlite'),
          clock,
        });

        // The first call spawns the thread: an unlisten of a channel that it
        // never listened on changes nothing.
        await notifications.unlisten('none');

        // Act
        const listening = settledFlag(notifications.listen('jobs'));
        const waited = await clock.idle();
        const listened = listening.settled;
        const after = await clock.idle();

        // Assert
        assert.deepEqual(
          { targets: clock.targets.size, waited, listened, after },
          { targets: 1, waited: true, listened: true, after: false },
        );
      });

      it('gives a notification that the end of a killed sender brought to the listener before the clock settles', async (t) => {
        // Arrange
        await using folder = await new TemporaryFiles().directory('notify-');
        const path = join(folder.path, 'app.sqlite');
        const clock = attachable(createClock());
        await using notifications = new NotificationsThread({
          path,
          clock,
        });
        const heard = hear(notifications);
        await notifications.listen('jobs');
        await using sender = await startProgram(path, { signal: t.signal });
        sender.do({
          do: 'notify and die',
          channel: 'jobs',
          payload: 'durable',
        });
        assert.equal((await sender.process.ended).signal, 'SIGKILL');

        // Act
        await clock.settle();

        // Assert
        assert.deepEqual(
          heard.notifications.map((n) => n.payload),
          ['durable'],
        );
      });

      it('says in idle() that it waited when a notification reached the host since the last idle(), so the clock asks every thread again', async (t) => {
        // Arrange: a sender of another program, so no call of the host is
        // out when the thread reads the row.
        await using folder = await new TemporaryFiles().directory('notify-');
        const path = join(folder.path, 'app.sqlite');
        const clock = attachable(createClock());
        await using notifications = new NotificationsThread({
          path,
          clock,
        });
        const heard = hear(notifications);
        await notifications.listen('jobs');
        await clock.settle();
        await using sender = await startProgram(path, { signal: t.signal });
        sender.do({
          do: 'notify and die',
          channel: 'jobs',
          payload: 'durable',
        });
        assert.equal((await sender.process.ended).signal, 'SIGKILL');

        // Act: the end of the sender's connection reaches the thread before
        // the idle.
        const arrived = await clock.idle();
        const delivered = heard.notifications.length;
        const after = await clock.idle();

        // Assert
        assert.deepEqual(
          { arrived, delivered, after },
          { arrived: true, delivered: 1, after: false },
        );
      });

      it('says in idle() that it is quiet during the backoff of a restart, and a tick past it waits for the new thread to open', async (t) => {
        // Arrange
        await using folder = await new TemporaryFiles().directory('notify-');
        const clock = attachable(createClock());
        const threads = watchThreads(t);
        await using notifications = new NotificationsThread({
          path: join(folder.path, 'app.sqlite'),
          clock,
        });
        // The first call spawns the thread: an unlisten of a channel that it
        // never listened on changes nothing.
        await notifications.unlisten('none');
        await threads.workers.at(-1)?.terminate();
        const listening = settledFlag(notifications.listen('jobs'));

        // Act
        const backoff = await untilAborted(clock.idle(), t.signal);
        await clock.tickAsync(1000);
        const opening = await clock.idle();
        const listened = listening.settled;
        const after = await clock.idle();

        // Assert
        assert.deepEqual(
          {
            backoff,
            opening,
            listened,
            after,
            threads: threads.workers.length,
          },
          {
            backoff: false,
            opening: true,
            listened: true,
            after: false,
            threads: 2,
          },
        );
      });

      it('detaches its idle() from the clock before the dispose closes the thread', async () => {
        // Arrange
        await using folder = await new TemporaryFiles().directory('notify-');
        const clock = attachable(createClock());
        await using notifications = new NotificationsThread({
          path: join(folder.path, 'app.sqlite'),
          clock,
        });
        // The first call spawns the thread: an unlisten of a channel that it
        // never listened on changes nothing.
        await notifications.unlisten('none');
        const attached = clock.targets.size;

        // Act
        const disposing = notifications[Symbol.asyncDispose]();
        const whileDisposing = clock.targets.size;
        await disposing;

        // Assert
        assert.deepEqual(
          { attached, whileDisposing, after: clock.targets.size },
          { attached: 1, whileDisposing: 0, after: 0 },
        );
      });
    });
  });

  describe('in a host process', () => {
    it('exits by itself once it is disposed', async (t) => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('notify-');

      // Act
      await using child = await startHost(
        folder.path,
        `
          const notifications = new NotificationsThread({ path: join(dir, 'app.sqlite'), clock: globalThis });
          const heard = Promise.withResolvers();
          notifications.on('notification', heard.resolve);
          await notifications.listen('jobs');
          await notifications.notify('jobs', 'email');
          const { payload } = await heard.promise;
          await notifications[Symbol.asyncDispose]();
          report({ payload });
        `,
      );
      const report = await child.report(t.signal);
      const ended = await child.ended(t.signal);

      // Assert
      assert.deepEqual(report, { payload: 'email' });
      assert.deepEqual(ended, { end: { exitCode: 0 }, stderr: '' });
    });

    it('rejects the first call when it cannot open the file, and leaves no thread', async (t) => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('notify-');

      // Act
      await using child = await startHost(
        folder.path,
        `
          const notifications = new NotificationsThread({ path: join(dir, 'missing', 'app.sqlite'), clock: globalThis });
          const listened = await outcome(notifications.listen('jobs'));
          report({ listened: listened.name });
        `,
      );
      const report = await child.report(t.signal);
      const ended = await child.ended(t.signal);

      // Assert
      assert.deepEqual(report, { listened: 'MissingError' });
      assert.deepEqual(ended, { end: { exitCode: 0 }, stderr: '' });
    });

    it("rejects the first call with the thread's own error when the thread cannot start, and exits by itself", async (t) => {
      // Arrange: a host that --eval started gives its thread --input-type,
      // which Node refuses for a thread of a file.
      await using folder = await new TemporaryFiles().directory('notify-');
      const host = new Command(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          `
            import { NotificationsThread } from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};
            const notifications = new NotificationsThread({ path: ${JSON.stringify(join(folder.path, 'app.sqlite'))}, clock: globalThis });
            const listened = await notifications.listen('jobs').then(
              () => 'listened',
              (error) => error.code,
            );
            process.stdout.write(listened);
          `,
        ],
        { env: process.env, clock: globalThis },
      );

      // Act
      const run = await host.run({ signal: t.signal });

      // Assert
      assert.deepEqual(
        { code: run.exitCode, stdout: run.stdout },
        { code: 0, stdout: 'ERR_INPUT_TYPE_NOT_ALLOWED' },
      );
    });

    void it.each(
      [
        {
          form: 'Notifications',
          make: 'new Notifications(new SqliteDatabase(new DatabaseSync(options.path)), options)',
        },
        {
          form: 'NotificationsThread',
          make: 'new NotificationsThread(options)',
        },
      ],
      ({ form, make }) =>
        it(`${form}: an 'error' that nobody hears ends the host process`, async (t) => {
          // Arrange
          await using folder = await new TemporaryFiles().directory('notify-');

          // Act: a listener of 'notification' throws, and nobody listens for 'error'.
          await using child = await startHost(
            folder.path,
            `
              const options = { path: join(dir, 'app.sqlite'), clock: globalThis };
              const notifications = ${make};
              notifications.on('notification', () => { throw new Error('the listener threw'); });
              await notifications.listen('jobs');
              await notifications.notify('jobs', 'email');
            `,
          );
          const { end, stderr } = await child.ended(t.signal);

          // Assert
          assert.equal(end.exitCode, 1);
          assert.match(stderr, /Error: the listener threw/);
        }),
    );
  });
});
