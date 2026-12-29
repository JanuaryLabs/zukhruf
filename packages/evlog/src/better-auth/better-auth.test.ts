import assert from 'node:assert/strict';
import { describe } from 'node:test';

import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { createAuthMiddleware } from 'better-auth/api';
import {
  type EvlogPlugin,
  type WideEvent,
  defineEvlog,
  drainPlugin,
  initLogger,
  toLoggerConfig,
} from 'evlog';
import type { EvlogVariables } from 'evlog/hono';
import { Hono } from 'hono';
import { contextStorage } from 'hono/context-storage';

import { test } from '@zukhruf/parameterized-test';

import { requestLogging } from '../hono/index.ts';
import { serverPreset } from '../index.ts';
import { betterAuthLogger, nameAuthOperation } from './index.ts';

// An app as the README sets it up: contextStorage() before evlog's middleware,
// better-auth under its catch-all route, and a drain that keeps each event.
function serve(routes: (app: Hono<EvlogVariables>) => void) {
  const events: WideEvent[] = [];
  const capture: EvlogPlugin = drainPlugin('capture', ({ event }) => {
    events.push(event);
  });
  const config = defineEvlog({
    extends: serverPreset(),
    service: 'api',
    silent: true,
    plugins: [capture],
  });
  initLogger(toLoggerConfig(config));
  const app = new Hono<EvlogVariables>();
  app.use(contextStorage(), requestLogging(config));
  routes(app);
  return { app, events };
}

function auth() {
  return betterAuth({
    baseURL: 'http://localhost:3000',
    secret: 'a-test-secret-of-at-least-32-characters',
    database: memoryAdapter({
      user: [],
      session: [],
      account: [],
      verification: [],
    }),
    emailAndPassword: { enabled: true },
    logger: { disabled: true },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        nameAuthOperation(ctx);
      }),
    },
  });
}

describe('nameAuthOperation', () => {
  test("an auth call names the request's route by the endpoint's template, without its token", async () => {
    try {
      const instance = auth();
      const { app, events } = serve((app) => {
        app.on(['GET', 'POST'], '/api/auth/*', (c) =>
          instance.handler(c.req.raw),
        );
      });

      await app.request(
        '/api/auth/reset-password/9f86d081884c7d659a2feaa0?callbackURL=/',
      );

      assert.equal(events.length, 1);
      assert.equal(events[0]?.route, '/api/auth/reset-password/:token');
      assert.doesNotMatch(JSON.stringify(events), /9f86d081884c7d659a2feaa0/);
    } finally {
      initLogger();
    }
  });

  test("a direct auth.api call inside another route leaves that route's name", async () => {
    try {
      const instance = auth();
      const { app, events } = serve((app) => {
        app.get('/me', async (c) => {
          const session = await instance.api.getSession({
            headers: c.req.raw.headers,
          });
          return c.json(session);
        });
      });

      await app.request('/me');

      assert.equal(events.length, 1);
      assert.equal(events[0]?.route, '/me');
    } finally {
      initLogger();
    }
  });
});

describe('betterAuthLogger', () => {
  test("inside a request each level joins the request's wide event at that level, and an error argument becomes the event's error", async () => {
    try {
      const logger = betterAuthLogger();
      const { app, events } = serve((app) => {
        app.get('/', (c) => {
          logger.log?.('debug', 'reading the session cookie');
          logger.log?.('info', 'session refreshed');
          logger.log?.('warn', 'state cookie missing', { provider: 'google' });
          logger.log?.(
            'error',
            'OAuth state mismatch',
            Object.assign(new Error('state mismatch'), {
              code: 'state_mismatch',
            }),
          );
          return c.text('ok');
        });
      });

      await app.request('/');

      assert.equal(events.length, 1);
      assert.partialDeepStrictEqual(events[0], {
        level: 'error',
        requestLogs: [
          { level: 'debug', message: 'reading the session cookie' },
          { level: 'info', message: 'session refreshed' },
          { level: 'warn', message: 'state cookie missing' },
        ],
        betterAuth: {
          message: 'OAuth state mismatch',
          detail: [{ provider: 'google' }],
        },
        error: { message: 'state mismatch', code: 'state_mismatch' },
      });
    } finally {
      initLogger();
    }
  });

  test('inside a request a warning raises the event to warn', async () => {
    try {
      const logger = betterAuthLogger();
      const { app, events } = serve((app) => {
        app.get('/', (c) => {
          logger.log?.('warn', 'state cookie missing');
          return c.text('ok');
        });
      });

      await app.request('/');

      assert.partialDeepStrictEqual(events, [{ level: 'warn' }]);
    } finally {
      initLogger();
    }
  });

  void test.each(['debug', 'info', 'warn'] as const, (level) =>
    test(`inside a request an error argument of a ${level} message is on the event, beside the message`, async () => {
      try {
        const logger = betterAuthLogger();
        const { app, events } = serve((app) => {
          app.get('/', (c) => {
            logger.log?.(
              level,
              'session lookup failed',
              Object.assign(new Error('db down'), { code: 'EDB' }),
            );
            return c.text('ok');
          });
        });

        await app.request('/');

        assert.partialDeepStrictEqual(events, [
          {
            requestLogs: [{ level, message: 'session lookup failed' }],
            error: { message: 'db down', code: 'EDB' },
          },
        ]);
      } finally {
        initLogger();
      }
    }),
  );

  test('inside a request an error with no error argument is the event error with the message', async () => {
    try {
      const logger = betterAuthLogger();
      const { app, events } = serve((app) => {
        app.get('/', (c) => {
          logger.log?.('error', 'no secret is set');
          return c.text('ok');
        });
      });

      await app.request('/');

      assert.partialDeepStrictEqual(events, [
        { level: 'error', error: { message: 'no secret is set' } },
      ]);
    } finally {
      initLogger();
    }
  });

  test('outside a request each message is an event of its own at its level, tagged better-auth', () => {
    const events: WideEvent[] = [];
    try {
      initLogger({
        env: { service: 'api' },
        silent: true,
        drain: ({ event }) => {
          events.push(event);
        },
      });
      const logger = betterAuthLogger();

      logger.log?.('info', 'migrations are up to date');
      logger.log?.('warn', 'no trusted origins', { baseURL: '/' });
      logger.log?.('error', 'database is down', new Error('ECONNREFUSED'));

      assert.partialDeepStrictEqual(events, [
        {
          level: 'info',
          tag: 'better-auth',
          message: 'migrations are up to date',
        },
        {
          level: 'warn',
          tag: 'better-auth',
          message: 'no trusted origins',
          betterAuth: { detail: [{ baseURL: '/' }] },
        },
        {
          level: 'error',
          tag: 'better-auth',
          message: 'database is down',
          error: { message: 'ECONNREFUSED' },
        },
      ]);
    } finally {
      initLogger();
    }
  });
});
