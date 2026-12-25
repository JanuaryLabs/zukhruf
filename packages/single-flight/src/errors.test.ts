import assert from 'node:assert/strict';

import { Latch, untilAborted } from '@zukhruf/async';
import { report } from '@zukhruf/errors';
import { TemporaryFiles } from '@zukhruf/fs';
import { describe, test } from '@zukhruf/parameterized-test';

import { SingleFlight } from './index.ts';
import {
  type Codec,
  FlightFailedError,
  FlightInterruptedError,
  SocketStore,
} from './socket/index.ts';

const asText: Codec<string> = {
  encode: (value) => value,
  decode: (text) => text,
};

const errorsOfAKey = [
  {
    name: 'FlightFailedError',
    make: (key: string) =>
      new FlightFailedError(key, new TypeError('The disk is full')),
    says: (quoted: string) => `The flight of ${quoted} failed`,
  },
  {
    name: 'FlightInterruptedError',
    make: (key: string) => new FlightInterruptedError(key),
    says: (quoted: string) =>
      `The flight of ${quoted} that this caller joined stopped before it had an outcome.`,
  },
];

void describe('The errors of a joined flight for a key of any size', () => {
  void test.each(errorsOfAKey, ({ name, make, says }) =>
    test(`the message of ${name} quotes a key of 128 characters whole, with no mark`, () => {
      // Arrange
      const key = 'k'.repeat(128);

      // Act
      const error = make(key);

      // Assert
      assert.equal(error.message, says(`"${key}"`));
    }),
  );

  void test.each(errorsOfAKey, ({ name, make, says }) =>
    test(`the message of ${name} keeps the first 128 characters of a key of 129 and marks the cut, and the key property holds all of it`, () => {
      // Arrange
      const key = `${'k'.repeat(128)}z`;

      // Act
      const error = make(key);

      // Assert
      assert.equal(error.message, says(`"${'k'.repeat(128)}"...`));
      assert.equal(error.key, key);
    }),
  );

  void test.each(errorsOfAKey, ({ name, make, says }) =>
    test(`a flat key of 256 MiB (the test takes 512 MiB of memory) gives ${name}, and the process goes on`, () => {
      // Arrange: 'a'.repeat(n) is not flat, and does not meet the V8 abort (zukhruf #10889).
      const key = Buffer.alloc(256 * 1024 * 1024, 97).toString('latin1');

      // Act
      const error = make(key);

      // Assert
      assert.equal(error.message, says(`"${'a'.repeat(128)}"...`));
      assert.equal(error.key.length, key.length);
    }),
  );
});

void describe('The FlightFailedError of a joiner whose leader failed', () => {
  void test.each(
    [
      {
        size: 'a short message',
        message: 'The disk is full',
        printed: 'Caused by: TypeError: The disk is full\n',
        notes: [],
      },
      {
        size: 'a message of 1,000,000 characters',
        message: 'x'.repeat(1_000_000),
        printed: `Caused by: TypeError: ${'x'.repeat(4_989)}\n`,
        // The cause prints as 1,000,035 characters with its name and its last line, and report keeps 10,000 of them.
        notes: ['... 990035 more characters ...'],
      },
    ],
    ({ size, message, printed, notes }) =>
      test(`when the work throws an error with ${size}, the message of the joiner's error is short, its cause has the whole message, and report prints the cause once`, async (t) => {
        // Arrange
        await using directory = await new TemporaryFiles().directory(
          'flights-',
        );
        await using leadingStore = new SocketStore(directory.path, {
          clock: globalThis,
          codec: asText,
        });
        await using joiningStore = new SocketStore(directory.path, {
          clock: globalThis,
          codec: asText,
        });
        const started = new Latch();
        const joined = new Latch();
        const ending = Promise.withResolvers<string>();
        const leader = new SingleFlight(leadingStore).run('orders', () => {
          started.open();
          return ending.promise;
        });
        await untilAborted(started.wait(), t.signal);
        const joiner = new SingleFlight(joiningStore).run(
          'orders',
          async () => 'A joiner ran the work',
          { onJoin: () => joined.open(), signal: t.signal },
        );
        await untilAborted(joined.wait(), t.signal);

        // Act
        ending.reject(new TypeError(message));
        const [, ofJoiner] = await Promise.all(
          [leader, joiner].map((call) =>
            call.then(
              () => 'The call gave a value',
              (reason: unknown) => reason,
            ),
          ),
        );
        const reported = report(ofJoiner);

        // Assert
        assert.ok(ofJoiner instanceof FlightFailedError);
        assert.equal(ofJoiner.message, 'The flight of "orders" failed');
        assert.ok(ofJoiner.cause instanceof TypeError);
        assert.equal(ofJoiner.cause.message, message);
        assert.ok('stack' in reported);
        assert.ok(
          reported.stack.startsWith(
            'FlightFailedError: The flight of "orders" failed\n',
          ),
        );
        assert.equal(reported.stack.split(printed).length, 2);
        assert.deepEqual(
          reported.stack.match(/\.{3} \d+ more characters \.{3}/g) ?? [],
          notes,
        );
      }),
  );
});
