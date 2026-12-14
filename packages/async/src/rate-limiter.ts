import type { AcquireOptions } from './semaphore-slim.ts';

/**
 * Gives a permit to a caller, or makes it wait for one. `SemaphoreSlim` is one
 * (a concurrency limit: a dispose of its permit gives the permit back), and so
 * are `TokenBucketRateLimiter` and `SlidingWindowRateLimiter` (rate limits: a
 * spent permit is never given back). When the signal aborts, the caller leaves
 * the line and the acquire rejects with `signal.reason`. .NET keeps its `RateLimiter` abstraction
 * beside its limiters in System.Threading.RateLimiting, as this package does.
 */
export type RateLimiter = {
  acquire(options: AcquireOptions): Promise<Disposable>;
};
