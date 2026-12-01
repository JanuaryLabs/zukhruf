import { AsyncLocalStorage } from 'node:async_hooks';

import type { TestClock } from 'pg-boss';

// pg-boss times a worker's polling round with Date.now() and waits the rest of
// the interval on its clock (12.38.1, #990: worker.js:67,90,98), and
// sqlite-queue does the same. On a TestClock, the real time of each fetch
// would make the next poll early by that time, so two engines' polls would
// differ with the speed of their fetches. While an engine runs on a TestClock
// (each parity run, and each parity scenario built by hand), Date.now reads
// that clock, so no real time reaches a poll. A wait that must take real time
// is measured with performance.now().
//
// The tests of a file run at the same time (ADR 0026 of @zukhruf/nx), so
// Date.now reads the clock of the scope that calls it, with each callback and
// promise started in it, and the real time outside any.
const clocks = new AsyncLocalStorage<TestClock>();
const realNow = Date.now;
Date.now = () => clocks.getStore()?.now() ?? realNow();

export const DateFollowsClock = {
  run<T>(clock: TestClock, scope: () => T): T {
    return clocks.run(clock, scope);
  },
};
