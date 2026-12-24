import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';

import { startReservationApp } from './testing/reservation-app.ts';

const RESERVED = { status: 201, outcome: 'reserved' };
const SOLD_OUT = { status: 409, outcome: 'sold-out' };

describe('Fenced stock', () => {
  test('a holder that was superseded cannot reserve after the newer holder did', async (t) => {
    // Arrange: one item left, and the holder with token 2 has reserved.
    await using directory = await new TemporaryFiles().directory('stock-test-');
    await using app = await startReservationApp({
      directory: directory.path,
      stock: { quantity: 1, fence: 2 },
      signal: t.signal,
    });

    // Act: the superseded holder, with token 1, tries to reserve.
    const late = await app.reserve();

    // Assert: the stale write is refused, and it left the item to the holder with token 2.
    assert.deepEqual(
      late,
      { status: 409, outcome: 'stale' },
      'An older token must be refused as stale',
    );
    assert.deepEqual(
      [await app.reserve(), await app.reserve()],
      [RESERVED, SOLD_OUT],
      'Only the newer holder may consume stock',
    );
  });

  test('one holder can reserve several items with the same token', async (t) => {
    // Arrange: one item left, and the holder with token 1 has reserved.
    await using directory = await new TemporaryFiles().directory('stock-test-');
    await using app = await startReservationApp({
      directory: directory.path,
      stock: { quantity: 1, fence: 1 },
      signal: t.signal,
    });

    // Act: the holder with token 1 reserves again.
    const again = await app.reserve();

    // Assert: a current holder is never fenced off by its own token.
    assert.deepEqual([again, await app.reserve()], [RESERVED, SOLD_OUT]);
  });

  test('running out of stock is reported apart from a stale token', async (t) => {
    // Arrange: the holder with token 1 takes the last item.
    await using directory = await new TemporaryFiles().directory('stock-test-');
    await using app = await startReservationApp({
      directory: directory.path,
      stock: { quantity: 1 },
      signal: t.signal,
    });
    assert.deepEqual(await app.reserve(), RESERVED);

    // Act: a newer holder arrives after the last item is gone.
    const answer = await app.reserve();

    // Assert
    assert.deepEqual(
      answer,
      SOLD_OUT,
      'A current holder facing no stock must see sold-out, not stale',
    );
  });

  test('an unknown product is sold out', async (t) => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('stock-test-');
    await using app = await startReservationApp({
      directory: directory.path,
      stock: 'product not listed',
      signal: t.signal,
    });

    // Act and assert
    assert.deepEqual(await app.reserve(), SOLD_OUT);
  });
});
