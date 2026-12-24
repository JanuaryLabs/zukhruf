import assert from 'node:assert/strict';

import { HttpResponse, http, passthrough } from 'msw';

import { Latch } from '@zukhruf/async';
import { TcpEndpoint } from '@zukhruf/net';
import { HttpServer } from '@zukhruf/net/http';
import { test } from '@zukhruf/parameterized-test';
import { Command, ExitError } from '@zukhruf/process';

import { Msw } from './msw.ts';

/**
 * Runs `code` as an ES module in a Node.js child process that loads the
 * preload with `--import`, and gives the value that `code` gives to
 * `print()`. In `code`, `failure(send)` gives `'answered'` or the name and
 * the message of the error of `send()`, `https` is `node:https` and
 * `request` is `request` of undici. The child has no `process.exit()`: it
 * ends by itself, or it fails after 20 s.
 */
async function child(preload: URL, code: string): Promise<unknown> {
  const run = await new Command(
    process.execPath,
    [
      '--import',
      preload.href,
      '--input-type=module',
      '--eval',
      `
    import https from 'node:https';
    import { request } from 'undici';

    setTimeout(() => {
      console.error('the child did not end in 20 s');
      process.exit(124);
    }, 20_000).unref();
    let printed;
    const print = (value) => {
      printed = value;
    };
    const failure = (send) =>
      send().then(
        () => 'answered',
        (error) => ({ name: error.name, message: error.message }),
      );

    ${code}

    console.log(JSON.stringify(printed ?? null));
    `,
    ],
    { env: process.env, clock: globalThis },
  ).run();
  if (run.exitCode !== 0) throw new ExitError('the child', run);
  return JSON.parse(run.stdout);
}

test('a request of the child that no handler answers fails in the child with a network error, its server gets no request, and the interception records it as unhandled', async () => {
  const reached: string[] = [];
  await using local = await new HttpServer((request, response) => {
    reached.push(request.url ?? '');
    response.end('local');
  }).serve(new TcpEndpoint());
  await using interception = new Msw().intercept(
    http.get('https://api.example.invalid/user', () =>
      HttpResponse.json({ id: 1 }),
    ),
  );
  const unhandled: string[] = [];
  interception.server.events.on('request:unhandled', (event: Event) => {
    if ('request' in event && event.request instanceof Request)
      unhandled.push(event.request.url);
  });

  const printed = await child(
    interception.preload,
    `print(await failure(() => fetch('${local.origin}/unknown')));`,
  );

  assert.deepEqual(printed, { name: 'TypeError', message: 'fetch failed' });
  assert.deepEqual(reached, []);
  assert.deepEqual(unhandled, [`${local.origin}/unknown`]);
  assert.deepEqual(
    interception.requests.map(({ url }) => url),
    [`${local.origin}/unknown`],
  );
});

test('a request that no handler answers fails with a network error also in a child that replaces the global Response class, as @hono/node-server does', async () => {
  await using interception = new Msw().intercept();

  const printed = await child(
    interception.preload,
    `
    // @hono/node-server 2.1.5 binds its own Response class, whose prototype extends the native one, to the global.
    Object.defineProperty(globalThis, 'Response', {
      value: class Response extends globalThis.Response {},
    });
    print(await failure(() => fetch('https://api.example.invalid/unknown')));
    `,
  );

  assert.deepEqual(printed, { name: 'TypeError', message: 'fetch failed' });
});

test('a child that aborts a request whose handler never answers gets the abort, the handler gets the abort in its request signal, and the child ends', async () => {
  const held = new Latch();
  const aborted = new Latch();
  await using interception = new Msw().intercept(
    http.get('https://api.example.invalid/held', ({ request }) => {
      request.signal.addEventListener('abort', () => aborted.open());
      held.open();
      return new Promise<never>(() => {});
    }),
    http.get('https://api.example.invalid/held-started', async () => {
      await held.wait();
      return new HttpResponse(null, { status: 204 });
    }),
  );

  const printed = await child(
    interception.preload,
    `
    const controller = new AbortController();
    const sent = failure(() => fetch('https://api.example.invalid/held', { signal: controller.signal }));
    await fetch('https://api.example.invalid/held-started');
    controller.abort();
    print(await sent);
    `,
  );
  await aborted.wait();

  assert.deepEqual(printed, {
    name: 'AbortError',
    message: 'This operation was aborted',
  });
});

test('a WebSocket connection of the child gets an error and then closes', async () => {
  await using interception = new Msw().intercept();

  const printed = await child(
    interception.preload,
    `
    const events = [];
    const socket = new WebSocket('wss://api.example.invalid/socket');
    await new Promise((resolve) => {
      socket.addEventListener('open', () => events.push('open'));
      socket.addEventListener('error', () => events.push('error'));
      socket.addEventListener('close', ({ code }) => {
        events.push(\`close \${code}\`);
        resolve();
      });
    });
    print(events);
    `,
  );

  assert.deepEqual(printed, ['error', 'close 1011']);
});

test('a child whose preload URL has another token gets a network error for a request that a handler answers, and the interception records no request', async () => {
  await using interception = new Msw().intercept(
    http.get('https://api.example.invalid/user', () =>
      HttpResponse.json({ id: 1 }),
    ),
  );
  const forged = new URL(interception.preload);
  forged.searchParams.set('token', 'another-token');

  const printed = await child(
    forged,
    `print(await failure(() => fetch('https://api.example.invalid/user')));`,
  );

  assert.deepEqual(printed, { name: 'TypeError', message: 'fetch failed' });
  assert.deepEqual(interception.requests, []);
});

test('while two interceptions are open, each with its own child, only the handlers of its own interception answer a child, and each records only the requests of its own child', async () => {
  await using first = new Msw().intercept(
    http.get('https://api.example.invalid/first', () =>
      HttpResponse.text('first'),
    ),
  );
  await using second = new Msw().intercept(
    http.get('https://api.example.invalid/second', () =>
      HttpResponse.text('second'),
    ),
  );
  const code = `
    const text = async (path) => {
      try {
        return await (await fetch('https://api.example.invalid/' + path)).text();
      } catch (error) {
        return error.message;
      }
    };
    print([await text('first'), await text('second')]);
  `;

  const [ofFirst, ofSecond] = await Promise.all([
    child(first.preload, code),
    child(second.preload, code),
  ]);

  assert.deepEqual(ofFirst, ['first', 'fetch failed']);
  assert.deepEqual(ofSecond, ['fetch failed', 'second']);
  assert.deepEqual(
    first.requests.map(({ url }) => url),
    ['https://api.example.invalid/first', 'https://api.example.invalid/second'],
  );
  assert.deepEqual(
    second.requests.map(({ url }) => url),
    ['https://api.example.invalid/first', 'https://api.example.invalid/second'],
  );
});

test('after the disposal of the interception, the next request of a child that it answered before fails with a network error', async () => {
  await using interception = new Msw().intercept(
    http.get('https://api.example.invalid/user', () =>
      HttpResponse.json({ id: 1 }),
    ),
  );
  const second = new Latch();
  interception.server.events.on('request:start', () => {
    if (interception.requests.length === 2) second.open();
  });
  const disposed = second.wait().then(() => interception.cleanup());

  const printed = await child(
    interception.preload,
    `
    const first = await (await fetch('https://api.example.invalid/user')).json();
    let after = 'answered';
    for (let attempt = 0; attempt < 200 && after === 'answered'; attempt += 1) {
      after = await failure(() => fetch('https://api.example.invalid/user'));
    }
    print({ first, after });
    `,
  );
  await disposed;

  assert.deepEqual(printed, {
    first: { id: 1 },
    after: { name: 'TypeError', message: 'fetch failed' },
  });
});

test('the disposal of the interception settles while a response still streams to the child, and the body of the child ends, so the child ends', async () => {
  const received = new Latch();
  await using interception = new Msw().intercept(
    http.post('https://api.example.invalid/ack', () => {
      received.open();
      return new HttpResponse(null, { status: 204 });
    }),
    http.get(
      'https://api.example.invalid/events',
      () =>
        new HttpResponse(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('data: first\n\n'));
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    ),
  );
  const disposed = received.wait().then(() => interception.cleanup());

  const printed = await child(
    interception.preload,
    `
    const response = await fetch('https://api.example.invalid/events');
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    const first = (await reader.read()).value;
    await failure(() => fetch('https://api.example.invalid/ack', { method: 'POST' }));
    await failure(async () => {
      while (!(await reader.read()).done);
    });
    print({ first });
    `,
  );
  await disposed;

  assert.deepEqual(printed, { first: 'data: first\n\n' });
});

test('a streamed answer reaches the child in parts: the child reads the first event before the handler writes the second', async () => {
  const encoder = new TextEncoder();
  const acknowledged = new Latch();
  const written: string[] = [];
  await using interception = new Msw().intercept(
    http.post('https://api.example.invalid/ack', () => {
      written.push('ack');
      acknowledged.open();
      return new HttpResponse(null, { status: 204 });
    }),
    http.get(
      'https://api.example.invalid/events',
      () =>
        new HttpResponse(
          new ReadableStream({
            async start(controller) {
              written.push('first');
              controller.enqueue(encoder.encode('data: first\n\n'));
              // The child reads a buffered answer only at its end, so it never acknowledges, and its time limit fails it.
              await acknowledged.wait();
              written.push('second');
              controller.enqueue(encoder.encode('data: second\n\n'));
              controller.close();
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    ),
  );

  const printed = await child(
    interception.preload,
    `
    const response = await fetch('https://api.example.invalid/events');
    const parts = [];
    for await (const part of response.body.pipeThrough(new TextDecoderStream())) {
      parts.push(part);
      await fetch('https://api.example.invalid/ack', { method: 'POST' });
    }
    print({ type: response.headers.get('content-type'), parts });
    `,
  );

  assert.deepEqual(printed, {
    type: 'text/event-stream',
    parts: ['data: first\n\n', 'data: second\n\n'],
  });
  assert.deepEqual(written, ['first', 'ack', 'second', 'ack']);
});

void test.each(
  [
    {
      client: 'fetch',
      code: `
      const response = await fetch('https://api.example.invalid/user');
      print({ status: response.status, body: await response.text() });
      `,
    },
    {
      client: 'https.get of node:https',
      code: `
      const answer = await new Promise((resolve, reject) => {
        https
          .get('https://api.example.invalid/user', (response) => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', (part) => (body += part));
            response.on('end', () => resolve({ status: response.statusCode, body }));
            response.on('error', reject);
          })
          .on('error', reject);
      });
      print(answer);
      `,
    },
    {
      client: 'request of undici',
      code: `
      const { statusCode, body } = await request('https://api.example.invalid/user');
      print({ status: statusCode, body: await body.text() });
      `,
    },
  ],
  ({ client, code }) =>
    test(`a request of ${client} in the child gets the answer of the handler`, async () => {
      await using interception = new Msw().intercept(
        http.get('https://api.example.invalid/user', () =>
          HttpResponse.json({ id: 1 }),
        ),
      );

      const printed = await child(interception.preload, code);

      assert.deepEqual(printed, { status: 200, body: '{"id":1}' });
      assert.deepEqual(
        interception.requests.map(({ method, url }) => `${method} ${url}`),
        ['GET https://api.example.invalid/user'],
      );
    }),
);

test('the JSON body of a POST of the child reaches the handler', async () => {
  await using interception = new Msw().intercept(
    http.post('https://api.example.invalid/echo', async ({ request }) =>
      HttpResponse.json({ echoed: await request.json() }),
    ),
  );

  const printed = await child(
    interception.preload,
    `
    const response = await fetch('https://api.example.invalid/echo', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ask: 'echo' }),
    });
    print(await response.json());
    `,
  );

  assert.deepEqual(printed, { echoed: { ask: 'echo' } });
});

test('a 204 answer of the handler reaches the child with no body', async () => {
  await using interception = new Msw().intercept(
    http.delete(
      'https://api.example.invalid/user',
      () => new HttpResponse(null, { status: 204 }),
    ),
  );

  const printed = await child(
    interception.preload,
    `
    const response = await fetch('https://api.example.invalid/user', { method: 'DELETE' });
    print({ status: response.status, body: await response.text() });
    `,
  );

  assert.deepEqual(printed, { status: 204, body: '' });
});

test('requests holds a clone of each request of the child in the order of arrival, with its headers and a body to read', async () => {
  await using interception = new Msw().intercept(
    http.get('https://api.example.invalid/user', () =>
      HttpResponse.json({ id: 1 }),
    ),
    http.post('https://api.example.invalid/events', async ({ request }) => {
      await request.text();
      return new HttpResponse(null, { status: 204 });
    }),
  );

  await child(
    interception.preload,
    `
    await fetch('https://api.example.invalid/user', { headers: { authorization: 'Bearer token' } });
    await fetch('https://api.example.invalid/events', { method: 'POST', body: 'second' });
    `,
  );

  assert.deepEqual(
    interception.requests.map(({ method, url }) => `${method} ${url}`),
    [
      'GET https://api.example.invalid/user',
      'POST https://api.example.invalid/events',
    ],
  );
  assert.deepEqual(
    await Promise.all(interception.requests.map((request) => request.text())),
    ['', 'second'],
  );
  assert.equal(
    interception.requests.at(0)?.headers.get('authorization'),
    'Bearer token',
  );
});

test('a passthrough handler for the origin of a local server sends the request of the child to that server', async () => {
  await using local = await new HttpServer((request, response) => {
    response.end(`local ${String(request.method)} ${String(request.url)}`);
  }).serve(new TcpEndpoint());
  await using interception = new Msw().intercept(
    http.all(`${local.origin}/*`, () => passthrough()),
  );

  const printed = await child(
    interception.preload,
    `print(await (await fetch('${local.origin}/health')).text());`,
  );

  assert.equal(printed, 'local GET /health');
});
