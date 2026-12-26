import assert from 'node:assert/strict';
import { chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command } from '@zukhruf/process';

import { generatorTree } from '../../../testing/generator-tree.ts';
import { linkPackages } from '../../../testing/link-packages.ts';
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

/**
 * The app that node-app writes, on disk. zukhruf does not install these three
 * packages, so stand-ins take their place: a terminus with no health check and
 * no drain, so a SIGTERM ends the server at once, a middleware that makes no
 * span, and an SDK that refuses to start. The e2e:image target runs the real
 * ones.
 */
async function appOnDisk() {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const files: Record<string, string> = {
    ...standIn('@godaddy/terminus', 'export function createTerminus() {}\n'),
    ...standIn(
      '@hono/otel',
      'export const httpInstrumentationMiddleware = () => (c, next) => next();\n',
    ),
    ...standIn(
      '@opentelemetry/sdk-node',
      "export function startNodeSdk() { throw new Error('The SDK starts'); }\n",
    ),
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
    '@zukhruf/evlog',
    '@zukhruf/process',
    'evlog',
    'hono',
    'zod',
  ]);
  const owned = resources.move();
  return {
    root: join(folder.path, 'apps/backend'),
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

test('a start with no HOST logs one event and exits 1, before the SDK and the server load', async () => {
  await using app = await appOnDisk();
  // The shebang of the file is the start command.
  await chmod(join(app.root, 'src/server.ts'), 0o755);

  const run = await new Command('./src/server.ts', [], {
    env: {
      PATH: process.env['PATH'],
      DEPLOYMENT_ENVIRONMENT: 'test',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318',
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
});
