import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { type Server, createServer } from 'node:http';
import { type Socket, createServer as createTcpServer } from 'node:net';
import { delimiter, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';

import type { Clock } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import {
  type Discoverer,
  type Endpoint,
  type Finding,
  LlamaCppRouter,
  ModelInventory,
  Omlx,
  ProcessListeners,
  type Served,
} from './index.ts';

interface ModelServer extends AsyncDisposable {
  readonly origin: string;
  readonly port: number;
  /** The requests, or connections, it got so far. */
  readonly requests: () => number;
}

/**
 * A model server on a free port of `host` that answers GET `/v1/models` with
 * `list` as JSON, or with the text `raw`, and the status `status`; 404 to
 * any other request.
 */
async function modelServer(
  list: unknown,
  {
    status = 200,
    raw,
    host = '127.0.0.1',
  }: { status?: number; raw?: string; host?: string } = {},
): Promise<ModelServer> {
  let requests = 0;
  const server: Server = createServer((request, response) => {
    requests += 1;
    if (request.method === 'GET' && request.url === '/v1/models') {
      response.statusCode = status;
      response.setHeader(
        'content-type',
        raw === undefined ? 'application/json' : 'text/html',
      );
      response.end(raw ?? JSON.stringify(list));
      return;
    }
    response.statusCode = 404;
    response.end();
  });
  server.listen(0, host);
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address instanceof Object);
  return {
    origin: `http://${host.includes(':') ? `[${host}]` : host}:${address.port}`,
    port: address.port,
    requests: () => requests,
    async [Symbol.asyncDispose]() {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
}

/** A TCP server that handles each connection with `connected` and never answers on its own. */
async function tcpServer(connected: (socket: Socket) => void): Promise<
  ModelServer & {
    readonly server: ReturnType<typeof createTcpServer>;
  }
> {
  const sockets = new Set<Socket>();
  const server = createTcpServer((socket) => {
    sockets.add(socket);
    connected(socket);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address instanceof Object);
  return {
    server,
    origin: `http://127.0.0.1:${address.port}`,
    port: address.port,
    requests: () => sockets.size,
    async [Symbol.asyncDispose]() {
      for (const socket of sockets) socket.destroy();
      server.close();
      await once(server, 'close');
    },
  };
}

/** A port that nothing listens on: a server's, after it closed. */
async function closedPort(): Promise<number> {
  const server = createTcpServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address instanceof Object);
  server.close();
  await once(server, 'close');
  return address.port;
}

/** A clock whose timers run only when the test lets the time pass. */
function stoppedClock() {
  const timers = new Map<
    object,
    { readonly callback: () => void; readonly ms: number }
  >();
  let now = 0;
  const clock: Clock = {
    setTimeout(callback, ms) {
      const timer = {};
      timers.set(timer, { callback, ms });
      return timer;
    },
    clearTimeout(timer) {
      if (typeof timer === 'object' && timer !== null) timers.delete(timer);
    },
    performance: { now: () => now },
  };
  return {
    clock,
    /** Runs each timer, and each one that a timer sets, until none is left; gives the time that passed. */
    pass(): number {
      for (const [timer, { callback, ms }] of timers) {
        timers.delete(timer);
        now += ms;
        callback();
      }
      return now;
    },
  };
}

/** `ss -ltnpH` that prints `lines`, first on the PATH of the env it gives, and `ps` that gives the parents. */
async function listeningEnv(
  folder: string,
  lines: readonly string[],
  parents: Readonly<Record<number, number>> = {},
): Promise<Record<string, string | undefined>> {
  const bin = join(folder, 'bin');
  await mkdir(bin);
  const ss = `if (process.argv.slice(2).join(' ') === '-ltnpH') process.stdout.write(${JSON.stringify(lines.map((line) => `${line}\n`).join(''))});
else process.exitCode = 3;
`;
  const ps = `const parents = ${JSON.stringify(parents)};
const asked = process.argv[process.argv.indexOf('-p') + 1].split(',');
const known = asked.filter((pid) => pid in parents);
process.stdout.write(known.map((pid) => pid + ' ' + parents[pid] + '\\n').join(''));
process.exitCode = known.length === asked.length ? 0 : 1;
`;
  for (const [name, script] of [
    ['ss', ss],
    ['ps', ps],
  ] as const) {
    const path = join(bin, name);
    await writeFile(path, `#!${process.execPath}\n${script}`);
    await chmod(path, 0o755);
  }
  return { PATH: `${bin}${delimiter}${process.env['PATH'] ?? ''}` };
}

function ssLine(
  program: string,
  port: number,
  pid: number,
  address = '127.0.0.1',
): string {
  return `LISTEN 0      511                                 ${address}:${port} 0.0.0.0:* users:(("${program}",pid=${pid},fd=24))`;
}

function listening(env: Record<string, string | undefined>): Endpoint {
  return {
    kind: 'listening',
    listeners: new ProcessListeners({
      platform: 'linux',
      clock: globalThis,
      env,
    }),
  };
}

function discover(discoverer: Discoverer, signal: AbortSignal) {
  return Array.fromAsync(discoverer.discover(signal));
}

/** Each discoverer of `/v1/models`, by its class name and the name its problems carry. */
const discoverers = [
  {
    name: 'LlamaCppRouter',
    problem: 'llama-cpp-router',
    of: (endpoint: Endpoint, clock: Clock = globalThis): Discoverer =>
      new LlamaCppRouter({ endpoint, clock }),
  },
  {
    name: 'Omlx',
    problem: 'omlx',
    of: (endpoint: Endpoint, clock: Clock = globalThis): Discoverer =>
      new Omlx({ endpoint, clock }),
  },
];

void test.each(
  [
    {
      name: '--model in status.args is the file it runs',
      entry: {
        id: 'ggml-org/gemma-3-4b-it-GGUF:Q4_K_M',
        status: {
          value: 'loaded',
          args: [
            'llama-server',
            '--port',
            '43211',
            '--model',
            '/models/gemma.gguf',
          ],
        },
      },
      status: 'loaded',
      runs: { kind: 'file', path: '/models/gemma.gguf' },
    },
    {
      name: '--model as the last of status.args, with no value, gives way to an id that is a path',
      entry: {
        id: '/models/fallback.gguf',
        status: { value: 'loaded', args: ['llama-server', '--model'] },
      },
      status: 'loaded',
      runs: { kind: 'file', path: '/models/fallback.gguf' },
    },
    {
      name: '-m in status.args is the file it runs',
      entry: {
        id: 'qwen',
        status: { value: 'loading', args: ['-m', '/models/qwen.gguf'] },
      },
      status: 'loading',
      runs: { kind: 'file', path: '/models/qwen.gguf' },
    },
    {
      name: 'model = in status.preset is the file it runs',
      entry: {
        id: 'whisper',
        status: {
          value: 'unloaded',
          preset:
            '[whisper]\nmodel = /models/whisper large.gguf\nctx-size = 4096\n',
        },
      },
      status: 'unloaded',
      runs: { kind: 'file', path: '/models/whisper large.gguf' },
    },
    {
      name: 'an empty model = in status.preset names no file, whatever the next line holds',
      entry: {
        id: 'whisper',
        status: {
          value: 'unloaded',
          preset: '[whisper]\nmodel =\nctx-size = 4096\n',
        },
      },
      status: 'unloaded',
      runs: { kind: 'unknown' },
    },
    {
      name: 'an id that is a path, with no status as a lone llama-server gives, is the loaded file it runs',
      entry: { id: '/models/one.gguf' },
      status: 'loaded',
      runs: { kind: 'file', path: '/models/one.gguf' },
    },
    {
      name: 'status.args beat a preset and an id that is a path',
      entry: {
        id: '/models/id.gguf',
        status: {
          value: 'loaded',
          args: ['--model', '/models/args.gguf'],
          preset: 'model = /models/preset.gguf\n',
        },
      },
      status: 'loaded',
      runs: { kind: 'file', path: '/models/args.gguf' },
    },
    {
      name: 'a preset beats an id that is a path',
      entry: {
        id: '/models/id.gguf',
        status: { value: 'loaded', preset: 'model = /models/preset.gguf\n' },
      },
      status: 'loaded',
      runs: { kind: 'file', path: '/models/preset.gguf' },
    },
    {
      name: 'an id with no file runs nothing the server names',
      entry: { id: 'alias', status: { value: 'sleeping' } },
      status: 'sleeping',
      runs: { kind: 'unknown' },
    },
    {
      name: 'a status.value that llama.cpp does not document is unreported',
      entry: { id: 'alias', status: { value: 'evicting' } },
      status: 'unreported',
      runs: { kind: 'unknown' },
    },
    {
      name: 'status.failed is the status failed',
      entry: {
        id: 'broken',
        status: {
          value: 'unloaded',
          failed: true,
          args: ['--model', '/models/broken.gguf'],
        },
      },
      status: 'failed',
      runs: { kind: 'file', path: '/models/broken.gguf' },
    },
  ] satisfies {
    name: string;
    entry: { id: string; status?: unknown };
    status: Served['status'];
    runs: Served['runs'];
  }[],
  ({ name, entry, status, runs }) =>
    test(`LlamaCppRouter: ${name}`, async (t) => {
      // Arrange
      await using server = await modelServer({ object: 'list', data: [entry] });
      const router = new LlamaCppRouter({
        endpoint: { kind: 'fixed', origin: server.origin },
        clock: globalThis,
      });

      // Act
      const findings = await discover(router, t.signal);

      // Assert
      assert.deepEqual(findings, [
        {
          kind: 'served',
          source: 'llama.cpp',
          origin: server.origin,
          name: entry.id,
          status,
          runs,
        },
      ]);
    }),
);

void test.each(
  [
    {
      name: 'an id that is a path is the model folder it runs',
      id: '/Users/me/.omlx/models/Qwen3-4B-4bit',
      runs: { kind: 'folder', path: '/Users/me/.omlx/models/Qwen3-4B-4bit' },
    },
    {
      name: 'an id that is a name runs nothing the server names',
      id: 'Qwen3-4B-4bit',
      runs: { kind: 'unknown' },
    },
  ] satisfies { name: string; id: string; runs: Served['runs'] }[],
  ({ name, id, runs }) =>
    test(`Omlx: ${name}, and its status is unreported`, async (t) => {
      // Arrange
      await using server = await modelServer({
        object: 'list',
        data: [{ id, object: 'model', owned_by: 'omlx' }],
      });
      const omlx = new Omlx({
        endpoint: { kind: 'fixed', origin: server.origin },
        clock: globalThis,
      });

      // Act
      const findings = await discover(omlx, t.signal);

      // Assert
      assert.deepEqual(findings, [
        {
          kind: 'served',
          source: 'oMLX',
          origin: server.origin,
          name: id,
          status: 'unreported',
          runs,
        },
      ]);
    }),
);

void test.each(discoverers, ({ name, of, problem }) =>
  test(`${name}: a fixed endpoint that refuses is a server-unreachable problem`, async (t) => {
    // Arrange
    const origin = `http://127.0.0.1:${await closedPort()}`;

    // Act
    const findings = await discover(of({ kind: 'fixed', origin }), t.signal);

    // Assert
    assert.deepEqual(findings, [
      {
        kind: 'server-unreachable',
        discoverer: problem,
        origin,
        code: 'ECONNREFUSED',
      },
    ]);
  }),
);

void test.each(
  discoverers.flatMap((discoverer) =>
    [
      {
        answer: 'a 500 whose body is a model list',
        server: () =>
          modelServer({ data: [{ id: '/models/one.gguf' }] }, { status: 500 }),
      },
      {
        answer: 'a 200 whose body is not JSON',
        server: () => modelServer(undefined, { raw: '<html>oMLX</html>' }),
      },
      {
        answer: 'a JSON body that is no model list',
        server: () => modelServer({ error: 'not a model server' }),
      },
      {
        answer: 'bytes that are not HTTP',
        server: () =>
          tcpServer((socket) => {
            socket.end('SSH-2.0-OpenSSH_9.6\r\n');
          }),
      },
    ].map((each) => ({ ...each, ...discoverer })),
  ),
  ({ name, of, answer, server }) =>
    test(`${name}: a server that answers ${answer} lists nothing and is no problem`, async (t) => {
      // Arrange
      await using answering = await server();

      // Act
      const findings = await discover(
        of({ kind: 'fixed', origin: answering.origin }),
        t.signal,
      );

      // Assert
      assert.deepEqual(findings, []);
    }),
);

void test.each(
  [
    {
      name: 'resets',
      connected: (socket: Socket) => {
        socket.resetAndDestroy();
      },
      code: 'ECONNRESET',
    },
    {
      name: 'closes',
      connected: (socket: Socket) => {
        socket.end();
      },
      code: 'UND_ERR_SOCKET',
    },
  ],
  ({ name, connected, code }) =>
    test(`a server that ${name} the connection is a server-unreachable problem`, async (t) => {
      // Arrange
      await using server = await tcpServer(connected);
      const router = new LlamaCppRouter({
        endpoint: { kind: 'fixed', origin: server.origin },
        clock: globalThis,
      });

      // Act
      const findings = await discover(router, t.signal);

      // Assert
      assert.deepEqual(findings, [
        {
          kind: 'server-unreachable',
          discoverer: 'llama-cpp-router',
          origin: server.origin,
          code,
        },
      ]);
    }),
);

void test.each(discoverers, ({ name, of, problem }) =>
  test(`${name}: a silent server is a server-unreachable problem after 2 s on the clock`, async (t) => {
    // Arrange
    await using server = await tcpServer(() => {});
    const time = stoppedClock();
    const discoverer = of({ kind: 'fixed', origin: server.origin }, time.clock);
    const connected = once(server.server, 'connection');

    // Act
    const findings = discover(discoverer, t.signal);
    await connected;
    const passed = time.pass();

    // Assert
    assert.equal(passed, 2000);
    assert.deepEqual(await findings, [
      {
        kind: 'server-unreachable',
        discoverer: problem,
        origin: server.origin,
        code: 'TimeoutError',
      },
    ]);
  }),
);

test('a failure that is no absent server propagates', async (t) => {
  // Arrange
  const router = new LlamaCppRouter({
    endpoint: { kind: 'fixed', origin: 'http://model-server.invalid' },
    clock: globalThis,
  });

  // Act
  const findings = discover(router, t.signal);

  // Assert
  await assert.rejects(findings, TypeError);
});

void test.each(discoverers, ({ name, of }) =>
  test(`${name}: an aborted signal rejects with its reason, and no request reaches the server`, async () => {
    // Arrange
    await using server = await tcpServer(() => {});
    const reason = new Error('the caller gave up');
    const controller = new AbortController();
    controller.abort(reason);

    // Act
    const findings = discover(
      of({ kind: 'fixed', origin: server.origin }),
      controller.signal,
    );

    // Assert
    await assert.rejects(findings, (error) => error === reason);
    await setImmediate();
    assert.equal(server.requests(), 0);
  }),
);

void test.each(discoverers, ({ name, of }) =>
  test(`${name}: an abort while a request waits rejects with its reason and closes the connection before the 2 s timer`, async () => {
    // Arrange
    const reason = new Error('the caller gave up');
    const controller = new AbortController();
    const closed = Promise.withResolvers<'closed'>();
    await using server = await tcpServer((socket) => {
      socket.on('close', () => closed.resolve('closed'));
      controller.abort(reason);
    });
    // The clock never lets the 2 s pass: only the abort can close the connection.
    const time = stoppedClock();

    // Act
    const findings = discover(
      of({ kind: 'fixed', origin: server.origin }, time.clock),
      controller.signal,
    );

    // Assert
    await assert.rejects(findings, (error) => error === reason);
    assert.equal(await closed.promise, 'closed');
  }),
);

test('a listening endpoint asks the listeners of the discoverer programs, and leaves out a router child', async (t) => {
  // Arrange
  await using router = await modelServer({
    data: [
      {
        id: 'gemma',
        status: { value: 'loaded', args: ['--model', '/models/gemma.gguf'] },
      },
    ],
  });
  await using child = await modelServer({ data: [{ id: 'gemma' }] });
  await using ollama = await modelServer({ data: [{ id: 'llama3.2' }] });
  await using folder = await new TemporaryFiles().directory('listening-');
  const env = await listeningEnv(
    folder.path,
    [
      ssLine('llama', router.port, 8123),
      ssLine('llama-server', child.port, 8124),
      ssLine('ollama', ollama.port, 700),
    ],
    { 8123: 1, 8124: 8123, 700: 1 },
  );
  const discoverer = new LlamaCppRouter({
    endpoint: listening(env),
    clock: globalThis,
  });

  // Act
  const findings = await discover(discoverer, t.signal);

  // Assert
  assert.deepEqual(findings, [
    {
      kind: 'served',
      source: 'llama.cpp',
      origin: router.origin,
      name: 'gemma',
      status: 'loaded',
      runs: { kind: 'file', path: '/models/gemma.gguf' },
    },
  ]);
  assert.equal(child.requests(), 0);
  assert.equal(ollama.requests(), 0);
});

void test.each(
  [
    {
      name: 'LlamaCppRouter',
      program: 'llama-server',
      of: (endpoint: Endpoint) =>
        new LlamaCppRouter({ endpoint, clock: globalThis }),
      served: {
        source: 'llama.cpp',
        status: 'loaded',
        runs: { kind: 'file', path: '/models/one' },
      },
    },
    {
      name: 'Omlx',
      program: 'omlx',
      of: (endpoint: Endpoint) => new Omlx({ endpoint, clock: globalThis }),
      served: {
        source: 'oMLX',
        status: 'unreported',
        runs: { kind: 'folder', path: '/models/one' },
      },
    },
  ] satisfies {
    name: string;
    program: string;
    of: (endpoint: Endpoint) => Discoverer;
    served: Pick<Served, 'source' | 'status' | 'runs'>;
  }[],
  ({ name, program, of, served }) =>
    test(`${name}: a listening endpoint asks a lone ${program}`, async (t) => {
      // Arrange
      await using server = await modelServer({ data: [{ id: '/models/one' }] });
      await using folder = await new TemporaryFiles().directory('listening-');
      const env = await listeningEnv(folder.path, [
        ssLine(program, server.port, 8124),
      ]);

      // Act
      const findings = await discover(of(listening(env)), t.signal);

      // Assert
      assert.deepEqual(findings, [
        {
          kind: 'served',
          origin: server.origin,
          name: '/models/one',
          ...served,
        },
      ]);
    }),
);

test('a listening endpoint asks a port with an IPv6 and an IPv4 listener once, at 127.0.0.1', async (t) => {
  // Arrange
  await using server = await modelServer({ data: [{ id: 'gemma' }] });
  await using folder = await new TemporaryFiles().directory('listening-');
  const env = await listeningEnv(folder.path, [
    ssLine('llama-server', server.port, 8124, '[::]'),
    ssLine('llama-server', server.port, 8124, '0.0.0.0'),
  ]);
  const router = new LlamaCppRouter({
    endpoint: listening(env),
    clock: globalThis,
  });

  // Act
  const findings = await discover(router, t.signal);

  // Assert
  assert.deepEqual(findings, [
    {
      kind: 'served',
      source: 'llama.cpp',
      origin: server.origin,
      name: 'gemma',
      status: 'loaded',
      runs: { kind: 'unknown' },
    },
  ]);
  assert.equal(server.requests(), 1);
});

test('a listening endpoint asks a wildcard listener that ss prints as * at 127.0.0.1', async (t) => {
  // Arrange
  await using server = await modelServer({ data: [{ id: 'gemma' }] });
  await using folder = await new TemporaryFiles().directory('listening-');
  const env = await listeningEnv(folder.path, [
    ssLine('llama-server', server.port, 8124, '*'),
  ]);
  const router = new LlamaCppRouter({
    endpoint: listening(env),
    clock: globalThis,
  });

  // Act
  const findings = await discover(router, t.signal);

  // Assert
  assert.deepEqual(findings, [
    {
      kind: 'served',
      source: 'llama.cpp',
      origin: server.origin,
      name: 'gemma',
      status: 'loaded',
      runs: { kind: 'unknown' },
    },
  ]);
});

test('a listening endpoint asks a server bound only to ::1 at [::1]', async (t) => {
  // Arrange
  await using server = await modelServer(
    { data: [{ id: 'gemma' }] },
    { host: '::1' },
  );
  await using folder = await new TemporaryFiles().directory('listening-');
  const env = await listeningEnv(folder.path, [
    ssLine('llama-server', server.port, 8124, '[::1]'),
  ]);
  const router = new LlamaCppRouter({
    endpoint: listening(env),
    clock: globalThis,
  });

  // Act
  const findings = await discover(router, t.signal);

  // Assert
  assert.deepEqual(findings, [
    {
      kind: 'served',
      source: 'llama.cpp',
      origin: `http://[::1]:${server.port}`,
      name: 'gemma',
      status: 'loaded',
      runs: { kind: 'unknown' },
    },
  ]);
});

test('a listening endpoint asks a lone IPv6 wildcard listener at [::1]', async (t) => {
  // Arrange
  await using server = await modelServer(
    { data: [{ id: 'gemma' }] },
    { host: '::1' },
  );
  await using folder = await new TemporaryFiles().directory('listening-');
  const env = await listeningEnv(folder.path, [
    ssLine('llama-server', server.port, 8124, '[::]'),
  ]);
  const router = new LlamaCppRouter({
    endpoint: listening(env),
    clock: globalThis,
  });

  // Act
  const findings = await discover(router, t.signal);

  // Assert
  assert.deepEqual(findings, [
    {
      kind: 'served',
      source: 'llama.cpp',
      origin: `http://[::1]:${server.port}`,
      name: 'gemma',
      status: 'loaded',
      runs: { kind: 'unknown' },
    },
  ]);
});

test('a listening endpoint with no listener of its programs finds nothing and no problem', async (t) => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('listening-');
  const env = await listeningEnv(folder.path, [ssLine('ollama', 11434, 700)]);
  const omlx = new Omlx({ endpoint: listening(env), clock: globalThis });

  // Act
  const findings = await discover(omlx, t.signal);

  // Assert
  assert.deepEqual(findings, []);
});

test('servers asked at once give their findings in the order of their listeners', async (t) => {
  // Arrange
  const refused = await closedPort();
  await using listed = await modelServer({ data: [{ id: 'gemma' }] });
  await using other = await modelServer({ error: 'not a model server' });
  await using second = await modelServer({ data: [{ id: 'qwen' }] });
  await using folder = await new TemporaryFiles().directory('listening-');
  const env = await listeningEnv(
    folder.path,
    [
      ssLine('llama-server', refused, 8121),
      ssLine('llama-server', listed.port, 8122),
      ssLine('llama-server', other.port, 8123),
      ssLine('llama-server', second.port, 8124),
    ],
    { 8121: 1, 8122: 1, 8123: 1, 8124: 1 },
  );
  const router = new LlamaCppRouter({
    endpoint: listening(env),
    clock: globalThis,
  });

  // Act
  const findings = await discover(router, t.signal);

  // Assert
  assert.deepEqual(findings, [
    {
      kind: 'server-unreachable',
      discoverer: 'llama-cpp-router',
      origin: `http://127.0.0.1:${refused}`,
      code: 'ECONNREFUSED',
    },
    {
      kind: 'served',
      source: 'llama.cpp',
      origin: listed.origin,
      name: 'gemma',
      status: 'loaded',
      runs: { kind: 'unknown' },
    },
    {
      kind: 'served',
      source: 'llama.cpp',
      origin: second.origin,
      name: 'qwen',
      status: 'loaded',
      runs: { kind: 'unknown' },
    },
  ]);
  assert.equal(other.requests(), 1);
});

test('a model that a llama.cpp router runs from a stored file is served by that model', async (t) => {
  // Arrange
  const llama = Buffer.concat([
    Buffer.from('GGUF', 'latin1'),
    Buffer.from([3, 0, 0, 0]),
    Buffer.alloc(8),
    Buffer.from([1, 0, 0, 0, 0, 0, 0, 0]),
    Buffer.from([20, 0, 0, 0, 0, 0, 0, 0]),
    Buffer.from('general.architecture'),
    Buffer.from([8, 0, 0, 0]),
    Buffer.from([5, 0, 0, 0, 0, 0, 0, 0]),
    Buffer.from('llama'),
  ]);
  await using folder = await new TemporaryFiles().directory('served-', {
    files: { 'gemma.gguf': llama },
  });
  const path = join(folder.path, 'gemma.gguf');
  await using server = await modelServer({
    data: [{ id: 'gemma', status: { value: 'loaded', args: ['-m', path] } }],
  });
  const cache: Discoverer = {
    name: 'hugging-face-cache',
    async *discover() {
      yield {
        kind: 'stored',
        source: 'Hugging Face',
        id: 'google/gemma',
        claim: 'owner',
        parts: [{ path, role: 'model' }],
      } satisfies Finding;
    },
  };

  // Act
  const inventory = await new ModelInventory([
    cache,
    new LlamaCppRouter({
      endpoint: { kind: 'fixed', origin: server.origin },
      clock: globalThis,
    }),
  ]).list(t.signal);

  // Assert
  assert.deepEqual(
    inventory.models.map((model) => ({
      names: model.names.map((name) => name.id),
      servedBy: model.servedBy,
    })),
    [
      {
        names: ['google/gemma'],
        servedBy: [
          {
            kind: 'served',
            source: 'llama.cpp',
            origin: server.origin,
            name: 'gemma',
            status: 'loaded',
            runs: { kind: 'file', path },
          },
        ],
      },
    ],
  );
  assert.deepEqual(inventory.problems, []);
});
