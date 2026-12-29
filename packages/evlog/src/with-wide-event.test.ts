import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { describe } from 'node:test';

import {
  type EvlogPlugin,
  type WideEvent,
  defineEvlog,
  drainPlugin,
  initLogger,
  toLoggerConfig,
} from 'evlog';
import { useLogger } from 'evlog/hono';
import { sendBatchToSentry } from 'evlog/sentry';

import { Latch } from '@zukhruf/async';
import { test } from '@zukhruf/parameterized-test';

import { eventFields, serverPreset, withWideEvent } from './index.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isAddressInfo(address: unknown): address is AddressInfo {
  return isRecord(address) && typeof address.port === 'number';
}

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

  test("a work that throws a SQL Server error logs its own fields and its cause's", async () => {
    try {
      const events = capture();
      // The shape of @zukhruf/sql's SqlServerError over the driver's RequestError.
      const driver = Object.assign(new Error('Transaction was deadlocked.'), {
        code: 'EREQUEST',
        number: 1205,
        serverName: 'db',
      });
      const deadlock = Object.assign(
        new Error('Transaction was deadlocked.', { cause: driver }),
        {
          name: 'SqlServerTransactionWriteConflictError',
          number: 1205,
          state: 51,
          severity: 13,
          procedure: 'semantic.save_cursor',
          lineNumber: 12,
          isTransient: true,
        },
      );

      const outcome = withWideEvent('staffing-alerts.check', async () => {
        throw deadlock;
      });

      await assert.rejects(outcome, (error) => error === deadlock);
      assert.partialDeepStrictEqual(events, [
        {
          level: 'error',
          error: {
            name: 'SqlServerTransactionWriteConflictError',
            number: 1205,
            state: 51,
            severity: 13,
            procedure: 'semantic.save_cursor',
            lineNumber: 12,
            isTransient: true,
            cause: { code: 'EREQUEST', number: 1205, serverName: 'db' },
          },
        },
      ]);
    } finally {
      initLogger();
    }
  });

  test('a field of a thrown error that holds an object, a function or a mixed array is not logged', async () => {
    try {
      const events = capture();
      const thrown = Object.assign(new Error('request failed'), {
        request: { socket: { remoteAddress: '10.0.0.4' } },
        retry: () => undefined,
        mixed: ['a', { b: 1 }],
        tags: ['sync', 3, false],
        rows: 12n,
      });

      const outcome = withWideEvent('repository.sync', async () => {
        throw thrown;
      });

      await assert.rejects(outcome, thrown);
      const error = events[0]?.error;
      assert.ok(isRecord(error));
      assert.deepEqual(
        {
          request: Reflect.has(error, 'request'),
          retry: Reflect.has(error, 'retry'),
          mixed: Reflect.has(error, 'mixed'),
          tags: error.tags,
          rows: error.rows,
        },
        {
          request: false,
          retry: false,
          mixed: false,
          tags: ['sync', 3, false],
          rows: '12',
        },
      );
    } finally {
      initLogger();
    }
  });

  test('a cyclic cause chain is logged once around the cycle', async () => {
    try {
      const events = capture();
      const first = Object.assign(new Error('first'), { hop: 0 });
      const second = Object.assign(new Error('second', { cause: first }), {
        hop: 1,
      });
      first.cause = second;

      const outcome = withWideEvent('cycle', async () => {
        throw first;
      });

      await assert.rejects(outcome, first);
      assert.partialDeepStrictEqual(events, [
        {
          error: {
            hop: 0,
            cause: { message: 'second', hop: 1, cause: '[Circular]' },
          },
        },
      ]);
    } finally {
      initLogger();
    }
  });

  test('the own fields of a cause chain are logged for 5 causes', async () => {
    try {
      const events = capture();
      let thrown = Object.assign(new Error('hop 6'), { hop: 6 });
      for (let hop = 5; hop >= 0; hop--) {
        thrown = Object.assign(new Error(`hop ${hop}`, { cause: thrown }), {
          hop,
        });
      }

      const outcome = withWideEvent('chain', async () => {
        throw thrown;
      });

      await assert.rejects(outcome, thrown);
      const hops: unknown[] = [];
      let level: unknown = events[0]?.error;
      while (typeof level === 'object' && level !== null) {
        hops.push([Reflect.get(level, 'message'), Reflect.get(level, 'hop')]);
        level = Reflect.get(level, 'cause');
      }
      assert.deepEqual(hops, [
        ['hop 0', 0],
        ['hop 1', 1],
        ['hop 2', 2],
        ['hop 3', 3],
        ['hop 4', 4],
        ['hop 5', 5],
        ['hop 6', undefined],
      ]);
    } finally {
      initLogger();
    }
  });

  test('a work that throws an error with a 4xx status is logged at error with its stack, and the status is the one of the upstream response', async () => {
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
      assert.ok(isRecord(error));
      assert.equal(events[0]?.status, undefined);
      assert.equal(events[0]?.level, 'error');
      assert.equal(error.status, undefined);
      assert.deepEqual(error.response, { status: 404 });
      assert.match(String(error.stack), /upstream said not found\n\s*at /);
    } finally {
      initLogger();
    }
  });

  void test.each(['status', 'statusCode'], (key) =>
    test(`a failed work whose error has a 4xx ${key} opens a Sentry issue`, async () => {
      const envelopes: string[] = [];
      const tracker = createServer((request, response) => {
        void text(request).then((body) => {
          envelopes.push(body);
          response.end('{}');
        });
      });
      try {
        tracker.listen(0, '127.0.0.1');
        await once(tracker, 'listening');
        const address = tracker.address();
        assert.ok(isAddressInfo(address));
        // After the wait: another test's initLogger() can run during one.
        const events = capture();
        const upstream = Object.assign(new Error('gone'), { [key]: 404 });

        await assert.rejects(
          withWideEvent('nightly', () => Promise.reject(upstream)),
          (error) => error === upstream,
        );
        await sendBatchToSentry(events, {
          dsn: `http://key@127.0.0.1:${address.port}/1`,
          issues: true,
          metrics: false,
        });

        assert.match(envelopes.join('\n'), /"type":"event"/);
      } finally {
        tracker.close();
        initLogger();
      }
    }),
  );

  test('a status that a failing work set itself stays', async () => {
    try {
      const events = capture();
      const upstream = Object.assign(new Error('gone'), { status: 404 });

      const outcome = withWideEvent('mail.send', async (log) => {
        log.set({ status: 202 });
        throw upstream;
      });

      await assert.rejects(outcome, (error) => error === upstream);
      assert.partialDeepStrictEqual(events, [
        { level: 'error', status: 202, error: { response: { status: 404 } } },
      ]);
    } finally {
      initLogger();
    }
  });

  test('a 4xx status that a successful work set itself stays', async () => {
    try {
      const events = capture();

      await withWideEvent('link.check', async (log) => {
        log.set({ status: 404 });
      });

      assert.partialDeepStrictEqual(events, [{ level: 'info', status: 404 }]);
    } finally {
      initLogger();
    }
  });

  test('a thrown value that is no Error keeps its message and code and is thrown as it is', async () => {
    try {
      const events = capture();
      const thrown = { message: 'boom', code: 'E9' };

      const outcome = withWideEvent('repository.sync', async () => {
        // An aborted signal throws its reason as it is.
        AbortSignal.abort(thrown).throwIfAborted();
      });

      await assert.rejects(outcome, (error) => error === thrown);
      assert.partialDeepStrictEqual(events, [
        { level: 'error', error: { message: 'boom', code: 'E9' } },
      ]);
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
      const bothStarted = new Latch();
      let started = 0;
      const work = (job: string) =>
        withWideEvent(job, async () => {
          started += 1;
          if (started === 2) bothStarted.open();
          await bothStarted.wait();
          useLogger().set({ job });
        });

      await Promise.all([work('mail.send'), work('report.build')]);

      const byPath = new Map(
        events.map((event) => [event.path, event.job] as const),
      );
      assert.deepEqual(
        byPath,
        new Map([
          ['mail.send', 'mail.send'],
          ['report.build', 'report.build'],
        ]),
      );
    } finally {
      initLogger();
    }
  });
});
