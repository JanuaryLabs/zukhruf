import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import {
  type EvlogPlugin,
  type WideEvent,
  defineEvlog,
  drainPlugin,
  initLogger,
  toLoggerConfig,
} from 'evlog';
import { useLogger } from 'evlog/hono';

import { eventFields, serverPreset, withWideEvent } from './index.ts';

// evlog keeps one config for the whole process (initLogger), so each test
// starts a fresh config with its own capture drain and resets the process
// config in its finally.
function capture(...plugins: EvlogPlugin[]) {
  const events: WideEvent[] = [];
  const config = defineEvlog({
    extends: serverPreset(),
    service: 'worker',
    silent: true,
    plugins: [
      ...plugins,
      drainPlugin('capture', ({ event }) => {
        events.push(event);
      }),
    ],
  });
  initLogger(toLoggerConfig(config));
  return events;
}

describe('withWideEvent', () => {
  test('a throwing work throws the same error and logs one event at error', async () => {
    try {
      const events = capture();
      const missing = join(import.meta.dirname, 'no-such-migration.sql');
      let thrown: unknown;

      const outcome = withWideEvent('database.migrate', async () => {
        try {
          await readFile(missing);
        } catch (error) {
          thrown = error;
          throw error;
        }
      });

      await assert.rejects(outcome, (error) => error === thrown);
      assert.equal(events.length, 1);
      assert.partialDeepStrictEqual(events, [
        {
          path: 'database.migrate',
          level: 'error',
          error: { code: 'ENOENT', errno: -2, syscall: 'open', path: missing },
        },
      ]);
    } finally {
      initLogger();
    }
  });

  test('a work that throws an error with a 4xx status is logged at error with its stack', async () => {
    try {
      const events = capture();
      // The shape of an Octokit RequestError or a GaxiosError: a job's upstream
      // answered 404, so the job failed; no client of the job sent a bad request.
      const upstream = Object.assign(new Error('upstream said not found'), {
        status: 404,
      });

      const outcome = withWideEvent('repository.sync', async () => {
        throw upstream;
      });

      await assert.rejects(outcome, (error) => error === upstream);
      const error = events[0]?.error;
      assert.ok(typeof error === 'object' && error !== null);
      assert.equal(events[0]?.level, 'error');
      assert.match(
        String(Reflect.get(error, 'stack')),
        /upstream said not found\n\s*at /,
      );
    } finally {
      initLogger();
    }
  });

  test('a successful work returns its result and logs one event at info with its fields', async () => {
    try {
      const events = capture();

      const result = await withWideEvent('database.migrate', async (log) => {
        log.set({ migrations: 3 });
        return 'migrated';
      });

      assert.equal(result, 'migrated');
      assert.equal(events.length, 1);
      assert.partialDeepStrictEqual(events, [
        { path: 'database.migrate', level: 'info', migrations: 3 },
      ]);
      assert.equal(typeof events[0]?.durationMs, 'number');
    } finally {
      initLogger();
    }
  });

  test('the fields of eventFields() are on the event', async () => {
    try {
      const events = capture(eventFields({ component: 'scheduler' }));

      await withWideEvent('cache.warm', async () => undefined);

      assert.partialDeepStrictEqual(events, [
        { path: 'cache.warm', component: 'scheduler' },
      ]);
    } finally {
      initLogger();
    }
  });

  test("useLogger() inside the work sets a field on the work's event", async () => {
    try {
      const events = capture();

      await withWideEvent('server.shutdown', async () => {
        await Promise.resolve();
        useLogger().set({ connections: 12 });
      });

      assert.equal(events.length, 1);
      assert.partialDeepStrictEqual(events, [
        { path: 'server.shutdown', connections: 12 },
      ]);
    } finally {
      initLogger();
    }
  });

  test('two concurrent works keep their fields apart', async () => {
    try {
      const events = capture();
      const { promise: bothStarted, resolve: release } =
        Promise.withResolvers<void>();
      let started = 0;
      const work = (job: string) =>
        withWideEvent(job, async () => {
          started += 1;
          if (started === 2) release();
          await bothStarted;
          useLogger().set({ job });
        });

      await Promise.all([work('mail.send'), work('report.build')]);

      const byPath = Object.fromEntries(
        events.map((event) => [event.path, event.job]),
      );
      assert.deepEqual(byPath, {
        'mail.send': 'mail.send',
        'report.build': 'report.build',
      });
    } finally {
      initLogger();
    }
  });
});
