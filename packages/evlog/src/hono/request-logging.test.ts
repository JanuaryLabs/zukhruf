import assert from 'node:assert/strict';
import { describe } from 'node:test';

import { context } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { TracerProvider } from '@opentelemetry/sdk-trace';
import {
  type WideEvent,
  defineEvlog,
  drainPlugin,
  enricherPlugin,
  initLogger,
  toLoggerConfig,
} from 'evlog';
import type { EvlogVariables } from 'evlog/hono';
import { Hono } from 'hono';
import { contextStorage } from 'hono/context-storage';

import { test } from '@zukhruf/parameterized-test';

import { serverPreset } from '../index.ts';
import { traceContext } from '../opentelemetry/index.ts';
import { requestLogging, wideEventRoute } from './index.ts';

// evlog keeps one config for the whole process (initLogger), so each test
// starts its own app over a fresh config with its own capture drain, and
// resets the process config in its finally.
function serve(
  routes: (app: Hono<EvlogVariables>) => void,
  exclude: string[] = [],
) {
  const events: WideEvent[] = [];
  const config = defineEvlog({
    extends: serverPreset(),
    service: 'api',
    silent: true,
    exclude,
    plugins: [
      drainPlugin('capture', ({ event }) => {
        events.push(event);
      }),
    ],
  });
  initLogger(toLoggerConfig(config));
  const app = new Hono<EvlogVariables>();
  app.use(contextStorage(), requestLogging(config));
  routes(app);
  return { app, events };
}

// Keeps the fork events of one operation; reached settles at the first one. The
// tests of this file run at the same time over one process config, so another
// test's config can bring its events here, and each config names a sink
// 'capture', which keeps its own events out of the other tests' captures.
function forkSink(operation: string) {
  const forks: WideEvent[] = [];
  const { promise: reached, resolve } = Promise.withResolvers<undefined>();
  return {
    forks,
    reached,
    drain: ({ event }: { event: WideEvent }) => {
      if (event.operation !== operation) return;
      forks.push(event);
      resolve(undefined);
    },
  };
}

describe('requestLogging', () => {
  test("a request's event has the route template of the handler that answered", async () => {
    try {
      const { app, events } = serve((app) => {
        // Rewrites the response after the handler, as compress() does.
        app.use(async (c, next) => {
          await next();
          c.res = new Response(c.res.body, c.res);
        });
        app.get('/users/:id', (c) => c.text('ok'));
        app.get('*', (c) => c.text('not found', 404));
      });

      await app.request('/users/42');

      assert.partialDeepStrictEqual(events, [
        { path: '/users/:id', route: '/users/:id' },
      ]);
    } finally {
      initLogger();
    }
  });

  test('the route template is the route of a handler that threw', async () => {
    try {
      const { app, events } = serve((app) => {
        app.get('/users/:id', () => {
          throw new Error('database down');
        });
        app.get('*', (c) => c.text('not found', 404));
      });

      await app.request('/users/42');

      assert.partialDeepStrictEqual(events, [
        { route: '/users/:id', status: 500 },
      ]);
    } finally {
      initLogger();
    }
  });

  test('a request that no route answered has no route template', async () => {
    try {
      const { app, events } = serve((app) => {
        app.get('/users/:id', (c) => c.text('ok'));
      });

      const response = await app.request('/nope/123');

      assert.equal(response.status, 404);
      assert.equal(events.length, 1);
      assert.partialDeepStrictEqual(events, [{ method: 'GET', status: 404 }]);
      assert.equal(events[0]?.route, undefined);
    } finally {
      initLogger();
    }
  });

  void test.each(
    [
      ['a route that answers', '/reset/s3cr3t', 200],
      ['a route that throws', '/broken/s3cr3t', 500],
      ['no route', '/nope/s3cr3t', 404],
      ['a query string', '/reset/s3cr3t?token=s3cr3t', 200],
    ] as const,
    ([name, address, status]) =>
      test(`a secret in the address of a request is nowhere on its event: ${name}`, async () => {
        try {
          const { app, events } = serve((app) => {
            app.get('/reset/:token', (c) => c.text('ok'));
            app.get('/broken/:token', () => {
              throw new Error('mail server down');
            });
          });

          await app.request(address);

          assert.partialDeepStrictEqual(events, [{ status }]);
          assert.doesNotMatch(JSON.stringify(events), /s3cr3t/);
        } finally {
          initLogger();
        }
      }),
  );

  test('a route that the handler set is kept', async () => {
    try {
      const { app, events } = serve((app) => {
        app.post('/api/auth/*', (c) => {
          c.var.log.set({ route: '/api/auth/sign-in/email' });
          return c.text('ok');
        });
      });

      await app.request('/api/auth/sign-in/email', { method: 'POST' });

      assert.partialDeepStrictEqual(events, [
        { route: '/api/auth/sign-in/email' },
      ]);
    } finally {
      initLogger();
    }
  });

  test("the response's X-Request-Id is the event's request id", async () => {
    try {
      const { app, events } = serve((app) => {
        app.get('/users/:id', (c) => c.text('ok'));
      });

      const response = await app.request('/users/42');

      const id = response.headers.get('x-request-id');
      assert.match(String(id), /^[\da-f-]{36}$/);
      assert.partialDeepStrictEqual(events, [{ requestId: id }]);
    } finally {
      initLogger();
    }
  });

  test('an incoming x-request-id is kept on the response and the event', async () => {
    try {
      const { app, events } = serve((app) => {
        app.get('/users/:id', (c) => c.text('ok'));
      });

      const response = await app.request('/users/42', {
        headers: { 'x-request-id': 'edge-7f3a' },
      });

      assert.equal(response.headers.get('x-request-id'), 'edge-7f3a');
      assert.partialDeepStrictEqual(events, [{ requestId: 'edge-7f3a' }]);
    } finally {
      initLogger();
    }
  });

  test('an incoming x-request-id over 255 characters is replaced on the response and the event', async () => {
    try {
      const { app, events } = serve((app) => {
        app.get('/users/:id', (c) => c.text('ok'));
      });

      const response = await app.request('/users/42', {
        headers: { 'x-request-id': 'a'.repeat(300) },
      });

      const id = response.headers.get('x-request-id');
      assert.match(String(id), /^[\da-f-]{36}$/);
      assert.partialDeepStrictEqual(events, [{ requestId: id }]);
    } finally {
      initLogger();
    }
  });

  test('an incoming x-request-id with a character outside [\\w\\-=] is replaced on the response and the event', async () => {
    try {
      const { app, events } = serve((app) => {
        app.get('/users/:id', (c) => c.text('ok'));
      });

      const response = await app.request('/users/42', {
        headers: { 'x-request-id': 'edge 7f3a;drop' },
      });

      const id = response.headers.get('x-request-id');
      assert.match(String(id), /^[\da-f-]{36}$/);
      assert.partialDeepStrictEqual(events, [{ requestId: id }]);
    } finally {
      initLogger();
    }
  });

  test('an excluded route gets a request id and writes no event', async () => {
    try {
      const { app, events } = serve(
        (app) => {
          app.get('/healthz', (c) => c.text('ok'));
        },
        ['/healthz'],
      );

      const response = await app.request('/healthz');

      assert.equal(response.status, 200);
      assert.match(
        String(response.headers.get('x-request-id')),
        /^[\da-f-]{36}$/,
      );
      assert.deepEqual(events, []);
    } finally {
      initLogger();
    }
  });

  test('a request whose client left is 499 and logged at warn', async () => {
    try {
      const client = new AbortController();
      const { app, events } = serve((app) => {
        app.get('/reports/:id', (c) => {
          client.abort();
          throw c.req.raw.signal.reason;
        });
      });

      const response = await app.request('/reports/9', {
        signal: client.signal,
      });

      assert.equal(response.status, 499);
      assert.partialDeepStrictEqual(events, [{ status: 499, level: 'warn' }]);
    } finally {
      initLogger();
    }
  });

  void test.each(
    [
      { outcome: 'settles', level: 'info', work: () => Promise.resolve() },
      {
        outcome: 'throws',
        level: 'error',
        work: () => Promise.reject(new Error('mail server down')),
      },
    ],
    ({ outcome, level, work }) =>
      test(`the event of a log.fork() whose work ${outcome} runs the enrichers and reaches each sink plugin once`, async () => {
        try {
          const operation = `receipt-${outcome}`;
          const first = forkSink(operation);
          const second = forkSink(operation);
          const config = defineEvlog({
            extends: serverPreset(),
            service: 'api',
            silent: true,
            plugins: [
              enricherPlugin('region', ({ event }) => {
                event.region = 'eu-1';
              }),
              drainPlugin('capture', first.drain),
              drainPlugin('second', second.drain),
            ],
          });
          initLogger(toLoggerConfig(config));
          const app = new Hono<EvlogVariables>();
          app.use(contextStorage(), requestLogging(config));
          let lifetime: unknown;
          app.post('/orders/:id', (c) => {
            lifetime = c.var.log.fork(operation, work);
            return c.text('ok');
          });

          await app.request('/orders/ORDER-42', { method: 'POST' });
          await Promise.all([first.reached, second.reached]);
          await lifetime;

          for (const { forks } of [first, second]) {
            assert.equal(forks.length, 1);
            assert.partialDeepStrictEqual(forks, [{ level, region: 'eu-1' }]);
            assert.doesNotMatch(JSON.stringify(forks), /ORDER-42/);
          }
        } finally {
          initLogger();
        }
      }),
  );

  test('with a drain and an enrich in the config, a log.fork() event runs that enrich and reaches the drain and the sink plugin once each', async () => {
    try {
      const option = forkSink('receipt-drain');
      const plugin = forkSink('receipt-drain');
      const config = defineEvlog({
        extends: serverPreset(),
        service: 'api',
        silent: true,
        drain: option.drain,
        enrich: ({ event }) => {
          event.region = 'eu-1';
        },
        plugins: [drainPlugin('capture', plugin.drain)],
      });
      initLogger(toLoggerConfig(config));
      const app = new Hono<EvlogVariables>();
      app.use(contextStorage(), requestLogging(config));
      let lifetime: unknown;
      app.post('/orders', (c) => {
        lifetime = c.var.log.fork('receipt-drain', () => Promise.resolve());
        return c.text('ok');
      });

      await app.request('/orders', { method: 'POST' });
      await Promise.all([option.reached, plugin.reached]);
      await lifetime;

      for (const { forks } of [option, plugin]) {
        assert.equal(forks.length, 1);
        assert.partialDeepStrictEqual(forks, [{ region: 'eu-1' }]);
      }
    } finally {
      initLogger();
    }
  });

  test("with traceContext(), a log.fork() event has the ids of the request's span", async () => {
    const provider = new TracerProvider();
    context.setGlobalContextManager(
      new AsyncLocalStorageContextManager().enable(),
    );
    try {
      const sink = forkSink('receipt-span');
      const config = defineEvlog({
        extends: serverPreset(),
        service: 'api',
        silent: true,
        plugins: [traceContext(), drainPlugin('capture', sink.drain)],
      });
      initLogger(toLoggerConfig(config));
      const app = new Hono<EvlogVariables>();
      app.use(contextStorage(), requestLogging(config));
      app.post('/orders', (c) => {
        void c.var.log.fork('receipt-span', () => Promise.resolve());
        return c.text('ok');
      });

      const server = await provider
        .getTracer('test')
        .startActiveSpan('POST /orders', async (span) => {
          await app.request('/orders', { method: 'POST' });
          span.end();
          return span.spanContext();
        });
      await sink.reached;

      assert.partialDeepStrictEqual(sink.forks, [
        { traceId: server.traceId, spanId: server.spanId },
      ]);
    } finally {
      context.disable();
      initLogger();
      await provider.shutdown();
    }
  });
});

describe('wideEventRoute', () => {
  test('gives the route template after the handler, and nothing inside it', async () => {
    try {
      const seen: (string | undefined)[] = [];
      const events: WideEvent[] = [];
      const config = defineEvlog({
        extends: serverPreset(),
        service: 'api',
        silent: true,
        plugins: [
          drainPlugin('capture', ({ event }) => {
            events.push(event);
          }),
        ],
      });
      initLogger(toLoggerConfig(config));
      const app = new Hono<EvlogVariables>();
      app.use(
        contextStorage(),
        async (_c, next) => {
          await next();
          seen.push(wideEventRoute());
        },
        requestLogging(config),
      );
      app.get('/users/:id', (c) => {
        seen.push(wideEventRoute());
        return c.text('ok');
      });

      await app.request('/users/42');

      assert.deepEqual(seen, [undefined, '/users/:id']);
    } finally {
      initLogger();
    }
  });

  test('gives nothing after a request that no route answered', async () => {
    try {
      const seen: (string | undefined)[] = [];
      const config = defineEvlog({
        extends: serverPreset(),
        service: 'api',
        silent: true,
      });
      initLogger(toLoggerConfig(config));
      const app = new Hono<EvlogVariables>();
      app.use(
        contextStorage(),
        async (_c, next) => {
          await next();
          seen.push(wideEventRoute());
        },
        requestLogging(config),
      );
      app.get('/users/:id', (c) => c.text('ok'));

      const response = await app.request('/nope/123');

      assert.equal(response.status, 404);
      assert.deepEqual(seen, [undefined]);
    } finally {
      initLogger();
    }
  });

  test('gives the route that a handler set, inside the handler', async () => {
    try {
      const seen: (string | undefined)[] = [];
      const { app } = serve((app) => {
        app.post('/api/auth/*', (c) => {
          c.var.log.set({ route: '/api/auth/sign-in/email' });
          seen.push(wideEventRoute());
          return c.text('ok');
        });
      });

      await app.request('/api/auth/sign-in/email', { method: 'POST' });

      assert.deepEqual(seen, ['/api/auth/sign-in/email']);
    } finally {
      initLogger();
    }
  });

  test('gives nothing outside a request', () => {
    assert.equal(wideEventRoute(), undefined);
  });
});
