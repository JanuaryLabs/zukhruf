import { Latch } from '@zukhruf/async';

import type { Mutex } from '../mutex/mutex.ts';

/**
 * Holds `key` until the returned `release` is called, and gives the fencing
 * token of the hold. Rejects when the acquire fails.
 */
export async function hold(mutex: Mutex, key: string) {
  const entered = Promise.withResolvers<bigint>();
  const finish = new Latch();
  const held = mutex.acquire(key, async (lease) => {
    entered.resolve(lease.token.value);
    await finish.wait();
  });
  held.catch(entered.reject);
  const token = await entered.promise;
  return {
    token,
    release: async () => {
      finish.open();
      await held;
    },
  };
}
