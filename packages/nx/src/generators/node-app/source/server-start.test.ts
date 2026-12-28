import assert from 'node:assert/strict';
import { chmod } from 'node:fs/promises';
import { join } from 'node:path';

import { parseJson } from '@nx/devkit';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command, type Process } from '@zukhruf/process';

import { generatorTree } from '../../../testing/generator-tree.ts';
import { linkPackages } from '../../../testing/link-packages.ts';
import {
  type ReceivedLog,
  collectorThatIsDown,
  otlpReceiver,
} from '../../../testing/otlp-receiver.ts';
import { replaceIn } from '../../../testing/replace-in.ts';
import nodeAppGenerator from '../generator.ts';

/** An installed package of one file. */
const standIn = (name: string, source: string) => ({
  [`node_modules/${name}/package.json`]: JSON.stringify({
    name,
    type: 'module',
    exports: './index.js',
  }),
  [`node_modules/${name}/index.js`]: source,
});

const sdkThatRefusesToStart =
  "export function startNodeSdk() { throw new Error('The SDK starts'); }\n";

/** An SDK whose last export runs `shutdown`, the body of a function. */
const sdkWithShutdown = (shutdown: string) =>
  `export const startNodeSdk = () => ({ shutdown: async () => { ${shutdown} } });\n`;

/** A route file of a person, whose requests end each way that a stop or a crash can meet. */
const routes = `import type { Hono } from 'hono';

import { log } from '../logging.ts';

export default function (router: Hono): void {
  router.get('/slow', async (c) => {
    const stopping = new Promise((resolve) => process.once('SIGTERM', resolve));
    log.info({ event: 'request.waits' });
    await stopping;
    await new Promise((resolve) => setTimeout(resolve, 100));
    return c.text('answered');
  });
  router.get('/never', () => {
    log.info({ event: 'request.waits' });
    return new Promise<Response>(() => {});
  });
  router.get('/throws', (c) => {
    setImmediate(() => {
      throw new Error('boom');
    });
    return c.text('soon');
  });
  router.get('/rejects', (c) => {
    void Promise.reject(new DOMException('aborted', 'AbortError'));
    return c.text('soon');
  });
}
`;

/**
 * The app that node-app writes, on disk, with `routes`. zukhruf does not
 * install these four packages, so stand-ins take their place: a middleware
 * that makes no span, an instrumentation and a protobuf exporter that do
 * nothing, and `sdk`, by default one that refuses to start. The e2e:image
 * target runs the real ones.
 */
async function appOnDisk({
  sdk = sdkThatRefusesToStart,
  routeFile = routes,
} = {}) {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  replaceIn(tree, 'src/app.ts', [
    [
      "[import('./routes/healthz.route.ts')]",
      "[import('./routes/healthz.route.ts'), import('./routes/ends.route.ts')]",
    ],
  ]);
  tree.write('apps/backend/src/routes/ends.route.ts', routeFile);
  const files: Record<string, string> = {
    ...standIn(
      '@hono/otel',
      'export const httpInstrumentationMiddleware = () => (c, next) => next();\n',
    ),
    ...standIn(
      '@opentelemetry/exporter-trace-otlp-proto',
      'export class OTLPTraceExporter {}\n',
    ),
    ...standIn(
      '@opentelemetry/instrumentation-runtime-node',
      'export class RuntimeNodeInstrumentation {}\n',
    ),
    ...standIn('@opentelemetry/sdk-node', sdk),
  };
  for (const { type, path, content } of tree.listChanges()) {
    if (type !== 'DELETE' && path.startsWith('apps/backend/')) {
      files[path] = content?.toString() ?? '';
    }
  }
  await using resources = new AsyncDisposableStack();
  const folder = resources.use(
    await new TemporaryFiles().directory('zukhruf-nx-', { files }),
  );
  await linkPackages(folder.path, [
    '@hono/node-server',
    '@opentelemetry/api',
    '@opentelemetry/exporter-trace-otlp-http',
    '@opentelemetry/sdk-trace',
    '@opentelemetry/semantic-conventions',
    '@sdk-it/hono',
    '@zukhruf/async',
    '@zukhruf/evlog',
    '@zukhruf/shutdown',
    'evlog',
    'hono',
    'zod',
  ]);
  const root = join(folder.path, 'apps/backend');
  // The shebang of the file is the start command.
  await chmod(join(root, 'src/server.ts'), 0o755);
  const owned = resources.move();
  return {
    root,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

test('a start with no HOST logs one event, sends it and exits 1, before the SDK and the server load', async () => {
  await using app = await appOnDisk();
  await using receiver = await otlpReceiver();

  const run = await new Command('./src/server.ts', [], {
    env: {
      PATH: process.env['PATH'],
      DEPLOYMENT_ENVIRONMENT: 'test',
      OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint,
    },
    clock: globalThis,
    cwd: app.root,
  }).run();

  assert.equal(run.exitCode, 1, run.stderr);
  const lines = `${run.stdout}${run.stderr}`
    .split('\n')
    .filter((line) => line !== '');
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0] ?? '', /"event":"environment\.validation\.failed"/);
  assert.match(lines[0] ?? '', /HOST/);
  assert.deepEqual(receivedEvents(receiver.logs), [
    'environment.validation.failed',
  ]);
  assert.match(received(receiver.logs, 'error.message')[0] ?? '', /HOST/);
});

/** The text of the attribute `name` in each log that the collector got. */
const received = (logs: readonly ReceivedLog[], name: string) =>
  logs.map(
    ({ attributes }) =>
      attributes.find(({ key }) => key === name)?.value.stringValue,
  );

/** The name of each event that the collector got. */
const receivedEvents = (logs: readonly ReceivedLog[]) =>
  received(logs, 'event');

/** The events of the lines of an output, each of which must be JSON. */
const loggedIn = (output: string) =>
  output
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => parseJson<{ event: string; message?: string }>(line));

/** Starts the server of the app on a free port, and gives the process and the URL of its API. */
async function started(root: string, endpoint: string, signal: AbortSignal) {
  const server = await new Command('./src/server.ts', [], {
    env: environment(endpoint),
    clock: globalThis,
    cwd: root,
  }).start({ ready: { line: /"event":"server\.started"/ }, signal });
  const { port } = parseJson<{ port: number }>(server.readyLine);
  return { server, api: `http://127.0.0.1:${port}/api` };
}

const environment = (endpoint: string, port = '0') => ({
  PATH: process.env['PATH'],
  NODE_NO_WARNINGS: '1',
  DEPLOYMENT_ENVIRONMENT: 'test',
  HOST: '127.0.0.1',
  PORT: port,
  OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
});

/** Sends the server a SIGTERM, and gives its end and the time that it took. */
async function stopped(server: Process) {
  const start = performance.now();
  server.signal('SIGTERM');
  const end = await server.ended;
  return { end, seconds: (performance.now() - start) / 1000 };
}

/** Resolves when the server logs `event`. */
async function logs(
  server: { lines(): AsyncIterable<string> },
  event: string,
): Promise<void> {
  for await (const line of server.lines())
    if (line.includes(`"event":"${event}"`)) return;
  throw new Error(`The server ended and did not log ${event}`);
}

/** An SDK whose last export fails: the event of it in the collector shows that the telemetry stopped and that the logs were flushed after it. */
const sdkWithAFailedExport = sdkWithShutdown(
  "throw new Error('401 Unauthorized');",
);

const collectorsThatAreDown = ['refuses', 'never answers'] as const;

void test.each(collectorsThatAreDown, (how) =>
  test(`with a collector that ${how} and an export of the spans that never ends, a stop ends before Docker kills it, and says that it lost the spans and logs`, async (t) => {
    await using collector = await collectorThatIsDown(how);
    await using app = await appOnDisk({
      sdk: sdkWithShutdown(
        'await new Promise((resolve) => setTimeout(resolve, 60_000));',
      ),
    });

    const { server } = await started(app.root, collector.endpoint, t.signal);
    await using _ = server;

    const { end, seconds } = await stopped(server);
    const logged = loggedIn(server.stderrTail());

    assert.deepEqual(end, { signal: 'SIGTERM' });
    assert.ok(seconds < 10, `the stop took ${seconds.toFixed(1)} s`);
    const events = logged.map(({ event }) => event);
    assert.ok(events.includes('telemetry.shutdown.failed'), events.join());
    assertLostLogs(logged);
  }),
);

void test.each(
  [
    { value: 'no OTEL_EXPORTER_OTLP_ENDPOINT', endpoint: {} },
    {
      value: 'an OTEL_EXPORTER_OTLP_ENDPOINT that has no scheme',
      endpoint: { OTEL_EXPORTER_OTLP_ENDPOINT: 'telemetry-collector:4318' },
    },
  ],
  ({ value, endpoint }) =>
    test(`a start with ${value} exits 1 and names the variable, before the SDK and the server load`, async (t) => {
      await using app = await appOnDisk();

      const run = await new Command('./src/server.ts', [], {
        env: {
          PATH: process.env['PATH'],
          NODE_NO_WARNINGS: '1',
          DEPLOYMENT_ENVIRONMENT: 'test',
          HOST: '127.0.0.1',
          PORT: '0',
          ...endpoint,
        },
        clock: globalThis,
        cwd: app.root,
      }).run({ signal: t.signal });

      assert.equal(run.exitCode, 1, run.stderr);
      assert.equal(run.stdout, '');
      // The lines below it say that this event did not leave.
      const [refusal] = run.stderr.split('\n');
      assert.match(refusal ?? '', /"event":"environment\.validation\.failed"/);
      assert.match(refusal ?? '', /OTEL_EXPORTER_OTLP_ENDPOINT/);
    }),
);

test('a SIGTERM with no request stops the telemetry, then sends the logs, and the process dies by the signal', async (t) => {
  await using receiver = await otlpReceiver();
  await using app = await appOnDisk({ sdk: sdkWithAFailedExport });
  const { server } = await started(app.root, receiver.endpoint, t.signal);
  await using _ = server;

  server.signal('SIGTERM');
  const end = await server.ended;

  assert.deepEqual(end, { signal: 'SIGTERM' });
  assert.deepEqual(receivedEvents(receiver.logs), [
    'server.started',
    'server.shutdown.started',
    'telemetry.shutdown.failed',
  ]);
  assert.deepEqual(received(receiver.logs, 'signal'), [
    undefined,
    'SIGTERM',
    undefined,
  ]);
});

test('a request in flight at a SIGTERM gets its answer before the process ends', async (t) => {
  await using receiver = await otlpReceiver();
  await using app = await appOnDisk({ sdk: sdkWithAFailedExport });
  const { server, api } = await started(app.root, receiver.endpoint, t.signal);
  await using _ = server;
  const answer = fetch(`${api}/slow`, { signal: t.signal });
  await logs(server, 'request.waits');

  server.signal('SIGTERM');
  const response = await answer;

  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'answered');
  assert.deepEqual(await server.ended, { signal: 'SIGTERM' });
});

test('a request that never answers gets no answer, and the process ends by the signal after its cleanup', async (t) => {
  await using receiver = await otlpReceiver();
  await using app = await appOnDisk({ sdk: sdkWithAFailedExport });
  const { server, api } = await started(app.root, receiver.endpoint, t.signal);
  await using _ = server;
  const cut = assert.rejects(fetch(`${api}/never`, { signal: t.signal }), {
    message: 'fetch failed',
  });
  await logs(server, 'request.waits');

  server.signal('SIGTERM');
  const end = await server.ended;

  await cut;
  assert.deepEqual(end, { signal: 'SIGTERM' });
  assert.deepEqual(
    receivedEvents(receiver.logs).filter((event) => event !== undefined),
    [
      'server.started',
      'request.waits',
      'server.shutdown.started',
      'telemetry.shutdown.failed',
    ],
  );
});

void test.each(
  [
    { crash: 'an uncaught exception', route: '/throws', message: 'boom' },
    {
      crash: 'an unhandled rejection with an AbortError',
      route: '/rejects',
      message: 'aborted',
    },
  ],
  ({ crash, route, message }) =>
    test(`${crash} gives one event with the error, the cleanup runs, and the process exits 1`, async (t) => {
      await using receiver = await otlpReceiver();
      await using app = await appOnDisk({ sdk: sdkWithAFailedExport });
      const { server, api } = await started(
        app.root,
        receiver.endpoint,
        t.signal,
      );
      await using _ = server;

      await fetch(`${api}${route}`, { signal: t.signal });
      const end = await server.ended;

      assert.deepEqual(end, { exitCode: 1 });
      assert.deepEqual(
        receivedEvents(receiver.logs).filter((event) => event !== undefined),
        ['server.started', 'server.crashed', 'telemetry.shutdown.failed'],
      );
      assert.ok(received(receiver.logs, 'error.message').includes(message));
    }),
);

test('an idle connection stays open for 130 s, longer than the 90 s of Traefik', async (t) => {
  await using receiver = await otlpReceiver();
  await using app = await appOnDisk({ sdk: sdkWithAFailedExport });
  const { server, api } = await started(app.root, receiver.endpoint, t.signal);
  await using _ = server;

  const response = await fetch(`${api}/healthz`, { signal: t.signal });

  assert.equal(response.headers.get('keep-alive'), 'timeout=130');
});

/** A route file that keeps the event loop of the process busy for ever. */
const routesWithATimer = `${routes}\nsetInterval(() => {}, 1000);\n`;

void test.each(
  [
    {
      cause: 'a SIGTERM',
      stop: (server: Process) => Promise.resolve(server.signal('SIGTERM')),
      end: { signal: 'SIGTERM' },
    },
    {
      cause: 'an uncaught exception',
      stop: (_: Process, api: string) => fetch(`${api}/throws`),
      end: { exitCode: 1 },
    },
  ],
  ({ cause, stop, end }) =>
    test(`a timer that the app leaves running does not hold the process after ${cause}`, async (t) => {
      await using receiver = await otlpReceiver();
      await using app = await appOnDisk({
        sdk: sdkWithAFailedExport,
        routeFile: routesWithATimer,
      });
      const { server, api } = await started(
        app.root,
        receiver.endpoint,
        t.signal,
      );
      await using _ = server;

      await stop(server, api);

      assert.deepEqual(await server.ended, end);
    }),
);

test('a port in use gives the event of a crash, which reaches the collector, and the process exits 1', async (t) => {
  await using receiver = await otlpReceiver();
  await using app = await appOnDisk({
    sdk: sdkWithAFailedExport,
    routeFile: routesWithATimer,
  });
  const taken = new URL(receiver.endpoint).port;

  const run = await new Command('./src/server.ts', [], {
    env: environment(receiver.endpoint, taken),
    clock: globalThis,
    cwd: app.root,
  }).run({ signal: t.signal });

  assert.equal(run.exitCode, 1, run.stderr);
  assert.deepEqual(receivedEvents(receiver.logs), [
    'server.crashed',
    'telemetry.shutdown.failed',
  ]);
  assert.match(received(receiver.logs, 'error.message')[0] ?? '', /EADDRINUSE/);
});

/** A line gives the number of the lost logs, or says that it is unknown. */
function assertLostLogs(logged: { event: string; message?: string }[]) {
  assert.ok(
    logged.some(
      ({ event, message = '' }) =>
        (event === 'process.warning' && /dropped \d+ event/.test(message)) ||
        (event === 'logs.flush.failed' && message.includes('unknown')),
    ),
    JSON.stringify(logged),
  );
}

void test.each(collectorsThatAreDown, (how) =>
  test(`a start with no HOST and a collector that ${how} exits 1 and says that it lost the log`, async () => {
    await using collector = await collectorThatIsDown(how);
    await using app = await appOnDisk();

    const run = await new Command('./src/server.ts', [], {
      env: {
        PATH: process.env['PATH'],
        NODE_NO_WARNINGS: '1',
        DEPLOYMENT_ENVIRONMENT: 'test',
        OTEL_EXPORTER_OTLP_ENDPOINT: collector.endpoint,
      },
      clock: globalThis,
      cwd: app.root,
    }).run();

    assert.equal(run.exitCode, 1, run.stderr);
    const logged = loggedIn(run.stderr);
    assert.equal(logged[0]?.event, 'environment.validation.failed');
    assertLostLogs(logged);
  }),
);

void test.each(
  ['OTEL_EXPORTER_OTLP_PROTOCOL', 'OTEL_EXPORTER_OTLP_LOGS_PROTOCOL'],
  (variable) =>
    test(`a start with ${variable}=grpc, over which evlog sends no log, exits 1 and names the variable`, async (t) => {
      await using receiver = await otlpReceiver();
      await using app = await appOnDisk();

      const run = await new Command('./src/server.ts', [], {
        env: { ...environment(receiver.endpoint), [variable]: 'grpc' },
        clock: globalThis,
        cwd: app.root,
      }).run({ signal: t.signal });

      assert.equal(run.exitCode, 1, run.stderr);
      // Below it, evlog says in plain text that it cannot send this event.
      const [refusal] = run.stderr.split('\n');
      assert.match(refusal ?? '', /"event":"environment\.validation\.failed"/);
      assert.match(refusal ?? '', new RegExp(`\\b${variable}\\b`));
    }),
);
