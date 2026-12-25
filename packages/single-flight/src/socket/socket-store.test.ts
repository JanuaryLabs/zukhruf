import assert from 'node:assert/strict';
import { constants } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { queryObjects } from 'node:v8';

import { Latch, untilAborted } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { Server } from '@zukhruf/net';
import { describe, test } from '@zukhruf/parameterized-test';
import { UnchangedJournal, open } from '@zukhruf/sqlite-open';

import { SingleFlight } from '../index.ts';
import { isRecord } from '../shared/is-record.ts';
import { directorySocket } from '../testing/directory-socket.ts';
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
        const cause = new TypeError(
          `The codec's encode gave a value of type ${type}, not a string`,
        );
        await Promise.all([
          assert.rejects(leader, cause),
          assert.rejects(joiner, {
            name: 'FlightFailedError',
            message: 'The flight of "sync" failed',
            cause,
          }),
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
        cause: new TypeError('The disk is full'),
      },
      {
        thrown: 'an error with an infinite code',
        value: withFields({ code: Number.POSITIVE_INFINITY }),
        cause: new TypeError('The disk is full'),
      },
      {
        thrown: 'an error with an undefined message',
        value: withFields({ message: undefined, code: 'ENOSPC' }),
        cause: Object.assign(new TypeError(''), { code: 'ENOSPC' }),
      },
      {
        thrown: 'an error with an undefined name',
        value: withFields({ name: undefined, code: 28 }),
        cause: Object.assign(new Error('The disk is full'), { code: 28 }),
      },
      {
        thrown: 'an error with a bigint as its message',
        value: withFields({ message: 5n }),
        cause: new TypeError('5'),
      },
      {
        thrown: 'an error whose message getter throws',
        value: Object.defineProperty(new TypeError(), 'message', {
          get: () => {
            throw new Error('The getter failed');
          },
        }),
        cause: new Error('The thrown value cannot be read'),
      },
      {
        thrown: 'an object with no prototype',
        value: { __proto__: null },
        cause: new Error('The thrown value cannot be read'),
      },
      {
        thrown: 'a plain object with a field',
        value: { body: 'The key is 1234' },
        cause: new Error('[object Object]'),
      },
    ],
    ({ thrown, value, cause }) =>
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
        assert.equal(ofJoiner.message, 'The flight of "sync" failed');
        assert.deepEqual(ofJoiner.cause, cause);
      }),
  );

  void test('when the work throws an error whose name is not native, a joiner in another store rejects with FlightFailedError whose cause is an Error with that name and message', async (t) => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('flights-');
    await using leadingStore = new SocketStore(directory.path, {
      clock: globalThis,
      codec: json,
    });
    await using joiningStore = new SocketStore(directory.path, {
      clock: globalThis,
      codec: json,
    });
    const thrown = Object.assign(new Error('no quota'), { name: 'QuotaError' });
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
    ending.reject(thrown);

    // Assert
    await Promise.all([
      assert.rejects(leader, thrown),
      assert.rejects(joiner, (reason) => {
        assert.ok(reason instanceof FlightFailedError);
        const { cause } = reason;
        assert.ok(Error.isError(cause));
        assert.equal(cause.name, 'QuotaError');
        assert.equal(cause.message, 'no quota');
        return true;
      }),
    ]);
  });
});

// JSON.stringify of such a text would throw in `encode`, before the store sends anything.
const asIs: Codec<string> = {
  encode: (value) => value,
  decode: (text) => text,
};

void describe('A socket store whose flight ends with a text that is longer as JSON than a string can be', () => {
  void test.each(
    [
      {
        ends: 'returns a value of 600 MB as JSON (the test takes about 700 MB of memory)',
        // Made here, so nothing holds the text once the flight ended. JSON writes this character in six.
        end: async () => '\u0001'.repeat(100_000_000),
        ofLeader: { name: 'RangeError', message: 'Invalid string length' },
        cause: new RangeError('Invalid string length'),
      },
      {
        ends: 'returns a flat text of 540 MB as JSON (the test takes about 1.1 GB of memory)',
        // Text from a Buffer is flat, and V8's fast path of JSON.stringify ends the process for it.
        end: async () => Buffer.alloc(270_000_000, '"').toString('latin1'),
        ofLeader: { name: 'RangeError', message: 'Invalid string length' },
        cause: new RangeError('Invalid string length'),
      },
      {
        ends: 'throws an error with a message of 600 MB as JSON (the test takes about 700 MB of memory)',
        end: async (): Promise<string> => {
          throw new TypeError('\u0001'.repeat(100_000_000));
        },
        ofLeader: { name: 'TypeError' },
        cause: new Error('The thrown value is too long to send'),
      },
    ],
    ({ ends, end, ofLeader, cause }) =>
      test(`when the work ${ends}, the leader rejects, a joiner in another store rejects with FlightFailedError, and both stores close`, async (t) => {
        // Arrange
        await using directory = await new TemporaryFiles().directory(
          'flights-',
        );
        await using leadingStore = new SocketStore(directory.path, {
          clock: globalThis,
          codec: asIs,
        });
        await using joiningStore = new SocketStore(directory.path, {
          clock: globalThis,
          codec: asIs,
        });
        const started = new Latch();
        const joined = new Latch();
        const ending = new Latch();
        const leader = new SingleFlight(leadingStore).run('sync', async () => {
          started.open();
          await ending.wait();
          return end();
        });
        await untilAborted(started.wait(), t.signal);
        const joiner = new SingleFlight(joiningStore).run(
          'sync',
          async () => 'A joiner ran the work',
          { onJoin: () => joined.open(), signal: t.signal },
        );
        await untilAborted(joined.wait(), t.signal);

        // Act
        ending.open();

        // Assert
        await Promise.all([
          assert.rejects(leader, ofLeader),
          assert.rejects(joiner, {
            name: 'FlightFailedError',
            message: 'The flight of "sync" failed',
            cause,
          }),
        ]);
      }),
  );

  void test('when the line of the leader just fits and the line to a joiner is two characters too long (the test takes about 700 MB of memory), the leader and a joiner in another store reject, and both stores close', async (t) => {
    // Arrange
    const line = `{"op":"land","id":"${randomUUID()}","outcome":{"value":""}}\n`;
    const room = constants.MAX_STRING_LENGTH - line.length;
    await using directory = await new TemporaryFiles().directory('flights-');
    await using leadingStore = new SocketStore(directory.path, {
      clock: globalThis,
      codec: asIs,
    });
    await using joiningStore = new SocketStore(directory.path, {
      clock: globalThis,
      codec: asIs,
    });
    const started = new Latch();
    const joined = new Latch();
    const ending = new Latch();
    const leader = new SingleFlight(leadingStore).run('sync', async () => {
      started.open();
      await ending.wait();
      // JSON writes the first character in six, so the text itself is small.
      return '\u0001'.repeat(Math.floor(room / 6)) + 'x'.repeat(room % 6);
    });
    await untilAborted(started.wait(), t.signal);
    const joiner = new SingleFlight(joiningStore).run(
      'sync',
      async () => 'A joiner ran the work',
      { onJoin: () => joined.open(), signal: t.signal },
    );
    await untilAborted(joined.wait(), t.signal);

    // Act
    ending.open();

    // Assert
    const refusal = new RangeError('Invalid string length');
    await Promise.all([
      assert.rejects(leader, refusal),
      assert.rejects(joiner, {
        name: 'FlightFailedError',
        message: 'The flight of "sync" failed',
        cause: refusal,
      }),
    ]);
  });

  void test(
    'a value too long to send that lands while no connection is open rejects its leader, and the next connection gets the failure (the test takes about 700 MB of memory)',
    {
      skip:
        process.platform === 'win32'
          ? 'A single flight on Windows meets its coordinator on a named pipe'
          : false,
    },
    async (t) => {
      // Arrange: a coordinator holds the term, hangs up when the work starts, and holds its second welcome back.
      await using directory = await new TemporaryFiles().directory('flights-');
      const claim = open(join(directory.path, 'flight.lock'), {
        journal: new UnchangedJournal(),
        timeout: 0,
      });
      claim.exec('BEGIN EXCLUSIVE');
      try {
        const working = new Latch();
        const reconnecting = new Latch();
        const rejected = new Latch();
        const landed = Promise.withResolvers<unknown>();
        let connections = 0;
        await using _coordinator = await new Server((peer) => {
          const first = ++connections === 1;
          const answer = (message: object) =>
            peer.write(`${JSON.stringify(message)}\n`);
          const welcome = () => answer({ op: 'welcome' });
          peer.on('error', () => {});
          // readline emits the socket's errors again, e.g. a reset on Linux when the client closes with unread data.
          createInterface({ input: peer })
            .on('error', () => {})
            .on('line', (line) => {
              const message: unknown = JSON.parse(line);
              assert.ok(isRecord(message));
              const { op, id, outcome } = message;
              if (op === 'hello' && first) welcome();
              if (op === 'hello' && !first) {
                reconnecting.open();
                void rejected.wait().then(welcome);
              }
              if (op === 'run')
                answer({ op: 'lead', id, token: String((1n << 32n) + 1n) });
              if (op === 'land') {
                landed.resolve(outcome);
                answer({ op: 'ack', id });
              }
            });
          if (first) void working.wait().then(() => peer.destroy());
        }).serve(directorySocket(directory.path));
        await using store = new SocketStore(directory.path, {
          clock: globalThis,
          codec: asIs,
        });

        // Act
        const leader = new SingleFlight(store).run('sync', async () => {
          working.open();
          await reconnecting.wait();
          return '\u0001'.repeat(100_000_000);
        });

        // Assert
        const refusal = {
          name: 'RangeError',
          message: 'Invalid string length',
        };
        await assert.rejects(leader, refusal);
        rejected.open();
        const outcome = await untilAborted(landed.promise, t.signal);
        assert.deepEqual(outcome, { failure: refusal });
      } finally {
        claim.exec('ROLLBACK');
        claim.close();
      }
    },
  );
});

void describe('A socket store whose key is longer as JSON than a string can be', () => {
  void test('a key whose run would fit, and whose reassert after a reconnect could be one character too long, rejects its call and never leads (the test takes about 1.2 GB of memory)', async (t) => {
    // Arrange
    const longestToken = (1n << 63n) - 1n;
    const line = `{"op":"reassert","id":"${randomUUID()}","key":"","token":"${longestToken}"}\n`;
    const room = constants.MAX_STRING_LENGTH - line.length + 1;
    // JSON writes the first character in six, so the key itself is small.
    const key = '\u0001'.repeat(Math.floor(room / 6)) + 'x'.repeat(room % 6);
    await using directory = await new TemporaryFiles().directory('flights-');
    await using store = new SocketStore(directory.path, {
      clock: globalThis,
      codec: asIs,
    });
    const flights = new SingleFlight(store);

    // Act
    const call = flights.run(key, async () => 'The work ran', {
      signal: t.signal,
    });

    // Assert
    await assert.rejects(call, {
      name: 'RangeError',
      message: 'Invalid string length',
    });
  });

  void test('a call that rejects for a key of 600 MB as JSON leaves nothing of its caller in the store, and the next key leads (the test takes about 800 MB of memory)', async (t) => {
    // Arrange
    class Caller {
      joined = false;
    }
    await using directory = await new TemporaryFiles().directory('flights-');
    await using store = new SocketStore(directory.path, {
      clock: globalThis,
      codec: asIs,
    });
    const flights = new SingleFlight(store);
    // The caller lives in this function only, so after the call just the store could hold it.
    const refused = () => {
      const caller = new Caller();
      return flights.run('\u0001'.repeat(100_000_000), async () => 'Ran', {
        onJoin: () => {
          caller.joined = true;
        },
        signal: t.signal,
      });
    };

    // Act
    await assert.rejects(refused, {
      name: 'RangeError',
      message: 'Invalid string length',
    });

    // Assert: queryObjects collects the garbage first.
    assert.equal(queryObjects(Caller, { format: 'count' }), 0);
    assert.deepEqual(
      await flights.run('sync', async () => 'done', { signal: t.signal }),
      { value: 'done', joined: false },
    );
  });
});
