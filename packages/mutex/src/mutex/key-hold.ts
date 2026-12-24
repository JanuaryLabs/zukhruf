import { Future, Latch } from '@zukhruf/async';
import type { FencedLease } from '@zukhruf/fencing';

import type { AcquireMode, Outcome } from './acquire-mode.ts';
import type { Key } from './key.ts';

/**
 * One grant of a key, held open in the task of `Key.run`. Only the mutex
 * releases a key (ADR 0006), so the hold keeps that task waiting until `end`.
 */
export class KeyHold {
  readonly lease: FencedLease;
  readonly #released: Latch;
  readonly #ran: Future<unknown>;

  private constructor(
    lease: FencedLease,
    released: Latch,
    ran: Future<unknown>,
  ) {
    this.lease = lease;
    this.#released = released;
    this.#ran = ran;
  }

  /**
   * Resolves with the hold of a grant, or `undefined` when `mode` gives up.
   * Rejects when the acquire fails, or with `signal.reason` when `signal`
   * aborts first; a grant that comes after that goes back (`Mutex`).
   */
  static acquire(
    key: Key<Outcome>,
    mode: AcquireMode<'always'>,
    signal: AbortSignal | undefined,
  ): Promise<KeyHold>;
  static acquire(
    key: Key<Outcome>,
    mode: AcquireMode,
    signal: AbortSignal | undefined,
  ): Promise<KeyHold | undefined>;
  static async acquire(
    key: Key<Outcome>,
    mode: AcquireMode,
    signal: AbortSignal | undefined,
  ): Promise<KeyHold | undefined> {
    const granted = new Latch<FencedLease>();
    const released = new Latch();
    const ran = Future.run(() =>
      key.run(
        async (lease) => {
          granted.open(lease);
          await released.wait();
        },
        { mode, signal },
      ),
    );
    // The task waits for `released`, so the run ends first only when the mode gave up or the acquire failed.
    const lease = await Promise.race([
      granted.wait(),
      ran.wait().then(() => undefined),
    ]);
    return lease === undefined ? undefined : new KeyHold(lease, released, ran);
  }

  /** Calls `lose` when the store takes the lease away, at once when it already did. */
  watch(lose: (reason: Error) => void): Disposable {
    const { signal } = this.lease;
    const onLoss = () => {
      const reason: unknown = signal.reason;
      lose(
        Error.isError(reason)
          ? reason
          : new Error('The lease ended.', { cause: reason }),
      );
    };
    if (signal.aborted) onLoss();
    else signal.addEventListener('abort', onLoss, { once: true });
    return {
      [Symbol.dispose]: () => signal.removeEventListener('abort', onLoss),
    };
  }

  /**
   * Lets the task return, so the mutex releases the key. Rejects with a
   * failure of the release. A loss of the lease is no failure here: the key
   * is the store's again.
   */
  async end(): Promise<void> {
    this.#released.open();
    try {
      await this.#ran.wait();
    } catch (error) {
      if (error !== this.lease.signal.reason) throw error;
    }
  }
}
