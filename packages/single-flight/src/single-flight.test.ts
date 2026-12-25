import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { Worker } from 'node:worker_threads';

import { createClock } from '@sinonjs/fake-timers';

import { Latch, untilAborted } from '@zukhruf/async';
import { SqliteElection } from '@zukhruf/election';
import { TemporaryFiles } from '@zukhruf/fs';
import { Mutex } from '@zukhruf/mutex';
import { SocketStore as MutexSocketStore } from '@zukhruf/mutex/socket';
import { waitFor } from '@zukhruf/testing/async';

import { SingleFlight } from './index.ts';
import {
  type Codec,
  FlightFailedError,
  NetworkDirectoryError,
  SocketStore,
} from './socket/index.ts';
import { directorySocket } from './testing/directory-socket.ts';

const realStatfs = fsPromises.statfs;

type Statfs = (
  ...args: Parameters<typeof realStatfs>
) => ReturnType<typeof realStatfs>;

// The tests of a file run at the same time (ADR 0026 of @zukhruf/nx), so
// statfs of node:fs/promises is replaced once, for the whole process, by one
// that calls the fake of the onStatfs scope it runs in, or the real statfs
// outside any; syncBuiltinESMExports copies it to the named export that
// @zukhruf/fs imports. A fake that reaches the file system calls
// `realStatfs`, since the named export leads back to the replacement.
const mounts = new AsyncLocalStorage<Statfs>();
Object.assign(fsPromises, {
  statfs: (...args: Parameters<typeof realStatfs>) =>
    (mounts.getStore() ?? realStatfs)(...args),
});
syncBuiltinESMExports();

/** Runs `scope` with `statfs`: it answers the statfs calls of `scope`, and of each callback and promise started in it. */
function onStatfs<T>(statfs: Statfs, scope: () => T): T {
  return mounts.run(statfs, scope);
}

/** Values that are text already. */
const asText: Codec<string> = {
  encode: (value) => value,
  decode: (text) => text,
};

/** Settles like `running`, but never rejects, so the rejection handler is attached in the step that starts the call. */
const settle = <T>(running: Promise<T>) =>
  running.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );

/** Work that reports when it starts, and ends when the test says so. */
function controlledWork<T>() {
  const started = new Latch();
  const ending = Promise.withResolvers<T>();
  let runs = 0;
  return {
    started: started.wait(),
    get runs() {
      return runs;
    },
    finish: ending.resolve,
    fail: ending.reject,
    work: async () => {
      runs++;
      started.open();
      return ending.promise;
    },
  };
}

/** Work that a joiner passes: it must never run. */
const neverRuns = async (): Promise<string> => {
  throw new Error('A joiner ran the work');
};

describe('A single flight when the work fails', () => {
  test('the leader rejects with its own error, and every joiner, also one of the leader instance, with FlightFailedError that describes it', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('flights-');
    await using leadingStore = new SocketStore(directory.path, {
      clock: globalThis,
      codec: asText,
    });
    const leading = new SingleFlight(leadingStore);
    await using otherStore = new SocketStore(directory.path, {
      clock: globalThis,
      codec: asText,
    });
    const other = new SingleFlight(otherStore);
    const flight = controlledWork<string>();
    const leader = settle(leading.run('sync', flight.work));
    await flight.started;
    const sameJoined = new Latch();
    const otherJoined = new Latch();
    const same = settle(
      leading.run('sync', neverRuns, { onJoin: () => sameJoined.open() }),
    );
    const elsewhere = settle(
      other.run('sync', neverRuns, { onJoin: () => otherJoined.open() }),
    );
    await sameJoined.wait();
    await otherJoined.wait();
    const failure = Object.assign(new Error('The disk is full'), {
      code: 'ENOSPC',
    });

    // Act
    flight.fail(failure);
    const results = await Promise.all([leader, same, elsewhere]);

    // Assert
    const [led, ...joined] = results;
    assert.ok('error' in led);
    assert.equal(led.error, failure);
    const described = {
      key: 'sync',
      message: 'The flight of "sync" failed',
      cause: failure,
    };
    assert.deepEqual(
      joined.map((result) =>
        'error' in result && result.error instanceof FlightFailedError
          ? {
              key: result.error.key,
              message: result.error.message,
              cause: result.error.cause,
            }
          : result,
      ),
      [described, described],
    );
  });

  test('a thrown value that is not an error reaches a joiner as its text', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('flights-');
    await using leadingStore = new SocketStore(directory.path, {
      clock: globalThis,
      codec: asText,
    });
    const leading = new SingleFlight(leadingStore);
    await using otherStore = new SocketStore(directory.path, {
      clock: globalThis,
      codec: asText,
    });
    const other = new SingleFlight(otherStore);
    const flight = controlledWork<string>();
    const leader = settle(leading.run('sync', flight.work));
    await flight.started;
    const joined = new Latch();
    const joiner = settle(
      other.run('sync', neverRuns, { onJoin: () => joined.open() }),
    );
    await joined.wait();

    // Act
    flight.fail('a plain text');
    const [led, join] = await Promise.all([leader, joiner]);

    // Assert
    assert.deepEqual(led, { error: 'a plain text' });
    assert.ok('error' in join);
    assert.ok(join.error instanceof FlightFailedError);
    assert.deepEqual(join.error.cause, new Error('a plain text'));
  });

  test('a value that the codec cannot encode fails the flight: the leader rejects with that error, and a joiner gets FlightFailedError', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('flights-');
    const failing: Codec<string> = {
      encode: () => {
        throw new TypeError('This value cannot be encoded');
      },
      decode: (text) => text,
    };
    await using leadingStore = new SocketStore(directory.path, {
      clock: globalThis,
      codec: failing,
    });
    const leading = new SingleFlight(leadingStore);
    await using otherStore = new SocketStore(directory.path, {
      clock: globalThis,
      codec: failing,
    });
    const other = new SingleFlight(otherStore);
    const flight = controlledWork<string>();
    const leader = settle(leading.run('sync', flight.work));
    await flight.started;
    const joined = new Latch();
    const joiner = settle(
      other.run('sync', neverRuns, { onJoin: () => joined.open() }),
    );
    await joined.wait();

    // Act
    flight.finish('value');
    const [led, join] = await Promise.all([leader, joiner]);

    // Assert
    assert.ok('error' in led);
    assert.ok(led.error instanceof TypeError);
    assert.ok('error' in join);
    assert.ok(join.error instanceof FlightFailedError);
    assert.deepEqual(
      join.error.cause,
      new TypeError('This value cannot be encoded'),
    );
  });

  test('a codec that cannot decode fails only the caller that uses it: the leader and the other joiners get the value', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('flights-');
    const failing: Codec<string> = {
      encode: (value) => value,
      decode: () => {
        throw new SyntaxError('This text cannot be decoded');
      },
    };
    await using leadingStore = new SocketStore(directory.path, {
      clock: globalThis,
      codec: asText,
    });
    const leading = new SingleFlight(leadingStore);
    await using decodingStore = new SocketStore(directory.path, {
      clock: globalThis,
      codec: asText,
    });
    const decoding = new SingleFlight(decodingStore);
    await using refusingStore = new SocketStore(directory.path, {
      clock: globalThis,
      codec: failing,
    });
    const refusing = new SingleFlight(refusingStore);
    const flight = controlledWork<string>();
    const leader = settle(leading.run('sync', flight.work));
    await flight.started;
    const firstJoined = new Latch();
    const secondJoined = new Latch();
    const decoded = settle(
      decoding.run('sync', neverRuns, { onJoin: () => firstJoined.open() }),
    );
    const refused = settle(
      refusing.run('sync', neverRuns, { onJoin: () => secondJoined.open() }),
    );
    await firstJoined.wait();
    await secondJoined.wait();

    // Act
    flight.finish('report');
    const results = await Promise.all([leader, decoded, refused]);

    // Assert
    assert.deepEqual(results[0], {
      value: { value: 'report', joined: false },
    });
    assert.deepEqual(results[1], {
      value: { value: 'report', joined: true },
    });
    assert.ok('error' in results[2]);
    assert.ok(results[2].error instanceof SyntaxError);
  });
});

describe('A single flight when the leader cannot decode', () => {
  test('a leader whose own codec cannot decode lands the value for the joiners, and rejects with the decode error', async () => {
    // Arrange: only the leader's codec fails to decode.
    await using directory = await new TemporaryFiles().directory('flights-');
    const refusing: Codec<string> = {
      encode: (value) => value,
      decode: () => {
        throw new SyntaxError('This text cannot be decoded');
      },
    };
    await using leadingStore = new SocketStore(directory.path, {
      clock: globalThis,
      codec: refusing,
    });
    const leading = new SingleFlight(leadingStore);
    await using otherStore = new SocketStore(directory.path, {
      clock: globalThis,
      codec: asText,
    });
    const other = new SingleFlight(otherStore);
    const flight = controlledWork<string>();
    const leader = settle(leading.run('sync', flight.work));
    await flight.started;
    const joined = new Latch();
    const joiner = settle(
      other.run('sync', neverRuns, { onJoin: () => joined.open() }),
    );
    await joined.wait();

    // Act
    flight.finish('report');
    const [led, join] = await Promise.all([leader, joiner]);

    // Assert
    assert.ok('error' in led);
    assert.ok(led.error instanceof SyntaxError);
    assert.deepEqual(join, { value: { value: 'report', joined: true } });
  });
});

describe('A single flight when a caller cancels', () => {
  test('a joiner that cancels rejects with its reason, and the leader and the other joiners still get the value', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('flights-');
    await using leadingStore = new SocketStore(directory.path, {
      clock: globalThis,
      codec: asText,
    });
    const leading = new SingleFlight(leadingStore);
    await using otherStore = new SocketStore(directory.path, {
      clock: globalThis,
      codec: asText,
    });
    const other = new SingleFlight(otherStore);
    const flight = controlledWork<string>();
    const leader = settle(leading.run('sync', flight.work));
    await flight.started;
    const cancel = new AbortController();
    const firstJoined = new Latch();
    const secondJoined = new Latch();
    const cancelling = settle(
      other.run('sync', neverRuns, {
        signal: cancel.signal,
        onJoin: () => firstJoined.open(),
      }),
    );
    const staying = settle(
      other.run('sync', neverRuns, { onJoin: () => secondJoined.open() }),
    );
    await firstJoined.wait();
    await secondJoined.wait();
    const reason = new Error('The caller left');

    // Act
    cancel.abort(reason);
    const cancelled = await cancelling;
    flight.finish('report');

    // Assert
    assert.deepEqual(cancelled, { error: reason });
    assert.deepEqual(await staying, {
      value: { value: 'report', joined: true },
    });
    assert.deepEqual(await leader, {
      value: { value: 'report', joined: false },
    });
  });

  test("a leader's caller that cancels rejects with its reason, and the work runs on and lands for the joiners", async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('flights-');
    await using leadingStore = new SocketStore(directory.path, {
      clock: globalThis,
      codec: asText,
    });
    const leading = new SingleFlight(leadingStore);
    await using otherStore = new SocketStore(directory.path, {
      clock: globalThis,
      codec: asText,
    });
    const other = new SingleFlight(otherStore);
    const flight = controlledWork<string>();
    const cancel = new AbortController();
    const leader = settle(
      leading.run('sync', flight.work, { signal: cancel.signal }),
    );
    await flight.started;
    const joined = new Latch();
    const joiner = settle(
      other.run('sync', neverRuns, { onJoin: () => joined.open() }),
    );
    await joined.wait();
    const reason = new Error('The leader left');

    // Act
    cancel.abort(reason);
    const cancelled = await leader;
    flight.finish('report');

    // Assert
    assert.deepEqual(cancelled, { error: reason });
    assert.deepEqual(await joiner, {
      value: { value: 'report', joined: true },
    });
  });

  test('a caller whose signal aborted already neither leads nor joins', async () => {
    // Arrange: a flight is in progress for one key, and none for another.
    await using directory = await new TemporaryFiles().directory('flights-');
    await using store = new SocketStore(directory.path, {
      clock: globalThis,
      codec: asText,
    });
    const flights = new SingleFlight(store);
    const flight = controlledWork<string>();
    const leader = settle(flights.run('sync', flight.work));
    await flight.started;
    const reason = new Error('Cancelled before the call');
    let joins = 0;
    const free = controlledWork<string>();

    // Act
    const busy = await settle(
      flights.run('sync', neverRuns, {
        signal: AbortSignal.abort(reason),
        onJoin: () => {
          joins++;
        },
      }),
    );
    const idle = await settle(
      flights.run('other', free.work, { signal: AbortSignal.abort(reason) }),
    );
    // Had the aborted call reached the coordinator, it would lead `other` now, and this call would join it.
    const afterwards = await settle(flights.run('other', async () => 'led'));
    flight.finish('report');

    // Assert
    assert.deepEqual(busy, { error: reason });
    assert.deepEqual(idle, { error: reason });
    assert.equal(joins, 0);
    assert.equal(free.runs, 0);
    assert.deepEqual(afterwards, { value: { value: 'led', joined: false } });
    assert.deepEqual(await leader, {
      value: { value: 'report', joined: false },
    });
  });
});

describe('A single flight shares the run in progress', () => {
  test('concurrent callers of one key share one run: the others get its value as joiners, and each hears onJoin once', async (t) => {
    // Arrange: two callers of one instance, and one of another instance on the same directory.
    await using directory = await new TemporaryFiles().directory('flights-');
    await using firstStore = new SocketStore(directory.path, {
      clock: globalThis,
      codec: asText,
    });
    const first = new SingleFlight(firstStore);
    await using secondStore = new SocketStore(directory.path, {
      clock: globalThis,
      codec: asText,
    });
    const second = new SingleFlight(secondStore);
    const flight = controlledWork<string>();
    let joins = 0;
    const bothJoined = new Latch();
    const onJoin = () => {
      if (++joins === 2) bothJoined.open();
    };

    // Act
    const calls = [
      settle(first.run('sync', flight.work, { onJoin })),
      settle(first.run('sync', flight.work, { onJoin })),
      settle(second.run('sync', flight.work, { onJoin })),
    ];
    await flight.started;
    // The joiners hear onJoin before the outcome, so the flight ends once both did.
    await untilAborted(bothJoined.wait(), t.signal);
    flight.finish('report');
    const results = await Promise.all(calls);

    // Assert
    assert.equal(flight.runs, 1);
    assert.equal(joins, 2);
    assert.deepEqual(
      results.map((result) =>
        'value' in result ? result.value.value : result.error,
      ),
      ['report', 'report', 'report'],
    );
    assert.deepEqual(
      results
        .map((result) => 'value' in result && result.value.joined)
        .toSorted((one, other) => Number(one) - Number(other)),
      [false, true, true],
    );
  });

  test('a call after a flight ended runs the work again, also after a flight that failed', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('flights-');
    await using store = new SocketStore(directory.path, {
      clock: globalThis,
      codec: asText,
    });
    const flights = new SingleFlight(store);
    let runs = 0;

    // Act
    const first = await settle(
      flights.run('sync', async () => `run ${++runs}`),
    );
    const failed = await settle(
      flights.run('sync', async () => {
        runs++;
        throw new Error('The run failed');
      }),
    );
    const third = await settle(
      flights.run('sync', async () => `run ${++runs}`),
    );

    // Assert
    assert.deepEqual(first, { value: { value: 'run 1', joined: false } });
    assert.ok('error' in failed);
    assert.deepEqual(third, { value: { value: 'run 3', joined: false } });
  });

  // A run that waits for the key's lock still leads in the end, so only the
  // wait shows the fault. The clock never moves, so a run that waits on it,
  // for even one poll, never ends and the test times out. A shorter poll is
  // not the fix: it still waits.
  test('back-to-back runs of one key each lead at once, with no wait on the clock', async () => {
    // Arrange: a first run elects the coordinator. The clock never moves,
    // so a run that waited on it, for example to poll for the key that the
    // run before it held, would never end.
    await using directory = await new TemporaryFiles().directory('flights-');
    await using store = new SocketStore(directory.path, {
      clock: createClock(),
      codec: asText,
    });
    const flights = new SingleFlight(store);
    await flights.run('warm-up', async () => 'ready');
    const runs = 20;

    // Act
    const joined: boolean[] = [];
    for (let run = 0; run < runs; run++) {
      joined.push((await flights.run('sync', async () => 'sync')).joined);
    }

    // Assert
    assert.deepEqual(
      joined,
      Array.from({ length: runs }, () => false),
    );
  });

  test('different keys fly side by side, and directories never share a flight', async () => {
    // Arrange
    await using one = await new TemporaryFiles().directory('flights-');
    await using another = await new TemporaryFiles().directory('flights-');
    await using store = new SocketStore(one.path, {
      clock: globalThis,
      codec: asText,
    });
    const flights = new SingleFlight(store);
    await using elsewhereStore = new SocketStore(another.path, {
      clock: globalThis,
      codec: asText,
    });
    const elsewhere = new SingleFlight(elsewhereStore);
    const sync = controlledWork<string>();
    const report = controlledWork<string>();
    const remote = controlledWork<string>();

    // Act: the other directory's call comes while this directory's flight of `sync` is in progress.
    const calls = [
      settle(flights.run('sync', sync.work)),
      settle(flights.run('report', report.work)),
    ];
    await Promise.all([sync.started, report.started]);
    calls.push(settle(elsewhere.run('sync', remote.work)));
    await remote.started;
    sync.finish('sync');
    report.finish('report');
    remote.finish('remote');
    const results = await Promise.all(calls);

    // Assert: each one led its own flight.
    assert.deepEqual(results, [
      { value: { value: 'sync', joined: false } },
      { value: { value: 'report', joined: false } },
      { value: { value: 'remote', joined: false } },
    ]);
  });

  test('a caller in a worker thread joins the flight that the main thread leads', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('flights-');
    await using store = new SocketStore(directory.path, {
      clock: globalThis,
      codec: asText,
    });
    const flights = new SingleFlight(store);
    const flight = controlledWork<string>();
    const leader = settle(flights.run('sync', flight.work));
    await flight.started;
    const index = new URL('./index.ts', import.meta.url);
    const socket = new URL('./socket/index.ts', import.meta.url);
    const worker = new Worker(
      new URL(
        `data:text/javascript,${encodeURIComponent(`
          import { parentPort } from 'node:worker_threads';
          import { SingleFlight } from ${JSON.stringify(index.href)};
          import { SocketStore } from ${JSON.stringify(socket.href)};
          const store = new SocketStore(${JSON.stringify(directory.path)}, {
            clock: globalThis,
            codec: { encode: (value) => value, decode: (text) => text },
          });
          const flights = new SingleFlight(store);
          const result = await flights.run(
            'sync',
            async () => 'the worker ran the work',
            { onJoin: () => parentPort.postMessage({ type: 'joined' }) },
          );
          await store[Symbol.asyncDispose]();
          parentPort.postMessage({ type: 'value', ...result });
        `)}`,
      ),
    );
    try {
      // Act
      const joined: unknown = (await once(worker, 'message'))[0];
      flight.finish('the main thread ran the work');
      const value: unknown = (await once(worker, 'message'))[0];

      // Assert
      assert.deepEqual(joined, { type: 'joined' });
      assert.deepEqual(value, {
        type: 'value',
        value: 'the main thread ran the work',
        joined: true,
      });
      assert.deepEqual(await leader, {
        value: { value: 'the main thread ran the work', joined: false },
      });
    } finally {
      await worker.terminate();
    }
  });
});

describe('A single flight gives the leader what the joiners get', () => {
  test('the leader and the joiners get the value through the codec: dates come back as dates, and what JSON drops is gone for the leader too', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('flights-');
    interface Report {
      at: Date;
      draft?: string | undefined;
    }
    const dated: Codec<Report> = {
      encode: (value) => JSON.stringify(value),
      decode: (text) => {
        const parsed: unknown = JSON.parse(text);
        if (
          typeof parsed !== 'object' ||
          parsed === null ||
          !('at' in parsed) ||
          typeof parsed.at !== 'string'
        ) {
          throw new TypeError(`Not a report: ${text}`);
        }
        return { at: new Date(parsed.at) };
      },
    };
    await using leadingStore = new SocketStore(directory.path, {
      clock: globalThis,
      codec: dated,
    });
    const leading = new SingleFlight(leadingStore);
    await using otherStore = new SocketStore(directory.path, {
      clock: globalThis,
      codec: dated,
    });
    const other = new SingleFlight(otherStore);
    const at = new Date('2026-10-09T12:00:00.000Z');
    const flight = controlledWork<Report>();
    const original: Report = { at, draft: undefined };
    const leader = settle(leading.run('report', flight.work));
    await flight.started;
    const joined = new Latch();
    const joiner = settle(
      other.run('report', async () => original, {
        onJoin: () => joined.open(),
      }),
    );
    await joined.wait();

    // Act
    flight.finish(original);
    const results = await Promise.all([leader, joiner]);

    // Assert
    assert.deepEqual(
      results.map((result) =>
        'value' in result
          ? {
              at: result.value.value.at,
              keys: Object.keys(result.value.value),
            }
          : result,
      ),
      [
        { at, keys: ['at'] },
        { at, keys: ['at'] },
      ],
    );
    assert.ok('value' in results[0]);
    assert.notEqual(results[0].value.value, original);
  });

  test("each flight's lease token carries the coordinator's epoch in its high 32 bits, and grows from flight to flight", async () => {
    // Arrange: a new directory, so the coordinator's term is the first.
    await using directory = await new TemporaryFiles().directory('flights-');
    await using store = new SocketStore(directory.path, {
      clock: globalThis,
      codec: asText,
    });
    const flights = new SingleFlight(store);

    // Act
    const tokens: bigint[] = [];
    for (const key of ['first', 'second']) {
      await flights.run(key, async ({ token }) => {
        tokens.push(token.value);
        return key;
      });
    }

    // Assert
    assert.deepEqual(
      tokens.map((token) => token >> 32n),
      [1n, 1n],
    );
    const [first = 0n, second = 0n] = tokens;
    assert.ok(second > first, `${second} is not newer than ${first}`);
  });
});

describe('A single flight in its directory', () => {
  test('the first coordinator of a directory leads its first call at once', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('flights-');
    // The clock never moves, so a call that waited on it would never end.
    await using store = new SocketStore(directory.path, {
      clock: createClock(),
      codec: asText,
    });
    const flights = new SingleFlight(store);

    // Act
    const result = await flights.run('sync', async () => 'done');

    // Assert
    assert.deepEqual(result, { value: 'done', joined: false });
  });

  test('a coordinator after terms that ended without a clean shutdown leads its first call at once', async (t) => {
    // Arrange: the first term resigns without a clean shutdown, as a coordinator of a published version does.
    await using directory = await new TemporaryFiles().directory('flights-');
    const earlier = await new SqliteElection({
      clock: globalThis,
      directory: directory.path,
      claimFile: 'flight.lock',
      epochFile: 'flight.epoch',
    }).campaign();
    assert.ok(earlier, 'The first campaign in an empty directory must win');
    await earlier.resign();
    {
      // The second term disposes as soon as it serves, with a run of its own.
      await using secondStore = new SocketStore(directory.path, {
        clock: globalThis,
        codec: asText,
      });
      const second = new SingleFlight(secondStore);
      void settle(second.run('sync', async () => 'second'));
      await waitFor(
        () =>
          assert.ok(
            existsSync(directorySocket(directory.path).address.path),
            'The second term must start serving',
          ),
        { signal: t.signal },
      );
    }
    // The clock never moves, so a call that waited on it, as for a grace
    // window after an unclean shutdown (#2549), would never end.
    await using nextStore = new SocketStore(directory.path, {
      clock: createClock(),
      codec: asText,
    });
    const next = new SingleFlight(nextStore);

    // Act
    const result = await next.run('sync', async () => 'done');

    // Assert
    assert.equal(
      await fsPromises.readFile(join(directory.path, 'flight.epoch'), 'utf8'),
      '3',
      'The call must start the third term',
    );
    assert.deepEqual(result, { value: 'done', joined: false });
  });

  test('two single flights on a directory too long for a socket path share one flight', async (t) => {
    // Arrange: a directory of 200 bytes, longer than sun_path on every system, that does not exist yet.
    await using scratch = await new TemporaryFiles().directory('flights-');
    const directory = join(
      scratch.path,
      'x'.repeat(200 - scratch.path.length - 1),
    );
    await using leaderStore = new SocketStore(directory, {
      clock: globalThis,
      codec: asText,
    });
    const leader = new SingleFlight(leaderStore);
    await using joinerStore = new SocketStore(directory, {
      clock: globalThis,
      codec: asText,
    });
    const joiner = new SingleFlight(joinerStore);
    const sync = controlledWork<string>();

    // Act
    const led = settle(leader.run('sync', sync.work));
    await sync.started;
    const joining = new Latch();
    const joined = settle(
      joiner.run('sync', neverRuns, { onJoin: () => joining.open() }),
    );
    // A joiner that led instead settles at once, with the error of neverRuns.
    await untilAborted(Promise.race([joining.wait(), joined]), t.signal);
    sync.finish('done');

    // Assert
    assert.deepEqual(await Promise.all([led, joined]), [
      { value: { value: 'done', joined: false } },
      { value: { value: 'done', joined: true } },
    ]);
  });

  // A socket inside the directory met through the kernel's symlink lookup; a socket named by a hash meets only if the hash is of the real path.
  test(
    'a single flight on a symlink to a directory joins the flight that a single flight on that directory leads',
    {
      skip:
        process.platform === 'win32'
          ? 'A symlink on Windows needs a privilege that a test run may not have'
          : false,
    },
    async (t) => {
      // Arrange: one single flight names the directory, and the other names it through a symlink.
      await using scratch = await new TemporaryFiles().directory('flights-');
      const directory = join(scratch.path, 'flights');
      const link = join(scratch.path, 'link');
      await fsPromises.mkdir(directory);
      await fsPromises.symlink(directory, link);
      await using leaderStore = new SocketStore(directory, {
        clock: globalThis,
        codec: asText,
      });
      const leader = new SingleFlight(leaderStore);
      await using viaLinkStore = new SocketStore(link, {
        clock: globalThis,
        codec: asText,
      });
      const viaLink = new SingleFlight(viaLinkStore);
      const sync = controlledWork<string>();

      // Act
      const led = settle(leader.run('sync', sync.work));
      await sync.started;
      const joining = new Latch();
      const joined = settle(
        viaLink.run('sync', neverRuns, { onJoin: () => joining.open() }),
      );
      // A caller that led instead settles at once, with the error of neverRuns.
      await untilAborted(Promise.race([joining.wait(), joined]), t.signal);
      sync.finish('done');

      // Assert
      assert.deepEqual(await Promise.all([led, joined]), [
        { value: { value: 'done', joined: false } },
        { value: { value: 'done', joined: true } },
      ]);
    },
  );

  test('a single flight and a socket lock store of @zukhruf/mutex share a directory without meeting', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('flights-');
    await using locks = new MutexSocketStore(directory.path, {
      clock: globalThis,
    });
    await using store = new SocketStore(directory.path, {
      clock: globalThis,
      codec: asText,
    });
    const flights = new SingleFlight(store);
    const mutex = new Mutex(locks);

    // Act
    const locked = await settle(mutex.acquire('sync', async () => 'locked'));
    const flown = await settle(flights.run('sync', async () => 'flown'));
    const lockedAgain = await settle(
      mutex.acquire('sync', async () => 'locked again'),
    );

    // Assert
    assert.deepEqual(locked, { value: 'locked' });
    assert.deepEqual(flown, { value: { value: 'flown', joined: false } });
    assert.deepEqual(lockedAgain, { value: 'locked again' });
  });

  test(
    'a directory on a network file system fails the call with NetworkDirectoryError',
    {
      skip:
        process.platform === 'linux'
          ? false
          : 'Only Linux statfs reports a stable file system type',
    },
    async () => {
      // Arrange: statfs reports NFS for the directory, as the kernel does for a mount.
      await using directory = await new TemporaryFiles().directory('flights-');
      const nfs: Statfs = async (...args) => {
        const stats = await realStatfs(...args);
        return String(args[0]).startsWith(directory.path)
          ? Object.assign(stats, { type: 0x6969n })
          : stats;
      };
      await using store = onStatfs(
        nfs,
        () =>
          new SocketStore(directory.path, {
            clock: globalThis,
            codec: asText,
          }),
      );
      const flights = new SingleFlight(store);

      // Act
      const result = await onStatfs(nfs, () =>
        settle(flights.run('sync', async () => 'never')),
      );

      // Assert
      assert.ok('error' in result, 'The run did not fail');
      assert.ok(
        result.error instanceof NetworkDirectoryError,
        String(result.error),
      );
      assert.equal(result.error.fileSystem, 'NFS');
    },
  );
});

describe('A single flight when it is disposed', () => {
  test('a leader that disposes as soon as its call returns still hands the value to its joiners', async () => {
    // Arrange: the leader's instance is the coordinator too, so disposing it also ends the term.
    await using directory = await new TemporaryFiles().directory('flights-');
    await using leadingStore = new SocketStore(directory.path, {
      clock: globalThis,
      codec: asText,
    });
    const leading = new SingleFlight(leadingStore);
    await using otherStore = new SocketStore(directory.path, {
      clock: globalThis,
      codec: asText,
    });
    const other = new SingleFlight(otherStore);
    const flight = controlledWork<string>();
    const leader = leading.run('sync', flight.work).then(async (result) => {
      await leadingStore[Symbol.asyncDispose]();
      return result;
    });
    await flight.started;
    const joined = new Latch();
    const joiner = settle(
      other.run('sync', neverRuns, { onJoin: () => joined.open() }),
    );
    await joined.wait();

    // Act
    flight.finish('report');

    // Assert
    assert.deepEqual(await leader, { value: 'report', joined: false });
    assert.deepEqual(await joiner, {
      value: { value: 'report', joined: true },
    });
  });

  test('a disposed single flight refuses calls, and the other instances elect a new coordinator and go on', async () => {
    // Arrange: the first instance to call is the coordinator.
    await using directory = await new TemporaryFiles().directory('flights-');
    await using coordinatingStore = new SocketStore(directory.path, {
      clock: globalThis,
      codec: asText,
    });
    const coordinating = new SingleFlight(coordinatingStore);
    await coordinating.run('warm-up', async () => 'warm');
    await using otherStore = new SocketStore(directory.path, {
      clock: globalThis,
      codec: asText,
    });
    const other = new SingleFlight(otherStore);
    await other.run('warm-up', async () => 'warm');

    // Act
    await coordinatingStore[Symbol.asyncDispose]();
    const refused = await settle(coordinating.run('sync', async () => 'never'));
    const carriedOn = await settle(other.run('sync', async () => 'carried on'));

    // Assert
    assert.ok('error' in refused);
    assert.ok(Error.isError(refused.error));
    assert.equal(refused.error.message, 'This single flight is closed.');
    assert.deepEqual(carriedOn, {
      value: { value: 'carried on', joined: false },
    });
  });
});
