import assert from 'node:assert/strict';
import { once } from 'node:events';
import * as nodeHttp from 'node:http';
import { connect, createServer } from 'node:net';
import { basename, join } from 'node:path';
import { text } from 'node:stream/consumers';
import * as tls from 'node:tls';

import { HttpResponse, http, passthrough } from 'msw';

import { Latch } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { TcpEndpoint } from '@zukhruf/net';
import { HttpServer } from '@zukhruf/net/http';
import { test } from '@zukhruf/parameterized-test';
import { Command, ExitError } from '@zukhruf/process';

import { Postgres } from '../databases/postgres.ts';
import { DockerTestbed, forLogMessage } from '../docker/index.ts';
import { engine, engineAddress } from '../testing/current-engine.ts';
import { Msw } from './msw.ts';

const bypassRejected = (error: unknown) =>
  error instanceof TypeError &&
  Error.isError(error.cause) &&
  error.cause.message.includes(
    'Cannot bypass a request when using the "error" strategy',
  );

test('a request that no handler answers rejects with the msw error', async () => {
  await using interception = new Msw().intercept(
    http.get('https://api.example.invalid/user', () =>
      HttpResponse.json({ id: 1 }),
    ),
  );

  await assert.rejects(
    fetch('https://api.example.invalid/unknown'),
    bypassRejected,
  );

  assert.deepEqual(
    interception.requests.map(({ url }) => url),
    ['https://api.example.invalid/unknown'],
  );
});

test('a passthrough handler for the origin of a local server sends its requests there, and a request to another host still rejects', async () => {
  await using local = await new HttpServer((request, response) => {
    response.end(`local ${String(request.method)} ${String(request.url)}`);
  }).serve(new TcpEndpoint());
  await using _interception = new Msw().intercept(
    http.all(`${local.origin}/*`, () => passthrough()),
    http.get('https://api.example.invalid/user', () =>
      HttpResponse.json({ id: 1 }),
    ),
  );

  const response = await fetch(`${local.origin}/health`);

  assert.equal(await response.text(), 'local GET /health');
  await assert.rejects(
    fetch('https://other.example.invalid/unknown'),
    bypassRejected,
  );
});

test('requests holds a clone of each request in the order of arrival, with a body to read after the handler read it', async () => {
  const bodies: string[] = [];
  await using interception = new Msw().intercept(
    http.post('https://api.example.invalid/events', async ({ request }) => {
      bodies.push(await request.text());
      return new HttpResponse(null, { status: 204 });
    }),
    http.get('https://api.example.invalid/user', () =>
      HttpResponse.json({ id: 1 }),
    ),
  );

  await fetch('https://api.example.invalid/events', {
    method: 'POST',
    body: 'first',
  });
  await fetch('https://api.example.invalid/user', {
    headers: { authorization: 'Bearer token' },
  });
  await fetch('https://api.example.invalid/events', {
    method: 'POST',
    body: 'second',
  });

  assert.deepEqual(bodies, ['first', 'second']);
  assert.deepEqual(
    interception.requests.map(({ method, url }) => `${method} ${url}`),
    [
      'POST https://api.example.invalid/events',
      'GET https://api.example.invalid/user',
      'POST https://api.example.invalid/events',
    ],
  );
  assert.deepEqual(
    await Promise.all(interception.requests.map((request) => request.text())),
    ['first', '', 'second'],
  );
  assert.equal(
    interception.requests.at(1)?.headers.get('authorization'),
    'Bearer token',
  );
});

test('server.use adds a handler for a part of the test', async () => {
  await using interception = new Msw().intercept();
  await assert.rejects(
    fetch('https://api.example.invalid/user'),
    bypassRejected,
  );

  interception.server.use(
    http.get('https://api.example.invalid/user', () =>
      HttpResponse.json({ id: 2 }),
    ),
  );

  const response = await fetch('https://api.example.invalid/user');
  assert.deepEqual(await response.json(), { id: 2 });
});

test('an HTTP request over a Unix socket or a Windows named pipe reaches its server, and requests does not record it, since the interception owns the network and not the IPC of the process', async () => {
  await using directory = await new TemporaryFiles().directory('msw-ipc-');
  const path =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\${basename(directory.path)}`
      : join(directory.path, 'engine.sock');
  await using engine = nodeHttp.createServer((request, response) => {
    response.end(`engine ${String(request.method)} ${String(request.url)}`);
  });
  engine.listen(path);
  await once(engine, 'listening');
  await using interception = new Msw().intercept();

  const response = await new Promise<nodeHttp.IncomingMessage>(
    (resolve, reject) => {
      nodeHttp
        .get({ socketPath: path, path: '/_ping' }, resolve)
        .once('error', reject);
    },
  );

  assert.equal(await text(response), 'engine GET /_ping');
  assert.deepEqual(interception.requests, []);
});

test('a request to a localhost port that no handler answers still rejects with the msw error, since only the origin of the IPC requests passes through', async () => {
  let requests = 0;
  await using local = await new HttpServer((_request, response) => {
    requests += 1;
    response.end('network');
  }).serve(new TcpEndpoint());
  const { port } = new URL(local.origin);
  await using interception = new Msw().intercept();

  await assert.rejects(fetch(`http://localhost:${port}/user`), bypassRejected);

  assert.equal(requests, 0);
  assert.deepEqual(
    interception.requests.map(({ url }) => url),
    [`http://localhost:${port}/user`],
  );
});

test('a Postgres database of the package is acquired and answers a query while an interception is open, so the engine requests of the fixtures pass by the interception', async () => {
  await using _interception = new Msw().intercept();

  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const { rows } = await database.pool().query('SELECT 1 AS one');

  assert.deepEqual(rows, [{ one: 1 }]);
});

test('disposal closes the server, so requests reach the network again', async () => {
  await using local = await new HttpServer((_request, response) => {
    response.end('network');
  }).serve(new TcpEndpoint());
  await using interception = new Msw().intercept(
    http.get(`${local.origin}/answer`, () => HttpResponse.text('intercepted')),
  );
  const intercepted = await fetch(`${local.origin}/answer`);
  assert.equal(await intercepted.text(), 'intercepted');

  await interception.cleanup();

  const response = await fetch(`${local.origin}/answer`);
  assert.equal(await response.text(), 'network');
  assert.equal(interception.requests.length, 1);
});

test('the disposal of one interception leaves another open interception answering, so no request reaches the network', async () => {
  let requests = 0;
  await using local = await new HttpServer((_request, response) => {
    requests += 1;
    response.end('network');
  }).serve(new TcpEndpoint());
  const one = new Msw().intercept(
    http.get(`${local.origin}/answer`, () => HttpResponse.text('one')),
  );
  await using _two = new Msw().intercept(
    http.get(`${local.origin}/answer`, () => HttpResponse.text('two')),
  );

  await one.cleanup();

  const response = await fetch(`${local.origin}/answer`);
  assert.equal(await response.text(), 'two');
  assert.equal(requests, 0);
});

test('while two interceptions are open, a request that only the first one handles gets its answer', async () => {
  await using _one = new Msw().intercept(
    http.get('https://one.example.invalid/user', () =>
      HttpResponse.text('one'),
    ),
  );
  await using _two = new Msw().intercept(
    http.get('https://two.example.invalid/user', () =>
      HttpResponse.text('two'),
    ),
  );

  const one = await fetch('https://one.example.invalid/user');
  const two = await fetch('https://two.example.invalid/user');

  assert.equal(await one.text(), 'one');
  assert.equal(await two.text(), 'two');
});

/** Resolves for every caller once `count` callers have arrived, so two tests act only while both interceptions are open. */
function barrier(count: number) {
  let arrived = 0;
  const all = new Latch();
  return () => {
    arrived += 1;
    if (arrived === count) all.open();
    return all.wait();
  };
}

test(
  'two tests that run at the same time with a handler for the same URL each get the answer of their own handler',
  { concurrency: true },
  async (t) => {
    const bothOpen = barrier(2);

    await Promise.all(
      ['a', 'b'].map((name) =>
        t.test(name, async () => {
          await using _interception = new Msw().intercept(
            http.get('https://api.example.invalid/who', () =>
              HttpResponse.text(name),
            ),
          );
          await bothOpen();

          const response = await fetch('https://api.example.invalid/who');

          assert.equal(await response.text(), name);
        }),
      ),
    );
  },
);

test(
  'two tests that run at the same time each record only their own requests',
  { concurrency: true },
  async (t) => {
    const bothOpen = barrier(2);
    const bothSent = barrier(2);

    await Promise.all(
      ['a', 'b'].map((name) =>
        t.test(name, async () => {
          await using interception = new Msw().intercept(
            http.post(
              'https://api.example.invalid/events',
              () => new HttpResponse(null, { status: 204 }),
            ),
          );
          await bothOpen();

          await fetch('https://api.example.invalid/events', {
            method: 'POST',
            body: name,
          });
          await bothSent();

          assert.deepEqual(
            await Promise.all(
              interception.requests.map((request) => request.text()),
            ),
            [name],
          );
        }),
      ),
    );
  },
);

test(
  'two tests that run at the same time each get the events of their own requests only',
  { concurrency: true },
  async (t) => {
    const bothOpen = barrier(2);
    const bothSent = barrier(2);

    await Promise.all(
      ['a', 'b'].map((name) =>
        t.test(name, async () => {
          await using interception = new Msw().intercept(
            http.get('https://api.example.invalid/who', () =>
              HttpResponse.text(name),
            ),
          );
          const events: { type: string; test: string | null }[] = [];
          interception.server.events.on('*', (event: Event) => {
            events.push({
              type: event.type,
              test:
                'request' in event && event.request instanceof Request
                  ? event.request.headers.get('x-test')
                  : null,
            });
          });
          await bothOpen();

          await (
            await fetch('https://api.example.invalid/who', {
              headers: { 'x-test': name },
            })
          ).text();
          await bothSent();

          assert.ok(
            events.some(({ type }) => type === 'request:start'),
            JSON.stringify(events),
          );
          assert.deepEqual(
            events.filter(({ test }) => test !== name),
            [],
          );
        }),
      ),
    );
  },
);

test(
  'a test that runs beside another gets the msw error for a URL that only the other test handles, and the other test records nothing',
  { concurrency: true },
  async (t) => {
    const bothOpen = barrier(2);
    const bothDone = barrier(2);

    await Promise.all([
      t.test('asks', async () => {
        await using _interception = new Msw().intercept();
        await bothOpen();

        try {
          await assert.rejects(
            fetch('https://other.example.invalid/user'),
            bypassRejected,
          );
        } finally {
          await bothDone();
        }
      }),
      t.test('handles', async () => {
        await using interception = new Msw().intercept(
          http.get('https://other.example.invalid/user', () =>
            HttpResponse.text('other'),
          ),
        );
        await bothOpen();
        await bothDone();

        assert.deepEqual(interception.requests, []);
      }),
    ]);
  },
);

test(
  'when one of two tests that run at the same time closes its interception, its requests reach the network, and the other keeps answering and recording only its own',
  { concurrency: true },
  async (t) => {
    await using local = await new HttpServer((_request, response) => {
      response.end('network');
    }).serve(new TcpEndpoint());
    const bothOpen = barrier(2);
    const closedAndAsked = new Latch();

    await Promise.all([
      t.test('closes', async () => {
        try {
          const interception = new Msw().intercept(
            http.get(`${local.origin}/who`, () => HttpResponse.text('closes')),
          );
          await bothOpen();
          await interception.cleanup();

          const response = await fetch(`${local.origin}/who`);

          assert.equal(await response.text(), 'network');
        } finally {
          closedAndAsked.open();
        }
      }),
      t.test('stays', async () => {
        await using interception = new Msw().intercept(
          http.get(`${local.origin}/who`, () => HttpResponse.text('stays')),
        );
        await bothOpen();
        await closedAndAsked.wait();

        const response = await fetch(`${local.origin}/who`);

        assert.equal(await response.text(), 'stays');
        assert.deepEqual(
          interception.requests.map(({ url }) => url),
          [`${local.origin}/who`],
        );
      }),
    ]);
  },
);

test(
  'a test that opens no interception gets the answer of its own local server while a test that runs beside it has an interception open, and the other test records nothing',
  { concurrency: true },
  async (t) => {
    const bothReady = barrier(2);
    const asked = new Latch();

    await Promise.all([
      t.test('intercepts', async () => {
        await using interception = new Msw().intercept(
          http.get('*/robots.txt', () => HttpResponse.text('intercepted')),
        );
        await bothReady();
        await asked.wait();

        assert.deepEqual(interception.requests, []);
      }),
      t.test('serves', async () => {
        try {
          await using local = await new HttpServer((_request, response) => {
            response.end('local');
          }).serve(new TcpEndpoint());
          await bothReady();

          const response = await fetch(`${local.origin}/robots.txt`);

          assert.equal(await response.text(), 'local');
        } finally {
          asked.open();
        }
      }),
    ]);
  },
);

test(
  'a test that opens no interception gets the answer of a server of its testbed at its published host and port while a test that runs beside it has an interception open, and that test gets the answer of its handler for the same URL and records only its own request, on an SSH engine as on a local one',
  { concurrency: true },
  async (t) => {
    const served = Promise.withResolvers<string>();
    const opened = new Latch();
    const asked = new Latch();
    const released = new Latch();

    await Promise.all([
      t.test('intercepts', async () => {
        try {
          const url = await served.promise;
          await using interception = new Msw().intercept(
            http.get('*/v2/', () => HttpResponse.json({ intercepted: true })),
          );
          opened.open();
          await asked.wait();

          const response = await fetch(url);

          assert.deepEqual(await response.json(), { intercepted: true });
          assert.deepEqual(
            interception.requests.map((request) => request.url),
            [url],
          );
        } finally {
          opened.open();
          released.open();
        }
      }),
      t.test('serves', async () => {
        try {
          await using registry = await new DockerTestbed({
            environment: process.env,
          }).serve(
            { Image: 'registry:2' },
            {
              internalPort: 5000,
              wait: { until: forLogMessage('listening on'), timeout: 60_000 },
            },
          );
          const url = `http://${registry.host}:${registry.port}/v2/`;
          served.resolve(url);
          await opened.wait();

          const response = await fetch(url);

          const body: unknown = await response.json();
          asked.open();
          await released.wait();
          assert.deepEqual(body, {});
        } finally {
          served.reject(new Error('the registry did not start'));
          asked.open();
        }
      }),
    ]);
  },
);

test('a request from a context made before the interception, such as a client started earlier, gets the answer of the open interception, and requests records it', async () => {
  const msw = import.meta.resolve('./msw.ts');

  const run = await new Command(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
    import assert from 'node:assert/strict';
    import { HttpResponse, http } from 'msw';
    import { Msw } from ${JSON.stringify(msw)};

    const start = Promise.withResolvers();
    const answered = start.promise.then(() =>
      fetch('https://api.example.invalid/early'),
    );
    await using interception = new Msw().intercept(
      http.get('https://api.example.invalid/early', () => HttpResponse.text('early')),
    );
    start.resolve();

    assert.equal(await (await answered).text(), 'early');
    assert.deepEqual(
      interception.requests.map(({ url }) => url),
      ['https://api.example.invalid/early'],
    );
    `,
    ],
    { env: process.env, clock: globalThis },
  ).run();
  if (run.exitCode !== 0) throw new ExitError('the child', run);
});

test('disposal waits until fetch has closed each connection that the server closed, so the next test keeps the timers that it fakes', async () => {
  const msw = import.meta.resolve('./msw.ts');

  const run = await new Command(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
    import assert from 'node:assert/strict';
    import { test } from 'node:test';
    import { setImmediate } from 'node:timers/promises';
    import { HttpResponse, http } from 'msw';
    import { Msw } from ${JSON.stringify(msw)};

    const turns = async () => {
      for (let turn = 0; turn < 5; turn += 1) {
        await setImmediate();
      }
    };

    test('a test that fetches under fake timers', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      await using _interception = new Msw().intercept(
        http.get('https://api.example.invalid/user', () => HttpResponse.json({ id: 1 })),
      );
      await (await fetch('https://api.example.invalid/user')).json();
      t.mock.timers.tick(1_000);
      await turns();
    });

    test('the next test fires its own fake timer', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      let fired = false;
      setTimeout(() => {
        fired = true;
      }, 1);
      await turns();
      t.mock.timers.tick(1);
      assert.equal(fired, true);
    });
    `,
    ],
    { env: process.env, clock: globalThis },
  ).run();
  if (run.exitCode !== 0) throw new ExitError('the child', run);
});

test('behind a passthrough, the close of an HttpServer of @zukhruf/net/http settles after fetch has closed each connection that it closed, so the next test keeps the timers that it fakes', async () => {
  const msw = import.meta.resolve('./msw.ts');
  const net = import.meta.resolve('@zukhruf/net');
  const netHttp = import.meta.resolve('@zukhruf/net/http');

  const run = await new Command(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
    import assert from 'node:assert/strict';
    import { test } from 'node:test';
    import { setImmediate } from 'node:timers/promises';
    import { http, passthrough } from 'msw';
    import { TcpEndpoint } from ${JSON.stringify(net)};
    import { HttpServer } from ${JSON.stringify(netHttp)};
    import { Msw } from ${JSON.stringify(msw)};

    setTimeout(() => {
      console.error('the child did not end in 20 s');
      process.exit(124);
    }, 20_000).unref();

    const turns = async () => {
      for (let turn = 0; turn < 5; turn += 1) {
        await setImmediate();
      }
    };

    test('a test that fetches its local server under fake timers', async (t) => {
      await using local = await new HttpServer((_request, response) => {
        response.end('ok');
      }).serve(new TcpEndpoint());
      await using _interception = new Msw().intercept(
        http.all(\`\${local.origin}/*\`, () => passthrough()),
      );
      t.mock.timers.enable({ apis: ['setTimeout'] });
      assert.equal(await (await fetch(local.origin)).text(), 'ok');
      assert.equal(await (await fetch(local.origin)).text(), 'ok');
      t.mock.timers.tick(1_000);
      await turns();
    });

    test('the next test fires its own fake timer', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      let fired = false;
      setTimeout(() => {
        fired = true;
      }, 1);
      await turns();
      t.mock.timers.tick(1);
      assert.equal(fired, true);
    });
    `,
    ],
    { env: process.env, clock: globalThis },
  ).run();
  if (run.exitCode !== 0) throw new ExitError('the child', run);
});

test('disposal settles after a TCP connection that passed through the interceptor and that the client closed', async () => {
  await using echo = createServer((socket) => {
    socket.pipe(socket);
  });
  echo.listen(0, '127.0.0.1');
  await once(echo, 'listening');
  const address = echo.address();
  if (address === null || typeof address === 'string')
    throw new Error('the server has no port');
  const { port } = address;

  {
    await using _interception = new Msw().intercept();
    const client = connect(port, '127.0.0.1');
    await once(client, 'connect');
    client.write('ping');
    const echoed: unknown[] = await once(client, 'data');
    assert.equal(String(echoed[0]), 'ping');
    client.end();
    await once(client, 'close');
  }
});

// A self-signed certificate for 127.0.0.1, valid until 2126, made with
// `openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes
// -days 36500 -subj /CN=localhost -addext subjectAltName=IP:127.0.0.1`.
// Node has no API that makes a certificate.
const key = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgy6C+Rla1gqmpcT3H
VI8DxW8tDWJ8u3i0rxhytjXgFxahRANCAARZUdfXsGy4a1K7rLkaPvYrXn7Gjsbz
YgXWwzvXgn7K8Vpfg2jImJRLPXigMI212e3ebuYcVgioI7PWu9VAE3AO
-----END PRIVATE KEY-----
`;
const cert = `-----BEGIN CERTIFICATE-----
MIIBbzCCARWgAwIBAgIUeDCPsTL/oZISO4iQ9s1boYB95pIwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTEyNDA5NTcyOFoYDzIxMjYxMDMx
MDk1NzI4WjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAARZUdfXsGy4a1K7rLkaPvYrXn7GjsbzYgXWwzvXgn7K8Vpfg2jImJRL
PXigMI212e3ebuYcVgioI7PWu9VAE3AOo0MwQTAdBgNVHQ4EFgQUHMWzXzEuOmlz
sO7V1BstKWQbxeowDwYDVR0TAQH/BAUwAwEB/zAPBgNVHREECDAGhwR/AAABMAoG
CCqGSM49BAMCA0gAMEUCIApiritEi6dsQh6b1XammLNWbvCciZm+ziKjOenxTx9T
AiEAj3H5ASLjhiv/U35TDltyi0LA79aqMqh1S119aVVnVNU=
-----END CERTIFICATE-----
`;

test('disposal settles after a TLS connection that passed through the interceptor and that the client closed', async () => {
  await using echo = tls.createServer({ key, cert }, (socket) => {
    socket.pipe(socket);
  });
  echo.listen(0, '127.0.0.1');
  await once(echo, 'listening');
  const address = echo.address();
  if (address === null || typeof address === 'string')
    throw new Error('the server has no port');
  const { port } = address;

  {
    await using _interception = new Msw().intercept();
    const client = tls.connect({ port, host: '127.0.0.1', ca: cert });
    await once(client, 'secureConnect');
    client.write('ping');
    const echoed: unknown[] = await once(client, 'data');
    assert.equal(String(echoed[0]), 'ping');
    client.end();
    await once(client, 'close');
  }
});
/** Runs `body` in a child process, which fails when it has not ended after `seconds`. */
async function inChild(body: string, seconds = 20): Promise<void> {
  const run = await new Command(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
    import assert from 'node:assert/strict';
    import { once } from 'node:events';
    import { connect, createServer } from 'node:net';
    import { HttpResponse, http, passthrough } from 'msw';

import { TemporaryFiles } from '@zukhruf/fs';
    import { request } from 'undici';
    import { Msw, NetConnectNotAllowedError } from ${JSON.stringify(import.meta.resolve('./msw.ts'))};

    setTimeout(() => {
      console.error('the child did not end in ${seconds} s');
      process.exit(124);
    }, ${seconds * 1000}).unref();

    ${body}
    `,
    ],
    { env: process.env, clock: globalThis },
  ).run();
  if (run.exitCode !== 0) throw new ExitError('the child', run);
}

test('a request of npm undici to a URL that has a handler gets the mock, requests records it, and the server at that URL gets no connection', async () => {
  await inChild(`
    let connections = 0;
    await using local = createServer((socket) => {
      connections += 1;
      socket.end('HTTP/1.1 200 OK\\r\\ncontent-type: application/json\\r\\ncontent-length: 16\\r\\nconnection: close\\r\\n\\r\\n{"id":"network"}', () => socket.destroy());
    });
    local.listen(0, '127.0.0.1');
    await once(local, 'listening');
    const url = 'http://127.0.0.1:' + local.address().port + '/user';
    await using interception = new Msw().intercept(
      http.get(url, () => HttpResponse.json({ id: 1 })),
    );

    const response = await request(url);

    assert.deepEqual(await response.body.json(), { id: 1 });
    assert.deepEqual(interception.requests.map(({ url }) => url), [url]);
    assert.equal(connections, 0);
  `);
});

test('an HTTP request on a raw TCP socket that no handler answers fails with the msw error, and the server gets no connection', async () => {
  await inChild(`
    let connections = 0;
    await using local = createServer((socket) => {
      connections += 1;
      socket.end('HTTP/1.1 200 OK\\r\\ncontent-length: 7\\r\\nconnection: close\\r\\n\\r\\nnetwork');
    });
    local.listen(0, '127.0.0.1');
    await once(local, 'listening');
    const { port } = local.address();
    await using _interception = new Msw().intercept();

    const client = connect(port, '127.0.0.1');
    client.write('GET /user HTTP/1.1\\r\\nhost: 127.0.0.1\\r\\n\\r\\n');
    const [error] = await once(client, 'error');

    assert.match(error.message, /Cannot bypass a request when using the "error" strategy/);
    assert.equal(connections, 0);
  `);
});

const loopbackEngine =
  (await engineAddress()) === '127.0.0.1'
    ? 'the engine publishes on 127.0.0.1, a loopback address, which the guard passes on every port'
    : false;

test(
  'while an interception is open, a connection to the host and port of a dedicated server of the testbed of the process gets through, also from its wait, and a connection to another port of that host, or to its port after its disposal, fails with ERR_IP_BLOCKED, and the disposal names both',
  { skip: loopbackEngine },
  async () => {
    await inChild(
      `
    const { DockerTestbed } = await import(${JSON.stringify(import.meta.resolve('../docker/index.ts'))});
    const { waitFor } = await import(${JSON.stringify(import.meta.resolve('../async/wait-for.ts'))});
    const opened = (port, host) =>
      new Promise((resolve, reject) => {
        const socket = connect(port, host);
        socket.once('connect', () => resolve(socket.destroy()));
        socket.once('error', reject);
      });
    const failure = async (port, host) => {
      const [error] = await once(connect(port, host), 'error');
      return error.code;
    };
    const interception = new Msw().intercept();

    const server = await new DockerTestbed({ environment: process.env }).serve(
      { Image: 'alpine:latest', Cmd: ['sh', '-c', 'while true; do nc -l -p 8080 < /dev/null; done'] },
      {
        internalPort: 8080,
        wait: { until: (service, signal) => waitFor(() => opened(service.port, service.host), { signal }), timeout: 30_000 },
      },
    );
    const { host, port } = server;
    const other = port === 65535 ? port - 1 : port + 1;
    await opened(port, host);
    const toOther = await failure(other, host);
    await server.cleanup();
    const afterDisposal = await failure(port, host);

    assert.equal(toOther, 'ERR_IP_BLOCKED');
    assert.equal(afterDisposal, 'ERR_IP_BLOCKED');
    await assert.rejects(interception.cleanup(), {
      message: \`Disallowed net connect for "\${host}:\${other}", "\${host}:\${port}"\`,
    });
  `,
      90,
    );
  },
);

const noSshEngine = engine.startsWith('ssh://')
  ? false
  : `the engine ${engine} is not an SSH engine, so its client opens no SSH connection to its host`;

test(
  'while an interception is open, the first testbed of a process connects to its SSH engine and starts a Postgres that answers a query, and the disposal of the interception names no connection',
  { skip: noSshEngine },
  async () => {
    await inChild(
      `
    const { Postgres } = await import(${JSON.stringify(import.meta.resolve('../databases/postgres.ts'))});
    const interception = new Msw().intercept();

    const database = await new Postgres({ environment: process.env }).start();
    const { rows } = await database.pool().query('SELECT 1 AS one');
    await database[Symbol.asyncDispose]();

    assert.deepEqual(rows, [{ one: 1 }]);
    await interception.cleanup();
  `,
      120,
    );
  },
);

test('a connection to an address that is not a loopback address fails with ERR_IP_BLOCKED, and the disposal rejects with its host and port', async () => {
  await inChild(`
    const interception = new Msw().intercept(
      http.all('http://192.0.2.1/*', () => passthrough()),
    );

    await assert.rejects(fetch('http://192.0.2.1/user'), (error) => error.cause.code === 'ERR_IP_BLOCKED');

    await assert.rejects(interception.cleanup(), (error) =>
      error instanceof NetConnectNotAllowedError &&
      error.code === 'ENETUNREACH' &&
      error.message === 'Disallowed net connect for "192.0.2.1:80"',
    );
  `);
});

test('while two interceptions are open, a connection to an address that is not a loopback address fails once with ERR_IP_BLOCKED, and the disposal of each interception rejects with its host and port', async () => {
  await inChild(`
    const one = new Msw().intercept();
    const two = new Msw().intercept();

    const client = connect(80, '192.0.2.6');
    const [error] = await once(client, 'error');

    assert.equal(error.code, 'ERR_IP_BLOCKED');
    const refused = (error) =>
      error instanceof NetConnectNotAllowedError &&
      error.message === 'Disallowed net connect for "192.0.2.6:80"';
    await assert.rejects(two.cleanup(), refused);
    await assert.rejects(one.cleanup(), refused);
  `);
});

test('a connection to an address that is not a loopback address, started in the same turn as the disposal or after it, fails with ERR_IP_BLOCKED', async () => {
  await inChild(`
    const interception = new Msw().intercept(
      http.get('https://api.example.invalid/user', () => HttpResponse.json({ id: 1 })),
    );

    const sent = assert.rejects(fetch('http://192.0.2.2/user'), (error) => error.cause.code === 'ERR_IP_BLOCKED');
    await interception.cleanup();
    await sent;
    const later = connect(80, '192.0.2.5');
    const [error] = await once(later, 'error');

    assert.equal(error.code, 'ERR_IP_BLOCKED');
  `);
});

void test.each(
  [
    {
      client: 'fetch',
      send: 'fetch(url).then((response) => response.text())',
    },
    {
      client: 'http.get',
      send: "new Promise((resolve, reject) => { get(url, (response) => { resolve(text(response)); }).once('error', reject); })",
    },
  ],
  ({ client, send }) =>
    test(`a request of ${client} to a loopback server, started in the same turn as the disposal of the last open interception, gets the answer of the server`, async () => {
      await inChild(`
    const { get } = await import('node:http');
    const { text } = await import('node:stream/consumers');
    const { TcpEndpoint } = await import(${JSON.stringify(import.meta.resolve('@zukhruf/net'))});
    const { HttpServer } = await import(${JSON.stringify(import.meta.resolve('@zukhruf/net/http'))});
    await using local = await new HttpServer((request, response) => {
      response.end('local ' + request.url);
    }).serve(new TcpEndpoint());
    const url = local.origin + '/health';
    const interception = new Msw().intercept(
      http.all(local.origin + '/*', () => passthrough()),
    );

    const sent = ${send};
    await interception.cleanup();

    assert.equal(await sent, 'local /health');
  `);
    }),
);

test('a request started while the disposal of the last open interception waits for a connect gets the answer of the server', async () => {
  await inChild(`
    const { get } = await import('node:http');
    const { text } = await import('node:stream/consumers');
    const { TcpEndpoint } = await import(${JSON.stringify(import.meta.resolve('@zukhruf/net'))});
    const { HttpServer } = await import(${JSON.stringify(import.meta.resolve('@zukhruf/net/http'))});
    await using local = await new HttpServer((request, response) => {
      response.end('local ' + request.url);
    }).serve(new TcpEndpoint());
    const interception = new Msw().intercept(
      http.all(local.origin + '/*', () => passthrough()),
    );
    const during = Promise.withResolvers();
    const before = new Promise((resolve, reject) => {
      get(local.origin + '/before', (response) => { resolve(text(response)); })
        .once('socket', (socket) => {
          socket.once('connect', () => {
            during.resolve(fetch(local.origin + '/during').then((response) => response.text()));
          });
        })
        .once('error', reject);
    });

    await interception.cleanup();

    assert.deepEqual(await Promise.all([before, during.promise]), ['local /before', 'local /during']);
  `);
});

test('an interception opened while the disposal of the last one waits for a connect keeps the network intercepted, so its handler answers', async () => {
  await inChild(`
    const { TcpEndpoint } = await import(${JSON.stringify(import.meta.resolve('@zukhruf/net'))});
    const { HttpServer } = await import(${JSON.stringify(import.meta.resolve('@zukhruf/net/http'))});
    await using local = await new HttpServer((request, response) => {
      response.end('local ' + request.url);
    }).serve(new TcpEndpoint());
    const first = new Msw().intercept(
      http.all(local.origin + '/*', () => passthrough()),
    );
    const sent = fetch(local.origin + '/health').then((response) => response.text());
    const closed = first.cleanup();

    await using _second = new Msw().intercept(
      http.get('https://api.example.invalid/user', () => HttpResponse.json({ id: 1 })),
    );
    await closed;
    const response = await fetch('https://api.example.invalid/user');

    assert.deepEqual(await response.json(), { id: 1 });
    assert.equal(await sent, 'local /health');
  `);
});

test('two disposals that wait for the same connect both settle, and the request gets the answer of the server', async () => {
  await inChild(`
    const { TcpEndpoint } = await import(${JSON.stringify(import.meta.resolve('@zukhruf/net'))});
    const { HttpServer } = await import(${JSON.stringify(import.meta.resolve('@zukhruf/net/http'))});
    await using local = await new HttpServer((request, response) => {
      response.end('local ' + request.url);
    }).serve(new TcpEndpoint());
    const first = new Msw().intercept(
      http.all(local.origin + '/*', () => passthrough()),
    );
    const sent = fetch(local.origin + '/health').then((response) => response.text());
    const closed = first.cleanup();

    const second = new Msw().intercept();
    await Promise.all([closed, second.cleanup()]);

    assert.equal(await sent, 'local /health');
  `);
});

// The disposal waits for the held connect of its own test, whose lookup the
// test releases, so the other connection ends during the wait by construction.
void test.each(
  [
    {
      name: 'that its client ends while the disposal waits',
      before: '',
      during: "client.end(); await once(client, 'close');",
    },
    {
      name: 'that its server ends while the disposal waits',
      before: '',
      during: "peer.end(); await once(client, 'close');",
    },
    {
      name: 'that its client ends while the disposal waits and another interception, which stays open, has opened',
      before: '',
      during:
        "await using _other = new Msw().intercept(); client.end(); await once(client, 'close');",
    },
    {
      name: 'that its client ended before the disposal',
      before: "client.end(); await once(client, 'close');",
      during: '',
    },
    {
      name: 'that stays open',
      before: '',
      during: '',
    },
  ],
  ({ name, before, during }) =>
    test(`the disposal of the last open interception settles beside a TCP connection that passed through the interceptor and ${name}`, async () => {
      await inChild(`
    await using echo = createServer((socket) => { socket.pipe(socket); });
    echo.listen(0, '127.0.0.1');
    await once(echo, 'listening');
    const { port } = echo.address();
    const interception = new Msw().intercept();
    const accepted = once(echo, 'connection');
    const client = connect(port, '127.0.0.1');
    client.write('ping');
    await once(client, 'data');
    const [peer] = await accepted;
    const asked = Promise.withResolvers();
    const held = connect({
      port,
      host: 'held.example.invalid',
      lookup: (_host, options, callback) => {
        asked.resolve(() => {
          if (options.all) callback(null, [{ address: '127.0.0.1', family: 4 }]);
          else callback(null, '127.0.0.1', 4);
        });
      },
    });
    held.write('ping');
    const release = await asked.promise;
    ${before}

    const closed = interception.cleanup();
    ${during}
    release();
    await closed;

    client.destroy();
    held.destroy();
  `);
    }),
);

test('two disposals that wait for the same connect both settle only after the client socket that the disable of the network destroyed has emitted close', async () => {
  await inChild(`
    await using echo = createServer((socket) => { socket.pipe(socket); });
    echo.listen(0, '127.0.0.1');
    await once(echo, 'listening');
    const { port } = echo.address();
    const first = new Msw().intercept();
    const asked = Promise.withResolvers();
    const held = connect({
      port,
      host: 'held.example.invalid',
      lookup: (_host, options, callback) => {
        asked.resolve(() => {
          if (options.all) callback(null, [{ address: '127.0.0.1', family: 4 }]);
          else callback(null, '127.0.0.1', 4);
        });
      },
    });
    held.write('ping');
    const release = await asked.promise;
    const idle = connect(port, '127.0.0.1');
    await once(idle, 'connect');
    let idleClosed = false;
    idle.once('close', () => { idleClosed = true; });

    const closedAtEnd = async (interception) => {
      await interception.cleanup();
      return idleClosed;
    };
    const firstEnd = closedAtEnd(first);
    const secondEnd = closedAtEnd(new Msw().intercept());
    release();
    const closed = await Promise.all([firstEnd, secondEnd]);
    held.destroy();

    assert.deepEqual(closed, [true, true]);
  `);
});

test('a disposal settles after an earlier disposal that destroyed a connected client socket', async () => {
  await inChild(`
    await using echo = createServer((socket) => { socket.pipe(socket); });
    echo.listen(0, '127.0.0.1');
    await once(echo, 'listening');
    const interception = new Msw().intercept();
    const idle = connect(echo.address().port, '127.0.0.1');
    await once(idle, 'connect');
    await interception.cleanup();
    assert.equal(idle.destroyed, true);

    await new Msw().intercept().cleanup();
  `);
});

test('a raw TCP socket to an address that is not a loopback address and that reads first fails with ERR_IP_BLOCKED, and the disposal names it', async () => {
  await inChild(`
    const interception = new Msw().intercept();

    const client = connect(5432, '192.0.2.3');
    const [error] = await once(client, 'error');

    assert.equal(error.code, 'ERR_IP_BLOCKED');
    await assert.rejects(interception.cleanup(), { message: 'Disallowed net connect for "192.0.2.3:5432"' });
  `);
});

test('a request that the interceptor cannot parse, to an address that is not a loopback address, fails with ERR_IP_BLOCKED, and the disposal names it', async () => {
  await inChild(`
    const interception = new Msw().intercept();

    const client = connect(80, '192.0.2.4');
    client.write('NOT HTTP\\r\\n\\r\\n');
    const [error] = await once(client, 'error');

    assert.equal(error.code, 'ERR_IP_BLOCKED');
    await assert.rejects(interception.cleanup(), { message: 'Disallowed net connect for "192.0.2.4:80"' });
  `);
});
