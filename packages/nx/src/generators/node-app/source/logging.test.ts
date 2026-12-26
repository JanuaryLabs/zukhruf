import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { parseJson } from '@nx/devkit';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command } from '@zukhruf/process';

import { readManifest } from '../../../testing/generated-json.ts';
import {
  generatedFile,
  generatorTree,
} from '../../../testing/generator-tree.ts';
import { linkPackages } from '../../../testing/link-packages.ts';
import nodeAppGenerator from '../generator.ts';

// The wide event of one request to the app and logging modules that node-app
// writes, run in a child process on the packages they import, @zukhruf/evlog
// from its source: a probe route throws `thrown`, an expression with
// HTTPException in scope, and the event is read back from the log file in
// LOG_DIR. NODE_ENV is production, as the generated serve and image set it
// (ADR 0016), so evlog keeps whole stacks. The probe prints the X-Request-Id
// of the response.
async function wideEventOfThrow(
  thrown: string,
): Promise<{ event: Record<string, unknown>; requestId: string }> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const written = (path: string) => generatedFile(tree, `apps/backend/${path}`);
  const files = {
    'package.json': written('package.json'),
    // zukhruf does not install @hono/otel, so a middleware that makes no span
    // takes its place. The e2e:image target runs the real one.
    'node_modules/@hono/otel/package.json':
      '{ "name": "@hono/otel", "type": "module", "exports": "./index.js" }',
    'node_modules/@hono/otel/index.js':
      'export const httpInstrumentationMiddleware = () => (c, next) => next();\n',
    'src/app.ts': written('src/app.ts'),
    'src/logging.ts': written('src/logging.ts'),
    'src/routes/healthz.route.ts': written('src/routes/healthz.route.ts'),
    'probe.ts': `import { HTTPException } from 'hono/http-exception';

import app from './src/app.ts';
import { flushLogs } from './src/logging.ts';

app.get('/api/probe', () => {
  throw ${thrown};
});
const response = await app.request('/api/probe');
await flushLogs();
process.stdout.write(response.headers.get('x-request-id') ?? '');
`,
  };
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-', {
    files,
  });
  await linkPackages(folder.path, [
    '@zukhruf/evlog',
    '@opentelemetry/api',
    'evlog',
    'hono',
    '@sdk-it/hono',
  ]);
  const logDir = join(folder.path, 'logs');

  const run = await new Command(
    process.execPath,
    ['--conditions=@zukhruf/source', 'probe.ts'],
    {
      env: {
        LOG_DIR: logDir,
        NODE_ENV: 'production',
        DEPLOYMENT_ENVIRONMENT: 'test',
        BUILD_SHA: 'c0ffee',
      },
      clock: globalThis,
      cwd: folder.path,
    },
  ).run();

  assert.equal(run.exitCode, 0, run.stderr);
  return { event: await onlyEvent(logDir), requestId: run.stdout };
}

/** The one event in the log files of `logDir`. */
async function onlyEvent(logDir: string): Promise<Record<string, unknown>> {
  const events: unknown[] = [];
  // The drain also writes a .gitignore beside its .jsonl files.
  const logFiles = (await readdir(logDir)).filter((file) =>
    file.endsWith('.jsonl'),
  );
  for (const file of logFiles) {
    for (const line of (await readFile(join(logDir, file), 'utf8')).split(
      '\n',
    )) {
      if (line !== '') events.push(JSON.parse(line));
    }
  }
  assert.equal(events.length, 1, JSON.stringify(events));
  const [event] = events;
  if (typeof event !== 'object' || event === null) {
    throw new TypeError(`The log has no event: ${JSON.stringify(events)}`);
  }
  return { ...event };
}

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

test('a warning of the process is an event of the log with its code, and with NODE_NO_WARNINGS, which serve and the image set, the only line on stderr', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const written = (path: string) => generatedFile(tree, `apps/backend/${path}`);
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-', {
    files: {
      'package.json': written('package.json'),
      'src/logging.ts': written('src/logging.ts'),
      'probe.ts': `import { once } from 'node:events';

import { flushLogs } from './src/logging.ts';

const warned = once(process, 'warning');
process.emitWarning('The lease was not given back', { code: 'LEASE_KEPT' });
await warned;
await flushLogs();
`,
    },
  });
  await linkPackages(folder.path, [
    '@zukhruf/evlog',
    '@opentelemetry/api',
    'evlog',
    'hono',
  ]);
  const logDir = join(folder.path, 'logs');
  const { serve } = readManifest(tree, 'apps/backend/package.json').nx.targets;

  const run = await new Command(
    process.execPath,
    ['--conditions=@zukhruf/source', 'probe.ts'],
    {
      env: {
        ...serve.options.env,
        LOG_DIR: logDir,
        DEPLOYMENT_ENVIRONMENT: 'test',
      },
      clock: globalThis,
      cwd: folder.path,
    },
  ).run();

  assert.equal(run.exitCode, 0, run.stderr);
  // evlog writes a warning on stderr, and each line there is JSON.
  const lines = run.stderr.split('\n').filter((line) => line !== '');
  assert.deepEqual(
    lines.map((line) => parseJson<{ event: unknown }>(line).event),
    ['process.warning'],
  );
  assert.partialDeepStrictEqual(await onlyEvent(logDir), {
    level: 'warn',
    event: 'process.warning',
    error: { message: 'The lease was not given back', code: 'LEASE_KEPT' },
  });
  const dockerfile = written('Dockerfile');
  assert.match(
    dockerfile.slice(dockerfile.indexOf('AS runtime')),
    /^ENV NODE_NO_WARNINGS=1 OTEL_LOG_LEVEL=warn$/m,
  );
});

test('the log files go to LOG_DIR, and pretty output follows LOG_PRETTY, and the environment comes from DEPLOYMENT_ENVIRONMENT', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const logging = tree.read('apps/backend/src/logging.ts', 'utf-8') ?? '';
  assert.match(logging, /^const logDir = process\.env\.LOG_DIR;$/m);
  assert.match(
    logging,
    /const file =\n\s+logDir === undefined\n\s+\? undefined\n\s+: new FileSink\(\{\n\s+directory: logDir,/,
  );
  assert.match(logging, /^ {2}pretty: process\.env\.LOG_PRETTY === 'true',$/m);
  assert.match(
    logging,
    /^ {4}environment: process\.env\.DEPLOYMENT_ENVIRONMENT,$/m,
  );
  assert.doesNotMatch(logging, /NODE_ENV/);
  const env = tree.read('apps/backend/src/env.ts', 'utf-8') ?? '';
  assert.match(
    env,
    /^ {2}DEPLOYMENT_ENVIRONMENT: z\.enum\(\['local', 'test', 'production'\]\),$/m,
  );
  assert.match(env, /^ {2}LOG_DIR: z\.string\(\)\.min\(1\)\.optional\(\),$/m);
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
