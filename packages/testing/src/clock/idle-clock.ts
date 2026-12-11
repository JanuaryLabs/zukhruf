import { AsyncResource } from 'node:async_hooks';
import { addAbortListener } from 'node:events';
import type { TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { type TimerId, createClock } from '@sinonjs/fake-timers';

import { Cond, type WallClock } from '@zukhruf/async';

import { PendingWorkError, describe } from './pending-work.ts';
import { Scope, TIMER, outside } from './scope.ts';

/** An armed timer: sinon's id, and the async resource whose context the callback runs in. */
interface Armed {
  readonly id: TimerId;
  readonly resource: AsyncResource;
}

/**
 * A fake clock of one test. It moves on its own, only while the test is idle,
 * and only to its next timer. Give it to the code under test through that
 * code's clock port.
 */
export class IdleClock implements WallClock, AsyncDisposable {
  readonly #fake;
  readonly #scope: Scope;
  readonly #test: Pick<TestContext, 'diagnostic'>;
  readonly #aborted: Disposable;
  /** Each armed timer, by the object that `setTimeout` gave for it. */
  readonly #armed = new Map<object, Armed>();
  /** Aborts when the clock stops: at its disposal or at the abort of the test's signal. */
  readonly #stop = new AbortController();
  /** Broadcasts each change of the scope. */
  readonly #changed = new Cond();

  /** The wall time: `now`, plus each move of the clock, plus each `setSystemTime` jump. */
  readonly Date = { now: (): number => this.#fake.now };

  /** The monotonic time, from 0. Only the clock's own moves change it. */
  readonly performance = {
    now: (): number => this.#fake.performance.now(),
  };

  /**
   * Starts the clock at wall time `now` and monotonic time 0, and opens its
   * scope: from here on, the work that the caller's async context starts
   * belongs to this test. The test's signal stops the clock, and its
   * diagnostic names what held the clock. Throws an Error when the context
   * already has an open IdleClock.
   */
  constructor(test: Pick<TestContext, 'signal' | 'diagnostic'>, now: number) {
    this.#scope = new Scope(() => {
      this.#changed.broadcast();
    });
    this.#fake = createClock(now);
    this.#test = test;
    this.#aborted = addAbortListener(test.signal, () => {
      this.#abandon();
    });
    outside(() => {
      void this.#drive();
    });
  }

  /**
   * Arms a timer. A wait shorter than 1 ms lasts 1 ms, and a fraction rounds up.
   * The callback runs in the async context that armed the timer.
   */
  setTimeout(callback: () => void, ms: number): object {
    const timer = {};
    const resource = new AsyncResource(TIMER);
    const id = this.#fake.setTimeout(
      () => {
        this.#armed.delete(timer);
        resource.runInAsyncScope(callback);
        resource.emitDestroy();
      },
      Math.max(1, Math.ceil(ms) || 1),
    );
    this.#armed.set(timer, { id, resource });
    this.#scope.changed();
    return timer;
  }

  /** Disarms a timer of this clock. Any other value is ignored, as a real `clearTimeout` ignores it. */
  clearTimeout(timer: unknown): void {
    if (typeof timer !== 'object' || timer === null) return;
    const armed = this.#armed.get(timer);
    if (armed === undefined) return;
    this.#armed.delete(timer);
    this.#fake.clearTimeout(armed.id);
    armed.resource.emitDestroy();
  }

  /** Sets the wall time and fires nothing. The monotonic time and the armed timers stay. */
  setSystemTime(now: number): void {
    this.#fake.setSystemTime(now);
  }

  /**
   * Stops the clock and closes its scope. Rejects with PendingWorkError when
   * work of the scope is still in flight. Armed timers are dropped: they never fire.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    this.#aborted[Symbol.dispose]();
    this.#stop.abort();
    const pending = await this.#scope.close();
    if (pending.length > 0) throw new PendingWorkError(pending);
  }

  /**
   * Waits for a change of the scope, then for one real turn, and fires the
   * earliest timer when nothing in the scope is busy and nothing changed in
   * that turn. It wakes only on a change, as Go's synctest wakes its bubble
   * (ADR 0055), and runs outside every scope.
   */
  async #drive(): Promise<void> {
    const { signal } = this.#stop;
    // The changes that the last check saw: the next check waits for another one.
    let looked = -1;
    while (!signal.aborted) {
      if (this.#scope.changes === looked) {
        try {
          await this.#changed.wait({ signal });
        } catch {
          return;
        }
      }
      const seen = this.#scope.changes;
      await setImmediate();
      if (signal.aborted) return;
      if (this.#scope.busy().length > 0) {
        looked = this.#scope.changes;
      } else if (this.#scope.changes !== seen) {
        looked = -1;
      } else if (this.#fake.countTimers() > 0) {
        this.#fake.next();
        looked = -1;
      } else {
        looked = seen;
      }
    }
  }

  /** The test's signal aborted, as a timed-out test's does: the clock stops, and the test's report says what held it. */
  #abandon(): void {
    if (this.#stop.signal.aborted) return;
    this.#stop.abort();
    const held = this.#scope.busy();
    this.#scope.abandon();
    const timers = this.#fake.countTimers();
    const state =
      held.length > 0
        ? `held by ${held.map(describe).join('; ')}`
        : timers === 0
          ? 'it was idle with no timer armed, so nothing in the test could move it'
          : `it was idle with ${timers} timers armed`;
    this.#test.diagnostic(
      `IdleClock stopped at ${this.#fake.performance.now()} ms; ${state}`,
    );
  }
}
