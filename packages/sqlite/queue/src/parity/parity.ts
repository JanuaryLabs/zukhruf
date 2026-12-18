import assert from 'node:assert/strict';

import { DateFollowsClock } from '../testing/date-follows-clock.ts';
import {
  type ParityRun,
  PgBossBackend,
  type RunOptions,
  SqliteBackend,
  SqliteThreadBackend,
} from './backends.ts';

export const backends = [
  new PgBossBackend(),
  new SqliteBackend(),
  new SqliteThreadBackend(),
] as const;

// Runs one scenario on each backend, pg-boss first, each on a fresh queue torn
// down before the next opens with the same supervisor options, and requires
// SQLite, on the main thread and in its own thread, to observe exactly what
// pg-boss observed.
export async function assertSame<T>(
  scenario: (run: ParityRun) => Promise<T>,
  options: RunOptions = {},
): Promise<T> {
  const [pgBossBackend, sqliteBackend, threadBackend] = backends;
  const pgBoss = await observe(pgBossBackend, scenario, options);
  const sqlite = await observe(sqliteBackend, scenario, options);
  assert.notEqual(pgBoss, undefined, 'pg-boss observed nothing');
  assert.deepStrictEqual(sqlite, pgBoss);
  const thread = await observe(threadBackend, scenario, options);
  assert.deepStrictEqual(thread, pgBoss, 'The thread form observed otherwise');
  return pgBoss;
}

/**
 * `assertSame` without the thread form, for a scenario whose observation
 * depends on how a call interleaves with the engine's I/O within one event
 * loop, which a call that crosses to the thread cannot keep. `divergence`
 * names it in ADR 0008.
 */
export async function assertSameOnTheMainThread<T>(
  divergence: string,
  scenario: (run: ParityRun) => Promise<T>,
  options: RunOptions = {},
): Promise<T> {
  assert.notEqual(divergence, '', 'A divergence names its reason');
  const [pgBossBackend, sqliteBackend] = backends;
  const pgBoss = await observe(pgBossBackend, scenario, options);
  const sqlite = await observe(sqliteBackend, scenario, options);
  assert.notEqual(pgBoss, undefined, 'pg-boss observed nothing');
  assert.deepStrictEqual(sqlite, pgBoss);
  return pgBoss;
}

async function observe<T>(
  backend: PgBossBackend | SqliteBackend | SqliteThreadBackend,
  scenario: (run: ParityRun) => Promise<T>,
  options: RunOptions,
): Promise<T> {
  const run = await backend.open(options);
  return await DateFollowsClock.run(run.clock, async () => {
    try {
      return await scenario(run);
    } finally {
      await run.close();
    }
  });
}
