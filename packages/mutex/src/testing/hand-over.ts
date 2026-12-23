import type { Mutex } from '../mutex/mutex.ts';
import { hold } from './hold.ts';

/**
 * `from` hands a key over to `to` so many `times`, each time after `to` asked
 * for it and had a turn of a free key. A store that tries again and again gets
 * the key only at its next try, so a caller of `to` that asked for another key
 * before has tried again by then. It is a fact for "this caller still waits":
 * a wrong grant had the time of all these steps to show.
 */
export async function handOver(
  { from, to }: { from: Mutex; to: Mutex },
  { times, signal }: { times: number; signal: AbortSignal },
): Promise<void> {
  for (let handover = 0; handover < times; handover++) {
    const holding = await hold(from, 'report:weekly');
    const handedOver = to.acquire('report:weekly', async () => {}, { signal });
    // A turn that fails first must not lose its error to this one's.
    handedOver.catch(() => {});
    try {
      await to.acquire('report:monthly', async () => {}, { signal });
    } finally {
      await holding.release();
    }
    await handedOver;
  }
}
