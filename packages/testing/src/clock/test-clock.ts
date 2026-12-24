import { AsyncResource } from 'node:async_hooks';
import { addAbortListener } from 'node:events';
import type { TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import {
  type AttachableClock,
  type Clock,
  type WallClock,
  timeout,
  untilAborted,
} from '@zukhruf/async';

import { DeadlockError } from './deadlock-error.ts';
import { type PendingWork, PendingWorkError } from './pending-work.ts';

/** An armed timer. The object is also the handle that `setTimeout` gives. */
interface Timer {
  readonly callback: () => void;
  /** The monotonic time at which it fires. */
  readonly due: number;
  /** Its place in the order of setTimeout calls: timers due at one instant fire in this order. */
  readonly armed: number;
}

/** An attached target that has an `idle()`. */
interface Target {
  /** Its place in the order of attach calls, from 0. */
  readonly index: number;
  readonly idle: () => Promise<boolean>;
}

/** An idle() call of a target that has not resolved. */
interface Waiting {
  readonly target: Target;
  /** The real time at which the call started. */
  readonly since: number;
}

type StepName = Extract<PendingWork, { kind: 'step' }>['step'];

/** The real clock: how long a target or a step was pending, and the drain of the disposal. */
const real: Clock = globalThis;

/** The real time that the disposal gives the attached targets to become idle. */
const DRAIN_MS = 100;

/** No step is in progress. */
class Idle {
  /** How the diagnostic names the step. */
  describe(): string {
    return ' with no step in progress';
  }

  /** The work that the step is at the disposal. */
  pending(): PendingWork[] {
    return [];
  }
}

/** A step in progress. */
class Stepping {
  readonly step: StepName;
  /** The call as the diagnostic names it, such as `tick(60000)`. */
  readonly call: string;
  /** The real time at which it started. */
  readonly #since = real.performance.now();
  /** Marks the step's promise as handled. */
  readonly #handled: () => void;

  constructor(step: StepName, call: string, settled: Promise<unknown>) {
    this.step = step;
    this.call = call;
    this.#handled = () => {
      void settled.catch(() => {});
    };
  }

  describe(): string {
    return ` during ${this.call}`;
  }

  /**
   * The step at the disposal: the test did not await it, and the stop
   * rejects it, so the PendingWorkError reports it in place of that rejection.
   */
  pending(): PendingWork[] {
    this.#handled();
    return [
      {
        kind: 'step',
        step: this.step,
        pendingMs: real.performance.now() - this.#since,
      },
    ];
  }
}

/**
 * A fake clock of one test that moves only when the test steps it. Before
 * each move, and after each timer that a move fires, it settles: it waits
 * until each attached target is idle. This is pg-boss's `TestClock`
 * (`dist/clock.js`) as a `WallClock` (ADR 0056). Give it to the code under
 * test through that code's clock port.
 */
export class TestClock implements WallClock, AttachableClock, AsyncDisposable {
  readonly #test: Pick<TestContext, 'diagnostic'>;
  readonly #aborted: Disposable;
  /** Aborts when the clock stops: at its disposal, or at the abort of the test's signal. */
  readonly #stop = new AbortController();
  /** The armed timers, sorted by due time, then by the order they were armed (pg-boss `#insert`). */
  readonly #timers: Timer[] = [];
  readonly #targets: Target[] = [];
  /** Each idle() call that has not resolved, in the order of the calls. */
  readonly #waiting = new Set<Waiting>();
  #monotonic = 0;
  /** The wall time at monotonic time 0. */
  #epoch: number;
  #armed = 0;
  #attached = 0;
  #step: Idle | Stepping = new Idle();

  /** The wall time: `now`, plus each move, plus each setSystemTime jump. */
  readonly Date = { now: (): number => this.#epoch + this.#monotonic };

  /** The monotonic time, from 0. Only tick, next and until move it. */
  readonly performance = { now: (): number => this.#monotonic };

  /**
   * Starts the clock at wall time `now` and monotonic time 0. The test's
   * signal stops the clock, and its diagnostic says what held the clock.
   */
  constructor(test: Pick<TestContext, 'signal' | 'diagnostic'>, now: number) {
    this.#test = test;
    this.#epoch = now;
    this.#aborted = addAbortListener(test.signal, () => {
      this.#abandon(test.signal.reason);
    });
  }

  /**
   * Arms a timer. A wait shorter than 1 ms lasts 1 ms, and a fraction rounds
   * up. The callback runs in the async context that armed the timer.
   */
  setTimeout(callback: () => void, ms: number): object {
    const wait = Math.ceil(ms);
    const timer: Timer = {
      callback: AsyncResource.bind(callback),
      // As with Node.js's setTimeout, a wait below 1 ms, or NaN, lasts 1 ms.
      due: this.#monotonic + (wait >= 1 ? wait : 1),
      armed: this.#armed++,
    };
    let at = this.#timers.length;
    while (at > 0 && this.#before(timer, this.#timers[at - 1])) at--;
    this.#timers.splice(at, 0, timer);
    return timer;
  }

  /** Disarms a timer of this clock. Any other value is ignored. */
  clearTimeout(timer: unknown): void {
    const at = this.#timers.findIndex((armed) => armed === timer);
    if (at !== -1) this.#timers.splice(at, 1);
  }

  /** The number of armed timers. */
  countTimers(): number {
    return this.#timers.length;
  }

  /**
   * Adds a target that each step settles. `idle()` resolves once the
   * target's own work is done: `true` when it had to wait, `false` when it
   * was already quiet. The returned handle removes the target.
   */
  attach(target: { idle?: () => Promise<boolean> }): Promise<AsyncDisposable> {
    const index = this.#attached++;
    const { idle } = target;
    // A target with no idle() never holds the clock, as in pg-boss.
    if (idle === undefined)
      return Promise.resolve({
        [Symbol.asyncDispose]: () => Promise.resolve(),
      });
    const attached: Target = { index, idle: () => idle.call(target) };
    this.#targets.push(attached);
    return Promise.resolve({
      [Symbol.asyncDispose]: () => {
        const at = this.#targets.indexOf(attached);
        if (at !== -1) this.#targets.splice(at, 1);
        return Promise.resolve();
      },
    });
  }

  /**
   * Settles, then moves `ms` milliseconds. Fires each timer that is due on
   * the way, at its own time, in the order of the due times, and settles
   * after each one. Then it moves to the end and settles again.
   */
  tick(ms: number): Promise<void> {
    return this.#run('tick', `tick(${ms})`, async (signal) => {
      await this.#settle(signal);
      const end = this.#monotonic + ms;
      for (;;) {
        const timer = this.#timers[0];
        if (timer !== undefined && timer.due <= end) this.#fire(timer);
        else if (this.#monotonic < end) this.#monotonic = end;
        else return;
        await this.#settle(signal);
      }
    });
  }

  /**
   * Settles, then moves to the earliest armed timer, fires it and settles.
   * Resolves `true`. With no timer armed, it moves nothing and resolves
   * `false`.
   */
  next(): Promise<boolean> {
    return this.#run('next', 'next()', async (signal) => {
      await this.#settle(signal);
      const timer = this.#timers[0];
      if (timer === undefined) return false;
      this.#fire(timer);
      await this.#settle(signal);
      return true;
    });
  }

  /**
   * Settles, then sets the wall time. Fires nothing. The monotonic time and
   * the due times of the armed timers stay.
   */
  setSystemTime(now: number): Promise<void> {
    return this.#run(
      'setSystemTime',
      `setSystemTime(${now})`,
      async (signal) => {
        await this.#settle(signal);
        this.#epoch = now - this.#monotonic;
      },
    );
  }

  /**
   * Steps with next() until `promise` settles, and settles with it. Rejects
   * with DeadlockError when the promise is still pending after a settle and
   * no timer is armed. One step: no other step can start meanwhile.
   */
  until<T>(promise: Promise<T>): Promise<T> {
    return this.#run('until', 'until()', async (signal) => {
      const step = { settled: false };
      const observe = () => {
        step.settled = true;
      };
      void promise.then(observe, observe);
      let fired = 0;
      for (;;) {
        await this.#settle(signal);
        if (step.settled) return await promise;
        const timer = this.#timers[0];
        if (timer === undefined) throw new DeadlockError(fired);
        this.#fire(timer);
        fired++;
      }
    });
  }

  /**
   * Stops the clock and drops its armed timers. Rejects with
   * PendingWorkError when a target is not idle within 100 ms of real time,
   * or when a step is still in progress.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    this.#aborted[Symbol.dispose]();
    const step = this.#step.pending();
    if (!this.#stop.signal.aborted)
      this.#stop.abort(new Error('The TestClock was disposed'));
    this.#timers.length = 0;
    const pending: PendingWork[] = [];
    using drain = timeout(DRAIN_MS, { clock: real });
    try {
      await this.#settle(drain.signal);
    } catch (error) {
      if (error !== drain.signal.reason) throw error;
      const now = real.performance.now();
      for (const { target, since } of this.#held())
        pending.push({
          kind: 'target',
          index: target.index,
          pendingMs: now - since,
        });
    }
    pending.push(...step);
    if (pending.length > 0) throw new PendingWorkError(pending);
  }

  /** Whether `timer` fires before `other`, an armed timer: an earlier due time, or the same one and armed earlier. */
  #before(timer: Timer, other: Timer | undefined): boolean {
    if (other === undefined) return false;
    return (
      other.due > timer.due ||
      (other.due === timer.due && other.armed > timer.armed)
    );
  }

  /** Moves to `timer`, the earliest armed timer, disarms it and runs its callback. */
  #fire(timer: Timer): void {
    this.#timers.shift();
    this.#monotonic = timer.due;
    timer.callback();
  }

  /** Runs one step: it starts only while the clock runs and no other step is in progress. */
  #run<T>(
    step: StepName,
    call: string,
    body: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const settled = Promise.withResolvers<T>();
    const { signal } = this.#stop;
    if (signal.aborted) {
      settled.reject(signal.reason);
      return settled.promise;
    }
    if (this.#step instanceof Stepping) {
      settled.reject(
        new Error(
          `TestClock: ${call} started while ${this.#step.call} is in progress`,
        ),
      );
      return settled.promise;
    }
    this.#step = new Stepping(step, call, settled.promise);
    body(signal).then(
      (value) => {
        this.#step = new Idle();
        settled.resolve(value);
      },
      (error: unknown) => {
        this.#step = new Idle();
        settled.reject(error);
      },
    );
    return settled.promise;
  }

  /**
   * pg-boss's `#settle`: one real turn, then idle() of each attached target,
   * again and again until no target had to wait in one pass, since a target
   * that went quiet can wake another one.
   */
  async #settle(signal: AbortSignal): Promise<void> {
    for (;;) {
      await untilAborted(setImmediate(), signal);
      const waited = await untilAborted(
        Promise.all(this.#targets.map((target) => this.#idle(target))),
        signal,
      );
      if (!waited.includes(true)) return;
    }
  }

  #idle(target: Target): Promise<boolean> {
    const waiting: Waiting = { target, since: real.performance.now() };
    this.#waiting.add(waiting);
    return target.idle().finally(() => {
      this.#waiting.delete(waiting);
    });
  }

  /** Each target that an idle() call still holds, once, with its earliest call, in the order of attach calls. */
  #held(): Waiting[] {
    const held = new Map<Target, Waiting>();
    for (const waiting of this.#waiting)
      if (!held.has(waiting.target)) held.set(waiting.target, waiting);
    return [...held.values()].sort((a, b) => a.target.index - b.target.index);
  }

  /** The test's signal aborted, as a timed-out test's does: the clock stops, and the test's report says what held it. */
  #abandon(reason: unknown): void {
    if (this.#stop.signal.aborted) return;
    this.#stop.abort(reason);
    const now = real.performance.now();
    const held = this.#held().map(
      ({ target, since }) =>
        `attached target ${target.index} had not settled for ${Math.round(now - since)} ms`,
    );
    const next = this.#timers[0];
    const timers =
      next === undefined
        ? 'no timer armed'
        : `${this.#timers.length} ${this.#timers.length === 1 ? 'timer' : 'timers'} armed, the next at ${next.due} ms`;
    this.#test.diagnostic(
      `TestClock stopped at ${this.#monotonic} ms${this.#step.describe()}${held.length > 0 ? `: ${held.join('; ')}` : ''}; ${timers}`,
    );
  }
}
