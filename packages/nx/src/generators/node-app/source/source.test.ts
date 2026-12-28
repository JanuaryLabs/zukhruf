import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';

import * as ts from 'typescript';

import { TemporaryFiles } from '@zukhruf/fs';

import {
  generatedFile,
  generatorTree,
} from '../../../testing/generator-tree.ts';
import { linkPackages } from '../../../testing/link-packages.ts';
import nodeAppGenerator from '../generator.ts';

test('writes the Hono boot files and removes the scaffolding of @nx/node', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const server = tree.read('apps/backend/src/server.ts', 'utf-8') ?? '';
  assert.match(
    server,
    /^#!.*\n\/\/ @nx-target-name: serve\nimport '\.\/startup\.ts';/,
  );
  assert.match(server, /createTerminus\(/);
  assert.match(server, /await flushLogs\(\)/);
  // --import loads env.ts before each other module.
  assert.doesNotMatch(server, /env\.ts';/);
  assert.doesNotMatch(
    generatedFile(tree, 'apps/backend/src/startup.ts'),
    /env\.ts';/,
  );
  const app = tree.read('apps/backend/src/app.ts', 'utf-8') ?? '';
  assert.match(app, /app\.route\('\/api', api\);/);
  assert.match(app, /import\('\.\/routes\/healthz\.route\.ts'\)/);
  assert.doesNotMatch(app, /ui\.route\.ts/);
  const logging = tree.read('apps/backend/src/logging.ts', 'utf-8') ?? '';
  assert.match(logging, /^export const service = 'backend';$/m);
  assert.ok(!tree.exists('apps/backend/src/main.ts'), 'main.ts of @nx/node');
  assert.ok(!tree.exists('apps/backend/src/assets/.gitkeep'));
  assert.ok(!tree.exists('.vscode/launch.json'), 'launch.json of @nx/node');
});

test('the backend sends the default metrics of the SDK and those of the Node runtime', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const instrumentation = generatedFile(
    tree,
    'apps/backend/src/instrumentation.ts',
  );
  assert.match(
    instrumentation,
    /^import \{ RuntimeNodeInstrumentation \} from '@opentelemetry\/instrumentation-runtime-node';$/m,
  );
  assert.match(
    instrumentation,
    /^ +instrumentations: \[new RuntimeNodeInstrumentation\(\)\],$/m,
  );
  // An empty list turns off the reader that the SDK makes itself.
  assert.doesNotMatch(instrumentation, /metricReaders/);
});

// The modules that node-app writes type-check against @zukhruf/evlog's
// source, through its @zukhruf/source condition, with the tsconfigs of
// node-app and init: what a new app's typecheck sees once npm installs the
// release.
test('the app, env and logging modules that node-app writes type-check against @zukhruf/evlog', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const files: Record<string, string> = {
    // zukhruf does not install @hono/otel. The e2e:smoke target type-checks a
    // new app against the real one.
    'node_modules/@hono/otel/package.json':
      '{ "name": "@hono/otel", "type": "module", "types": "./index.d.ts" }',
    'node_modules/@hono/otel/index.d.ts': `import type { Context, MiddlewareHandler } from 'hono';

export declare function httpInstrumentationMiddleware(config: {
  getRoute: (c: Context) => string | undefined;
  getUrlFull: (c: Context) => string | undefined;
  spanNameFactory: (c: Context) => string;
}): MiddlewareHandler;
`,
  };
  for (const path of [
    'tsconfig.base.json',
    'apps/backend/tsconfig.app.json',
    'apps/backend/src/app.ts',
    'apps/backend/src/env.ts',
    'apps/backend/src/logging.ts',
    'apps/backend/src/routes/healthz.route.ts',
  ]) {
    files[path] = generatedFile(tree, path);
  }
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
    'zod',
    '@types/node',
  ]);
  const configPath = join(folder.path, 'apps/backend/tsconfig.app.json');
  const config = ts.getParsedCommandLineOfConfigFile(
    configPath,
    { customConditions: ['@zukhruf/source'], noEmit: true },
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} },
  );
  assert.ok(config, `${configPath} does not parse`);
  // server.ts and instrumentation.ts import packages that zukhruf does not
  // install, and startup.ts only server.ts imports.
  const roots = config.fileNames.filter(
    (file) => !/\/src\/(?:server|startup|instrumentation)\.ts$/.test(file),
  );

  const program = ts.createProgram(roots, config.options);

  const appFolder = join(folder.path, 'apps/backend/');
  const diagnostics = ts
    .getPreEmitDiagnostics(program)
    .filter((diagnostic) => diagnostic.file?.fileName.startsWith(appFolder));
  assert.deepEqual(
    diagnostics.map((diagnostic) =>
      ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
    ),
    [],
  );
  assert.ok(
    program
      .getSourceFiles()
      .some((file) =>
        file.fileName.endsWith('/packages/evlog/src/hono/request-logging.ts'),
      ),
    'the program did not read the source of @zukhruf/evlog',
  );
});
