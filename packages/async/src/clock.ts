/**
 * The source of the timers and of the time of a wait. Production gives
 * `globalThis`; a test gives a fake clock, such as `createClock()` of
 * `@sinonjs/fake-timers`, and moves it.
 *
 * The type has only the members that a wait calls. A timer is opaque: the wait
 * keeps it to give it back to `clearTimeout`.
 */
export interface Clock {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
  performance: { now(): number };
}

/**
 * A clock that also gives the wall time, from `Date.now()`. Production gives
 * `globalThis`; a test gives `createClock()` and sets the wall time with
 * `clock.setSystemTime(time)`. The wall time can jump, so a deadline uses
 * `performance.now()`.
 */
export interface WallClock extends Clock {
  Date: { now(): number };
}

/**
 * A clock that moves time by hand, and that work it cannot see, such as a
 * worker thread, hands an `idle()`. The clock asks each attached `idle()`
 * before it moves, so the real time of that work takes no time on the clock.
 * `idle()` resolves once nothing is in flight, `true` if it had to wait.
 * Disposing the handle that `attach` gives removes the target.
 *
 * It is pg-boss's `AttachableClock` (types.d.ts:516-527) without its Postgres
 * side: pg-boss's `attach` also takes the `db` and `schema` of its clock table.
 */
export interface AttachableClock extends Clock {
  attach(target: { idle?: () => Promise<boolean> }): Promise<AsyncDisposable>;
}

/**
 * Whether the clock has `attach`, as pg-boss's `isAttachable` (clock.js:10-12)
 * asks; pg-boss's root does not export it. The narrowed type keeps the
 * clock's own type, so a clock of another shape, such as pg-boss's
 * `Clock | AttachableClock`, narrows to its own attachable member.
 */
export function isAttachable<C extends object>(
  clock: C,
): clock is C & Pick<AttachableClock, 'attach'> {
  return 'attach' in clock && typeof clock.attach === 'function';
}
