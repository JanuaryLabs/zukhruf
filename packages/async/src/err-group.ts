import { Future } from './future.ts';
import { Latch } from './latch.ts';
import { OutstandingDisposables } from './outstanding-disposables.ts';
import { SemaphoreSlim } from './semaphore-slim.ts';

export interface ErrGroupOptions {
  /** The most works that run at once: a positive integer, or `Infinity` for no limit. */
  limit: number;
  /** Its abort aborts the group with its reason, and the run rejects with it once every work has settled. */
  signal: AbortSignal | undefined;
}

type Places = Pick<SemaphoreSlim, 'acquire' | 'tryAcquire'>;

type Admission = Pick<OutstandingDisposables, 'issue'>;

/** The admission after the run settled: a `go` then is a bug. */
const settled: Admission = {
  issue() {
    throw new Error(
      'The run of this error group has settled, so it starts no more work',
    );
  },
};

const noPlace: Disposable = { [Symbol.dispose]() {} };

/** The places of `limit: Infinity`: one is always free. */
const unlimited: Places = {
  acquire: async () => noPlace,
  tryAcquire: () => noPlace,
};

/**
 * Works that run under one signal, at most `limit` of them at once. The first
 * failure aborts the signal with that failure as its reason, and no new work
 * starts. The run settles only when the body and every work have settled,
 * and then rejects with the first failure. The name is the one of Go's
 * `errgroup`.
 */
export class ErrGroup {
  readonly #own = new AbortController();
  readonly #signal: AbortSignal;
  readonly #places: Places;
  /** The first of a failure or a stop. The run reads it once every work has settled. */
  readonly #outcome = new Future<void>();
  /** The body, each work, and each `go` that waits for a place. */
  readonly #inFlight = new OutstandingDisposables(() => {
    if (this.#inFlight.size > 0) return;
    // In the same step as the last settle, so no work starts between it and the end of the run.
    this.#admission = settled;
    this.#allSettled.open();
  });
  readonly #allSettled = new Latch();
  /** Counts a new work in flight, until the run has settled. */
  #admission: Admission = this.#inFlight;

  private constructor({ limit, signal }: ErrGroupOptions) {
    this.#signal = signal
      ? AbortSignal.any([signal, this.#own.signal])
      : this.#own.signal;
    this.#places = limit === Infinity ? unlimited : new SemaphoreSlim(limit);
  }

  /**
   * Runs `body(group)`, which starts works with `go`. Settles when the body
   * and every work have settled: it resolves when nothing aborted the group
   * or a stop came first, and else rejects with the first failure or the
   * caller's `signal.reason`. A sync throw of `body` is a throw of the body.
   */
  static async run(
    options: ErrGroupOptions,
    body: (group: ErrGroup) => Promise<void>,
  ): Promise<void> {
    const { limit, signal } = options;
    if (!(limit === Infinity || (Number.isInteger(limit) && limit > 0)))
      throw new RangeError(
        `limit must be a positive integer or Infinity, not ${limit}`,
      );
    signal?.throwIfAborted();
    const group = new ErrGroup(options);
    group.#start(() => body(group), group.#admission.issue());
    await group.#allSettled.wait();
    if (group.#signal.aborted) group.#outcome.reject(group.#signal.reason);
    else group.#outcome.resolve();
    await group.#outcome.wait();
  }

  /**
   * Runs `fn(item, signal)` for each item, at most `limit` at once, and
   * resolves with the results in input order. It reads the next item only
   * when a place is free. The rules of `run` hold.
   */
  static async map<I, T>(
    items: Iterable<I> | AsyncIterable<I>,
    options: ErrGroupOptions,
    fn: (item: I, signal: AbortSignal) => Promise<T>,
  ): Promise<T[]> {
    const results: T[] = [];
    await ErrGroup.run(options, async (group) => {
      let index = 0;
      // The place comes before the read, so a full group reads no item ahead.
      let reserved = await group.#reserve();
      try {
        for await (const item of items) {
          const at = index++;
          group.#start(async () => {
            results[at] = await fn(item, group.#signal);
          }, reserved.move());
          reserved = await group.#reserve();
        }
      } finally {
        reserved.dispose();
      }
    });
    return results;
  }

  /** Aborts on the first failure, the caller's abort, a throw of the body, or `stop()`. */
  get signal(): AbortSignal {
    return this.#signal;
  }

  /**
   * Starts `work(signal)` before it returns when a place is free, as Go's
   * `errgroup.Go` does; when the group is full it waits for a place, then
   * starts the work. It resolves once the work started. After the abort it
   * rejects with the group's reason, and the work never starts.
   */
  async go(work: (signal: AbortSignal) => Promise<void>): Promise<void> {
    if (this.tryGo(work)) return;
    this.#start(() => work(this.#signal), await this.#reserve());
  }

  /** Starts `work(signal)` and gives `true` only when a place is free now and the group has not aborted. */
  tryGo(work: (signal: AbortSignal) => Promise<void>): boolean {
    using pending = new DisposableStack();
    pending.use(this.#admission.issue());
    if (this.#signal.aborted) return false;
    const place = this.#places.tryAcquire();
    if (!place) return false;
    pending.use(place);
    this.#start(() => work(this.#signal), pending.move());
    return true;
  }

  /** Ends the group early with no failure: aborts the signal with an `AbortError`. After an abort it changes nothing. */
  stop(): void {
    if (this.#signal.aborted) return;
    this.#outcome.resolve();
    this.#own.abort();
  }

  /** Holds a place and counts the work in flight; an abort while it waits for the place rejects with the group's reason, and `#start` checks an abort that comes after. */
  async #reserve(): Promise<DisposableStack> {
    using pending = new DisposableStack();
    pending.use(this.#admission.issue());
    pending.use(await this.#places.acquire({ signal: this.#signal }));
    return pending.move();
  }

  /** Starts the work, or, after the abort, gives back what it holds and throws the group's reason. */
  #start(work: () => Promise<void>, held: Disposable): void {
    // A place that came by a wait can come in the same step as the abort, or a step before it.
    if (this.#signal.aborted) {
      held[Symbol.dispose]();
      this.#signal.throwIfAborted();
    }
    void (async () => {
      using _held = held;
      try {
        await work();
      } catch (error) {
        this.#fail(error);
      }
    })();
  }

  /** After the abort, an error is the group's own reason, which is no failure, or a later failure, which is dropped. */
  #fail(error: unknown): void {
    if (this.#signal.aborted) return;
    this.#outcome.reject(error);
    this.#own.abort(error);
  }
}
