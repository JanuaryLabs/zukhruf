import { untilAborted } from '@zukhruf/async';
import { quote } from '@zukhruf/errors';
import type { FencedLease } from '@zukhruf/fencing';
import { LeaseLostError } from '@zukhruf/lease';

import type { AcquireMode, Outcome, OutcomeResults } from './acquire-mode.ts';
import { WaitMode } from './acquire-modes/wait-mode.ts';
import { Key } from './key.ts';
import type { LockHandle } from './lease.ts';
import type { AcquireOptions, FifoLockStore, LockStore } from './lock-store.ts';
import { MutexWarning } from './mutex-warning.ts';

const wait = new WaitMode();

const ran = <T>(value: T): OutcomeResults<T> => ({
  always: value,
  maybe: { acquired: true, value },
});

// Only a mode that may give up can end without a lease. A mode whose outcome
// is 'always' and gives up breaks its contract, so reading its result throws.
const gaveUp = <T>(key: string): OutcomeResults<T> => ({
  get always(): T {
    throw new Error(
      `An acquire mode whose outcome is 'always' gave up on key ${quote(key)}.`,
    );
  },
  maybe: { acquired: false },
});

/**
 * Holds keys of a lock store. Its type names the store, so a recipe that
 * needs more of a store than `LockStore` gives, such as the first-come order
 * that `Semaphore` needs (ADR 0041), takes only a mutex over such a store.
 */
export class Mutex<out S extends LockStore = LockStore> {
  readonly #store: S;

  constructor(store: S) {
    this.#store = store;
  }

  /** Runs `task` while holding `key`, and waits while the key is busy. */
  acquire<T>(
    key: string,
    task: (lease: FencedLease) => Promise<T>,
    options?: AcquireOptions & { mode?: undefined },
  ): Promise<T>;
  /** Runs `task` while holding `key`. The acquire mode decides what happens while the key is busy. */
  acquire<T, O extends Outcome>(
    key: string,
    task: (lease: FencedLease) => Promise<T>,
    options: AcquireOptions & { mode: AcquireMode<O> },
  ): Promise<OutcomeResults<T>[O]>;
  acquire<T, O extends Outcome>(
    key: string,
    task: (lease: FencedLease) => Promise<T>,
    {
      mode,
      signal,
    }: AcquireOptions & { mode?: AcquireMode<O> | undefined } = {},
  ): Promise<T | OutcomeResults<T>[O]> {
    return mode === undefined
      ? this.#run(key, task, wait, signal)
      : this.#run(key, task, mode, signal);
  }

  /** Whether `key` has a holder now, learned without acquiring it. The holder can change before the answer arrives. */
  isHeld(key: string): Promise<boolean> {
    return this.#store.isHeld(key);
  }

  /**
   * How many callers wait for `key` behind its holder now, asked of a
   * first-come store without joining the line (ADR 0045). The line can change
   * before the answer arrives.
   */
  waiting(this: Mutex<FifoLockStore>, key: string): Promise<number> {
    return this.#store.waiting(key);
  }

  /** A key whose callers wait, unless one call says otherwise. */
  key(name: string, options?: { mode?: undefined }): Key<'always'>;
  /** A key whose callers use `mode`, unless one call says otherwise. */
  key<O extends Outcome>(
    name: string,
    options: { mode: AcquireMode<O> },
  ): Key<O>;
  key<O extends Outcome>(
    name: string,
    { mode }: { mode?: AcquireMode<O> | undefined } = {},
  ): Key<'always'> | Key<O> {
    return mode === undefined
      ? new Key(this, name, wait)
      : new Key(this, name, mode);
  }

  // `mode.outcome` has the type O, so TypeScript checks each result below
  // against OutcomeResults<T>[O] and needs no type assertion.
  async #run<T, O extends Outcome>(
    key: string,
    task: (lease: FencedLease) => Promise<T>,
    mode: AcquireMode<O>,
    signal: AbortSignal | undefined,
  ): Promise<OutcomeResults<T>[O]> {
    const handle = await this.#acquire(key, mode, signal);
    if (!handle) return gaveUp<T>(key)[mode.outcome];

    await using held = handle;
    // The task gets the lease alone: only the mutex releases the key.
    const { token, signal: lost } = held;
    let value: T;
    try {
      value = await task({ token, signal: lost });
    } catch (error) {
      if (!lost.aborted || error === lost.reason) throw error;
      throw new LeaseLostError(key, { cause: error });
    }
    // A task that finished after its key was lost did its work without exclusivity.
    if (lost.aborted) throw lost.reason;
    return ran(value)[mode.outcome];
  }

  // A cancelled caller never takes a key, even a free one. A mode that does
  // not pass the signal on still rejects at once, and gives its late lease back.
  async #acquire(
    key: string,
    mode: AcquireMode,
    signal: AbortSignal | undefined,
  ): Promise<LockHandle | undefined> {
    signal?.throwIfAborted();
    const acquiring = mode.acquire(this.#store, key, { signal });
    try {
      return await untilAborted(acquiring, signal);
    } catch (error) {
      if (signal?.aborted) void giveBack(key, acquiring, signal.reason);
      throw error;
    }
  }
}

/**
 * Gives back the lease of `key` that an acquire got after its caller
 * cancelled with `reason`. The caller already rejected, so nobody is left to
 * tell of a failure here: it is a process warning.
 */
async function giveBack(
  key: string,
  acquiring: Promise<LockHandle | undefined>,
  reason: unknown,
) {
  try {
    const handle = await acquiring.catch((error: unknown) => {
      // A mode that heeds the signal stops with the caller's reason: it got no lease to give back.
      if (error !== reason) throw error;
    });
    await handle?.[Symbol.asyncDispose]();
  } catch (error) {
    process.emitWarning(new MutexWarning(error, { key }));
  }
}
