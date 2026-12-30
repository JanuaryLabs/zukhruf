# Recipe: Stand in for an HTTP API with a local server

**Use case.** The code under test calls an HTTP API of another system: a model provider, an OpenTelemetry collector, the server of a generated SDK. A test that calls the real API needs the network and a key, and it cannot make the API fail on purpose. An `HttpServer` serves a real HTTP server on `127.0.0.1` for one test. The test gives the origin of the serving to the code under test, answers each request with a request listener of `node:http`, and records what the code sent. Tests in sdk-it (`packages/command/src/lib/command.test.ts`), finetuning (`apps/finetuning/src/teacher.test.ts`) and text2sql (`apps/authx/backend/src/cors.integration.test.ts`) use it in this way (backlog #6078).

**What you need.** Code under test that takes the origin of the API as an input, `HttpServer` from `@zukhruf/net/http`, and `TcpEndpoint` from `@zukhruf/net`.

## The steps

1. Give the origin of the API to the code under test as a parameter. Do not set it in `process.env` ([testing ADR 0009](https://github.com/JanuaryLabs/zukhruf/blob/705926f4d0c1f793cd61012de3be677f74182dcb/packages/testing/docs/adr/0009-a-test-never-changes-the-environment-of-its-process.md)).
2. In the test, serve a server with `await using api = await new HttpServer(handler).serve(new TcpEndpoint())`. The serving resolves when it listens.
3. In the handler, record the request, then answer it as the API does: a status, headers and a body.
4. Give `api.origin` to the code under test, then assert on its result and on the recorded requests.

## The program

The code under test reads an exchange rate from an API. One test answers with a rate and checks the request that the client sent. The other test answers `503` and checks that the client fails.

```ts title="rates.test.ts"
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { TcpEndpoint } from '@zukhruf/net';
import { HttpServer } from '@zukhruf/net/http';

// The code under test: a client of an exchange-rate API. It takes the origin
// of the API as an input, so a test can give it the origin of a stand-in.
async function rate(origin: string, from: string, to: string) {
  const response = await fetch(`${origin}/rates?from=${from}&to=${to}`, {
    headers: { authorization: 'Bearer test-key' },
  });
  if (!response.ok) throw new Error(`rates API answered ${response.status}`);
  const body = (await response.json()) as { rate: number };
  return body.rate;
}

test('reads the rate from the API', async () => {
  const requests: { url?: string; authorization?: string }[] = [];
  await using api = await new HttpServer((request, response) => {
    requests.push({
      url: request.url,
      authorization: request.headers.authorization,
    });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ rate: 1.08 }));
  }).serve(new TcpEndpoint());

  assert.equal(await rate(api.origin, 'EUR', 'USD'), 1.08);
  assert.deepEqual(requests, [
    { url: '/rates?from=EUR&to=USD', authorization: 'Bearer test-key' },
  ]);
  console.log(`stand-in at ${new URL(api.origin).hostname}, saw`, requests);
});

test('fails when the API is unavailable', async () => {
  await using api = await new HttpServer((_request, response) => {
    response.writeHead(503).end();
  }).serve(new TcpEndpoint());

  await assert.rejects(rate(api.origin, 'EUR', 'USD'), {
    message: 'rates API answered 503',
  });
});
```

Output of `node --conditions=@zukhruf/source rates.test.ts` on Node.js v26.13.1 (the durations change from run to run):

```
stand-in at 127.0.0.1, saw [ { url: '/rates?from=EUR&to=USD', authorization: 'Bearer test-key' } ]
✔ reads the rate from the API (18.637375ms)
✔ fails when the API is unavailable (1.970583ms)
ℹ tests 2
ℹ suites 0
ℹ pass 2
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 24.047167
```

## Why it works

- `TcpEndpoint` listens on port `0` of `127.0.0.1`, so the system gives each serving a free port, and two tests that run at the same time get two servings. The origin holds that port (`src/tcp-endpoint.ts`; `src/server.test.ts`: "a TcpEndpoint listens on a free port of 127.0.0.1, and a client connects to its address"; `src/http/http-server.test.ts`: "an HTTP serving on a TcpEndpoint answers at its origin, http://127.0.0.1:<port>").
- The client sends a real request over a real socket. Thus the test checks the URL, the headers and the body that the code under test builds, and the code reads a real response with its status.
- `await using` closes the serving when the test ends, also when an assertion fails. The close destroys each accepted socket, also the socket of a response that is not finished, and waits for its `close` ("close destroys the connection of an unfinished response and resolves"). Then it waits until `fetch` has closed each connection that the serving closed, so the timers of `fetch` are cleared before the next test fakes them ("close waits until fetch has closed each connection that the serving closed, so the next test keeps the timers that it fakes"; [ADR 0006](../adr/0006-the-http-view-is-a-server-whose-handler-gives-each-socket-to-an-http-server.md)).

## Things to know

- **The serving listens only on the IPv4 loopback address by default.** A client that resolves `localhost` to `::1` does not reach it. Give the client `api.origin`, which names `127.0.0.1`. A serving on `::1` needs `new TcpEndpoint({ host: '::1' })` ([Listen on a free port](../../README.md#listen-on-a-free-port)).
- **The handler is a request listener of `node:http`.** To serve the fetch handler of a web framework, pass its bridge: `getRequestListener` of `@hono/node-server`, or `toNodeHandler` of `better-auth/node` ([ADR 0006](../adr/0006-the-http-view-is-a-server-whose-handler-gives-each-socket-to-an-http-server.md)).
- **A handler that throws or rejects fails the test process.** The serving sends no answer for it. A broken stand-in then does not look like a network error of the API (`src/http/http-server.test.ts`: "a rejected async handler fails its process with its own error").
- **A handler that needs the origin reads a `const` that the test declares after the serve.** No request arrives before the test gives the origin to a client. When the handler is a generic call whose callback reads that `const`, such as `getRequestListener` of hono, TypeScript cannot infer the type of the serving (TS7022): annotate it as `HttpServing<SocketAddress>` (backlog #6078, text2sql `mcp.test.ts`).
- **Each test serves its own server.** A module that reads the origin from a global when it loads is not supported: a test never changes a global ([testing ADR 0009](https://github.com/JanuaryLabs/zukhruf/blob/705926f4d0c1f793cd61012de3be677f74182dcb/packages/testing/docs/adr/0009-a-test-never-changes-the-environment-of-its-process.md)).
- **When the code under test calls the API in the test process, an interception can also answer it.** An interception of `@testrig/msw` runs in the test process, fails each request that no handler answers, and records each request. To reach a serving while an interception is open, give the interception a passthrough handler for its origin ([Intercepted requests](https://github.com/ezzabuzaid/testrig#readme)). A serving also answers a client in another process: the text2sql test gives the origin to a child process that it starts (`src/http/http-server.test.ts`: "close settles while a client in another process holds its connection open"). An interception also answers a child process that loads `interception.preload` with `--import`, also when the child calls the real origin of the API ([Intercept the requests of a child process](https://github.com/ezzabuzaid/testrig#readme)).
