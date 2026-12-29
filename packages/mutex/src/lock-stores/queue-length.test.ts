import assert from 'node:assert/strict';

import { Latch } from '@zukhruf/async';
import { describe, test } from '@zukhruf/parameterized-test';
import { NodeCommand } from '@zukhruf/process';
import { waitFor } from '@zukhruf/testing/async';

import type { FifoLockStore } from '../mutex/lock-store.ts';
import { Mutex } from '../mutex/mutex.ts';
import { uniqueKey } from '../testing/contract/keys.ts';
import { childPrelude } from '../testing/contract/peers.ts';
import type {
  Host,
  SharedByProcesses,
  Subject,
} from '../testing/contract/subject.ts';
import { hold } from '../testing/hold.ts';
import * as ipc from '../testing/subjects/ipc.ts';
import * as socket from '../testing/subjects/socket.ts';
import * as ticketQueueFile from '../testing/subjects/ticket-queue-file.ts';

/** A lock store open in this thread that gives a busy key in first-come order (ADR 0041). */
type FifoHost = Host<FifoLockStore>;

/** A first-come store counts the callers that wait behind a key's holder (ADR 0045). */
function inOneProcess<H extends FifoHost>(store: Subject<H>): void {
  describe(`Queue length with ${store.name}`, { todo: store.todo }, () => {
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
    },
  );
}

describe('Queue length', () => {
  // The coordinator of SocketStore counts for IpcStore and ThreadStore too, in a MemoryStore.
  for (const store of [socket, ticketQueueFile])
    inOneProcess<FifoHost>(store.subject);

  // IpcStore and SocketStore learn of a killed waiter in one coordinator.
  for (const store of [ipc, ticketQueueFile])
    acrossProcesses<FifoHost>(store.subject, store.sharing);
});
