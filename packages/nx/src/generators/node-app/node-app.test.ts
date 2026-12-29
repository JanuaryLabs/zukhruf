import assert from 'node:assert/strict';

import { updateJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import addLocalPostgres from '../../migrations/update-0-8-40/add-local-postgres.ts';
import nodeEnvProduction from '../../migrations/update-0-8-40/node-env-production.ts';
import moveBackendsToHono5 from '../../migrations/update-0-8-639/move-backends-to-hono-5.ts';
import moveBackendsToZukhrufEvlog from '../../migrations/update-0-8-639/move-backends-to-zukhruf-evlog.ts';
import moveBackendsToSdkItFieldBuilder from '../../migrations/update-0-8-645/move-backends-to-sdk-it-field-builder.ts';
import exit1AfterACrash from '../../migrations/update-0-8-680/exit-1-after-a-crash.ts';
import { onShutdownOption } from '../../migrations/update-0-8-680/written-before-shutdown.ts';
import moveBackendsToSdkIt05343 from '../../migrations/update-0-8-682/move-backends-to-sdk-it-0-53-43.ts';
import serveBackendsOnNode from '../../migrations/update-0-8-730/serve-backends-on-node.ts';
import type { GeneratedManifest } from '../../testing/generated-json.ts';
import {
  fileContents,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import { restoreHostServe } from '../../testing/restore-host-serve.ts';
import authGenerator from '../auth/generator.ts';
import pairGenerator from '../pair/generator.ts';
import prismaGenerator from '../prisma/generator.ts';
import reactAppGenerator from '../react-app/generator.ts';
import sdkItGenerator from '../sdk-it/generator.ts';
import nodeAppGenerator from './generator.ts';

test('prisma, pair and auth take a backend that has no sdk-it.config.ts', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await sdkItGenerator(tree, { directory: 'apps/backend' });
  tree.delete('apps/backend/sdk-it.config.ts');
  await reactAppGenerator(tree, { directory: 'apps/web' });

  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });
  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });
  await authGenerator(tree, { backend: 'apps/backend', db: 'packages/db' });

  assert.match(generatedFile(tree, 'apps/backend/src/startup.ts'), /@acme\/db/);
  const app = generatedFile(tree, 'apps/backend/src/app.ts');
  assert.match(app, /ui\.route\.ts/);
  assert.match(app, /auth\.route\.ts/);
});

test('node-app run again keeps each file of a backend that has no sdk-it.config.ts', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await sdkItGenerator(tree, { directory: 'apps/backend' });
  tree.delete('apps/backend/sdk-it.config.ts');
  for (const path of ['src/app.ts', 'src/server.ts', 'eslint.config.mjs']) {
    const file = `apps/backend/${path}`;
    tree.write(file, `${generatedFile(tree, file)}// Mine.\n`);
  }
  const before = fileContents(tree);

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const after = fileContents(tree);
  assert.deepEqual(
    new Map([...before.keys()].map((path) => [path, after.get(path)])),
    before,
  );
});

void test.each(
  [
    ['add-local-postgres', addLocalPostgres],
    ['node-env-production', nodeEnvProduction],
    ['move-backends-to-hono-5', moveBackendsToHono5],
    ['move-backends-to-zukhruf-evlog', moveBackendsToZukhrufEvlog],
    ['move-backends-to-sdk-it-field-builder', moveBackendsToSdkItFieldBuilder],
    ['exit-1-after-a-crash', exit1AfterACrash],
    ['move-backends-to-sdk-it-0-53-43', moveBackendsToSdkIt05343],
    ['serve-backends-on-node', serveBackendsOnNode],
  ] as const,
  ([name, migrate]) =>
    test(`${name} finds a backend that has no sdk-it.config.ts`, async () => {
      const tree = generatorTree();
      await nodeAppGenerator(tree, { directory: 'apps/backend' });
      await prismaGenerator(tree, {
        directory: 'packages/db',
        backend: 'apps/backend',
      });
      await sdkItGenerator(tree, { directory: 'apps/backend' });
      tree.delete('apps/backend/sdk-it.config.ts');
      restoreHostServe(tree);
      // Each edit puts the backend behind for at least one migration of the table.
      updateJson(
        tree,
        'apps/backend/package.json',
        (manifest: GeneratedManifest) => {
          manifest.dependencies.hono = '4.13.0';
          manifest.dependencies['@sdk-it/hono'] = '0.46.2';
          const { serve } = manifest.nx.targets;
          serve.options.env.NODE_ENV = 'development';
          Reflect.deleteProperty(serve, 'dependsOn');
          return manifest;
        },
      );
      tree.write('apps/backend/src/logging.ts', 'export {};\n');
      const server = 'apps/backend/src/server.ts';
      tree.write(
        server,
        generatedFile(tree, server)
          .replace(`  ${onShutdownOption}`, '')
          .replace(/^#!.*\n/, '#!/usr/bin/env tsx\n'),
      );
      const before = fileContents(tree);

      const { nextSteps } = await migrate(tree);

      const written = [...fileContents(tree)]
        .filter(([path, content]) => content !== before.get(path))
        .map(([path]) => path);
      assert.ok(
        [...written, ...nextSteps].some((entry) =>
          entry.includes('apps/backend/'),
        ),
        `${name} changed nothing of apps/backend and named no step for it`,
      );
    }),
);
