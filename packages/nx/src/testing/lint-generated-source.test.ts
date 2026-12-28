import assert from 'node:assert/strict';
import { test } from 'node:test';

import authGenerator from '../generators/auth/generator.ts';
import libraryGenerator from '../generators/library/generator.ts';
import nodeAppGenerator from '../generators/node-app/generator.ts';
import pairGenerator from '../generators/pair/generator.ts';
import prismaGenerator from '../generators/prisma/generator.ts';
import reactAppGenerator from '../generators/react-app/generator.ts';
import { generatorTree } from './generator-tree.ts';
import { lintGeneratedSource } from './lint-generated-source.ts';

test('the TypeScript of node-app, pair in the backend, prisma, auth and library has no finding of the lint config that the generators write beside it, typed rules included', async (t) => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });
  await authGenerator(tree, { backend: 'apps/backend', db: 'packages/db' });
  await libraryGenerator(tree, {
    importPath: '@acme/durations',
    visibility: 'private',
    description: 'Durations as a person reads them.',
  });
  // The typed rules need the generated client and vite-plugin-compression2, which are not here.
  tree.delete('apps/web');

  const { files, findings } = await lintGeneratedSource(tree, {
    signal: t.signal,
  });

  assert.deepEqual(findings, []);
  const read = new Set(files);
  assert.deepEqual(
    [
      'apps/backend/src/app.ts',
      'apps/backend/src/app.test.ts',
      'apps/backend/src/auth.cli.ts',
      'apps/backend/src/routes/ui.route.ts',
      'apps/backend/src/server.ts',
      'packages/db/prisma.config.ts',
      'packages/durations/src/index.ts',
    ].filter((path) => !read.has(path)),
    [],
    'files that ESLint did not read',
  );
});
