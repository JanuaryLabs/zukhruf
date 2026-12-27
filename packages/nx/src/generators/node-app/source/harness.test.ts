import assert from 'node:assert/strict';
import { chmod } from 'node:fs/promises';
import { join } from 'node:path';

import { parseJson } from '@nx/devkit';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

import { generatorTree } from '../../../testing/generator-tree.ts';
import { linkPackages } from '../../../testing/link-packages.ts';
import {
  collectorThatIsDown,
  otlpReceiver,
} from '../../../testing/otlp-receiver.ts';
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

const terminusWithNoDrain = 'export function createTerminus() {}\n';

/** A terminus that runs the stop of the app on a SIGTERM, and then exits 0. */
const terminusWithAStop = `export function createTerminus(server, { onSignal, onShutdown }) {
  process.once('SIGTERM', async () => {
    await onSignal();
    await onShutdown();
    process.exit(0);
  });
}
`;

const sdkThatRefusesToStart =
  "export function startNodeSdk() { throw new Error('The SDK starts'); }\n";

/** An SDK whose last export runs `shutdown`, the body of a function. */
const sdkWithShutdown = (shutdown: string) =>
  `export const startNodeSdk = () => ({ shutdown: async () => { ${shutdown} } });\n`;

/**
 * The app that node-app writes, on disk. zukhruf does not install these three
 * packages, so stand-ins take their place: `terminus`, by default one with no
 * drain, so a SIGTERM ends the server at once, a middleware that makes no span,
 * and `sdk`, by default one that refuses to start. The e2e:image target runs
 * the real ones.
 */
async function appOnDisk({
  terminus = terminusWithNoDrain,
  sdk = sdkThatRefusesToStart,
} = {}) {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const files: Record<string, string> = {
    ...standIn('@godaddy/terminus', terminus),
    ...standIn(
      '@hono/otel',
      'export const httpInstrumentationMiddleware = () => (c, next) => next();\n',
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
    '@opentelemetry/semantic-conventions',
    '@sdk-it/hono',
    '@zukhruf/async',
    '@zukhruf/evlog',
    '@zukhruf/process',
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

test('the tests of a new app pass against its server on a free port, the server gets no variable of the test process, and with no endpoint it starts no OpenTelemetry SDK', async () => {
  await using app = await appOnDisk();

  const run = await new Command(
    process.execPath,
    ['--test', '--test-reporter=tap', 'src/app.test.ts'],
    {
      // Nx loads the .env of the project into its test target. The build sha
      // would fail the health check, the host would stop the server, and the
      // endpoint would start the SDK.
      env: {
        BUILD_SHA: 'c0ffee',
        HOST: 'not-a-host',
        PORT: '3000',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318',
      },
      clock: globalThis,
      cwd: app.root,
    },
  ).run();

  assert.equal(run.exitCode, 0, `${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /^# pass 2$/m);
});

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
  assert.deepEqual(
    receiver.logs.map(({ body }) => body),
    lines,
  );
});

/** The events of the lines of an output, each of which must be JSON. */
const loggedIn = (output: string) =>
  output
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => parseJson<{ event: string; message?: string }>(line));

/** Starts the server of the app, sends it a SIGTERM, and gives its end. */
async function stopped(root: string, endpoint: string, signal: AbortSignal) {
  await using server = await new Command('./src/server.ts', [], {
    env: {
      PATH: process.env['PATH'],
      NODE_NO_WARNINGS: '1',
      DEPLOYMENT_ENVIRONMENT: 'test',
      HOST: '127.0.0.1',
      PORT: '0',
      OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
    },
    clock: globalThis,
    cwd: root,
  }).start({ ready: { line: /"event":"server\.started"/ }, signal });
  const start = performance.now();
  server.signal('SIGTERM');
  const { exitCode } = await server.ended;
  return {
    exitCode,
    seconds: (performance.now() - start) / 1000,
    logged: loggedIn(server.stderrTail()),
  };
}

const collectorsThatAreDown = ['refuses', 'never answers'] as const;

void test.each(collectorsThatAreDown, (how) =>
  test(`with a collector that ${how} and an export of the spans that never ends, a stop exits 0 before Docker kills it, and says that it lost the spans and logs`, async (t) => {
    await using collector = await collectorThatIsDown(how);
    await using app = await appOnDisk({
      terminus: terminusWithAStop,
      sdk: sdkWithShutdown(
        'await new Promise((resolve) => setTimeout(resolve, 60_000));',
      ),
    });

    const { exitCode, seconds, logged } = await stopped(
      app.root,
      collector.endpoint,
      t.signal,
    );

    assert.equal(exitCode, 0);
    assert.ok(seconds < 10, `the stop took ${seconds.toFixed(1)} s`);
    const events = logged.map(({ event }) => event);
    assert.ok(events.includes('telemetry.shutdown.failed'), events.join());
    assertLostLogs(logged);
  }),
);

test('the event of a failed export of the spans reaches a collector that takes the logs', async (t) => {
  await using receiver = await otlpReceiver();
  await using app = await appOnDisk({
    terminus: terminusWithAStop,
    sdk: sdkWithShutdown("throw new Error('401 Unauthorized');"),
  });

  const { exitCode } = await stopped(app.root, receiver.endpoint, t.signal);

  assert.equal(exitCode, 0);
  assert.deepEqual(
    receiver.logs
      .flatMap(({ body }) => loggedIn(body))
      .map(({ event }) => event),
    ['server.started', 'server.shutdown.started', 'telemetry.shutdown.failed'],
  );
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
      await using app = await appOnDisk();

      const run = await new Command('./src/server.ts', [], {
        env: {
          PATH: process.env['PATH'],
          NODE_NO_WARNINGS: '1',
          DEPLOYMENT_ENVIRONMENT: 'test',
          HOST: '127.0.0.1',
          PORT: '0',
          [variable]: 'grpc',
        },
        clock: globalThis,
        cwd: app.root,
      }).run({ signal: t.signal });

      assert.equal(run.exitCode, 1, run.stderr);
      const [refusal] = loggedIn(run.stderr);
      assert.equal(refusal?.event, 'environment.validation.failed');
      assert.match(run.stderr, new RegExp(`\\b${variable}\\b`));
    }),
);
