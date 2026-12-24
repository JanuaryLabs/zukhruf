import assert from 'node:assert/strict';
import { describe } from 'node:test';

import { Latch } from '@zukhruf/async';
import { test } from '@zukhruf/parameterized-test';

import { SingleFlight } from '../index.ts';
import { MemoryStore } from './index.ts';

/** Matches only the error object `expected` itself, not an equal one. */
const isThe = (expected: unknown) => (error: unknown) => error === expected;

/** Work that runs until the test finishes or fails it, and counts its runs. */
function controlledWork<T>() {
  const started = new Latch();
  const outcome = Promise.withResolvers<T>();
  const signals: AbortSignal[] = [];
  let runs = 0;
  return {
    work: async ({ signal }: { signal: AbortSignal }) => {
      runs++;
      signals.push(signal);
      started.open();
      return outcome.promise;
    },
    started: started.wait(),
    finish: outcome.resolve,
    fail: outcome.reject,
    get runs() {
      return runs;
    },
    signals,
  };
}

const neverRuns = async (): Promise<never> => {
  throw new Error('A joiner must not run the work.');
};

describe('A single flight on a memory store', () => {
  test('callers of a key that come while a flight runs join it, and the work runs once', async () => {
    // Arrange
    const flights = new SingleFlight<string>(new MemoryStore());
    const flight = controlledWork<string>();
    const joins: number[] = [];
    const leader = flights.run('sync', flight.work);
    await flight.started;
    const joiners = [1, 2].map((caller) =>
      flights.run('sync', neverRuns, {
        onJoin: () => {
          joins.push(caller);
        },
      }),
    );

    // Act
    flight.finish('report');

    // Assert
    assert.deepEqual(await Promise.all([leader, ...joiners]), [
      { value: 'report', joined: false },
      { value: 'report', joined: true },
      { value: 'report', joined: true },
    ]);
    assert.equal(flight.runs, 1);
    assert.deepEqual(joins, [1, 2]);
  });

  test('every caller of a flight gets the leader own value object, not a copy', async () => {
    // Arrange
    const flights = new SingleFlight<{ at: Date }>(new MemoryStore());
    const flight = controlledWork<{ at: Date }>();
    const report = { at: new Date('2026-12-14T12:00:00Z') };
    const leader = flights.run('sync', flight.work);
    await flight.started;
    const joiner = flights.run('sync', neverRuns);

    // Act
    flight.finish(report);

    // Assert
    assert.equal((await leader).value, report);
    assert.equal((await joiner).value, report);
  });

  test('a joiner of a flight whose work failed rejects with the leader own error object', async () => {
    // Arrange
    const flights = new SingleFlight<string>(new MemoryStore());
    const flight = controlledWork<string>();
    const failure = Object.assign(new Error('The source refused the call'), {
      code: 'E_REFUSED',
    });
    const leader = flights.run('sync', flight.work);
    await flight.started;
    const outcomes = Promise.allSettled([
      leader,
      flights.run('sync', neverRuns),
      flights.run('sync', neverRuns),
    ]);

    // Act
    flight.fail(failure);

    // Assert
    const reasons = (await outcomes).map((outcome): unknown =>
      outcome.status === 'rejected' ? outcome.reason : outcome,
    );
    assert.equal(reasons.length, 3);
    assert.ok(reasons.every(isThe(failure)), String(reasons));
  });

  void test.each(
    [
      { leaving: 'the leader caller', leaves: 0, stays: 1 },
      { leaving: 'a joiner', leaves: 1, stays: 0 },
    ] as const,
    ({ leaving, leaves, stays }) =>
      test(`when ${leaving} cancels, only its call rejects with the reason, and the flight lands for the caller that stays`, async () => {
        // Arrange
        const flights = new SingleFlight<string>(new MemoryStore());
        const flight = controlledWork<string>();
        const cancels = [new AbortController(), new AbortController()];
        const leader = flights.run('sync', flight.work, {
          signal: cancels[0]?.signal,
        });
        await flight.started;
        const outcomes = Promise.allSettled([
          leader,
          flights.run('sync', neverRuns, { signal: cancels[1]?.signal }),
        ]);
        const reason = new Error('the caller left');

        // Act
        cancels[leaves]?.abort(reason);
        flight.finish('report');

        // Assert
        const results = await outcomes;
        assert.deepEqual(results[leaves], { status: 'rejected', reason });
        assert.deepEqual(results[stays], {
          status: 'fulfilled',
          value: { value: 'report', joined: stays === 1 },
        });
      }),
  );

  test('a caller whose signal aborted before the call rejects with its reason, and no flight starts', async () => {
    // Arrange
    const flights = new SingleFlight<string>(new MemoryStore());
    const flight = controlledWork<string>();
    const reason = new Error('the caller left');

    // Act
    const call = flights.run('sync', flight.work, {
      signal: AbortSignal.abort(reason),
    });

    // Assert
    await assert.rejects(call, isThe(reason));
    assert.equal(flight.runs, 0);
  });

  test('the work runs on when every caller of its flight has left, and its lease is never lost', async () => {
    // Arrange
    const flights = new SingleFlight<string>(new MemoryStore());
    const flight = controlledWork<string>();
    const leaving = new AbortController();
    const leader = flights.run('sync', flight.work, { signal: leaving.signal });
    await flight.started;
    const left = Promise.allSettled([
      leader,
      flights.run('sync', neverRuns, { signal: leaving.signal }),
    ]);
    leaving.abort(new Error('every caller left'));
    await left;
    const later = flights.run('sync', neverRuns);

    // Act
    flight.finish('report');

    // Assert
    assert.deepEqual(await later, { value: 'report', joined: true });
    assert.equal(flight.signals[0]?.aborted, false);
  });

  test('a call of a key after its flight settled leads a new flight', async () => {
    // Arrange
    const flights = new SingleFlight<string>(new MemoryStore());
    let runs = 0;
    const work = async () => `run ${++runs}`;
    const first = await flights.run('sync', work);

    // Act
    const second = await flights.run('sync', work);

    // Assert
    assert.deepEqual(
      [first, second],
      [
        { value: 'run 1', joined: false },
        { value: 'run 2', joined: false },
      ],
    );
  });

  test('a call of a key after its flight failed leads a new flight', async () => {
    // Arrange
    const flights = new SingleFlight<string>(new MemoryStore());
    const failure = new Error('The source refused the call');
    await assert.rejects(
      flights.run('sync', async () => {
        throw failure;
      }),
      isThe(failure),
    );

    // Act
    const second = await flights.run('sync', async () => 'carried on');

    // Assert
    assert.deepEqual(second, { value: 'carried on', joined: false });
  });

  test('flights of different keys run beside each other', async () => {
    // Arrange
    const flights = new SingleFlight<string>(new MemoryStore());
    const sync = controlledWork<string>();
    const clear = controlledWork<string>();
    const syncing = flights.run('sync', sync.work);
    await sync.started;

    // Act
    const clearing = flights.run('clear', clear.work);
    await clear.started;
    clear.finish('cleared');
    sync.finish('synced');

    // Assert
    assert.deepEqual(await Promise.all([syncing, clearing]), [
      { value: 'synced', joined: false },
      { value: 'cleared', joined: false },
    ]);
  });

  test('two memory stores share no flight', async () => {
    // Arrange
    const one = new SingleFlight<string>(new MemoryStore());
    const other = new SingleFlight<string>(new MemoryStore());
    const flight = controlledWork<string>();
    const leading = one.run('sync', flight.work);
    await flight.started;

    // Act
    const apart = await other.run('sync', async () => 'apart');
    flight.finish('report');

    // Assert
    assert.deepEqual(apart, { value: 'apart', joined: false });
    assert.deepEqual(await leading, { value: 'report', joined: false });
  });

  test('a throw from onJoin rejects only that caller', async () => {
    // Arrange
    const flights = new SingleFlight<string>(new MemoryStore());
    const flight = controlledWork<string>();
    const refusal = new Error('this caller does not wait');
    const leader = flights.run('sync', flight.work);
    await flight.started;
    const refusing = assert.rejects(
      flights.run('sync', neverRuns, {
        onJoin: () => {
          throw refusal;
        },
      }),
      isThe(refusal),
    );
    const waiting = flights.run('sync', neverRuns);

    // Act
    flight.finish('report');

    // Assert
    await refusing;
    assert.deepEqual(await Promise.all([leader, waiting]), [
      { value: 'report', joined: false },
      { value: 'report', joined: true },
    ]);
  });
});
