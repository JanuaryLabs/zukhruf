import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import fsPromises, { readFile, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { describe } from 'node:test';

import { Latch } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { waitFor } from '@zukhruf/testing/async';

import { TicketQueueFileStore } from './ticket-queue-file-store.ts';

const realRename = fsPromises.rename;
type Rename = typeof realRename;

// No condition of the OS pauses one rename for real without root, so a fake
// rename holds it. The tests of a file run at the same time (ADR 0026 of
// @zukhruf/nx), so rename is replaced once, for the whole process, by one that
// calls the fake of the renames.run scope it runs in, or the real function
// outside any. syncBuiltinESMExports copies the replacement on the default
// export to the named exports that the store imports.
const renames = new AsyncLocalStorage<Rename>();
fsPromises.rename = (...args: Parameters<Rename>) =>
  (renames.getStore() ?? realRename)(...args);
syncBuiltinESMExports();

const ticketsIn = (queue: string) =>
  readFileSync(queue, 'utf8').split('\n').filter(Boolean).length;

describe('TicketQueueFileStore', () => {
  test('a waiter whose ticket a release rewrite lost appends it again and gets the key', async (t) => {
    // Arrange: a holder, and a file system that pauses the rename that replaces the queue.
    await using directory = await new TemporaryFiles().directory('mutex-test-');
    const store = new TicketQueueFileStore(directory.path, {
      clock: globalThis,
      pollInterval: 10,
    });
    const queue = join(directory.path, 'product%3A42.lock');
    const holder = await store.acquire('product:42');
    const renaming = new Latch();
    const proceed = new Latch();
    const pausing: Rename = async (from, to) => {
      if (to === queue) {
        renaming.open();
        await proceed.wait();
      }
      return realRename(from, to);
    };

    try {
      // Act: the holder has read the queue and paused before it replaces the file.
      const released = renames.run(pausing, () =>
        holder[Symbol.asyncDispose](),
      );
      await renaming.wait();
      // A waiter appends its ticket to the file that the rename is about to replace.
      const waiter = store.acquire('product:42', {
        signal: t.signal,
      });
      await waitFor(
        () =>
          assert.equal(
            ticketsIn(queue),
            2,
            'The waiter must append its ticket',
          ),
        { signal: t.signal },
      );
      // The rename replaces the queue with a copy that has no ticket for the waiter.
      proceed.open();
      await released;

      // Assert: the waiter notices its lost ticket, appends it again, and gets the key.
      const lease = await waiter;
      await lease[Symbol.asyncDispose]();
    } finally {
      proceed.open();
    }
  });
});

/** The errors that `error` carries: a waiter that leaves reads the queue too, so its clean-up can fail as well. */
const errorsIn = (error: unknown): unknown[] =>
  error instanceof SuppressedError
    ? [...errorsIn(error.error), ...errorsIn(error.suppressed)]
    : [error];

describe('TicketQueueFileStore damaged queue', () => {
  test('a damaged first ticket line makes every call reject with a SyntaxError and stays first', async (t) => {
    // Arrange: a power loss can leave a complete line whose bytes never reached the disk; no operation writes one.
    // (A line without its newline is an append still in progress, which the store skips.)
    await using directory = await new TemporaryFiles().directory('mutex-test-');
    const store = new TicketQueueFileStore(directory.path, {
      clock: globalThis,
      pollInterval: 10,
    });
    const queue = join(directory.path, 'report-daily.lock');
    const damaged = 'garbage';
    await writeFile(queue, `${damaged}\n`);

    // Act
    const calls = await Promise.allSettled([
      store.acquire('report-daily', {
        signal: t.signal,
      }),
      store.tryAcquire('report-daily'),
      store.isHeld('report-daily'),
    ]);

    // Assert: nobody can tell who is first, so the key stays blocked, loudly, and the line is kept for a person to read.
    assert.deepEqual(
      calls.map((call) =>
        call.status === 'rejected'
          ? [...new Set(errorsIn(call.reason).map((e) => e?.constructor))]
          : call.status,
      ),
      [[SyntaxError], [SyntaxError], [SyntaxError]],
      'acquire, tryAcquire and isHeld must each reject because of the damaged line',
    );
    assert.ok(
      (await readFile(queue, 'utf8')).startsWith(`${damaged}\n`),
      'The damaged ticket must stay first in the queue',
    );
  });
});
