import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { test } from 'node:test';
import { parseEnv } from 'node:util';

import { parseJson } from '@nx/devkit';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command } from '@zukhruf/process';

import {
  generatedFile,
  generatorTree,
} from '../../../testing/generator-tree.ts';
import { linkPackages } from '../../../testing/link-packages.ts';
import {
  type ReceivedLog,
  otlpReceiver,
} from '../../../testing/otlp-receiver.ts';
import nodeAppGenerator from '../generator.ts';

/** An installed package of one file, in place of one that zukhruf does not install. */
const standIn = (name: string, source: string) => ({
  [`node_modules/${name}/package.json`]: JSON.stringify({
    name,
    type: 'module',
    exports: './index.js',
  }),
  [`node_modules/${name}/index.js`]: source,
});

const sdkThatPrintsItsResource =
  'export function startNodeSdk({ resourceAttributes }) { console.log(JSON.stringify(resourceAttributes)); }\n';

/** The start of the SDK with an instrumentation that emits one log record in a span. */
const sdkWithALogRecord = `import { ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { LoggerProvider } from '@opentelemetry/sdk-logs';

export function startNodeSdk({ logRecordProcessors }) {
  new LoggerProvider({ processors: logRecordProcessors }).getLogger('copier').emit({
    eventName: 'copy.finished',
    attributes: { rows: 7 },
    context: trace.setSpanContext(ROOT_CONTEXT, {
      traceId: '0af7651916cd43dd8448eb211c80319c',
      spanId: 'b7ad6b7169203331',
      traceFlags: 1,
    }),
  });
}
`;

/**
 * Runs `probe` beside the modules that node-app writes, in a child process on
 * the packages they import, @zukhruf/evlog from its source. The environment is
 * the one that the generated image sets, with `env`. NODE_ENV is production
 * there (ADR 0016), so evlog keeps whole stacks. The middleware of @hono/otel
 * makes no span and `sdk` stands in for the SDK, by default one that prints its resource: the e2e:image target runs the
 * real ones. `written` has each file that the run left in the folder.
 */
async function runProbe(
  probe: string,
  env: NodeJS.ProcessEnv,
  sdk = sdkThatPrintsItsResource,
) {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const generated = (path: string) => ({
    [path]: generatedFile(tree, `apps/backend/${path}`),
  });
  const files = {
    ...generated('package.json'),
    ...generated('src/app.ts'),
    ...generated('src/instrumentation.ts'),
    ...generated('src/logging.ts'),
    ...generated('src/routes/healthz.route.ts'),
    ...standIn(
      '@hono/otel',
      'export const httpInstrumentationMiddleware = () => (c, next) => next();\n',
    ),
    ...standIn(
      '@opentelemetry/instrumentation-runtime-node',
      'export class RuntimeNodeInstrumentation {}\n',
    ),
    ...standIn(
      '@opentelemetry/exporter-trace-otlp-proto',
      'export class OTLPTraceExporter {}\n',
    ),
    ...standIn('@opentelemetry/sdk-node', sdk),
    'probe.ts': probe,
  };
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-', {
    files,
  });
  await linkPackages(folder.path, [
    '@zukhruf/async',
    '@zukhruf/evlog',
    '@opentelemetry/api',
    '@opentelemetry/sdk-logs',
    '@opentelemetry/sdk-trace',
    '@opentelemetry/semantic-conventions',
    'evlog',
    'hono',
  ]);
  const before = await readdir(folder.path, { recursive: true });
  const [, imageEnv = ''] =
    /^ENV (NODE_NO_WARNINGS=.*)$/m.exec(
      generatedFile(tree, 'apps/backend/Dockerfile'),
    ) ?? [];

  const run = await new Command(
    process.execPath,
    ['--conditions=@zukhruf/source', 'probe.ts'],
    {
      env: {
        NODE_ENV: 'production',
        ...parseEnv(imageEnv.replaceAll(' ', '\n')),
        DEPLOYMENT_ENVIRONMENT: 'test',
        BUILD_SHA: 'c0ffee',
        ...env,
      },
      clock: globalThis,
      cwd: folder.path,
    },
  ).run();

  assert.equal(run.exitCode, 0, run.stderr);
  const after = await readdir(folder.path, { recursive: true });
  return { ...run, written: after.filter((path) => !before.includes(path)) };
}

/**
 * The wide event of one request to the generated app: `sent` as the collector
 * gets it, and `logged` as the line of the app's log. A probe route throws
 * `thrown`, an expression with HTTPException in scope. The probe prints the
 * X-Request-Id of the response.
 */
async function wideEventOfThrow(thrown: string) {
  await using receiver = await otlpReceiver();
  const { stdout, stderr } = await runProbe(
    `import { HTTPException } from 'hono/http-exception';

import app from './src/app.ts';
import { flushLogs } from './src/logging.ts';

app.get('/api/probe', () => {
  throw ${thrown};
});
const response = await app.request('/api/probe');
await flushLogs();
process.stdout.write('\\n' + response.headers.get('x-request-id'));
`,
    { OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint },
  );
  return {
    sent: onlyRecord(receiver.logs),
    logged: onlyEvent(`${stdout}\n${stderr}`),
    requestId: stdout.split('\n').at(-1) ?? '',
  };
}

/** The one record that the collector got, with the value of each attribute. */
function onlyRecord(logs: readonly ReceivedLog[]) {
  const [log] = logs;
  assert.ok(log, 'The collector got no record');
  assert.equal(logs.length, 1, JSON.stringify(logs));
  return {
    resource: log.resource,
    traceId: log.traceId,
    spanId: log.spanId,
    attributes: Object.fromEntries(
      log.attributes.map(({ key, value }): [string, unknown] => [
        key,
        Object.values(value)[0],
      ]),
    ),
  };
}

/** The one event that the app logged. */
function onlyEvent(output: string): Record<string, unknown> {
  const events = output.split('\n').filter((line) => line.startsWith('{'));
  assert.equal(events.length, 1, output);
  return parseJson<Record<string, unknown>>(events[0] ?? '');
}

const oneEvent = `import { flushLogs, log } from './src/logging.ts';

log.info({ event: 'order.placed', method: 'POST', order: { id: 7 } });
await flushLogs();
`;

test('an event reaches the collector as one OTLP log that names the service, and its shape is the compact one of evlog 3', async () => {
  await using receiver = await otlpReceiver();

  const { stderr, written } = await runProbe(oneEvent, {
    OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint,
  });

  assert.deepEqual(receiver.paths, ['/v1/logs']);
  assert.equal(receiver.logs.length, 1);
  const [log] = receiver.logs;
  assert.ok(log);
  assert.equal(log.resource['service.name'], 'backend');
  assert.equal(log.body, 'POST');
  assert.deepEqual(log.attributes.map(({ key }) => key).toSorted(), [
    'event',
    'http.request.method',
    'method',
    'order.id',
  ]);
  assert.partialDeepStrictEqual(onlyRecord(receiver.logs).attributes, {
    event: 'order.placed',
    'order.id': '7',
  });
  assert.equal(stderr, '');
  assert.deepEqual(written, []);
});

test('the logs and the spans name the same service, version and environment', async () => {
  await using receiver = await otlpReceiver();

  const { stdout } = await runProbe(
    `import './src/instrumentation.ts';\n${oneEvent}`,
    { OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint },
  );

  const spans = parseJson<object>(stdout.split('\n')[0] ?? '');
  assert.deepEqual(spans, {
    'service.name': 'backend',
    'service.version': 'c0ffee',
    'deployment.environment.name': 'test',
  });
  assert.partialDeepStrictEqual(receiver.logs[0]?.resource, spans);
});

test('a log record that an instrumentation emits reaches the collector as one event with the ids of its span', async () => {
  await using receiver = await otlpReceiver();

  await runProbe(
    `import './src/instrumentation.ts';
import { flushLogs } from './src/logging.ts';

await flushLogs();
`,
    { OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint },
    sdkWithALogRecord,
  );

  assert.partialDeepStrictEqual(onlyRecord(receiver.logs), {
    traceId: '0af7651916cd43dd8448eb211c80319c',
    spanId: 'b7ad6b7169203331',
    attributes: { event: 'copy.finished', rows: '7' },
  });
});

test('the logs leave as JSON whatever OTEL_EXPORTER_OTLP_PROTOCOL says', async () => {
  await using receiver = await otlpReceiver();

  await runProbe(oneEvent, {
    OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint,
    OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
  });

  assert.equal(onlyRecord(receiver.logs).attributes['event'], 'order.placed');
});

test('logs that the collector refuses are one line on stderr and no event, which the collector would refuse too', async () => {
  await using receiver = await otlpReceiver(401);

  const { stderr } = await runProbe(oneEvent, {
    OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint,
  });

  assert.equal(receiver.logs.length, 1);
  const lines = stderr.split('\n').filter((line) => line !== '');
  assert.equal(lines.length, 1, stderr);
  assert.partialDeepStrictEqual(parseJson<object>(lines[0] ?? ''), {
    level: 'warn',
    service: 'backend',
    event: 'process.warning',
    message: 'The otlp sink dropped 1 event(s): rejected',
  });
});

test('a thrown 4xx logs at warn, its error with no stack, and nothing beside it', async () => {
  const { sent, logged } = await wideEventOfThrow(
    "new HTTPException(422, { message: 'The dose is not a number', cause: { code: 'api/invalid-dose' } })",
  );

  assert.equal(logged['level'], 'warn');
  assert.equal(sent.attributes['status'], '422');
  const errors = Object.entries(sent.attributes).filter(([key]) =>
    /^(?:error|cause|requestLogs)\b/.test(key),
  );
  assert.deepEqual(Object.fromEntries(errors), {
    'error.name': 'Error',
    'error.message': 'The dose is not a number',
    'error.status': '422',
    'error.cause.code': 'api/invalid-dose',
  });
});

test('a thrown 500 logs at error, its error with the stack', async () => {
  const { sent, logged } = await wideEventOfThrow(
    "new Error('The pool is closed')",
  );

  assert.equal(logged['level'], 'error');
  assert.equal(sent.attributes['status'], '500');
  assert.equal(sent.attributes['error.message'], 'The pool is closed');
  assert.match(
    String(sent.attributes['error.stack']),
    /^Error: The pool is closed\n\s+at /,
  );
});

test('a warning of the process is an event of the log with its code, and with NODE_NO_WARNINGS, which the service and the image set, the only line on stderr', async () => {
  await using receiver = await otlpReceiver();

  const { stderr } = await runProbe(
    `import { once } from 'node:events';

import { flushLogs } from './src/logging.ts';

const warned = once(process, 'warning');
process.emitWarning('The lease was not given back', { code: 'LEASE_KEPT' });
await warned;
await flushLogs();
`,
    { OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint },
  );

  // evlog writes a warning on stderr, and each line there is JSON.
  const lines = stderr.split('\n').filter((line) => line !== '');
  assert.deepEqual(
    lines.map((line) => parseJson<{ event: unknown }>(line).event),
    ['process.warning'],
  );
  assert.equal(onlyEvent(stderr)['level'], 'warn');
  assert.partialDeepStrictEqual(onlyRecord(receiver.logs).attributes, {
    event: 'process.warning',
    'error.message': 'The lease was not given back',
    'error.code': 'LEASE_KEPT',
  });
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const dockerfile = generatedFile(tree, 'apps/backend/Dockerfile');
  assert.match(
    dockerfile.slice(dockerfile.indexOf('AS runtime')),
    /^ENV NODE_NO_WARNINGS=1 OTEL_LOG_LEVEL=warn$/m,
  );
});
