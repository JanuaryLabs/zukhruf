import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import prismaGenerator from '../../generators/prisma/generator.ts';
import { backendToday } from '../../testing/backend-today.ts';
import { fileContents, generatedFile } from '../../testing/generator-tree.ts';
import { restoreSharedImages } from '../../testing/restore-shared-images.ts';
import nameLocalImagesByStack from './name-local-images-by-stack.ts';

const workspace = (bundler: 'esbuild' | 'none') =>
  backendToday(async (tree) => {
    await prismaGenerator(tree, {
      directory: 'packages/db',
      backend: 'apps/backend',
    });
  }, bundler);

void test.each(['esbuild', 'none'] as const, (bundler) =>
  test(`the images of 0.8.850 with --bundler=${bundler} get the names of a fresh workspace, and a second run changes nothing`, async () => {
    const tree = await workspace(bundler);
    const fresh = fileContents(tree);
    restoreSharedImages(tree);
    const compose = generatedFile(tree, 'compose.yml');
    assert.match(compose, /image: \$\{BACKEND_IMAGE:-acme-backend/);
    assert.match(compose, /image: \$\{MIGRATE_IMAGE:-acme-db-migrate\}/);

    nameLocalImagesByStack(tree);
    const migrated = fileContents(tree);
    nameLocalImagesByStack(tree);

    assert.deepEqual(migrated, fresh);
    assert.deepEqual(fileContents(tree), migrated);
  }),
);

test('only the image lines of compose.yml change, whatever the layout of the rest', async () => {
  const tree = await workspace('esbuild');
  restoreSharedImages(tree);
  const mine = `  mine:
    image: postgres:18
    command:
      sh -c "
      first
      && second"
    healthcheck:
      test:
        pg_isready
        -U postgres
`;
  tree.write(
    'compose.yml',
    generatedFile(tree, 'compose.yml').replace(
      /^services:\n/m,
      (line) => line + mine,
    ),
  );
  const lines = generatedFile(tree, 'compose.yml').split('\n');

  nameLocalImagesByStack(tree);

  const changed = generatedFile(tree, 'compose.yml')
    .split('\n')
    .flatMap((line, index) => (line === lines[index] ? [] : [line.trim()]));
  assert.deepEqual(changed, [
    'image: ${BACKEND_IMAGE:-${COMPOSE_PROJECT_NAME}-backend${BACKEND_WATCH:+-watch}}',
    'image: ${BACKEND_IMAGE:-${COMPOSE_PROJECT_NAME}-backend${BACKEND_WATCH:+-watch}}',
    'image: ${MIGRATE_IMAGE:-${COMPOSE_PROJECT_NAME}-migrate}',
    'image: ${MIGRATE_IMAGE:-${COMPOSE_PROJECT_NAME}-migrate}',
  ]);
});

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
