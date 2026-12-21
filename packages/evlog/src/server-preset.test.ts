import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import {
  type WideEvent,
  defineEvlog,
  drainPlugin,
  initLogger,
  toLoggerConfig,
  toMiddlewareOptions,
} from 'evlog';
import { type EvlogVariables, evlog } from 'evlog/hono';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';

import { serverPreset } from './index.ts';

// evlog keeps one config for the whole process (initLogger), so each test
// starts its own app over a fresh config with its own capture drain, and
// resets the process config in its finally.
function serve(routes: (app: Hono<EvlogVariables>) => void) {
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
  app.use(evlog(toMiddlewareOptions(config)));
  routes(app);
  return { app, events };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

describe('serverPreset', () => {
  test('a thrown 500 is logged at error with its stack', async () => {
    try {
      const { app, events } = serve((app) => {
        app.get('/boom', () => {
          throw new Error('database down');
        });
        app.onError((_error, c) => c.text('failed', 500));
      });

      const response = await app.request('/boom');

      assert.equal(response.status, 500);
      const error = events[0]?.error;
      assert.ok(isRecord(error));
      assert.equal(events[0]?.level, 'error');
      assert.equal(error.message, 'database down');
      assert.match(String(error.stack), /database down\n\s+at /);
    } finally {
      initLogger();
    }
  });

  test('a returned 500 with no log call is logged at error', async () => {
    try {
      const { app, events } = serve((app) => {
        app.get('/health', (c) => c.text('degraded', 500));
      });

      const response = await app.request('/health');

      assert.equal(response.status, 500);
      assert.partialDeepStrictEqual(events, [{ level: 'error', status: 500 }]);
    } finally {
      initLogger();
    }
  });

  test('a thrown 404 is logged at warn, keeps its message and drops its stack', async () => {
    try {
      const { app, events } = serve((app) => {
        app.get('/patients/:id', () => {
          throw new HTTPException(404, { message: 'no such patient' });
        });
      });

      const response = await app.request('/patients/7');

      assert.equal(response.status, 404);
      const error = events[0]?.error;
      assert.ok(isRecord(error));
      assert.equal(events[0]?.level, 'warn');
      assert.equal(error.message, 'no such patient');
      assert.equal(error.stack, undefined);
    } finally {
      initLogger();
    }
  });

  test('a returned 400 after a logged error is logged at warn without its stack', async () => {
    try {
      const { app, events } = serve((app) => {
        app.post('/payments', (c) => {
          c.var.log.error(new Error('card number has 15 digits'));
          return c.json({ error: 'invalid card' }, 400);
        });
      });

      const response = await app.request('/payments', { method: 'POST' });

      assert.equal(response.status, 400);
      const error = events[0]?.error;
      assert.ok(isRecord(error));
      assert.equal(events[0]?.level, 'warn');
      assert.equal(error.message, 'card number has 15 digits');
      assert.equal(error.stack, undefined);
    } finally {
      initLogger();
    }
  });

  test('a returned 500 after a logged fatal stays at fatal', async () => {
    try {
      const { app, events } = serve((app) => {
        app.post('/uploads', (c) => {
          c.var.log.fatal('disk full');
          return c.text('failed', 500);
        });
      });

      const response = await app.request('/uploads', { method: 'POST' });

      assert.equal(response.status, 500);
      assert.partialDeepStrictEqual(events, [{ level: 'fatal', status: 500 }]);
    } finally {
      initLogger();
    }
  });

  test('a returned 404 with no log call stays at info', async () => {
    try {
      const { app, events } = serve((app) => {
        app.get('/patients/:id', (c) => c.json({ found: false }, 404));
      });

      const response = await app.request('/patients/7');

      assert.equal(response.status, 404);
      assert.partialDeepStrictEqual(events, [{ level: 'info', status: 404 }]);
    } finally {
      initLogger();
    }
  });

  test('the password of a database URL in an error message is masked', async () => {
    try {
      const { app, events } = serve((app) => {
        app.get('/connect', () => {
          throw new Error(
            'cannot connect to postgres://admin:hunter2@db:5432/app',
          );
        });
        app.onError((_error, c) => c.text('failed', 500));
      });

      await app.request('/connect');

      assert.partialDeepStrictEqual(events, [
        {
          error: {
            message: 'cannot connect to postgres://admin:***@db:5432/app',
          },
        },
      ]);
    } finally {
      initLogger();
    }
  });

  test('an authorization field is masked', async () => {
    try {
      const { app, events } = serve((app) => {
        app.get('/me', (c) => {
          c.var.log.set({ authorization: 'Basic YWRtaW46aHVudGVyMg==' });
          return c.text('ok');
        });
      });

      await app.request('/me');

      assert.partialDeepStrictEqual(events, [{ authorization: '[REDACTED]' }]);
    } finally {
      initLogger();
    }
  });

  test('a secret assignment in free text is masked', async () => {
    try {
      const { app, events } = serve((app) => {
        app.get('/run', (c) => {
          c.var.log.set({ command: 'deploy with TOKEN=abc123 now' });
          return c.text('ok');
        });
      });

      await app.request('/run');

      const command = String(events[0]?.command);
      assert.doesNotMatch(command, /abc123/);
      assert.match(command, /^deploy with .+ now$/);
    } finally {
      initLogger();
    }
  });

  test('the secrets of an env line, a flag, a header line and a query string in free text are masked', async () => {
    try {
      const { app, events } = serve((app) => {
        app.get('/run', (c) => {
          c.var.log.set({
            env: 'GITHUB_TOKEN=gx41q9 npm publish',
            shell: 'psql --password s3cr3tpw -h db',
            raw: 'Authorization: Basic YWRtaW46cGFzcw==\nCookie: sid=k7m2; csrf=p9x4\nAccept: */*',
            callback: '/oauth/callback?state=1&access_token=zq81k2',
          });
          return c.text('ok');
        });
      });

      await app.request('/run');

      const fields = JSON.stringify(events[0]);
      for (const secret of [
        'gx41q9',
        's3cr3tpw',
        'YWRtaW46cGFzcw==',
        'k7m2',
        'p9x4',
        'zq81k2',
      ]) {
        assert.doesNotMatch(fields, new RegExp(secret));
      }
      assert.partialDeepStrictEqual(events, [
        {
          shell: 'psql [REDACTED] -h db',
          raw: '[REDACTED]\n[REDACTED]\nAccept: */*',
        },
      ]);
    } finally {
      initLogger();
    }
  });

  test('a logged fs error keeps its errno, syscall and path', async () => {
    try {
      const missing = join(import.meta.dirname, 'no-such-file.json');
      const { app, events } = serve((app) => {
        app.get('/config', async (c) => {
          try {
            await readFile(missing);
          } catch (error) {
            assert.ok(Error.isError(error));
            c.var.log.error(error);
          }
          return c.text('defaults');
        });
      });

      await app.request('/config');

      assert.partialDeepStrictEqual(events, [
        {
          error: { code: 'ENOENT', errno: -2, syscall: 'open', path: missing },
        },
      ]);
    } finally {
      initLogger();
    }
  });

  test("a logged fs error keeps the caller's own error fields beside its errno", async () => {
    try {
      const missing = join(import.meta.dirname, 'no-such-file.json');
      const { app, events } = serve((app) => {
        app.get('/config', async (c) => {
          try {
            await readFile(missing);
          } catch (error) {
            assert.ok(Error.isError(error));
            c.var.log.error(error, { error: { source: 'settings' } });
          }
          return c.text('defaults');
        });
      });

      await app.request('/config');

      assert.partialDeepStrictEqual(events, [
        { error: { source: 'settings', errno: -2, syscall: 'open' } },
      ]);
    } finally {
      initLogger();
    }
  });

  test('a logged AggregateError keeps the name, message and code of each member', async () => {
    try {
      const { app, events } = serve((app) => {
        app.get('/dial', (c) => {
          c.var.log.error(
            new AggregateError(
              [
                Object.assign(new Error('connect ECONNREFUSED ::1:5432'), {
                  code: 'ECONNREFUSED',
                }),
                new TypeError('fetch failed'),
              ],
              'every address refused',
            ),
          );
          return c.text('offline');
        });
      });

      await app.request('/dial');

      const error = events[0]?.error;
      assert.ok(isRecord(error));
      assert.equal(error.message, 'every address refused');
      assert.deepEqual(error.errors, [
        {
          name: 'Error',
          message: 'connect ECONNREFUSED ::1:5432',
          code: 'ECONNREFUSED',
        },
        { name: 'TypeError', message: 'fetch failed' },
      ]);
    } finally {
      initLogger();
    }
  });

  test("a thrown SQL Server error keeps its own fields and its cause's", async () => {
    try {
      // The shape of @zukhruf/sql's SqlServerError over the driver's RequestError.
      const driver = Object.assign(
        new Error("Invalid object name 'dbo.missing'."),
        { code: 'EREQUEST', number: 208, serverName: 'db' },
      );
      const thrown = Object.assign(
        new Error("Invalid object name 'dbo.missing'.", { cause: driver }),
        {
          name: 'SqlServerTableDoesNotExistError',
          number: 208,
          state: 1,
          severity: 16,
          procedure: '',
          lineNumber: 1,
          isTransient: false,
        },
      );
      const { app, events } = serve((app) => {
        app.get('/report', () => {
          throw thrown;
        });
        app.onError((_error, c) => c.text('failed', 500));
      });

      await app.request('/report');

      assert.partialDeepStrictEqual(events, [
        {
          level: 'error',
          error: {
            name: 'SqlServerTableDoesNotExistError',
            message: "Invalid object name 'dbo.missing'.",
            number: 208,
            state: 1,
            severity: 16,
            procedure: '',
            lineNumber: 1,
            isTransient: false,
            cause: {
              message: "Invalid object name 'dbo.missing'.",
              code: 'EREQUEST',
              number: 208,
              serverName: 'db',
            },
          },
        },
      ]);
    } finally {
      initLogger();
    }
  });

  test('a secret field of a logged error and of its cause is masked', async () => {
    try {
      const { app, events } = serve((app) => {
        app.get('/connect', (c) => {
          c.var.log.error(
            Object.assign(
              new Error('login failed', {
                cause: Object.assign(new Error('token refused'), {
                  accessToken: 'eyJhbGciOi.payload.signature',
                }),
              }),
              { connectionString: 'Server=db;Password=hunter2' },
            ),
          );
          return c.text('offline');
        });
      });

      await app.request('/connect');

      const error = events[0]?.error;
      assert.ok(isRecord(error) && isRecord(error.cause));
      assert.deepEqual(
        {
          connectionString: error.connectionString,
          accessToken: error.cause.accessToken,
        },
        { connectionString: '[REDACTED]', accessToken: '[REDACTED]' },
      );
    } finally {
      initLogger();
    }
  });

  test('a second logged error takes the message and stack but keeps the keys of the first that it lacks', async () => {
    try {
      const missing = join(import.meta.dirname, 'no-such-file.json');
      const { app, events } = serve((app) => {
        app.get('/config', async (c) => {
          try {
            await readFile(missing);
          } catch (error) {
            assert.ok(Error.isError(error));
            c.var.log.error(error);
          }
          c.var.log.error(new RangeError('no default for region'));
          return c.text('defaults');
        });
      });

      await app.request('/config');

      const error = events[0]?.error;
      assert.ok(isRecord(error));
      assert.deepEqual(
        {
          name: error.name,
          message: error.message,
          stackOfSecond: String(error.stack).startsWith(
            'RangeError: no default for region',
          ),
          code: error.code,
          errno: error.errno,
          syscall: error.syscall,
          path: error.path,
        },
        {
          name: 'RangeError',
          message: 'no default for region',
          stackOfSecond: true,
          code: 'ENOENT',
          errno: -2,
          syscall: 'open',
          path: missing,
        },
      );
    } finally {
      initLogger();
    }
  });

  test("the default enrichers set the user agent from the request's header", async () => {
    try {
      const safari =
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
      const { app, events } = serve((app) => {
        app.get('/', (c) => c.text('ok'));
      });

      await app.request('/', { headers: { 'user-agent': safari } });

      assert.partialDeepStrictEqual(events, [
        { userAgent: { raw: safari, browser: { name: 'Safari' } } },
      ]);
    } finally {
      initLogger();
    }
  });
});
