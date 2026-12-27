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

/**
 * Runs `probe` beside the modules that node-app writes, in a child process on
 * the packages they import, @zukhruf/evlog from its source. The environment is
 * the one that the generated image sets, with `env`. NODE_ENV is production
 * there (ADR 0016), so evlog keeps whole stacks. The middleware of @hono/otel
 * makes no span and the SDK prints its resource: the e2e:image target runs the
 * real ones. `written` has each file that the run left in the folder.
 */
async function runProbe(probe: string, env: NodeJS.ProcessEnv) {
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
      '@opentelemetry/sdk-node',
      'export function startNodeSdk({ resourceAttributes }) { console.log(JSON.stringify(resourceAttributes)); }\n',
    ),
    'probe.ts': probe,
  };
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-', {
    files,
  });
  await linkPackages(folder.path, [
    '@zukhruf/async',
    '@zukhruf/evlog',
    '@opentelemetry/api',
    '@opentelemetry/semantic-conventions',
    'evlog',
    'hono',
    '@sdk-it/hono',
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
 * The wide event of one request to the generated app, as the collector gets it:
 * a probe route throws `thrown`, an expression with HTTPException in scope. The
 * probe prints the X-Request-Id of the response.
 */
async function wideEventOfThrow(
  thrown: string,
): Promise<{ event: Record<string, unknown>; requestId: string }> {
  await using receiver = await otlpReceiver();
  const { stdout } = await runProbe(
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
    event: onlyEvent(receiver.logs),
    requestId: stdout.split('\n').at(-1) ?? '',
  };
}

/** The one event that the collector got. */
function onlyEvent(logs: readonly ReceivedLog[]): Record<string, unknown> {
  assert.equal(logs.length, 1, JSON.stringify(logs));
  return parseJson<Record<string, unknown>>(logs[0]?.body ?? '');
}

const oneEvent = `import { flushLogs, log } from './src/logging.ts';

log.info({ event: 'order.placed', method: 'POST', order: { id: 7 } });
await flushLogs();
`;

test('with an endpoint, an event reaches the collector as one OTLP log that names the service, and its shape is the JSON of evlog 2', async () => {
  await using receiver = await otlpReceiver();

  const { stderr, written } = await runProbe(oneEvent, {
    OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint,
  });

  assert.deepEqual(receiver.paths, ['/v1/logs']);
  const event = onlyEvent(receiver.logs);
  assert.partialDeepStrictEqual(event, {
    level: 'info',
    service: 'backend',
    event: 'order.placed',
    order: { id: 7 },
  });
  const [log] = receiver.logs;
  assert.ok(log);
  assert.equal(log.resource['service.name'], 'backend');
  // evlog 3 flattens `order` to `order.id` and adds http.request.method.
  assert.deepEqual(log.attributes.map(({ key }) => key).toSorted(), [
    'event',
    'method',
    'order',
  ]);
  assert.equal(stderr, '');
  assert.deepEqual(written, []);
});

test('with no endpoint, nothing is sent and nothing is written to disk, also with a LOG_DIR', async () => {
  const { stdout, written } = await runProbe(
    `import { subscribe } from 'node:diagnostics_channel';

let requests = 0;
subscribe('undici:request:create', () => { requests += 1; });
const { flushLogs, log } = await import('./src/logging.ts');
log.info({ event: 'order.placed' });
await flushLogs();
console.log(JSON.stringify({ requests }));
`,
    { LOG_DIR: 'logs' },
  );

  const [event, sent] = stdout.trim().split('\n');
  assert.match(event ?? '', /"event":"order\.placed"/);
  assert.equal(sent, '{"requests":0}');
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

test('a process that is no image names no version', async () => {
  await using receiver = await otlpReceiver();

  await runProbe(oneEvent, {
    BUILD_SHA: undefined,
    OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint,
  });

  const [log] = receiver.logs;
  assert.ok(log);
  assert.equal('service.version' in log.resource, false);
});

test('with no DEPLOYMENT_ENVIRONMENT, the event and its resource say unknown, not production', async () => {
  await using receiver = await otlpReceiver();

  await runProbe(oneEvent, {
    DEPLOYMENT_ENVIRONMENT: undefined,
    OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint,
  });

  assert.equal(onlyEvent(receiver.logs)['environment'], 'unknown');
  assert.partialDeepStrictEqual(receiver.logs[0]?.resource, {
    'deployment.environment.name': 'unknown',
    'deployment.environment': 'unknown',
  });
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

test('a new app names no log file', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const naming = tree
    .listChanges()
    .filter(({ content }) => /LOG_DIR|FileSink/.test(content?.toString() ?? ''))
    .map(({ path }) => path);
  // .dockerignore keeps .evlog, but names neither.
  assert.deepEqual(naming, []);
});

test('a thrown 4xx logs at warn, its error with no stack, and nothing beside it', async () => {
  const { event } = await wideEventOfThrow(
    "new HTTPException(422, { message: 'The dose is not a number', cause: { code: 'api/invalid-dose' } })",
  );

  assert.equal(event['level'], 'warn');
  assert.equal(event['status'], 422);
  assert.deepEqual(event['error'], {
    name: 'Error',
    message: 'The dose is not a number',
    status: 422,
    cause: { code: 'api/invalid-dose' },
  });
  assert.equal(event['cause'], undefined);
  assert.equal(event['requestLogs'], undefined);
});

test('a thrown 500 logs at error, its error with the stack', async () => {
  const { event } = await wideEventOfThrow("new Error('The pool is closed')");

  assert.equal(event['level'], 'error');
  assert.equal(event['status'], 500);
  assert.partialDeepStrictEqual(event['error'], {
    message: 'The pool is closed',
  });
  assert.match(
    String(Reflect.get(Object(event['error']), 'stack')),
    /^Error: The pool is closed\n\s+at /,
  );
});

test('the wide event names the route that answered, not the middleware that logs it', async () => {
  const { event } = await wideEventOfThrow("new Error('The pool is closed')");

  assert.equal(event['route'], '/api/probe');
});

test('the X-Request-Id of the response finds the wide event', async () => {
  const { event, requestId } = await wideEventOfThrow(
    "new Error('The pool is closed')",
  );

  assert.notEqual(requestId, '');
  assert.equal(event['requestId'], requestId);
});

test('each wide event names the deployment environment and the commit, from DEPLOYMENT_ENVIRONMENT and BUILD_SHA', async () => {
  const { event } = await wideEventOfThrow("new Error('The pool is closed')");

  assert.equal(event['environment'], 'test');
  assert.equal(event['commitHash'], 'c0ffee');
});

test('each wide event has the commit as its version, which evlog gives an error tracker as the release', async () => {
  const { event } = await wideEventOfThrow("new Error('The pool is closed')");

  assert.equal(event['version'], 'c0ffee');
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
  assert.partialDeepStrictEqual(onlyEvent(receiver.logs), {
    level: 'warn',
    event: 'process.warning',
    error: { message: 'The lease was not given back', code: 'LEASE_KEPT' },
  });
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const dockerfile = generatedFile(tree, 'apps/backend/Dockerfile');
  assert.match(
    dockerfile.slice(dockerfile.indexOf('AS runtime')),
    /^ENV NODE_NO_WARNINGS=1 OTEL_LOG_LEVEL=warn$/m,
  );
});

test('pretty output follows LOG_PRETTY, and the environment comes from DEPLOYMENT_ENVIRONMENT', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const logging = tree.read('apps/backend/src/logging.ts', 'utf-8') ?? '';
  assert.match(logging, /^ {2}pretty: process\.env\.LOG_PRETTY === 'true',$/m);
  assert.match(
    logging,
    /^const environment =\n {2}'DEPLOYMENT_ENVIRONMENT' in process\.env\n {4}\? process\.env\.DEPLOYMENT_ENVIRONMENT\n {4}: 'unknown';$/m,
  );
  assert.doesNotMatch(logging, /NODE_ENV/);
  const env = tree.read('apps/backend/src/env.ts', 'utf-8') ?? '';
  assert.match(
    env,
    /^ {2}DEPLOYMENT_ENVIRONMENT: z\.enum\(\['local', 'test', 'production'\]\),$/m,
  );
  assert.match(
    env,
    /^ {2}LOG_PRETTY: z\.enum\(\['true', 'false'\]\)\.optional\(\),$/m,
  );
  assert.match(
    tree.read('apps/backend/.env.example', 'utf-8') ?? '',
    /^DEPLOYMENT_ENVIRONMENT=local$/m,
  );
});

test('logging.ts writes only the facts of the app: the level, the request id, the route and the redaction come from @zukhruf/evlog', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const logging = tree.read('apps/backend/src/logging.ts', 'utf-8') ?? '';
  assert.match(logging, /^ {2}extends: serverPreset\(\),$/m);
  assert.doesNotMatch(
    logging,
    /levelFromStatus|requestId|routePath|matchedRoutes|logError|'password'|'token'/,
  );
  const app = tree.read('apps/backend/src/app.ts', 'utf-8') ?? '';
  assert.match(
    app,
    /app\.use\(\n(?:\s+\/\/.*\n)*\s+contextStorage\(\),\n[\s\S]*\n {2}requestLogging\(config\),/,
  );
});

test('logging.ts declares no variable of Hono: @zukhruf/evlog/hono types log and requestId beside requestLogging()', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const logging = tree.read('apps/backend/src/logging.ts', 'utf-8') ?? '';
  assert.doesNotMatch(logging, /declare module|ContextVariableMap|evlog\/hono/);
});
