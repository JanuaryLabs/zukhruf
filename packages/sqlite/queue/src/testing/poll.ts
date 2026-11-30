import type { TestClock } from 'pg-boss';

// One poll's worth of time. Both backends poll every 2s by default
// (node_modules/pg-boss/dist/attorney.js:641-643) and only on tick(), which
// returns once each one's fetches settle (clock.js:88-117).
export async function poll(clock: TestClock) {
  await clock.tick(2000);
}
