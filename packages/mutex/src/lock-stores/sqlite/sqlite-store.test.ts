import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { Mutex } from '../../mutex/mutex.ts';
import { hold } from '../../testing/hold.ts';
import { SqliteStore } from './sqlite-store.ts';

describe('SqliteStore', () => {
  test('callers in one process get the key in the order they asked for it', async (t) => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('mutex-test-');
    const mutex = new Mutex(
      new SqliteStore(directory.path, {
        clock: globalThis,
        pollInterval: 10,
      }),
    );
    const { release } = await hold(mutex, 'report:daily');
    const order: number[] = [];

    // Act
    const waiters = [0, 1, 2, 3, 4].map((index) =>
      mutex.acquire('report:daily', async () => {
        order.push(index);
      }),
    );
    // A caller that asked after them had its turn on a free key, so each of them had the time to try for the held one.
    await mutex.acquire('report:weekly', async () => {}, { signal: t.signal });
    await release();
    await Promise.all(waiters);

    // Assert
    assert.deepEqual(order, [0, 1, 2, 3, 4]);
  });
});

describe('SqliteStore holder record', () => {
  test('a damaged holder record names nobody, and the next holder writes its own', async () => {
    // Arrange: a power loss in the middle of a write can leave such a record; no operation writes one.
    await using directory = await new TemporaryFiles().directory('mutex-test-');
    const mutex = new Mutex(
      new SqliteStore(directory.path, { clock: globalThis }),
    );
    const folder = join(directory.path, 'report%3Adaily.lock.holder');
    const record = join(folder, 'caller');
    const damaged = 'garbage';
    await mkdir(folder);
    await writeFile(record, damaged);

    // Act
    const heldBefore = await mutex.isHeld('report:daily');
    const { release } = await hold(mutex, 'report:daily');
    const heldWhileHolding = await mutex.isHeld('report:daily');
    const recordWhileHolding = await readFile(record, 'utf8');
    await release();

    // Assert
    assert.equal(heldBefore, false, 'A damaged record must name nobody');
    assert.notEqual(
      recordWhileHolding,
      damaged,
      'The holder must write its record where the damaged one was',
    );
    assert.equal(
      heldWhileHolding,
      true,
      'The holder must replace the damaged record with its own',
    );
  });
});
