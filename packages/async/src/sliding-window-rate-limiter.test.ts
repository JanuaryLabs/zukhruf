import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setImmediate as afterPendingReactions } from 'node:timers/promises';

import { createClock } from '@sinonjs/fake-timers';

import { describe, test } from '@zukhruf/parameterized-test';

import {
  type Clock,
  SlidingWindowRateLimiter,
  type SlidingWindowRateLimiterOptions,
} from './index.ts';

type FakeClock = ReturnType<typeof createClock>;

// Starts an acquire at each arrival time and gives the clock time of each
// grant, in the order of the grants.
async function grantTimes(
  clock: FakeClock,
  limiter: SlidingWindowRateLimiter,
  arrivals: readonly number[],
): Promise<number[]> {
  const grants: number[] = [];
  for (const at of arrivals) {
    clock.setTimeout(() => {
      void limiter
        .acquire({ signal: undefined })
        .then(() => grants.push(clock.now));
    }, at);
  }
  await clock.runAllAsync();
  return grants;
}

// The most grants in one half-open window [start, start + window). The count
// can only rise when the start moves onto a grant, so the windows that start
// at each grant cover every offset.
function mostInAnyWindow(grants: readonly number[], window: number): number {
  const sorted = grants.toSorted((a, b) => a - b);
  let most = 0;
  for (const [first, start] of sorted.entries()) {
    const inside = sorted.slice(first).filter((at) => at < start + window);
    most = Math.max(most, inside.length);
  }
  return most;
}

// mulberry32, the seeded generator of the 8254 probe.
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

// The clustered arrivals of the 8254 probe: a pause now and then, and
// bursts of up to `limit` callers.
function clusteredArrivals(limit: number, seed: number): number[] {
  const random = seeded(seed);
  const arrivals: number[] = [];
  let at = 0;
  while (arrivals.length < 6 * limit) {
    at += random() < 0.3 ? random() * 3_000 : random() * 50;
    const burst = 1 + Math.floor(random() * limit);
    for (let caller = 0; caller < burst; caller++)
      arrivals.push(Math.round(at));
  }
  return arrivals;
}

describe('SlidingWindowRateLimiter', () => {
  test('a new limiter grants permitLimit acquires at once, and the next one waits', async () => {
    // Arrange
    const clock = createClock();
    const limiter = new SlidingWindowRateLimiter({
      permitLimit: 3,
      window: 1_000,
      clock,
    });
    const granted: number[] = [];

    // Act
    for (const caller of [1, 2, 3, 4]) {
      void limiter
        .acquire({ signal: undefined })
        .then(() => granted.push(caller));
    }
    await afterPendingReactions();

    // Assert
    assert.deepEqual(granted, [1, 2, 3], 'The fourth caller must wait');
  });

  test('a waiter gets its place exactly one window after the oldest grant, and the next waiter one window after the next grant', async () => {
    // Arrange
    const clock = createClock();
    const limiter = new SlidingWindowRateLimiter({
      permitLimit: 2,
      window: 1_000,
      clock,
    });
    assert.ok(limiter.tryAcquire());
    await clock.tickAsync(300);
    assert.ok(limiter.tryAcquire());
    const granted: [string, number][] = [];
    for (const name of ['first', 'second']) {
      void limiter
        .acquire({ signal: undefined })
        .then(() => granted.push([name, clock.now]));
    }

    // Act
    await clock.tickAsync(699);
    const beforeTheWindow = [...granted];
    await clock.tickAsync(1_000);

    // Assert
    assert.deepEqual(
      beforeTheWindow,
      [],
      'A grant 999 ms old must still hold its place',
    );
    assert.deepEqual(granted, [
      ['first', 1_000],
      ['second', 1_300],
    ]);
  });

  void test.each(
    [1, 3, 10].flatMap((permitLimit) => [
      {
        name: `${permitLimit} a window, a burst of ${4 * permitLimit} callers 1 ms before a whole second`,
        permitLimit,
        arrivals: Array.from({ length: 4 * permitLimit }, () => 4_999),
      },
      {
        name: `${permitLimit} a window, ${20 * permitLimit} callers at once`,
        permitLimit,
        arrivals: Array.from({ length: 20 * permitLimit }, () => 0),
      },
      ...[1, 2, 3].map((seed) => ({
        name: `${permitLimit} a window, clustered arrivals of seed ${seed}`,
        permitLimit,
        arrivals: clusteredArrivals(permitLimit, seed),
      })),
    ]),
    ({ name, permitLimit, arrivals }) =>
      test(`no window of any start holds more than permitLimit grants: ${name}`, async () => {
        // Arrange
        const clock = createClock();
        const limiter = new SlidingWindowRateLimiter({
          permitLimit,
          window: 1_000,
          clock,
        });

        // Act
        const grants = await grantTimes(clock, limiter, arrivals);

        // Assert
        assert.equal(grants.length, arrivals.length, 'Every caller must go');
        assert.equal(mostInAnyWindow(grants, 1_000), permitLimit);
      }),
  );

  void test.each(
    [1, 3, 10].map((permitLimit) => ({ permitLimit })),
    ({ permitLimit }) =>
      test(`callers that keep coming go at the full rate of ${permitLimit} a window`, async () => {
        // Arrange
        const clock = createClock();
        const limiter = new SlidingWindowRateLimiter({
          permitLimit,
          window: 1_000,
          clock,
        });
        const arrivals = Array.from({ length: 20 * permitLimit }, () => 0);

        // Act
        const grants = await grantTimes(clock, limiter, arrivals);

        // Assert
        assert.deepEqual(
          grants,
          arrivals.map((_, grant) => Math.floor(grant / permitLimit) * 1_000),
        );
      }),
  );

  test('the places go to the waiters in the order in which they came', async () => {
    // Arrange
    const clock = createClock();
    const limiter = new SlidingWindowRateLimiter({
      permitLimit: 1,
      window: 1_000,
      clock,
    });
    assert.ok(limiter.tryAcquire());
    const granted: string[] = [];
    for (const name of ['first', 'second', 'third']) {
      void limiter
        .acquire({ signal: undefined })
        .then(() => granted.push(name));
    }

    // Act
    const afterEachWindow: string[][] = [];
    for (let window = 0; window < 3; window++) {
      await clock.tickAsync(1_000);
      afterEachWindow.push([...granted]);
    }

    // Assert
    assert.deepEqual(afterEachWindow, [
      ['first'],
      ['first', 'second'],
      ['first', 'second', 'third'],
    ]);
  });

  test('a waiter that cancels rejects with the reason of the signal and leaves the line, so the next waiter gets the place at the same moment', async () => {
    // Arrange
    const clock = createClock();
    const limiter = new SlidingWindowRateLimiter({
      permitLimit: 1,
      window: 1_000,
      clock,
    });
    assert.ok(limiter.tryAcquire());
    const controller = new AbortController();
    const reason = new Error('cancelled');
    const cancelled = limiter.acquire({ signal: controller.signal });
    const rejected = assert.rejects(cancelled, (error) => error === reason);
    let nextGrantedAt: number | undefined;
    void limiter.acquire({ signal: undefined }).then(() => {
      nextGrantedAt = clock.now;
    });

    // Act
    controller.abort(reason);
    await rejected;
    await clock.tickAsync(1_000);

    // Assert
    assert.equal(nextGrantedAt, 1_000, 'The next waiter must get the place');
    assert.equal(
      limiter.tryAcquire(),
      undefined,
      'The cancelled waiter must not leave a second place behind',
    );
  });

  test('a cancel that comes at the moment the waiter gets its place passes the place on to the next waiter', async () => {
    // Arrange
    const clock = createClock();
    const limiter = new SlidingWindowRateLimiter({
      permitLimit: 1,
      window: 1_000,
      clock,
    });
    assert.ok(limiter.tryAcquire());
    const controller = new AbortController();
    const reason = new Error('cancelled');
    const cancelled = limiter.acquire({ signal: controller.signal });
    const rejected = assert.rejects(cancelled, (error) => error === reason);
    let nextGranted = false;
    void limiter.acquire({ signal: undefined }).then(() => {
      nextGranted = true;
    });

    // Act: the timer hands the place to the first waiter, and the cancel
    // comes in the same step, before the waiter sees its turn.
    clock.tick(1_000);
    controller.abort(reason);
    await afterPendingReactions();

    // Assert
    await rejected;
    assert.equal(
      nextGranted,
      true,
      'The place must pass on to the next waiter',
    );
  });

  test('a cancel that comes at the moment the only waiter gets its place leaves the place free for a later tryAcquire', async () => {
    // Arrange
    const clock = createClock();
    const limiter = new SlidingWindowRateLimiter({
      permitLimit: 1,
      window: 1_000,
      clock,
    });
    assert.ok(limiter.tryAcquire());
    const controller = new AbortController();
    const reason = new Error('cancelled');
    const cancelled = limiter.acquire({ signal: controller.signal });
    const rejected = assert.rejects(cancelled, (error) => error === reason);

    // Act
    clock.tick(1_000);
    controller.abort(reason);
    await rejected;
    const later = limiter.tryAcquire();

    // Assert
    assert.ok(later, 'The limiter must forget the grant of the cancel');
  });

  test('a cancel at the moment of its turn forgets its own grant, not a later one, so the next place frees one window after the grants that stay', async () => {
    // Arrange: two grants, at 0 and 10. A late event loop runs both timers
    // in one step: the first waiter gets its place at 1000, the second at
    // 1010, and then the first one cancels.
    const clock = createClock();
    const limiter = new SlidingWindowRateLimiter({
      permitLimit: 2,
      window: 1_000,
      clock,
    });
    assert.ok(limiter.tryAcquire());
    clock.tick(10);
    assert.ok(limiter.tryAcquire());
    const controller = new AbortController();
    const reason = new Error('cancelled');
    const cancelled = limiter.acquire({ signal: controller.signal });
    const rejected = assert.rejects(cancelled, (error) => error === reason);
    void limiter.acquire({ signal: undefined });
    clock.tick(1_000);
    controller.abort(reason);
    await rejected;
    assert.ok(limiter.tryAcquire(), 'The cancelled place must be free');
    let lastGranted = false;
    void limiter.acquire({ signal: undefined }).then(() => {
      lastGranted = true;
    });

    // Act: the grants that stay are both at 1010.
    await clock.tickAsync(999);
    const beforeTheWindow = lastGranted;
    await clock.tickAsync(1);

    // Assert
    assert.equal(
      beforeTheWindow,
      false,
      'Three grants must not fall into one window',
    );
    assert.equal(lastGranted, true, 'The place must free at 2010');
  });

  test('a cancel at the moment of its turn keeps the older grants in their order, so the place of the oldest frees at its own time', async () => {
    // Arrange: three grants, at 0, 10 and 20. A late event loop runs both
    // timers in one step: the first waiter gets the place of 0 at 1000, the
    // second the place of 10 at 1010, and then the first one cancels. The
    // grants that stay are at 20 and 1010.
    const clock = createClock();
    const limiter = new SlidingWindowRateLimiter({
      permitLimit: 3,
      window: 1_000,
      clock,
    });
    for (const _grant of [0, 10, 20]) {
      assert.ok(limiter.tryAcquire());
      clock.tick(10);
    }
    const controller = new AbortController();
    const reason = new Error('cancelled');
    const cancelled = limiter.acquire({ signal: controller.signal });
    const rejected = assert.rejects(cancelled, (error) => error === reason);
    void limiter.acquire({ signal: undefined });
    clock.tick(980);
    controller.abort(reason);
    await rejected;
    assert.ok(limiter.tryAcquire(), 'The cancelled place must be free');
    let lastGranted = false;
    void limiter.acquire({ signal: undefined }).then(() => {
      lastGranted = true;
    });

    // Act
    await clock.tickAsync(9);
    const beforeTheWindow = lastGranted;
    await clock.tickAsync(1);

    // Assert
    assert.equal(beforeTheWindow, false, 'The grant at 20 must hold its place');
    assert.equal(
      lastGranted,
      true,
      'The place of the grant at 20 must free at 1020',
    );
  });

  test('a signal that aborted before the call rejects with its reason and takes no place, also when a place is free', async () => {
    // Arrange
    const clock = createClock();
    const limiter = new SlidingWindowRateLimiter({
      permitLimit: 2,
      window: 1_000,
      clock,
    });
    const reason = new Error('cancelled before the call');

    // Act
    const acquiring = limiter.acquire({ signal: AbortSignal.abort(reason) });

    // Assert
    await assert.rejects(acquiring, (error) => error === reason);
    assert.deepEqual(
      [limiter.tryAcquire(), limiter.tryAcquire()].map(
        (grant) => grant !== undefined,
      ),
      [true, true],
      'Both places must stay free after a call that was cancelled before it started',
    );
  });

  test('tryAcquire takes a free place, and gives nothing once every place is taken', () => {
    // Arrange
    const clock = createClock();
    const limiter = new SlidingWindowRateLimiter({
      permitLimit: 1,
      window: 1_000,
      clock,
    });

    // Act
    const first = limiter.tryAcquire();
    const second = limiter.tryAcquire();

    // Assert
    assert.ok(first, 'A free place must be taken');
    assert.equal(second, undefined, 'A full window must give nothing');
  });

  test('tryAcquire gives nothing while a caller waits, also when the oldest grant has left the window before the timer of the waiter fires', async () => {
    // Arrange: a timer that fires late, as on a busy event loop. The time
    // moves past the window; the timer fires only on the next tick.
    const timers = createClock();
    let now = 0;
    const clock: Clock = {
      setTimeout: (callback, ms) => timers.setTimeout(callback, ms),
      clearTimeout: timers.clearTimeout,
      performance: { now: () => now },
    };
    const limiter = new SlidingWindowRateLimiter({
      permitLimit: 1,
      window: 1_000,
      clock,
    });
    assert.ok(limiter.tryAcquire());
    let granted = false;
    void limiter.acquire({ signal: undefined }).then(() => {
      granted = true;
    });

    // Act
    now = 1_000;
    const beforeTheTimer = limiter.tryAcquire();
    await timers.tickAsync(1_000);

    // Assert
    assert.equal(
      beforeTheTimer,
      undefined,
      'The place must go to the waiter, not to a later tryAcquire',
    );
    assert.equal(granted, true, 'The waiter must get the place');
  });

  test('a grant that a late timer gives counts from the moment it was given, not from the moment the timer was due', async () => {
    // Arrange: each timer of the limiter fires 7 ms after its time.
    const timers = createClock();
    const typed: Clock = timers;
    const clock: Clock = {
      setTimeout: (callback, ms) => timers.setTimeout(callback, ms + 7),
      clearTimeout: timers.clearTimeout,
      performance: typed.performance,
    };
    const limiter = new SlidingWindowRateLimiter({
      permitLimit: 1,
      window: 1_000,
      clock,
    });
    assert.ok(limiter.tryAcquire());
    let grantedAt: number | undefined;
    void limiter.acquire({ signal: undefined }).then(() => {
      grantedAt = timers.now;
    });
    await timers.tickAsync(1_007);

    // Act
    await timers.tickAsync(993);
    const oneWindowAfterTheDueTime = limiter.tryAcquire();
    await timers.tickAsync(7);
    const oneWindowAfterTheGrant = limiter.tryAcquire();

    // Assert
    assert.equal(grantedAt, 1_007, 'The timer must fire 7 ms late');
    assert.equal(
      oneWindowAfterTheDueTime,
      undefined,
      'The grant at 1007 must hold its place until 2007',
    );
    assert.ok(oneWindowAfterTheGrant, 'The place must free at 2007');
  });

  test('timers that fire late delay the grants but keep every window at permitLimit', async () => {
    // Arrange: each timer of the limiter fires 7 ms after its time.
    const timers = createClock();
    const typed: Clock = timers;
    const clock: Clock = {
      setTimeout: (callback, ms) => timers.setTimeout(callback, ms + 7),
      clearTimeout: timers.clearTimeout,
      performance: typed.performance,
    };
    const limiter = new SlidingWindowRateLimiter({
      permitLimit: 3,
      window: 1_000,
      clock,
    });
    const arrivals = clusteredArrivals(3, 1);

    // Act
    const grants = await grantTimes(timers, limiter, arrivals);

    // Assert
    assert.equal(grants.length, arrivals.length, 'Every caller must go');
    assert.equal(mostInAnyWindow(grants, 1_000), 3);
  });

  test('a window longer than one timer can hold frees its place only at its end, on a chain of a few timers', async () => {
    // Arrange: createClock() fires a timer above 2^31-1 ms after 1 ms, as Node.js does.
    const timers = createClock();
    const typed: Clock = timers;
    let started = 0;
    const clock: Clock = {
      setTimeout: (callback, ms) => {
        started++;
        return timers.setTimeout(callback, ms);
      },
      clearTimeout: timers.clearTimeout,
      performance: typed.performance,
    };
    const window = 2 ** 31 + 1_000;
    const limiter = new SlidingWindowRateLimiter({
      permitLimit: 1,
      window,
      clock,
    });
    assert.ok(limiter.tryAcquire());
    let granted = false;
    void limiter.acquire({ signal: undefined }).then(() => {
      granted = true;
    });

    // Act
    await timers.tickAsync(window - 1);
    const beforeTheEnd = granted;
    await timers.tickAsync(1);

    // Assert
    assert.equal(beforeTheEnd, false, 'The waiter must wait the full window');
    assert.equal(granted, true, 'The end of the window must free the place');
    assert.ok(started <= 3, `The wait must start a few timers, not ${started}`);
  });

  test('the limiter holds no timer while no caller waits: before a wait, after a grant and after a cancel', async () => {
    // Arrange
    const clock = createClock();
    const limiter = new SlidingWindowRateLimiter({
      permitLimit: 1,
      window: 1_000,
      clock,
    });
    assert.ok(limiter.tryAcquire());
    const beforeAWait = clock.countTimers();
    const granted = limiter.acquire({ signal: undefined });
    const whileWaiting = clock.countTimers();

    // Act
    await clock.tickAsync(1_000);
    await granted;
    const afterTheGrant = clock.countTimers();
    const controller = new AbortController();
    const cancelled = limiter.acquire({ signal: controller.signal });
    const rejected = assert.rejects(cancelled, { name: 'AbortError' });
    controller.abort();
    await rejected;
    const afterTheCancel = clock.countTimers();

    // Assert
    assert.deepEqual(
      { beforeAWait, whileWaiting, afterTheGrant, afterTheCancel },
      { beforeAWait: 0, whileWaiting: 1, afterTheGrant: 0, afterTheCancel: 0 },
    );
  });

  test('a process whose only waiter cancelled ends at once, before the window frees a place', () => {
    // Arrange: a window of 60 s, longer than the 5 s that the run waits.
    const program = `
        import { SlidingWindowRateLimiter } from ${JSON.stringify(import.meta.resolve('./index.ts'))};
        const limiter = new SlidingWindowRateLimiter({ permitLimit: 1, window: 60_000, clock: globalThis });
        limiter.tryAcquire();
        const controller = new AbortController();
        const waiting = limiter.acquire({ signal: controller.signal });
        controller.abort();
        await waiting.catch(() => console.log('cancelled'));
      `;

    // Act
    const stdout = execFileSync(
      process.execPath,
      ['--input-type=module', '--eval', program],
      { encoding: 'utf8', timeout: 5_000 },
    );

    // Assert
    assert.equal(stdout, 'cancelled\n');
  });

  test('a process whose only pending work is a waiter stays alive until the window gives it a place', () => {
    // Arrange
    const program = `
        import { SlidingWindowRateLimiter } from ${JSON.stringify(import.meta.resolve('./index.ts'))};
        const limiter = new SlidingWindowRateLimiter({ permitLimit: 1, window: 200, clock: globalThis });
        limiter.tryAcquire();
        limiter.acquire({ signal: undefined }).then(() => console.log('granted'));
      `;

    // Act
    const stdout = execFileSync(
      process.execPath,
      ['--input-type=module', '--eval', program],
      { encoding: 'utf8', timeout: 5_000 },
    );

    // Assert
    assert.equal(stdout, 'granted\n');
  });

  const valid: SlidingWindowRateLimiterOptions = {
    permitLimit: 1,
    window: 1_000,
    clock: globalThis,
  };
  void test.each(
    [
      { name: 'a permitLimit of 0', options: { ...valid, permitLimit: 0 } },
      { name: 'a permitLimit of -1', options: { ...valid, permitLimit: -1 } },
      { name: 'a permitLimit of 1.5', options: { ...valid, permitLimit: 1.5 } },
      {
        name: 'a permitLimit of NaN',
        options: { ...valid, permitLimit: Number.NaN },
      },
      {
        name: 'a permitLimit of Infinity',
        options: { ...valid, permitLimit: Infinity },
      },
      { name: 'a window of 0', options: { ...valid, window: 0 } },
      { name: 'a window of -1', options: { ...valid, window: -1 } },
      { name: 'a window of NaN', options: { ...valid, window: Number.NaN } },
      { name: 'a window of Infinity', options: { ...valid, window: Infinity } },
    ],
    ({ name, options }) =>
      test(`${name} throws a RangeError`, () => {
        // Act and Assert
        assert.throws(() => new SlidingWindowRateLimiter(options), RangeError);
      }),
  );
});
