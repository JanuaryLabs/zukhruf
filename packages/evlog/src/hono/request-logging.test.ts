import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type WideEvent,
  defineEvlog,
  drainPlugin,
  initLogger,
  toLoggerConfig,
} from 'evlog';
import type { EvlogVariables } from 'evlog/hono';
import { Hono } from 'hono';
import { contextStorage } from 'hono/context-storage';

import { serverPreset } from '../index.ts';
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
        { path: '/users/42', route: '/users/:id' },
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
      assert.partialDeepStrictEqual(events, [
        { path: '/nope/123', status: 404 },
      ]);
      assert.equal(events[0]?.route, undefined);
    } finally {
      initLogger();
    }
  });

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
