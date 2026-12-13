import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MemoryModelCacheStore } from './index.ts';

test('the memory store keeps the first value that it got for a key', async () => {
  // Arrange
  const store = new MemoryModelCacheStore();
  await store.set(new Map([['k', new Uint8Array([1, 0])]]));

  // Act
  await store.set(new Map([['k', new Uint8Array([0, 1])]]));

  // Assert
  assert.deepEqual(
    await store.get(['k']),
    new Map([['k', new Uint8Array([1, 0])]]),
  );
});

test('the memory store gives only the keys that it holds', async () => {
  // Arrange
  const store = new MemoryModelCacheStore();
  await store.set(new Map([['k', new Uint8Array([1])]]));

  // Act
  const found = await store.get(['k', 'other']);

  // Assert
  assert.deepEqual(found, new Map([['k', new Uint8Array([1])]]));
});

test('a change to the bytes that the caller gave or got does not change the stored value', async () => {
  // Arrange
  const store = new MemoryModelCacheStore();
  const given = new Uint8Array([1, 2]);
  await store.set(new Map([['k', given]]));
  const got = (await store.get(['k'])).get('k');

  // Act
  given[0] = 9;
  if (got !== undefined) got[1] = 9;

  // Assert
  assert.deepEqual(
    await store.get(['k']),
    new Map([['k', new Uint8Array([1, 2])]]),
  );
});

test('the memory store rejects a get or a set with an aborted signal with its reason, and keeps nothing', async () => {
  // Arrange
  const store = new MemoryModelCacheStore();
  const reason = new Error('the host stops');
  const signal = AbortSignal.abort(reason);

  // Act
  const get = store.get(['k'], { signal });
  const set = store.set(new Map([['k', new Uint8Array([1])]]), { signal });

  // Assert
  await assert.rejects(get, (error) => error === reason);
  await assert.rejects(set, (error) => error === reason);
  assert.deepEqual(await store.get(['k']), new Map());
});
