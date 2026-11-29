import type { Clock } from '@zukhruf/async';

/**
 * pg-boss's `AttachableClock` (types.d.ts:516-527) without its Postgres side:
 * a clock that moves time by hand, and that each thread of the notifications
 * hands one `idle()`. The clock asks it before each move, so the thread's real
 * time takes no time on the clock. `idle()` resolves once nothing is in
 * flight, `true` if it had to wait (activity.js:78-94).
 */
export interface AttachableClock extends Clock {
  attach(target: { idle?: () => Promise<boolean> }): Promise<AsyncDisposable>;
}

// clock.js:10-12; pg-boss's root exports only TestClock and systemClock.
export function isAttachable(clock: Clock): clock is AttachableClock {
  return 'attach' in clock && typeof clock.attach === 'function';
}
