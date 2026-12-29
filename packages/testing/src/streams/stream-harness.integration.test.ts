import assert from 'node:assert/strict';
import type { ReadableStreamReadResult } from 'node:stream/web';
import { test } from 'node:test';

import { StreamHarness } from './stream-harness.ts';

const streams = new StreamHarness();

test('collection retains delivered chunks and the original failure', async () => {
  using source = streams.source<number>();
  await using reader = streams.reader(source.stream);
  const result = reader.collectUntilError();
  const failure = new Error('producer failed');
  source.enqueue(1);
  source.error(failure);

  assert.deepEqual(await result, {
    status: 'errored',
    chunks: [1],
    error: failure,
  });
  assert.equal(source.state, 'errored');
  await assert.rejects(reader.read(), failure);
});

test('consumer cancellation marks the source and makes disposal harmless', async () => {
  using source = streams.source<number>();
  source.enqueue(1);
  source.close();
  await source.stream.cancel();
  assert.equal(source.state, 'cancelled');
  source.error(new Error('too late'));
  source[Symbol.dispose]();
  assert.equal(source.state, 'cancelled');
  assert.deepEqual(await Array.fromAsync(source.stream), []);
});

test('acquisitions are independent and readers do not eagerly pull or buffer', async () => {
  let pulls = 0;
  const stream = new ReadableStream<number>(
    {
      pull(controller) {
        controller.enqueue(++pulls);
      },
    },
    { highWaterMark: 0 },
  );
  await using reader = streams.reader(stream);
  await Promise.resolve();
  assert.equal(pulls, 0);
  assert.equal(stream.locked, true);
  assert.throws(() => streams.reader(stream), TypeError);
  assert.deepEqual(await reader.read(), { done: false, value: 1 });
  await Promise.resolve();
  assert.equal(pulls, 1);

  using independent = streams.source<string>();
  independent.enqueue('other');
  independent.close();
  assert.deepEqual(await Array.fromAsync(independent.stream), ['other']);
});

test('reader scope failure cancels pending reads through the lock and releases it', async () => {
  using source = streams.source<number>();
  const failure = new Error('test failed');
  let pending!: Promise<ReadableStreamReadResult<number>>;
  const failingScope = async () => {
    await using reader = streams.reader(source.stream);
    pending = reader.read();
    throw failure;
  };
  await assert.rejects(failingScope, failure);

  assert.deepEqual(await pending, { done: true, value: undefined });
  assert.equal(source.state, 'cancelled');
  assert.equal(source.stream.locked, false);
});

test('disposing an unread errored stream does not mask a scope failure', async () => {
  using source = streams.source<number>();
  const failure = new Error('test failed');
  const failingScope = async () => {
    await using _reader = streams.reader(source.stream);
    source.error(new Error('unread stream failure'));
    throw failure;
  };
  await assert.rejects(failingScope, failure);
  assert.equal(source.stream.locked, false);
});
