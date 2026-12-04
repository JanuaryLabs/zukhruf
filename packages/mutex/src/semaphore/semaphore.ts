import { ErrGroup } from '@zukhruf/async';
import type { Lease } from '@zukhruf/lease';

import type { Outcome } from '../mutex/acquire-mode.ts';
import { SkipIfBusyMode } from '../mutex/acquire-modes/skip-if-busy-mode.ts';
import { WaitMode } from '../mutex/acquire-modes/wait-mode.ts';
import { KeyHold } from '../mutex/key-hold.ts';
import type { Key } from '../mutex/key.ts';
import type { FifoLockStore } from '../mutex/lock-store.ts';
import type { Mutex } from '../mutex/mutex.ts';

export interface SemaphoreOptions {
  /**
   * Holds the keys of the semaphore, so the semaphore has the reach of its
   * lock store. The store gives a busy key in first-come order across its
   * reach, so callers get permits in the order in which they called (ADR 0041).
   */
  mutex: Mutex<FifoLockStore>;
  /** The semaphore owns the keys `<name>/line` and `<name>/permit/<i>`. */
  name: string;
  /** How many holders may work at once. Every user of one name gives the same number. */
  permits: number;
}

export interface SemaphoreTryAcquireOptions {
  /** How many permits the one `Permit` takes, 1 when no weight is given. */
  weight?: number | undefined;
}

export interface SemaphoreAcquireOptions extends SemaphoreTryAcquireOptions {
  /**
   * Stops waiting when it aborts; the call then rejects with `signal.reason`
   * and holds nothing. Every call says it: `undefined` waits until the
   * permits free.
   */
  signal: AbortSignal | undefined;
}

/**
 * A share of a semaphore, held as a lease (ADR 0039): its `signal` aborts
 * with `LeaseLostError` when the lock store may grant one of its keys to
 * another holder. Dispose it to give every permit of it back:
 * `await using permit = await semaphore.acquire({ signal })`. A second
 * dispose does nothing.
 */
export interface Permit extends Lease, AsyncDisposable {}

const wait = new WaitMode();
const tryOnce = new SkipIfBusyMode();

/**
 * Lets at most `permits` holders work at once, over the keys of a mutex
 * (ADR 0038). Only the holder of the line key takes permit keys, and the
 * lock store gives the line key in first-come order (ADR 0041), so callers
 * get permits in the order in which they called.
 */
export class Semaphore {
  readonly #mutex: Mutex<FifoLockStore>;
  readonly #line: Key<Outcome>;
  readonly #permits: readonly Key<Outcome>[];

  constructor({ mutex, name, permits }: SemaphoreOptions) {
    if (!(Number.isInteger(permits) && permits > 0))
      throw new RangeError(
        `permits must be a positive integer, not ${permits}`,
      );
    this.#mutex = mutex;
    this.#line = mutex.key(`${name}/line`);
    this.#permits = Array.from({ length: permits }, (_, index) =>
      mutex.key(`${name}/permit/${index}`),
    );
  }

  /**
   * Waits in the line, then holds `weight` permits. At the head of the line it
   * keeps the line until it holds all of them, so no caller behind it passes
   * it (ADR 0040). When `signal` aborts, the call rejects with its reason and
   * gives back every key it took.
   */
  async acquire({
    signal,
    weight = 1,
  }: SemaphoreAcquireOptions): Promise<Permit> {
    this.#refuseUngrantable(weight);
    const line = await KeyHold.acquire(this.#line, wait, signal);
    return this.#atHead(line, async (taken) => {
      await this.#tryFree(taken, weight, signal);
      if (taken.size < weight) await this.#waitFor(taken, weight, signal);
      return taken.permit();
    });
  }

  /**
   * Holds `weight` permits only when they are free and nobody waits in the
   * line, so it never passes a caller that waits. Takes all of them or none.
   */
  async tryAcquire({ weight = 1 }: SemaphoreTryAcquireOptions = {}): Promise<
    Permit | undefined
  > {
    this.#refuseUngrantable(weight);
    const line = await KeyHold.acquire(this.#line, tryOnce, undefined);
    if (line === undefined) return undefined;
    return this.#atHead(line, async (taken) => {
      await this.#tryFree(taken, weight, undefined);
      return taken.size === weight ? taken.permit() : undefined;
    });
  }

  /** How many permit keys have a holder now, learned with `isHeld`; it never acquires a key. */
  async holders(): Promise<number> {
    const held = await Promise.all(this.#permits.map((key) => key.isHeld()));
    return held.filter(Boolean).length;
  }

  /**
   * How many callers wait for permits now: the callers in the line, and the
   * one at its head while it takes its permits. Learned with `waiting` and
   * `isHeld` of the line key; it never joins the line, and the line can change
   * before the answer arrives (ADR 0045).
   */
  async waiting(): Promise<number> {
    const [behind, head] = await Promise.all([
      this.#mutex.waiting(this.#line.name),
      this.#line.isHeld(),
    ]);
    return behind + (head ? 1 : 0);
  }

  /** A weight that can never be granted is a mistake of the caller, so it fails at once (ADR 0040). */
  #refuseUngrantable(weight: number): void {
    if (!(
      Number.isInteger(weight) &&
      weight > 0 &&
      weight <= this.#permits.length
    ))
      throw new RangeError(
        `weight must be a positive integer of at most ${this.#permits.length} permits, not ${weight}`,
      );
  }

  /**
   * Runs `take` while this caller holds the line, then leaves the line. The
   * keys that `take` did not move into a permit go back first, so the next
   * head finds them free.
   */
  async #atHead<P extends Permit | undefined>(
    line: KeyHold,
    take: (taken: PermitKeys) => Promise<P>,
  ): Promise<P> {
    let permit: P | undefined;
    {
      await using head = new AsyncDisposableStack();
      head.defer(async () => {
        try {
          await line.end();
        } catch (error) {
          await permit?.[Symbol.asyncDispose]();
          throw error;
        }
      });
      permit = await take(head.use(new PermitKeys()));
    }
    return permit;
  }

  /** Tries each permit key that `taken` does not hold once, in order, until it holds `weight`. */
  async #tryFree(
    taken: PermitKeys,
    weight: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    for (const key of this.#permits) {
      if (taken.size === weight) return;
      const hold = await KeyHold.acquire(key, tryOnce, signal);
      if (hold) taken.add(key, hold);
    }
  }

  /**
   * Waits in the line of every permit key that `taken` does not hold, at
   * once, until it holds `weight`. The other waits then abort; a grant that
   * comes after that goes back.
   */
  async #waitFor(
    taken: PermitKeys,
    weight: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    await ErrGroup.run({ limit: Infinity, signal }, async (group) => {
      for (const key of this.#permits.filter((key) => !taken.holds(key)))
        await group.go(async (waiting) => {
          const hold = await KeyHold.acquire(key, wait, waiting);
          if (taken.size < weight) {
            taken.add(key, hold);
            if (taken.size === weight) group.stop();
          } else await hold.end();
        });
    });
  }
}

/** The permit keys that one acquire holds, until they become a permit. */
class PermitKeys implements AsyncDisposable {
  readonly #holds = new Map<string, KeyHold>();
  readonly #owned = new AsyncDisposableStack();

  get size(): number {
    return this.#holds.size;
  }

  holds(key: Key<Outcome>): boolean {
    return this.#holds.has(key.name);
  }

  add(key: Key<Outcome>, hold: KeyHold): void {
    this.#holds.set(key.name, hold);
    this.#owned.defer(() => hold.end());
  }

  /** Moves the keys into a permit; disposing this then gives nothing back. */
  permit(): HeldPermit {
    return new HeldPermit(
      this.#owned.move(),
      [...this.#holds.values()].map((hold) => hold.lease.signal),
    );
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.#owned.disposeAsync();
  }
}

class HeldPermit implements Permit {
  readonly signal: AbortSignal;
  readonly #keys: AsyncDisposableStack;

  constructor(keys: AsyncDisposableStack, signals: AbortSignal[]) {
    this.#keys = keys;
    this.signal = AbortSignal.any(signals);
  }

  /** Gives every key back; the stack is disposed at once, so a second dispose does nothing. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.#keys.disposeAsync();
  }
}
