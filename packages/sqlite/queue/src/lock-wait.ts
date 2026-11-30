import { systemClock } from 'pg-boss';

import { Backoff } from '@zukhruf/async';
import { SQLITE_BUSY, sqliteResultCode } from '@zukhruf/sqlite-open';

import type { Activity } from './activity.ts';
import { type Plan, lockedPlans } from './plan.ts';
import { Timers } from './timers.ts';

// The sleeps of SQLite's own busy handler, 1 ms up to 100 ms (main.c
// sqliteDefaultBusyCallback), with jitter, so the processes that lost the
// lock do not all try again at once: the busy handler is no fair queue.
const backoff = new Backoff({
  initial: 1,
  multiplier: 2,
  max: 100,
  jitter: { kind: 'equal' },
});

// pg-boss on Postgres waits for a lock with no limit (lock_timeout 0). SQLite
// gives SQLITE_BUSY once the busy timeout of the connection has passed, and a
// BEGIN IMMEDIATE that gives it has run nothing of its transaction. So the
// write runs again after a wait. The wait is on real time, not the queue's
// clock: the lock of another process is held in real time (#4355). An abort
// of `waits`, or the end of `timeout`, ends the wait, and the write fails with
// its last SQLITE_BUSY. The write tries once more when the timeout is just
// spent, so it fails only after waiting longer than the timeout, as Postgres's
// lock_timeout does: the clock counts whole milliseconds. The whole wait is
// counted in `activity`, as pg-boss counts a statement that waits for its
// lock as in flight, so an attached test clock moves no time on during it.
export class LockWait {
  // pg-boss's locked() and transaction() wait this long for a lock: SET LOCAL
  // lock_timeout = 30000 (plans.js:4704-4716).
  static readonly #lockedTimeout = 30_000;

  // No wait: a write that meets the lock fails with its SQLITE_BUSY.
  static readonly none: AbortController = (() => {
    const aborted = new AbortController();
    aborted.abort();
    return aborted;
  })();

  // `plan` is the pg-boss plan that `write` ports: its wait follows pg-boss's.
  static run<T>(
    activity: Activity,
    waits: AbortController,
    plan: Plan,
    write: () => T | Promise<T>,
  ): Promise<T> {
    const timeout = lockedPlans.has(plan)
      ? LockWait.#lockedTimeout
      : Number.POSITIVE_INFINITY;
    return activity.track(() => LockWait.#retry(waits, write, timeout));
  }

  static async #retry<T>(
    waits: AbortController,
    write: () => T | Promise<T>,
    timeout: number,
  ): Promise<T> {
    const deadline = systemClock.now() + timeout;
    for (let retries = 0; ; retries++) {
      try {
        return await write();
      } catch (error) {
        const left = deadline - systemClock.now();
        if (
          sqliteResultCode(error)?.code !== SQLITE_BUSY ||
          waits.signal.aborted ||
          left < 0
        )
          throw error;
        await Timers.delay(
          systemClock,
          Math.min(backoff.duration(retries), left),
          undefined,
          waits,
        );
      }
    }
  }
}
