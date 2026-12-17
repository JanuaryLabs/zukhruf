import assert from 'node:assert/strict';
import { join } from 'node:path';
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
import { readFsLogs } from 'evlog/fs';
import { type EvlogVariables, evlog } from 'evlog/hono';
import { DrainDeliveryError, defineDrain } from 'evlog/toolkit';
import { Hono } from 'hono';

import { TemporaryFiles } from '@zukhruf/fs';

import {
  AllowedFields,
  FileSink,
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

describe('RemoteSink', () => {
  test('a batch the store refuses is reported as a LogsDroppedWarning with its sink, count and reason', async () => {
    const remote = new RemoteSink('otlp', refusingStore());
    const warnings: LogsDroppedWarning[] = [];
    const listen = (warning: Error) => {
      if (warning instanceof LogsDroppedWarning) warnings.push(warning);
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
          sink: 'otlp',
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

  test('a refused batch of a sink that records its drops in a file sink is one event in that file', async () => {
    await using root = await new TemporaryFiles().directory('evlog-remote-');
    try {
      const directory = join(root.path, 'logs');
      const file = new FileSink({
        directory,
        maxFiles: 7,
        maxBytesPerFile: 2 ** 20,
      });
      const remote = new RemoteSink('otlp', refusingStore(), {
        recordDropsIn: file,
      });
      const app = serve([remote.plugin()], (app) => {
        app.get('/', (c) => c.text('ok'));
      });
      await app.request('/');

      await remote.flush();
      await file.flush();

      assert.partialDeepStrictEqual(
        await Array.fromAsync(readFsLogs({ dir: directory })),
        [
          {
            level: 'error',
            service: 'api',
            sink: 'otlp',
            count: 1,
            reason: 'rejected',
            error: { message: '400 Bad Request' },
          },
        ],
      );
    } finally {
      initLogger();
    }
  });

  test('await using a file sink declared before a remote sink flushes the remote first, so the file holds its drop', async () => {
    await using root = await new TemporaryFiles().directory('evlog-remote-');
    try {
      const directory = join(root.path, 'logs');
      {
        await using file = new FileSink({
          directory,
          maxFiles: 7,
          maxBytesPerFile: 2 ** 20,
        });
        await using remote = new RemoteSink('otlp', refusingStore(), {
          recordDropsIn: file,
        });
        const app = serve([file.plugin(), remote.plugin()], (app) => {
          app.get('/', (c) => c.text('ok'));
        });
        await app.request('/');
      }

      const events = await Array.fromAsync(readFsLogs({ dir: directory }));

      assert.deepEqual(
        events.map((event) => event.sink ?? event.path),
        ['/', 'otlp'],
      );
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
