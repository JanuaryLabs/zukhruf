import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import {
  type WideEvent,
  defineEvlog,
  drainPlugin,
  initLogger,
  log,
  toLoggerConfig,
  toMiddlewareOptions,
} from 'evlog';
import { type EvlogVariables, evlog } from 'evlog/hono';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';

import { test } from '@zukhruf/parameterized-test';

import { serverPreset, withWideEvent } from './index.ts';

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

// The error of a real read of a file that does not exist.
async function readError(missing: string): Promise<Error> {
  try {
    await readFile(missing);
  } catch (error) {
    if (Error.isError(error)) return error;
    throw error;
  }
  throw new Error(`${missing} exists`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

// Starts a turn of the event loop. The tests of a file run at the same time
// and reset the process config, and a test that waits only on promise jobs
// after this ends before another test runs.
const ownTurn = () => setImmediate();

// The least CPU time that logging the texts takes in three rounds. CPU time
// leaves out the wait for a core on a busy machine.
function cpuTimeOfLogging(texts: string[]): number {
  let least = Infinity;
  for (let round = 0; round < 3; round++) {
    const before = process.cpuUsage();
    for (const text of texts) log.info({ text });
    const { user, system } = process.cpuUsage(before);
    least = Math.min(least, user + system);
  }
  return least;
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
      const secrets = [
        'gx41q9',
        's3cr3tpw',
        'YWRtaW46cGFzcw==',
        'k7m2',
        'p9x4',
        'zq81k2',
      ];
      assert.deepEqual(
        secrets.filter((secret) => fields.includes(secret)),
        [],
      );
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
          c.var.log.error(await readError(missing));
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
          c.var.log.error(await readError(missing), {
            error: { source: 'settings' },
          });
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
      assert.ok(isRecord(error));
      assert.ok(isRecord(error.cause));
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

  test('a second logged error replaces the first with its code, own fields, cause and members', async () => {
    try {
      const { app, events } = serve((app) => {
        app.get('/config', (c) => {
          c.var.log.error(
            Object.assign(
              new AggregateError([new Error('connect refused')], 'db', {
                cause: new Error('socket closed'),
              }),
              { code: 'EDB', errno: -1, number: 1205 },
            ),
          );
          c.var.log.error(new RangeError('no default for region'));
          return c.text('defaults');
        });
      });

      await app.request('/config');

      const error = events[0]?.error;
      assert.ok(isRecord(error));
      const { stack, ...rest } = error;
      assert.deepEqual(rest, {
        name: 'RangeError',
        message: 'no default for region',
      });
      assert.match(String(stack), /^RangeError: no default for region\n/);
    } finally {
      initLogger();
    }
  });

  test('an error that the handler logs and then throws is written once', async () => {
    try {
      const { app, events } = serve((app) => {
        app.get('/dial', (c) => {
          const error = Object.assign(
            new AggregateError([new Error('connect refused')], 'offline'),
            { hosts: ['db-1', 'db-2'] },
          );
          c.var.log.error(error);
          throw error;
        });
        app.onError((_error, c) => c.text('failed', 500));
      });

      await app.request('/dial');

      const error = events[0]?.error;
      assert.ok(isRecord(error));
      assert.deepEqual(
        { hosts: error.hosts, errors: error.errors },
        {
          hosts: ['db-1', 'db-2'],
          errors: [{ name: 'Error', message: 'connect refused' }],
        },
      );
    } finally {
      initLogger();
    }
  });

  void test.each(
    [
      ['set', (log, error) => log.set({ error })],
      ['info', (log, error) => log.info('retry', { error })],
      ['warn', (log, error) => log.warn('retry', { error })],
      ['debug', (log, error) => log.debug('retry', { error })],
      ['trace', (log, error) => log.trace('retry', { error })],
      ['fatal', (log, error) => log.fatal('retry', { error })],
    ] satisfies [
      string,
      (log: EvlogVariables['Variables']['log'], error: Error) => void,
    ][],
    ([method, write]) =>
      test(`an error in the fields of log.${method}() replaces the logged one and keeps its own fields, members and cause`, async () => {
        try {
          await ownTurn();
          const { app, events } = serve((app) => {
            app.get('/sync', (c) => {
              c.var.log.error(Object.assign(new Error('first'), { first: 1 }));
              write(
                c.var.log,
                Object.assign(
                  new AggregateError([new Error('connect refused')], 'db', {
                    cause: Object.assign(new Error('socket'), { port: 1433 }),
                  }),
                  { errno: -1 },
                ),
              );
              return c.text('ok');
            });
          });

          await app.request('/sync');

          assert.partialDeepStrictEqual(events, [
            {
              error: {
                name: 'AggregateError',
                message: 'db',
                errno: -1,
                errors: [{ name: 'Error', message: 'connect refused' }],
                cause: { message: 'socket', port: 1433 },
              },
            },
          ]);
          const error = events[0]?.error;
          assert.ok(isRecord(error));
          assert.equal(typeof error.stack, 'string');
          assert.equal(Reflect.has(error, 'first'), false);
        } finally {
          initLogger();
        }
      }),
  );

  test('a 404 has no stack on its error nor on any error of a cyclic cause chain', async () => {
    try {
      const { app, events } = serve((app) => {
        app.get('/patients/:id', () => {
          const row = new Error('no row');
          const query = new Error('query failed', { cause: row });
          row.cause = query;
          throw new HTTPException(404, {
            message: 'no such patient',
            cause: query,
          });
        });
      });

      await app.request('/patients/7');

      const error = events[0]?.error;
      assert.ok(isRecord(error));
      assert.partialDeepStrictEqual(error, {
        message: 'no such patient',
        cause: {
          message: 'query failed',
          cause: { message: 'no row', cause: '[Circular]' },
        },
      });
      assert.doesNotMatch(JSON.stringify(error), /"stack"/);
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

  void test.each(
    [
      ['quoted JSON', '{"password":"hunter2"}', '{"[REDACTED]}'],
      [
        'a snake_case key of quoted JSON',
        '{"access_token": "hunter2", "id":7}',
        '{"access_[REDACTED], "id":7}',
      ],
      [
        'quoted JSON with an escaped quote in the value',
        String.raw`{"password":"open\"hunter2","id":7}`,
        '{"[REDACTED],"id":7}',
      ],
      [
        'JSON inside a JSON string',
        String.raw`{"body":"{\"password\":\"open hunter2\",\"id\":7}"}`,
        String.raw`{"body":"{\"[REDACTED],\"id\":7}"}`,
      ],
      [
        'JSON inside a JSON string with an escaped quote in the value',
        String.raw`{\"password\":\"open\\\"hunter2\",\"id\":7}`,
        String.raw`{\"[REDACTED],\"id\":7}`,
      ],
      ['a snake_case password', 'db_password=hunter2 ok', 'db_[REDACTED] ok'],
      [
        'a snake_case token',
        'refresh_token=hunter2 ok',
        'refresh_[REDACTED] ok',
      ],
      ['a camelCase token', 'accessToken: hunter2 ok', 'access[REDACTED] ok'],
      ['a camelCase secret', 'clientSecret=hunter2 ok', 'client[REDACTED] ok'],
      [
        'a double-quoted env value',
        'DB_PASSWORD="open hunter2" ok',
        '[REDACTED] ok',
      ],
      [
        'a single-quoted env value',
        "DB_PASSWORD='open hunter2' ok",
        '[REDACTED] ok',
      ],
      [
        'an env value in escaped quotes',
        String.raw`DB_PASSWORD=\"open hunter2\" ok`,
        '[REDACTED] ok',
      ],
      [
        'an Azure storage connection string, without its account name',
        'AccountName=files;AccountKey=hunter2==;EndpointSuffix=core',
        'AccountName=files;[REDACTED];EndpointSuffix=core',
      ],
      [
        'an Azure Service Bus connection string',
        'SharedAccessKeyName=root;SharedAccessKey=hunter2=',
        'SharedAccessKeyName=root;Shared[REDACTED]',
      ],
      [
        'the signature of an Azure SAS address',
        'https://files/a.pdf?sv=2024&sig=hunter2%3D&se=2027',
        'https://files/a.pdf?sv=2024[REDACTED]&se=2027',
      ],
      [
        'the signature of a signed AWS address',
        'https://files/a.pdf?X-Amz-Signature=hunter2&a=1',
        'https://files/a.pdf[REDACTED]&a=1',
      ],
      ['a private key by name', 'private_key: hunter2 ok', '[REDACTED] ok'],
      ['a passphrase', 'passphrase=hunter2 ok', '[REDACTED] ok'],
      [
        'a query parameter, without the next one',
        '/callback?access_token=hunter2&state=1',
        '/callback[REDACTED]&state=1',
      ],
    ] as const,
    ([name, text, masked]) =>
      test(`the secret in free text is masked: ${name}`, () => {
        try {
          const { events } = serve(() => {});

          log.info({ text });

          assert.equal(events[0]?.text, masked);
        } finally {
          initLogger();
        }
      }),
  );

  void test.each(
    [
      'tokens: 5',
      'inputTokens=5',
      '{"inputTokens":5}',
      'tokensPerSecond: 3',
      'primaryKey: 42',
      '/designs?design=blue',
      'the access key was rotated',
      'the password was changed',
    ],
    (text) =>
      test(`a text with no secret stays as it is: ${text}`, () => {
        try {
          const { events } = serve(() => {});

          log.info({ text });

          assert.equal(events[0]?.text, text);
        } finally {
          initLogger();
        }
      }),
  );

  test('texts of 200,000 word characters and of 200,000 quotes take less than four times the CPU time of the same characters in 16 texts each', () => {
    try {
      serve(() => {});
      const characters = ['a', '"'];
      const parts = characters.flatMap((character) =>
        Array.from({ length: 16 }, () => character.repeat(12_500)),
      );

      const split = cpuTimeOfLogging(parts);
      const whole = cpuTimeOfLogging(
        characters.map((character) => character.repeat(200_000)),
      );

      // Linear work takes the same time for both, quadratic work 16 times.
      assert.ok(
        whole < 4 * split,
        `whole ${whole} µs of CPU, in 16 parts ${split} µs`,
      );
    } finally {
      initLogger();
    }
  });

  void test.each(
    [
      'api-key',
      'x-api-key',
      'X-Api-Key',
      'X-API-KEY',
      'x-goog-api-key',
      'openai_api_key',
      'OPENAI_API_KEY',
      'openaiApiKey',
      'privateKey',
      'private_key',
      'accessKey',
      'AWS_SECRET_ACCESS_KEY',
      'awsSecretAccessKey',
      'secretKey',
      'accountKey',
      'credentials',
      'passphrase',
      'sessionId',
      'session_id',
      'otp',
      'dsn',
      'DATABASE_URL',
      'CONNECTION_STRING',
      'proxy-authorization',
    ],
    (key) =>
      test(`a field whose name says that it holds a secret is masked: ${key}`, () => {
        try {
          const { events } = serve(() => {});

          log.info({ settings: { [key]: 'k1' } });

          assert.deepEqual(events[0]?.settings, { [key]: '[REDACTED]' });
        } finally {
          initLogger();
        }
      }),
  );

  test('a handler that logs a bigint answers 200 with JSON console output, and its event reaches the sink', async () => {
    try {
      await ownTurn();
      const events: WideEvent[] = [];
      const config = defineEvlog({
        extends: serverPreset(),
        service: 'api',
        pretty: false,
        plugins: [
          drainPlugin('capture', ({ event }) => {
            events.push(event);
          }),
        ],
      });
      initLogger(toLoggerConfig(config));
      const app = new Hono<EvlogVariables>();
      app.use(evlog(toMiddlewareOptions(config)));
      app.get('/order', (c) => {
        c.var.log.set({ orderId: 9007199254740993n });
        return c.text('ok');
      });

      const response = await app.request('/order');

      assert.equal(response.status, 200);
      assert.partialDeepStrictEqual(events, [
        { status: 200, orderId: '9007199254740993' },
      ]);
    } finally {
      initLogger();
    }
  });

  test('a bigint of a request, of a bare log call and of withWideEvent() work is its decimal string at every depth', async () => {
    try {
      await ownTurn();
      const order: Record<string, unknown> = {
        id: 10n,
        lines: [11n, { product: { id: 12n } }],
      };
      order.parent = order;
      const { app, events } = serve((app) => {
        app.get('/order', (c) => {
          c.var.log.set({ order });
          return c.text('ok');
        });
      });

      await app.request('/order');
      log.info({ order });
      await withWideEvent('order.import', async (work) => {
        work.set({ order });
      });

      const written = { id: '10', lines: ['11', { product: { id: '12' } }] };
      assert.partialDeepStrictEqual(events, [
        { path: '/order', order: written },
        { order: written },
        { path: 'order.import', order: written },
      ]);
      assert.equal(order.id, 10n);
    } finally {
      initLogger();
    }
  });

  test('a secret that a request header brings through the default enrichers is masked, and the parsed user agent stays', async () => {
    try {
      await ownTurn();
      const { app, events } = serve((app) => {
        app.get('/', (c) => c.text('ok'));
      });

      await app.request('/', {
        headers: {
          'user-agent':
            'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0.0.0 password=hunter2 ann@example.com',
          tracestate: 'vendor=password=hunter2',
        },
      });

      assert.doesNotMatch(JSON.stringify(events), /hunter2|ann@example/);
      assert.partialDeepStrictEqual(events, [
        {
          userAgent: {
            browser: { name: 'Chrome', version: '120.0.0.0' },
            os: { name: 'Windows', version: '10.0' },
            device: { type: 'desktop' },
          },
        },
      ]);
    } finally {
      initLogger();
    }
  });
});
