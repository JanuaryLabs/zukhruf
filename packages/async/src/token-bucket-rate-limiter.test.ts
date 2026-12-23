import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { setImmediate as afterPendingReactions } from 'node:timers/promises';
import { promisify } from 'node:util';

import { createClock } from '@sinonjs/fake-timers';

import { describe, test } from '@zukhruf/parameterized-test';

import {
  type Clock,
  TokenBucketRateLimiter,
  type TokenBucketRateLimiterOptions,
} from './index.ts';

const execFileAsync = promisify(execFile);

describe('TokenBucketRateLimiter', () => {
  test('a full bucket gives tokenLimit acquires at once, and the next one waits', async () => {
    // Arrange
    const clock = createClock();
    const limiter = new TokenBucketRateLimiter({
      tokenLimit: 3,
      tokensPerPeriod: 1,
      replenishmentPeriod: 1_000,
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

  test('a token comes only when a whole period is over', async () => {
    // Arrange
    const clock = createClock();
    const limiter = new TokenBucketRateLimiter({
      tokenLimit: 1,
      tokensPerPeriod: 1,
      replenishmentPeriod: 1_000,
      clock,
    });
    assert.ok(limiter.tryAcquire());

    // Act
    await clock.tickAsync(999);
    const beforeThePeriod = limiter.tryAcquire();
    await clock.tickAsync(1);
    const atThePeriod = limiter.tryAcquire();

    // Assert
    assert.equal(
      beforeThePeriod,
      undefined,
      'A part of a period adds no token',
    );
    assert.ok(atThePeriod, 'A whole period must add a token');
  });

  test('an acquire on an empty bucket waits until the period adds a token', async () => {
    // Arrange
    const clock = createClock();
    const limiter = new TokenBucketRateLimiter({
      tokenLimit: 1,
      tokensPerPeriod: 1,
      replenishmentPeriod: 1_000,
      clock,
    });
    assert.ok(limiter.tryAcquire());
    let granted = false;
    void limiter.acquire({ signal: undefined }).then(() => {
      granted = true;
    });

    // Act
    await clock.tickAsync(999);
    const beforeThePeriod = granted;
    await clock.tickAsync(1);

    // Assert
    assert.equal(beforeThePeriod, false, 'The acquire must wait the period');
    assert.equal(granted, true, 'The period must give the waiter its token');
  });

  test('the tokens go to the waiters in the order in which they came', async () => {
    // Arrange
    const clock = createClock();
    const limiter = new TokenBucketRateLimiter({
      tokenLimit: 1,
      tokensPerPeriod: 1,
      replenishmentPeriod: 1_000,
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
    const afterEachPeriod: string[][] = [];
    for (let period = 0; period < 3; period++) {
      await clock.tickAsync(1_000);
      afterEachPeriod.push([...granted]);
    }

    // Assert
    assert.deepEqual(afterEachPeriod, [
      ['first'],
      ['first', 'second'],
      ['first', 'second', 'third'],
    ]);
  });

  test('a waiter that cancels rejects with the reason of the signal and leaves the line, so the next waiter gets the token', async () => {
    // Arrange
    const clock = createClock();
    const limiter = new TokenBucketRateLimiter({
      tokenLimit: 1,
      tokensPerPeriod: 1,
      replenishmentPeriod: 1_000,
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

    // Act
    controller.abort(reason);
    await rejected;
    await clock.tickAsync(1_000);

    // Assert
    assert.equal(nextGranted, true, 'The next waiter must get the token');
    assert.equal(
      limiter.tryAcquire(),
      undefined,
      'The cancelled waiter must not leave a second token behind',
    );
  });

  test('a cancel that comes at the moment the waiter gets the token passes the token on to the next waiter', async () => {
    // Arrange
    const clock = createClock();
    const limiter = new TokenBucketRateLimiter({
      tokenLimit: 1,
      tokensPerPeriod: 1,
      replenishmentPeriod: 1_000,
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

    // Act: the timer of the period hands the token to the first waiter, and
    // the cancel comes in the same step, before the waiter sees its turn.
    clock.tick(1_000);
    controller.abort(reason);
    await afterPendingReactions();

    // Assert
    await rejected;
    assert.equal(
      nextGranted,
      true,
      'The token must pass on to the next waiter',
    );
  });

  test('a signal that aborted before the call rejects with its reason and takes no token, also when a token is free', async () => {
    // Arrange
    const clock = createClock();
    const limiter = new TokenBucketRateLimiter({
      tokenLimit: 1,
      tokensPerPeriod: 1,
      replenishmentPeriod: 1_000,
      clock,
    });
    const reason = new Error('cancelled before the call');

    // Act
    const acquiring = limiter.acquire({ signal: AbortSignal.abort(reason) });

    // Assert
    await assert.rejects(acquiring, (error) => error === reason);
    assert.ok(
      limiter.tryAcquire(),
      'The token must stay in the bucket after a call that was cancelled before it started',
    );
  });

  test('tryAcquire spends a free token, and gives nothing once the bucket is empty', () => {
    // Arrange
    const clock = createClock();
    const limiter = new TokenBucketRateLimiter({
      tokenLimit: 1,
      tokensPerPeriod: 1,
      replenishmentPeriod: 1_000,
      clock,
    });

    // Act
    const first = limiter.tryAcquire();
    const second = limiter.tryAcquire();

    // Assert
    assert.ok(first, 'A free token must be spent');
    assert.equal(second, undefined, 'An empty bucket must give nothing');
  });

  test('tryAcquire gives nothing while a caller waits, also when the period is over before the timer of the waiter fires', async () => {
    // Arrange: a timer that fires late, as on a busy event loop. The time
    // moves past the period; the timer fires only on the next tick.
    const timers = createClock();
    let now = 0;
    const clock: Clock = {
      setTimeout: (callback, ms) => timers.setTimeout(callback, ms),
      clearTimeout: timers.clearTimeout,
      performance: { now: () => now },
    };
    const limiter = new TokenBucketRateLimiter({
      tokenLimit: 1,
      tokensPerPeriod: 1,
      replenishmentPeriod: 1_000,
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
      'The token of the period must go to the waiter, not to a later tryAcquire',
    );
    assert.equal(granted, true, 'The waiter must get the token');
  });

  test('a bucket that stays idle for many periods holds at most tokenLimit tokens', async () => {
    // Arrange
    const clock = createClock();
    const limiter = new TokenBucketRateLimiter({
      tokenLimit: 2,
      tokensPerPeriod: 1,
      replenishmentPeriod: 1_000,
      clock,
    });
    assert.ok(limiter.tryAcquire());
    assert.ok(limiter.tryAcquire());

    // Act
    await clock.tickAsync(10_000);
    const taken = [
      limiter.tryAcquire(),
      limiter.tryAcquire(),
      limiter.tryAcquire(),
    ];

    // Assert
    assert.deepEqual(
      taken.map((token) => token !== undefined),
      [true, true, false],
    );
  });

  test('a period adds tokensPerPeriod tokens', async () => {
    // Arrange
    const clock = createClock();
    const limiter = new TokenBucketRateLimiter({
      tokenLimit: 3,
      tokensPerPeriod: 2,
      replenishmentPeriod: 1_000,
      clock,
    });
    for (let token = 0; token < 3; token++) assert.ok(limiter.tryAcquire());

    // Act
    await clock.tickAsync(1_000);
    const taken = [
      limiter.tryAcquire(),
      limiter.tryAcquire(),
      limiter.tryAcquire(),
    ];

    // Assert
    assert.deepEqual(
      taken.map((token) => token !== undefined),
      [true, true, false],
    );
  });

  test('a period longer than one timer can hold gives its token only at its end, on a chain of a few timers', async () => {
    // Arrange: createClock() fires a timer above 2^31-1 ms after 1 ms, as Node.js does.
    const timers = createClock();
    let started = 0;
    const clock: Clock = {
      setTimeout: (callback, ms) => {
        started++;
        return timers.setTimeout(callback, ms);
      },
      clearTimeout: timers.clearTimeout,
      performance: timers.performance,
    };
    const period = 2 ** 31 + 1_000;
    const limiter = new TokenBucketRateLimiter({
      tokenLimit: 1,
      tokensPerPeriod: 1,
      replenishmentPeriod: period,
      clock,
    });
    assert.ok(limiter.tryAcquire());
    let granted = false;
    void limiter.acquire({ signal: undefined }).then(() => {
      granted = true;
    });

    // Act
    await timers.tickAsync(period - 1);
    const beforeTheEnd = granted;
    await timers.tickAsync(1);

    // Assert
    assert.equal(beforeTheEnd, false, 'The waiter must wait the full period');
    assert.equal(granted, true, 'The end of the period must give the token');
    assert.ok(started <= 3, `The wait must start a few timers, not ${started}`);
  });

  test('the limiter holds no timer while no caller waits: before a wait, after a grant and after a cancel', async () => {
    // Arrange
    const clock = createClock();
    const limiter = new TokenBucketRateLimiter({
      tokenLimit: 1,
      tokensPerPeriod: 1,
      replenishmentPeriod: 1_000,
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

  test('a process whose only waiter cancelled ends at once, before the next period', async () => {
    // Arrange: a period of 60 s, longer than the 5 s that the run waits.
    const program = `
        import { TokenBucketRateLimiter } from ${JSON.stringify(import.meta.resolve('./index.ts'))};
        const limiter = new TokenBucketRateLimiter({ tokenLimit: 1, tokensPerPeriod: 1, replenishmentPeriod: 60_000, clock: globalThis });
        limiter.tryAcquire();
        const controller = new AbortController();
        const waiting = limiter.acquire({ signal: controller.signal });
        controller.abort();
        await waiting.catch(() => console.log('cancelled'));
      `;

    // Act
    const { stdout } = await execFileAsync(
      process.execPath,
      ['--input-type=module', '--eval', program],
      { timeout: 5_000 },
    );

    // Assert
    assert.equal(stdout, 'cancelled\n');
  });

  test('a process whose only pending work is a waiter stays alive until the period gives it the token', async () => {
    // Arrange
    const program = `
        import { TokenBucketRateLimiter } from ${JSON.stringify(import.meta.resolve('./index.ts'))};
        const limiter = new TokenBucketRateLimiter({ tokenLimit: 1, tokensPerPeriod: 1, replenishmentPeriod: 200, clock: globalThis });
        limiter.tryAcquire();
        limiter.acquire({ signal: undefined }).then(() => console.log('granted'));
      `;

    // Act
    const { stdout } = await execFileAsync(
      process.execPath,
      ['--input-type=module', '--eval', program],
      { timeout: 5_000 },
    );

    // Assert
    assert.equal(stdout, 'granted\n');
  });

  const valid: TokenBucketRateLimiterOptions = {
    tokenLimit: 1,
    tokensPerPeriod: 1,
    replenishmentPeriod: 1_000,
    clock: globalThis,
  };
  void test.each(
    [
      { name: 'a tokenLimit of 0', options: { ...valid, tokenLimit: 0 } },
      { name: 'a tokenLimit of 1.5', options: { ...valid, tokenLimit: 1.5 } },
      {
        name: 'a tokenLimit of NaN',
        options: { ...valid, tokenLimit: Number.NaN },
      },
      {
        name: 'a tokensPerPeriod of -1',
        options: { ...valid, tokensPerPeriod: -1 },
      },
      {
        name: 'a tokensPerPeriod of Infinity',
        options: { ...valid, tokensPerPeriod: Infinity },
      },
      {
        name: 'a replenishmentPeriod of 0',
        options: { ...valid, replenishmentPeriod: 0 },
      },
      {
        name: 'a replenishmentPeriod of NaN',
        options: { ...valid, replenishmentPeriod: Number.NaN },
      },
    ],
    ({ name, options }) =>
      test(`${name} throws a RangeError`, () => {
        // Act and Assert
        assert.throws(() => new TokenBucketRateLimiter(options), RangeError);
      }),
  );
});
