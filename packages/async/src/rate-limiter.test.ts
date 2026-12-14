import assert from 'node:assert/strict';

import { createClock } from '@sinonjs/fake-timers';

import { test } from '@zukhruf/parameterized-test';

import {
  type RateLimiter,
  SemaphoreSlim,
  TokenBucketRateLimiter,
} from './index.ts';

test('SemaphoreSlim and TokenBucketRateLimiter are each a RateLimiter with no adapter', async () => {
  // Arrange
  const limiters: readonly RateLimiter[] = [
    new SemaphoreSlim(1),
    new TokenBucketRateLimiter({
      tokenLimit: 1,
      tokensPerPeriod: 1,
      replenishmentPeriod: 1_000,
      clock: createClock(0),
    }),
  ];

  // Act
  const permits = await Promise.all(
    limiters.map((limiter) => limiter.acquire({ signal: undefined })),
  );

  // Assert
  for (const permit of permits) permit[Symbol.dispose]();
  assert.equal(permits.length, 2);
});
