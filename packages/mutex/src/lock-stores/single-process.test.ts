import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';

import { Latch, untilAborted } from '@zukhruf/async';
import type { FencingToken } from '@zukhruf/fencing';
import { describe, test } from '@zukhruf/parameterized-test';

import { Modes } from '../mutex/acquire-modes/modes.ts';
import { Mutex } from '../mutex/mutex.ts';
import { label, longKey } from '../testing/contract/keys.ts';
import { strictlyIncreases } from '../testing/strictly-increases.ts';
import * as dockerEngine from '../testing/subjects/docker-engine.ts';
import * as lockFile from '../testing/subjects/lock-file.ts';
import * as memory from '../testing/subjects/memory.ts';
import * as mysql from '../testing/subjects/mysql.ts';
import * as postgres from '../testing/subjects/postgres.ts';
import * as sqlserver from '../testing/subjects/sqlserver.ts';

/**
 * Resolves once a caller that asks now has had two turns of a free key, one
 * after the other. Each turn is a whole grant and release of the same store,
 * so a wrong grant to a caller that asked before shows by then. Not every
 * store can count its waiters (ADR 0045), so this holds for each of them.
 */
async function twoTurnsOfAnotherKey(mutex: Mutex, signal: AbortSignal) {
  await mutex.acquire('product:43', async () => {}, { signal });
  await mutex.acquire('product:43', async () => {}, { signal });
}

describe('Single-process mutex with MemoryStore', () => {
  const store = memory.subject;

  test('a failed operation rejects its caller and then allows a waiting operation to run', async (t) => {
    // Arrange: the first operation holds the product until it encounters a storage failure.
    await using fixture = await store.fixture(process.env);
    await using host = await store.open(fixture.location);
    const mutex = new Mutex(host.store);
    const failure = new Error('Storage unavailable');
    const failFirst = new Latch();
    const firstStarted = new Latch();
    const events: string[] = [];
    const operations: Array<Promise<boolean>> = [];

    try {
      // Act: another operation for the same key queues while the first is active, then the first fails.
      const first = mutex.acquire('product:42', async () => {
        events.push('first started');
        firstStarted.open();
        await failFirst.wait();
        await nextTurn();
        events.push('first failed');
        throw failure;
      });
      operations.push(first);
      // The first operation must start when its product has no active operation.
      await untilAborted(
        Promise.race([
          firstStarted.wait(),
          first.then(() => {
            throw new Error('The first operation settled before it started');
          }),
        ]),
        t.signal,
      );
      operations.push(
        mutex.acquire('product:42', async () => {
          events.push('second started');
          return true;
        }),
      );
      await twoTurnsOfAnotherKey(mutex, t.signal);
      failFirst.open();

      // Assert: the error reaches its caller, and the waiter runs after failure.
      assert.deepEqual(
        await Promise.allSettled(operations),
        [
          { status: 'rejected', reason: failure },
          { status: 'fulfilled', value: true },
        ],
        'The failed operation must reject with its original error, and the waiting operation must resolve true',
      );
      assert.deepEqual(
        events,
        ['first started', 'first failed', 'second started'],
        'The waiting operation must start only after the first operation fails',
      );
    } finally {
      failFirst.open();
      await Promise.allSettled(operations);
    }
  });

  test('concurrent requests receive fencing tokens that grow in the order the lock was granted', async () => {
    // Arrange: a burst of requests competes for one key.
    await using fixture = await store.fixture(process.env);
    await using host = await store.open(fixture.location);
    const mutex = new Mutex(host.store);
    const grantedTokens: FencingToken[] = [];

    // Act: each holder records its token at the moment it holds the lock.
    await Promise.all(
      Array.from({ length: 5 }, () =>
        mutex.acquire('product:42', async (lease) => {
          grantedTokens.push(lease.token);
          await nextTurn();
        }),
      ),
    );

    // Assert: a later holder always carries a newer token than an earlier one.
    assert.equal(grantedTokens.length, 5, 'Every request must be granted');
    assert.ok(
      strictlyIncreases(grantedTokens.map((token) => token.value)),
      `Tokens must strictly increase in grant order, got ${grantedTokens.join(', ')}`,
    );
  });
});

// The digest of the key is one code for all of the stores that name a lock by
// it, so the lone surrogate and the letter case have one row of them.
// The rows run one after another: with every row at once, the server-backed
// rows time out on CI's 4-processor runner (#6567).
describe('Resource names', () => {
  void test.each(
    [
      ...[dockerEngine, mysql, postgres, sqlserver].map(
        ({ subject }) =>
          [subject, `${longKey.slice(1)}1`, `${longKey.slice(1)}2`] as const,
      ),
      [postgres.subject, 'report-\uD800', 'report-�'] as const,
      // Two codes name a lock from a key: the digest, and the file name of the stores on disk.
      [postgres.subject, 'Sync', 'sync'] as const,
      [lockFile.subject, 'Sync', 'sync'] as const,
    ],
    ([store, held, other]) =>
      test(`${store.name}: resource names ${label(held)} and ${label(other)} are separate locks`, async (t) => {
        // Arrange: one caller holds the first name.
        await using fixture = await store.fixture(process.env);
        await using host = await store.open(fixture.location);
        const mutex = new Mutex(host.store);
        const finishHolder = new Latch();
        const holding = new Latch();
        const holder = mutex.acquire(held, async () => {
          holding.open();
          await finishHolder.wait();
        });

        try {
          // The holder of the first name must start.
          await untilAborted(holding.wait(), t.signal);

          // Act: another caller asks for the second name and does not wait.
          const result = await mutex.acquire(other, async () => 'ran', {
            mode: Modes.skipIfBusy(),
          });

          // Assert: names that differ only near their end, in a lone surrogate or in letter case do not share a lock.
          assert.deepEqual(
            result,
            { acquired: true, value: 'ran' },
            `${label(other)} must be free while ${label(held)} is held`,
          );
        } finally {
          finishHolder.open();
          await holder;
        }
      }),
  );
});
