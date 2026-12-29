import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { tokensThatFailOnce } from '../../testing/tokens-that-fail-once.ts';
import { MemoryStore } from './memory-store.ts';

describe('MemoryStore', () => {
  test('an acquire whose token cannot be minted rejects with that error and leaves the key free', async () => {
    // Arrange
    const failure = new Error('The token source is unavailable.');
    const store = new MemoryStore({ tokens: tokensThatFailOnce(failure) });

    // Act
    const acquiring = store.acquire('product:42');

    // Assert: the caller learns the real cause, and the line it joined is gone.
    await assert.rejects(acquiring, (error) => error === failure);
    assert.equal(await store.isHeld('product:42'), false);
    assert.ok(
      await store.tryAcquire('product:42'),
      'The next caller must get the key at once',
    );
  });
});
