import assert from 'node:assert/strict';

import { Latch, untilAborted } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { describe, test } from '@zukhruf/parameterized-test';

import { SingleFlight } from '../index.ts';
import { type Codec, SocketStore } from './index.ts';

const json: Codec<unknown> = {
  encode: (value) => JSON.stringify(value),
  decode: (text): unknown => JSON.parse(text),
};

// The intersection that `Object.assign` gives still has the `encode` of `json`, so this compiles too.
const asNumber: Codec<unknown> = Object.assign(
  { ...json },
  { encode: () => 5 },
);

void describe('A socket store whose codec gives no string for the value', () => {
  void test.each(
    [
      ['undefined', json],
      ['number', asNumber],
    ] as const,
    ([type, codec]) =>
      test(`when encode gives a value of type ${type}, the leader rejects with a TypeError that says so, and a joiner in another store with FlightFailedError that describes it`, async (t) => {
        // Arrange
        await using directory = await new TemporaryFiles().directory(
          'flights-',
        );
        await using leadingStore = new SocketStore(directory.path, {
          clock: globalThis,
          codec,
        });
        await using joiningStore = new SocketStore(directory.path, {
          clock: globalThis,
          codec,
        });
        const started = new Latch();
        const joined = new Latch();
        const ending = Promise.withResolvers<undefined>();
        const leader = new SingleFlight(leadingStore).run('sync', () => {
          started.open();
          return ending.promise;
        });
        await untilAborted(started.wait(), t.signal);
        const joiner = new SingleFlight(joiningStore).run(
          'sync',
          async () => 'A joiner ran the work',
          { onJoin: () => joined.open(), signal: t.signal },
        );
        await untilAborted(joined.wait(), t.signal);

        // Act
        ending.resolve(undefined);

        // Assert
        const failure = {
          name: 'TypeError',
          message: `The codec's encode gave a value of type ${type}, not a string`,
        };
        await Promise.all([
          assert.rejects(leader, failure),
          assert.rejects(joiner, { name: 'FlightFailedError', failure }),
        ]);
      }),
  );
});
