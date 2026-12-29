import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import {
  type EvlogPlugin,
  type WideEvent,
  defineEvlog,
  initLogger,
  toLoggerConfig,
  toMiddlewareOptions,
} from 'evlog';
import { type EvlogVariables, evlog } from 'evlog/hono';
import { DrainDeliveryError, defineDrain } from 'evlog/toolkit';
import { Hono } from 'hono';

import { Latch } from '@zukhruf/async';

import {
  AllowedFields,
  LogsDroppedWarning,
  RemoteSink,
  serverPreset,
} from './index.ts';

// evlog keeps one config for the whole process (initLogger), so each test
// starts its own app over a fresh config with its own sinks, and resets the
// process config in its finally.
function serve(
  plugins: EvlogPlugin[],
  routes: (app: Hono<EvlogVariables>) => void,
) {
  const config = defineEvlog({
    extends: serverPreset(),
    service: 'api',
    silent: true,
    plugins,
  });
  initLogger(toLoggerConfig(config));
  const app = new Hono<EvlogVariables>();
  app.use(evlog(toMiddlewareOptions(config)));
  routes(app);
  return app;
}

// A store that refuses every batch the way an adapter reports a 400.
function refusingStore() {
  return defineDrain({
    name: 'store',
    resolve: () => ({}),
    send: () =>
      Promise.reject(
        new DrainDeliveryError('400 Bad Request', {
          status: 400,
          retryable: false,
        }),
      ),
  });
}

function push(sink: RemoteSink, fields: Record<string, unknown>): void {
  void sink.plugin().drain?.({
    event: {
      timestamp: '2026-12-29T00:00:00.000Z',
      level: 'info',
      service: 'api',
      environment: 'test',
      ...fields,
    },
  });
}

// The process has one 'warning' event for all sinks, and the tests of a file run
// at the same time, so each test reads the warnings of its own sink's name.
function lostLogWarnings(sink: string) {
  const seen: Pick<LogsDroppedWarning, 'count' | 'reason'>[] = [];
  const listen = (warning: Error) => {
    if (warning instanceof LogsDroppedWarning && warning.sink === sink) {
      seen.push({ count: warning.count, reason: warning.reason });
    }
  };
  process.on('warning', listen);
  return {
    seen,
    [Symbol.dispose]: () => {
      process.off('warning', listen);
    },
  };
}

describe('RemoteSink', () => {
  test('a batch the store refuses is reported as a LogsDroppedWarning with its sink, count and reason', async () => {
    const remote = new RemoteSink('refusing', refusingStore());
    const warnings: LogsDroppedWarning[] = [];
    const listen = (warning: Error) => {
      if (
        warning instanceof LogsDroppedWarning &&
        warning.sink === 'refusing'
      ) {
        warnings.push(warning);
      }
    };
    process.on('warning', listen);
    try {
      const app = serve([remote.plugin()], (app) => {
        app.get('/', (c) => c.text('ok'));
      });
      await app.request('/');
      await app.request('/');

      await remote.flush();
      // process.emitWarning delivers on the next tick.
      await setImmediate();

      assert.equal(warnings.length, 1);
      const [warning] = warnings;
      assert.ok(warning);
      assert.deepEqual(
        {
          sink: warning.sink,
          count: warning.count,
          reason: warning.reason,
          code: warning.code,
        },
        {
          sink: 'refusing',
          count: 2,
          reason: 'rejected',
          code: 'ZUKHRUF_EVLOG_LOGS_DROPPED',
        },
      );
    } finally {
      process.off('warning', listen);
      initLogger();
    }
  });

  test('a warning counts only the events that the store refused of a batch it took in part', async () => {
    const remote = new RemoteSink(
      'partial',
      defineDrain({
        name: 'store',
        resolve: () => ({}),
        send: () =>
          Promise.reject(
            new DrainDeliveryError('1 record rejected', {
              retryable: false,
              rejected: 1,
            }),
          ),
      }),
    );
    using warnings = lostLogWarnings('partial');
    for (let id = 0; id < 5; id++) push(remote, { id });

    await remote.flush();
    await setImmediate();

    assert.deepEqual(warnings.seen, [{ count: 1, reason: 'rejected' }]);
  });

  test('a store that hangs under load gives one warning for the full buffer at once, and one with the rest when it answers', async () => {
    const answer = new Latch();
    let received = 0;
    const remote = new RemoteSink(
      'hung',
      defineDrain({
        name: 'store',
        resolve: () => ({}),
        send: async (events) => {
          await answer.wait();
          received += events.length;
        },
      }),
    );
    using warnings = lostLogWarnings('hung');

    for (let id = 0; id < 3000; id++) push(remote, { id });
    await setImmediate();

    assert.deepEqual(warnings.seen, [{ count: 1, reason: 'buffer-full' }]);

    answer.open();
    await remote.flush();
    await setImmediate();

    assert.ok(received > 0);
    assert.deepEqual(warnings.seen, [
      { count: 1, reason: 'buffer-full' },
      { count: 3000 - received - 1, reason: 'buffer-full' },
    ]);
  });

  test('await using a sink sends the events that wait in its batch when the scope ends', async () => {
    const sent: WideEvent[] = [];
    try {
      {
        await using remote = new RemoteSink(
          'otlp',
          defineDrain({
            name: 'store',
            resolve: () => ({}),
            send: (events) => {
              sent.push(...events);
              return Promise.resolve();
            },
          }),
        );
        const app = serve([remote.plugin()], (app) => {
          app.get('/', (c) => c.text('ok'));
        });
        await app.request('/');
        assert.deepEqual(sent, []);
      }

      assert.partialDeepStrictEqual(sent, [{ path: '/', method: 'GET' }]);
    } finally {
      initLogger();
    }
  });

  test('a sink with allowed fields sends only the listed fields, and an error only its listed keys', async () => {
    const sent: WideEvent[] = [];
    const remote = new RemoteSink(
      'otlp',
      defineDrain({
        name: 'store',
        resolve: () => ({}),
        send: (events) => {
          sent.push(...events);
          return Promise.resolve();
        },
      }),
      { allowedFields: new AllowedFields(['route', 'patient', 'error.name']) },
    );
    try {
      const app = serve([remote.plugin()], (app) => {
        app.get('/patients/:id', (c) => {
          c.var.log.set({
            route: '/patients/:id',
            patient: { id: 7, name: 'Jane Roe' },
            tags: ['urgent'],
          });
          c.var.log.error(new TypeError('null value in column "dob" of Roe'));
          return c.text('ok');
        });
      });
      await app.request('/patients/7');

      await remote.flush();

      assert.equal(sent.length, 1);
      const [event] = sent;
      assert.ok(event);
      assert.deepEqual(
        { ...event, timestamp: typeof event.timestamp },
        {
          timestamp: 'string',
          level: 'error',
          service: 'api',
          environment: event.environment,
          route: '/patients/:id',
          error: { name: 'TypeError' },
        },
      );
    } finally {
      initLogger();
    }
  });

  test('an allowed field whose own name has a dot is sent under that name', async () => {
    const sent: WideEvent[] = [];
    const remote = new RemoteSink(
      'otlp',
      defineDrain({
        name: 'store',
        resolve: () => ({}),
        send: (events) => {
          sent.push(...events);
          return Promise.resolve();
        },
      }),
      { allowedFields: new AllowedFields(['http.route']) },
    );
    push(remote, { 'http.route': '/', 'http.body': 'secret' });

    await remote.flush();

    assert.deepEqual(
      sent.map((event) => [event['http.route'], event['http.body']]),
      [['/', undefined]],
    );
  });

  test('a sink without allowed fields sends the whole event', async () => {
    const sent: WideEvent[] = [];
    const remote = new RemoteSink(
      'better-stack',
      defineDrain({
        name: 'store',
        resolve: () => ({}),
        send: (events) => {
          sent.push(...events);
          return Promise.resolve();
        },
      }),
    );
    try {
      const app = serve([remote.plugin()], (app) => {
        app.get('/patients/:id', (c) => {
          c.var.log.set({ patient: { id: 7 } });
          return c.text('ok');
        });
      });
      await app.request('/patients/7');

      await remote.flush();

      assert.partialDeepStrictEqual(sent, [
        { path: '/patients/7', method: 'GET', patient: { id: 7 } },
      ]);
    } finally {
      initLogger();
    }
  });
});
