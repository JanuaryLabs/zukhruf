import assert from 'node:assert/strict';

import { Latch, untilAborted } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { describe, test } from '@zukhruf/parameterized-test';

import { SingleFlight } from '../index.ts';
import { type Codec, FlightFailedError, SocketStore } from './index.ts';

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

const withFields = (fields: object) =>
  Object.assign(new TypeError('The disk is full'), fields);

void describe('A socket store whose work throws a value that cannot cross as it is', () => {
  void test.each(
    [
      {
        thrown: 'an error with the code NaN',
        value: withFields({ code: Number.NaN }),
        failure: { name: 'TypeError', message: 'The disk is full' },
      },
      {
        thrown: 'an error with an infinite code',
        value: withFields({ code: Number.POSITIVE_INFINITY }),
        failure: { name: 'TypeError', message: 'The disk is full' },
      },
      {
        thrown: 'an error with an undefined message',
        value: withFields({ message: undefined, code: 'ENOSPC' }),
        failure: { name: 'TypeError', message: '', code: 'ENOSPC' },
      },
      {
        thrown: 'an error with an undefined name',
        value: withFields({ name: undefined, code: 28 }),
        failure: { name: 'Error', message: 'The disk is full', code: 28 },
      },
      {
        thrown: 'an error with a bigint as its message',
        value: withFields({ message: 5n }),
        failure: { name: 'TypeError', message: '5' },
      },
      {
        thrown: 'an error whose message getter throws',
        value: Object.defineProperty(new TypeError(), 'message', {
          get: () => {
            throw new Error('The getter failed');
          },
        }),
        failure: { name: 'Error', message: 'The thrown value cannot be read' },
      },
      {
        thrown: 'an object with no prototype',
        value: { __proto__: null },
        failure: { name: 'Error', message: 'The thrown value cannot be read' },
      },
      {
        thrown: 'a plain object with a field',
        value: { body: 'The key is 1234' },
        failure: { name: 'Error', message: '[object Object]' },
      },
    ],
    ({ thrown, value, failure }) =>
      test(`when the work throws ${thrown}, the leader rejects with that value, and a joiner in another store with FlightFailedError that describes it`, async (t) => {
        // Arrange
        await using directory = await new TemporaryFiles().directory(
          'flights-',
        );
        await using leadingStore = new SocketStore(directory.path, {
          clock: globalThis,
          codec: json,
        });
        await using joiningStore = new SocketStore(directory.path, {
          clock: globalThis,
          codec: json,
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
        ending.reject(value);
        const [ofLeader, ofJoiner] = await Promise.all(
          [leader, joiner].map((call) =>
            call.then(
              () => 'The call gave a value',
              (reason: unknown) => reason,
            ),
          ),
        );

        // Assert
        assert.equal(ofLeader, value);
        assert.ok(ofJoiner instanceof FlightFailedError);
        assert.deepEqual(ofJoiner.failure, failure);
      }),
  );
});
