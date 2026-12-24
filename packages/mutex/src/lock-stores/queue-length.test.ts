import assert from 'node:assert/strict';
import { on } from 'node:events';

import { Latch } from '@zukhruf/async';
import { describe, test } from '@zukhruf/parameterized-test';
import { NodeCommand } from '@zukhruf/process';
import { waitFor } from '@zukhruf/testing/async';

import type { FifoLockStore } from '../mutex/lock-store.ts';
import { Mutex } from '../mutex/mutex.ts';
import { isRecord } from '../shared/is-record.ts';
import { uniqueKey } from '../testing/contract/keys.ts';
import {
  childPrelude,
  startThread,
  threadSource,
} from '../testing/contract/peers.ts';
import type {
  Host,
  SharedByProcesses,
  Subject,
} from '../testing/contract/subject.ts';
import { hold } from '../testing/hold.ts';
import * as ipc from '../testing/subjects/ipc.ts';
import * as memory from '../testing/subjects/memory.ts';
import * as socket from '../testing/subjects/socket.ts';
import * as thread from '../testing/subjects/thread.ts';
import * as ticketQueueFile from '../testing/subjects/ticket-queue-file.ts';

/** A lock store open in this thread that gives a busy key in first-come order (ADR 0041). */
type FifoHost = Host<FifoLockStore>;

/**
 * Starts `count` callers that wait for `key`, each once the store counts the
 * one before it, so they wait in the order started. Each settles when it
 * enters, or rejects when `signal` aborts.
 */
async function waitersOf(
  mutex: Mutex<FifoLockStore>,
  key: string,
  count: number,
  signal: AbortSignal,
) {
  const waiters: Promise<unknown>[] = [];
  for (let started = 1; started <= count; started++) {
    const waiter = mutex.acquire(key, async () => {}, { signal });
    waiter.catch(() => {});
    waiters.push(waiter);
    await waitFor(async () => assert.equal(await mutex.waiting(key), started), {
      signal,
    });
  }
  return waiters;
}

/** A first-come store counts the callers that wait behind a key's holder (ADR 0045). */
function inOneProcess<H extends FifoHost>(store: Subject<H>): void {
  describe(`Queue length with ${store.name}`, { todo: store.todo }, () => {
    test('a free key, and a held key that nobody waits for, have no waiters', async () => {
      // Arrange
      await using fixture = await store.fixture(process.env);
      await using host = await store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const key = uniqueKey();

      // Act
      const free = await mutex.waiting(key);
      const held = await mutex.acquire(key, () => mutex.waiting(key));
      const after = await mutex.waiting(key);

      // Assert
      assert.deepEqual({ free, held, after }, { free: 0, held: 0, after: 0 });
    });

    test('each caller that waits behind the holder counts, for its own key only', async (t) => {
      // Arrange
      await using fixture = await store.fixture(process.env);
      await using host = await store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const key = uniqueKey();
      const holder = await hold(mutex, key);
      try {
        // Act
        const waiters = await waitersOf(mutex, key, 3, t.signal);
        const other = await mutex.waiting(uniqueKey());
        const counted = await mutex.waiting(key);

        // Assert
        assert.deepEqual({ counted, other }, { counted: 3, other: 0 });
        await holder.release();
        await Promise.all(waiters);
      } finally {
        await holder.release();
      }
    });

    test('a waiter that gives up, and the waiter that the holder hands the key to, leave the count', async (t) => {
      // Arrange: three callers wait behind the holder, and the second will give up.
      await using fixture = await store.fixture(process.env);
      await using host = await store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const key = uniqueKey();
      const holder = await hold(mutex, key);
      const quitting = new AbortController();
      const signal = AbortSignal.any([t.signal, quitting.signal]);
      try {
        const first = mutex.acquire(key, async () => {}, {
          signal: t.signal,
        });
        await waitFor(async () => assert.equal(await mutex.waiting(key), 1), {
          signal: t.signal,
        });
        const second = mutex.acquire(key, async () => {}, { signal });
        second.catch(() => {});
        await waitFor(async () => assert.equal(await mutex.waiting(key), 2), {
          signal: t.signal,
        });
        const next = new Latch();
        const third = mutex.acquire(key, () => next.wait(), {
          signal: t.signal,
        });
        await waitFor(async () => assert.equal(await mutex.waiting(key), 3), {
          signal: t.signal,
        });

        // Act: the second gives up, then the holder hands the key on, and the first enters and leaves.
        quitting.abort();
        await assert.rejects(second, { name: 'AbortError' });
        const afterGivingUp = await waitFor(
          async () => {
            const count = await mutex.waiting(key);
            assert.equal(count, 2);
            return count;
          },
          { signal: t.signal },
        );
        await holder.release();
        await first;
        const whileThirdHolds = await waitFor(
          async () => {
            const count = await mutex.waiting(key);
            assert.equal(count, 0);
            return count;
          },
          { signal: t.signal },
        );
        next.open();
        await third;

        // Assert
        assert.deepEqual(
          { afterGivingUp, whileThirdHolds, free: await mutex.waiting(key) },
          { afterGivingUp: 2, whileThirdHolds: 0, free: 0 },
        );
      } finally {
        quitting.abort();
        await holder.release();
      }
    });
  });
}

/** A store whose child processes share its locks: a child reads the line that its host waits in. */
function acrossProcesses<H extends FifoHost>(
  subject: Subject<H>,
  sharing: SharedByProcesses<H>,
): void {
  describe(
    `Queue length across processes with ${subject.name}`,
    { todo: subject.todo },
    () => {
      test('a child process counts the callers that wait in its host', async (t) => {
        // Arrange: this process holds the key, and two callers of it wait.
        await using fixture = await subject.fixture(process.env);
        await using host = await subject.open(fixture.location);
        const mutex = new Mutex(host.store);
        const key = uniqueKey();
        const holder = await hold(mutex, key);
        try {
          const waiters = await waitersOf(mutex, key, 2, t.signal);

          // Act
          await using child = await new NodeCommand(
            `
              ${childPrelude(sharing.module, fixture.location)}
              process.send({ type: 'counted', count: await mutex.waiting(${JSON.stringify(key)}) });
            `,
            { name: 'counter', env: process.env, clock: globalThis },
          ).start({
            ready: { message: 'counted' },
            admit: (started) => sharing.admit(host, started),
            signal: t.signal,
          });
          const { count } = await child.next('counted', {
            signal: t.signal,
          });

          // Assert
          assert.equal(count, 2);
          await holder.release();
          await Promise.all(waiters);
        } finally {
          await holder.release();
        }
      });

      test('a caller that waits in a child process counts, and leaves the count when the child is killed', async (t) => {
        // Arrange: this process holds the key.
        await using fixture = await subject.fixture(process.env);
        await using host = await subject.open(fixture.location);
        const mutex = new Mutex(host.store);
        const key = uniqueKey();
        const holder = await hold(mutex, key);
        try {
          await using child = await new NodeCommand(
            `
              ${childPrelude(sharing.module, fixture.location)}
              setInterval(() => {}, 1000);
              process.send({ type: 'asking' });
              await mutex.acquire(${JSON.stringify(key)}, async () => {});
            `,
            { name: 'waiter', env: process.env, clock: globalThis },
          ).start({
            ready: { message: 'asking' },
            admit: (started) => sharing.admit(host, started),
            signal: t.signal,
          });
          await waitFor(async () => assert.equal(await mutex.waiting(key), 1), {
            signal: t.signal,
          });

          // Act
          child.process.signal('SIGKILL');
          await child.process.ended;

          // Assert
          await waitFor(async () => assert.equal(await mutex.waiting(key), 0), {
            signal: t.signal,
          });
        } finally {
          await holder.release();
        }
      });

      test('a caller in a child process that gives up leaves the count while its process runs', async (t) => {
        // Arrange: this process holds the key, and a caller of a child waits for it.
        await using fixture = await subject.fixture(process.env);
        await using host = await subject.open(fixture.location);
        const mutex = new Mutex(host.store);
        const key = uniqueKey();
        const holder = await hold(mutex, key);
        try {
          await using child = await new NodeCommand(
            `
              ${childPrelude(sharing.module, fixture.location)}
              setInterval(() => {}, 1000);
              const quitting = new AbortController();
              process.on('message', (command) => {
                if (command.type === 'quit') quitting.abort();
              });
              process.send({ type: 'asking' });
              await mutex.acquire(${JSON.stringify(key)}, async () => {}, { signal: quitting.signal }).catch(() => {});
              process.send({ type: 'quit' });
            `,
            { name: 'quitter', env: process.env, clock: globalThis },
          ).start({
            ready: { message: 'asking' },
            admit: (started) => sharing.admit(host, started),
            signal: t.signal,
          });
          await waitFor(async () => assert.equal(await mutex.waiting(key), 1), {
            signal: t.signal,
          });

          // Act
          child.send({ type: 'quit' });
          await child.next('quit', { signal: t.signal });

          // Assert
          await waitFor(async () => assert.equal(await mutex.waiting(key), 0), {
            signal: t.signal,
          });
        } finally {
          await holder.release();
        }
      });
    },
  );
}

describe('Queue length', () => {
  for (const store of [ipc, memory, socket, thread, ticketQueueFile])
    inOneProcess<FifoHost>(store.subject);

  for (const store of [ipc, socket, ticketQueueFile])
    acrossProcesses<FifoHost>(store.subject, store.sharing);

  // ThreadStore shares its locks with worker threads, so a worker reads the line of its host thread.
  test('a worker thread of ThreadStore counts the callers that wait in its host thread', async (t) => {
    // Arrange: this thread holds the key, and two callers of it wait.
    await using fixture = await thread.subject.fixture(process.env);
    await using host = await thread.subject.open(fixture.location);
    const mutex = new Mutex(host.store);
    const key = uniqueKey();
    const holder = await hold(mutex, key);
    try {
      const waiters = await waitersOf(mutex, key, 2, t.signal);

      // Act
      const worker = startThread(
        thread.threadSharing,
        host,
        threadSource(
          thread.threadSharing.module,
          fixture.location,
          `parentPort.postMessage({ counted: await mutex.waiting(${JSON.stringify(key)}) });`,
        ),
      );
      try {
        // The port also carries the lock messages of the worker's store.
        let counted: unknown;
        for await (const [message] of on(worker, 'message', {
          signal: t.signal,
        })) {
          if (isRecord(message) && 'counted' in message) {
            counted = message.counted;
            break;
          }
        }

        // Assert
        assert.equal(counted, 2);
      } finally {
        await worker.terminate();
      }
      await holder.release();
      await Promise.all(waiters);
    } finally {
      await holder.release();
    }
  });
});
