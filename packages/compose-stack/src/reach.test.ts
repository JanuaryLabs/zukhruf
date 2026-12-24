import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { test } from 'node:test';

import { ComposeStack } from './index.ts';
import { app } from './testing/app.ts';
import { type Echoed, echoServer } from './testing/echo-server.ts';
import { ECHO_CONFIGS, echoService } from './testing/echo-service.ts';
import { engine } from './testing/engine.ts';
import { outsider } from './testing/outsider.ts';
import {
  connectThrough,
  getThrough,
  openThrough,
} from './testing/through-proxy.ts';

function isEchoed(value: unknown): value is Echoed {
  return (
    typeof value === 'object' &&
    value !== null &&
    'name' in value &&
    typeof value.name === 'string' &&
    'method' in value &&
    typeof value.method === 'string' &&
    'url' in value &&
    typeof value.url === 'string' &&
    'headers' in value &&
    Array.isArray(value.headers) &&
    value.headers.every((each) => typeof each === 'string') &&
    'body' in value &&
    typeof value.body === 'string'
  );
}

function echoed(body: string): Echoed {
  const value: unknown = JSON.parse(body);
  if (!isEchoed(value))
    throw new Error(`No answer of the echo server: ${body}`);
  return value;
}

/** The values of a header, as the service got them. */
function header({ headers }: Echoed, name: string) {
  return headers.filter(
    (_value, index) =>
      index % 2 === 1 && headers[index - 1]?.toLowerCase() === name,
  );
}

/** Without what differs between two calls to two hosts: the name of the host, the random boundary of a form, and `sec-fetch-mode`, which Node sends only to a host that it trusts, such as 127.0.0.1. */
function comparable({ headers, body, ...rest }: Echoed, host: string) {
  const [, boundary] = /boundary=(\S+)/.exec(headers.join('\n')) ?? [];
  const plain = (value: string) =>
    value.replaceAll(boundary ?? host, 'BOUNDARY').replace(host, 'HOST');
  const trusted = headers.indexOf('sec-fetch-mode');
  return {
    ...rest,
    headers: (trusted === -1 ? headers : headers.toSpliced(trusted, 2)).map(
      plain,
    ),
    body: plain(body),
  };
}

// One stack for all claims that only read it, because each start costs seconds.
test('what a client outside the stack reaches', async (t) => {
  await using scene = await engine(t.signal);
  await using shop = await app({
    services: {
      // It listens on 9090 and 5353 too. The other service publishes 9090, and 5353 is published for udp only.
      echo: {
        ...echoService([80, 9090, 5353, 8080]),
        ports: ['80', '127.0.0.1:4100:8080', '5353/udp'],
      },
      'issuer.localhost': { ...echoService([9090]), ports: ['9090'] },
      Capital: { ...echoService([8080]), ports: ['8080'] },
      internal: echoService([8080]),
    },
    configs: ECHO_CONFIGS,
  });
  await using stack = await new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: 'shop',
    files: [shop.file],
  }).start({ logDirectory: shop.logDirectory }, { signal: t.signal });

  await t.test(
    'fetch reaches a published port by the name of the service, also with a dot, with a capital and with no port in the URL',
    async () => {
      const urls = [
        'http://echo:8080/',
        'http://echo/',
        'http://ECHO:8080/',
        'http://issuer.localhost:9090/',
        'http://Capital:8080/',
      ];
      const answers: unknown[] = [];
      for (const url of urls) {
        const response = await stack.fetch(new URL(url));
        const host = header(echoed(await response.text()), 'host');
        answers.push({ url, status: response.status, host });
      }

      assert.deepEqual(
        answers,
        urls.map((url) => ({ url, status: 200, host: [new URL(url).host] })),
      );
    },
  );

  await t.test(
    'fetch sends what the fetch of the platform sends to a server with no proxy between, and gives a Response of the platform',
    async () => {
      // Arrange
      const server = echoServer().listen(0, '127.0.0.1');
      try {
        await once(server, 'listening');
        const address = server.address();
        if (address === null || typeof address === 'string')
          throw new Error('the server has no port');
        const direct = `127.0.0.1:${address.port}`;
        const form = new FormData();
        form.set('field', 'value');
        form.set('file', new Blob(['content']), 'file.txt');
        const calls = [
          (send: typeof fetch, host: string) =>
            send(`http://${host}/text`, {
              headers: {
                'x-forwarded-for': '192.0.2.9',
                te: 'trailers',
                'cache-control': 'no-transform',
              },
            }),
          (send: typeof fetch, host: string) =>
            send(
              new Request(`http://${host}/request`, {
                method: 'PUT',
                body: 'sent',
                headers: { 'x-own': 'yes' },
              }),
            ),
          (send: typeof fetch, host: string) =>
            send(
              `http://${host}/init`,
              new Request('http://elsewhere.invalid/', {
                method: 'PUT',
                body: 'sent',
                headers: { 'x-own': 'yes' },
              }),
            ),
          (send: typeof fetch, host: string) =>
            send(`http://${host}/form`, { method: 'POST', body: form }),
        ];
        const sent: unknown[] = [];
        const expected: unknown[] = [];
        for (const call of calls) {
          // Act
          const response = await call(stack.fetch, 'echo:8080');
          const platform = await call(fetch, direct);
          sent.push({
            isResponse: response instanceof Response,
            request: comparable(echoed(await response.text()), 'echo:8080'),
          });
          expected.push({
            isResponse: true,
            request: comparable(echoed(await platform.text()), direct),
          });
        }

        // Assert
        assert.deepEqual(sent, expected);
      } finally {
        server.close();
        server.closeAllConnections();
      }
    },
  );

  await t.test(
    'proxy in absolute form: the service gets its Host and each header as sent, no Via, and no Cache-Control but the one of the client',
    async (t) => {
      const plain = await getThrough(
        stack.proxy,
        'http://echo:8080/plain?a=b',
        t.signal,
        { 'x-forwarded-for': '192.0.2.7' },
      );
      const cached = await getThrough(
        stack.proxy,
        'http://issuer.localhost:9090/',
        t.signal,
        { 'cache-control': 'no-transform' },
      );

      assert.equal(plain.status, 200, plain.body);
      const sent = echoed(plain.body);
      assert.equal(sent.url, '/plain?a=b');
      assert.deepEqual(header(sent, 'host'), ['echo:8080']);
      assert.deepEqual(header(sent, 'x-forwarded-for'), ['192.0.2.7']);
      assert.deepEqual(header(sent, 'via'), []);
      assert.deepEqual(header(sent, 'cache-control'), []);
      assert.equal(cached.status, 200, cached.body);
      assert.deepEqual(header(echoed(cached.body), 'host'), [
        'issuer.localhost:9090',
      ]);
      assert.deepEqual(header(echoed(cached.body), 'cache-control'), [
        'no-transform',
      ]);
    },
  );

  await t.test(
    'proxy by CONNECT: the service gets the request as sent',
    async (t) => {
      const { status, answer } = await connectThrough(
        stack.proxy,
        'issuer.localhost:9090',
        t.signal,
        'GET /tunnel HTTP/1.1\r\nHost: issuer.localhost:9090\r\nX-Own: yes\r\nConnection: close\r\n\r\n',
      );

      assert.equal(status, 200);
      const sent = echoed(answer.slice(answer.indexOf('{')));
      assert.equal(sent.url, '/tunnel');
      assert.deepEqual(sent.headers, [
        'Host',
        'issuer.localhost:9090',
        'X-Own',
        'yes',
        'Connection',
        'close',
      ]);
    },
  );

  await t.test(
    'the first event of a stream arrives through fetch before the service sends the second',
    async ({ signal }) => {
      const response = await stack.fetch('http://echo:8080/stream', { signal });
      const reader = response.body
        ?.pipeThrough(new TextDecoderStream())
        .getReader();

      const first = await reader?.read();
      const released = await stack.fetch('http://echo:8080/release', {
        signal,
      });
      const second = await reader?.read();

      assert.equal(first?.value, 'data: first\n\n');
      assert.equal(await released.text(), 'released');
      assert.equal(second?.value, 'data: second\n\n');
    },
  );

  await t.test(
    'the first event of a stream arrives through proxy before the service sends the second',
    async (t) => {
      const response = await openThrough(
        stack.proxy,
        'http://echo:8080/stream',
        t.signal,
      );
      const events = response.setEncoding('utf8')[Symbol.asyncIterator]();

      const first = await events.next();
      const released = await getThrough(
        stack.proxy,
        'http://echo:8080/release',
        t.signal,
      );
      const second = await events.next();

      assert.equal(first.value, 'data: first\n\n');
      assert.equal(released.body, 'released');
      assert.equal(second.value, 'data: second\n\n');
    },
  );

  await t.test(
    'what the files do not publish is refused: by fetch with a TypeError that says what they publish, by proxy with 403 in both forms',
    async (t) => {
      // Arrange
      const echo = (await scene.containers()).find(
        ({ service }) => service === 'echo',
      );
      const { NetworkSettings } =
        (await scene.docker.containers.inspect(echo?.id ?? '')) ?? {};
      const [network] = Object.values(NetworkSettings?.Networks ?? {});
      const address = network?.IPAddress;
      if (address === undefined || address === '')
        throw new Error('the service echo has no address');
      const listening: unknown[] = [];
      for (const [host, port] of [
        ['echo', 9090],
        ['echo', 5353],
        ['internal', 8080],
      ] as const) {
        const reached = await stack.fetch(
          `http://issuer.localhost:9090/reach?host=${host}&port=${port}`,
        );
        listening.push([host, port, await reached.text()]);
      }
      assert.deepEqual(listening, [
        ['echo', 9090, 'connected'],
        ['echo', 5353, 'connected'],
        ['internal', 8080, 'connected'],
      ]);

      const answers: unknown[] = [];
      const refusals: unknown[] = [];
      for (const [host, port] of [
        ['echo', 9090],
        ['echo', 5353],
        ['internal', 8080],
        ['ingress', 3128],
        ['example.invalid', 80],
        [address, 8080],
      ] as const) {
        const url = `http://${host}:${port}/`;

        // Act
        const absolute = await getThrough(stack.proxy, url, t.signal);
        const tunnel = await connectThrough(
          stack.proxy,
          `${host}:${port}`,
          t.signal,
        );

        const fetched = await Promise.all(
          [url, new URL(url), new Request(url)].map((input) =>
            stack.fetch(input).then(
              ({ status }) => `answered with ${status}`,
              (error: unknown) => String(error),
            ),
          ),
        );
        answers.push({
          url,
          absolute: absolute.status,
          tunnel: tunnel.status,
          fetched,
        });
        const refusal = `TypeError: The Compose files do not publish port ${port} of "${host}", so the stack does not reach it. They publish capital:8080, echo:80, echo:8080, issuer.localhost:9090.`;
        refusals.push({
          url,
          absolute: 403,
          tunnel: 403,
          fetched: [refusal, refusal, refusal],
        });
      }

      // Assert
      assert.equal(answers.length, 6);
      assert.deepEqual(answers, refusals);
      await assert.rejects(stack.fetch('https://echo/'), /port 443 of "echo"/);
    },
  );

  await t.test(
    'a redirect to a port that the files do not publish does not get there',
    async () => {
      const redirect = `http://echo:8080/redirect?to=${encodeURIComponent('http://echo:9090/')}`;
      const seen = await stack.fetch(redirect, { redirect: 'manual' });
      assert.equal(seen.headers.get('location'), 'http://echo:9090/');

      const [outcome] = await Promise.allSettled([stack.fetch(redirect)]);

      // Node rejects, and Bun gives the 403 of the ingress.
      const refused =
        outcome.status === 'fulfilled'
          ? outcome.value.status === 403
          : outcome.reason instanceof TypeError;
      assert.equal(refused, true, JSON.stringify(outcome));
    },
  );

  await t.test(
    'only the ingress has a port on the host, on 127.0.0.1, and the network outside has no label of the owner',
    async () => {
      const asked: { service: string; HostIp: string | undefined }[] = [];
      const containers = await Promise.all(
        (await scene.all()).map(async ({ id, service }) => {
          const { NetworkSettings, HostConfig } =
            (await scene.docker.containers.inspect(id)) ?? {};
          // Asked for by name, because an engine can have 127.0.0.1 as its default.
          for (const bindings of Object.values(HostConfig?.PortBindings ?? {}))
            for (const { HostIp } of bindings) asked.push({ service, HostIp });
          return Object.entries(NetworkSettings?.Ports ?? {}).flatMap(
            ([port, bindings]) =>
              (bindings ?? []).map((binding) => ({
                service,
                port,
                ...binding,
              })),
          );
        }),
      );

      assert.deepEqual(asked, [{ service: 'ingress', HostIp: '127.0.0.1' }]);
      assert.deepEqual(containers.flat(), [
        {
          service: 'ingress',
          port: '3128/tcp',
          HostIp: '127.0.0.1',
          HostPort: stack.proxy.port,
        },
      ]);
      assert.equal(stack.proxy.href, `http://127.0.0.1:${stack.proxy.port}/`);
      const outside = await scene.docker.networks.find('compose-stack-outside');
      const { Labels } = (await outside?.inspect()) ?? {};
      assert.deepEqual(Labels, {});
    },
  );
});

test('two stacks at once: each fetch reaches its own service, and a service of one does not reach the other stack', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using shop = await app({
    services: {
      echo: {
        ...echoService([8080]),
        ports: ['8080'],
        environment: { NAME: '${NAME}' },
      },
    },
    configs: ECHO_CONFIGS,
  });
  const stacks = new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: 'shop',
    files: [shop.file],
  });

  // Act
  const [first, second] = await Promise.all([
    stacks.start(
      { logDirectory: shop.logDirectory, variables: { NAME: 'first' } },
      { signal: t.signal },
    ),
    stacks.start(
      { logDirectory: shop.logDirectory, variables: { NAME: 'second' } },
      { signal: t.signal },
    ),
  ]);
  await using _first = first;
  await using _second = second;

  // Assert
  const addresses = new Map<string, string>();
  for (const { id } of await scene.containers()) {
    const { Config, NetworkSettings } =
      (await scene.docker.containers.inspect(id)) ?? {};
    const [network] = Object.values(NetworkSettings?.Networks ?? {});
    for (const name of ['first', 'second'])
      if (Config?.Env?.includes(`NAME=${name}`))
        addresses.set(name, network?.IPAddress ?? '');
  }
  const reached: unknown[] = [];
  for (const [stack, own, other] of [
    [first, 'first', 'second'],
    [second, 'second', 'first'],
  ] as const) {
    const response = await stack.fetch('http://echo:8080/');
    const reach = async (name: string) => {
      const answer = await stack.fetch(
        `http://echo:8080/reach?host=${String(addresses.get(name))}&port=8080`,
      );
      return answer.text();
    };
    reached.push({
      name: echoed(await response.text()).name,
      own: await reach(own),
      other: /ENETUNREACH/.exec(await reach(other))?.[0],
    });
  }
  assert.deepEqual(reached, [
    { name: 'first', own: 'connected', other: 'ENETUNREACH' },
    { name: 'second', own: 'connected', other: 'ENETUNREACH' },
  ]);
});

test('the disposal ends each response that still streams, and a fetch after it does not reach who has the port of the ingress then', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using shop = await app({
    services: { echo: { ...echoService([8080]), ports: ['8080'] } },
    configs: ECHO_CONFIGS,
  });
  const stack = await new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: 'shop',
    files: [shop.file],
  }).start({ logDirectory: shop.logDirectory }, { signal: t.signal });
  await using _held = stack;
  const url = 'http://echo:8080/stream';
  const { body } = await stack.fetch(url, { signal: t.signal });
  const reader = body?.getReader();
  await reader?.read();
  const response = await openThrough(stack.proxy, url, t.signal);
  const events = response[Symbol.asyncIterator]();
  await events.next();
  const fetched = assert.rejects(
    async () => reader?.read(),
    (error) => {
      assert.ok(error instanceof TypeError);
      // On Node the stack ends it before the ingress goes. On Bun only the end of the ingress does.
      assert.match(
        String(error.cause),
        process.versions['bun'] === undefined ? /^ClientDestroyedError/ : /^/,
      );
      return true;
    },
  );
  const proxied = assert.rejects(async () => events.next(), {
    code: 'ECONNRESET',
  });

  // Act
  await stack[Symbol.asyncDispose]();

  // Assert
  await fetched;
  await proxied;
  assert.deepEqual(await scene.left(), []);
  const next = createServer((socket) => {
    socket.destroy();
  });
  let reached = 0;
  next.on('connection', () => {
    reached++;
  });
  next.listen(Number(stack.proxy.port), '127.0.0.1');
  try {
    await once(next, 'listening').catch((error: unknown) => {
      // A stack of another test has the port already, so that is who must not be reached.
      if (Reflect.get(Object(error), 'code') !== 'EADDRINUSE') throw error;
    });
    await assert.rejects(stack.fetch(url), /The stack is down/);
    assert.equal(reached, 0);
  } finally {
    next.close();
  }
});

test('`start` names a service: it runs, and fetch reaches it, and nothing runs that it does not need', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using shop = await app({
    services: {
      echo: { ...echoService([8080]), ports: ['8080'] },
      other: { image: 'compose-stack-test.invalid/no-such-image:1' },
    },
    configs: ECHO_CONFIGS,
  });

  // Act
  await using stack = await new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: 'shop',
    files: [shop.file],
  }).start(
    { logDirectory: shop.logDirectory, start: ['echo'] },
    { signal: t.signal },
  );

  // Assert
  assert.equal((await stack.fetch('http://echo:8080/')).status, 200);
  assert.deepEqual(
    (await scene.all()).map(({ service }) => service).toSorted(),
    ['echo', 'ingress'],
  );
});

test('the name of a published service that does not run reaches nothing outside the stack', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  const name = `away-${crypto.randomUUID()}`;
  await using shop = await app({
    services: {
      echo: { ...echoService([8080]), ports: ['8080'] },
      [name]: {
        image: 'compose-stack-test.invalid/no-such-image:1',
        ports: ['5432'],
      },
    },
    configs: ECHO_CONFIGS,
  });
  await using stack = await new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: 'shop',
    files: [shop.file],
  }).start(
    { logDirectory: shop.logDirectory, start: ['echo'] },
    { signal: t.signal },
  );
  // It has the name on the network outside, as a host on the internet can have it.
  await using away = await outsider(scene.owner, t.signal);
  const container = await scene.docker.containers.find(away.id);
  const outside = await scene.docker.networks.find('compose-stack-outside');
  assert.ok(container);
  assert.ok(outside);
  await outside.connect(container, { Aliases: [name] });

  // Act
  const absolute = await getThrough(
    stack.proxy,
    `http://${name}:5432/`,
    t.signal,
  );
  const tunnel = await connectThrough(stack.proxy, `${name}:5432`, t.signal);

  // Assert
  assert.equal(absolute.status, 403);
  assert.equal(tunnel.status, 403);
});

test('a stack whose files publish nothing starts, and fetch says so', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using shop = await app({
    services: { echo: echoService([8080]) },
    configs: ECHO_CONFIGS,
  });

  // Act
  await using stack = await new ComposeStack({
    owner: scene.owner,
    environment: process.env,
    clock: globalThis,
    name: 'shop',
    files: [shop.file],
  }).start({ logDirectory: shop.logDirectory }, { signal: t.signal });

  // Assert
  await assert.rejects(stack.fetch('http://echo:8080/'), {
    name: 'TypeError',
    message:
      'The Compose files do not publish port 8080 of "echo", so the stack does not reach it. They publish no tcp port.',
  });
  const { status } = await getThrough(
    stack.proxy,
    'http://echo:8080/',
    t.signal,
  );
  assert.equal(status, 403);
});
