import assert from 'node:assert/strict';
import { test } from 'node:test';

import prismaGenerator from '../../generators/prisma/generator.ts';
import { backendToday } from '../../testing/backend-today.ts';
import { fileContents, generatedFile } from '../../testing/generator-tree.ts';
import nameLocalImagesByStack from './name-local-images-by-stack.ts';

const workspace = (bundler: 'esbuild' | 'none') =>
  backendToday(async (tree) => {
    await prismaGenerator(tree, {
      directory: 'packages/db',
      backend: 'apps/backend',
    });
  }, bundler);

test('an image that a person named stays', async () => {
  const tree = await workspace('esbuild');
  tree.write(
    'compose.yml',
    generatedFile(tree, 'compose.yml').replaceAll(
      '${COMPOSE_PROJECT_NAME}-backend',
      'our-api',
    ),
  );
  const written = fileContents(tree);

  nameLocalImagesByStack(tree);

  assert.deepEqual(fileContents(tree), written);
});
