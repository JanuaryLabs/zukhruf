import assert from 'node:assert/strict';
import { test } from 'node:test';

import { readTsconfig } from '../../../testing/generated-json.ts';
import {
  generatedFile,
  generatorTree,
} from '../../../testing/generator-tree.ts';
import nodeAppGenerator from '../generator.ts';

test('the tsconfigs keep type-check output out of dist', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const app = readTsconfig(tree, 'apps/backend/tsconfig.app.json');
  assert.deepEqual(app.compilerOptions, {
    outDir: 'out-tsc',
    rootDir: 'src',
    tsBuildInfoFile: 'out-tsc/tsconfig.app.tsbuildinfo',
    types: ['node'],
  });
  assert.deepEqual(app.exclude, ['src/**/*.test.ts', 'src/testing/**']);
  assert.deepEqual(
    readTsconfig(tree, 'apps/backend/tsconfig.test.json').include,
    ['src/**/*.test.ts', 'src/testing/**/*.ts'],
  );
  assert.deepEqual(
    readTsconfig(tree, 'apps/backend/tsconfig.json').references,
    [
      { path: './tsconfig.app.json' },
      { path: './tsconfig.test.json' },
      { path: './tsconfig.scripts.json' },
    ],
  );
});

test('sdk-it.config.ts and openapi.ts are type-checked by tsconfig.scripts.json, not by the default project of typed lint', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.ok(tree.exists('apps/backend/sdk-it.config.ts'));
  assert.ok(tree.exists('apps/backend/openapi.ts'));
  const scripts = readTsconfig(tree, 'apps/backend/tsconfig.scripts.json');
  assert.deepEqual(scripts.include, ['openapi.ts', 'sdk-it.config.ts']);
  assert.match(scripts.compilerOptions.outDir, /^out-tsc\//);
  assert.match(scripts.compilerOptions.tsBuildInfoFile, /^out-tsc\//);
  assert.ok(
    readTsconfig(tree, 'apps/backend/tsconfig.json').references.some(
      (reference: { path: string }) =>
        reference.path === './tsconfig.scripts.json',
    ),
  );
  assert.deepEqual(
    ['eslint.config.mjs', 'apps/backend/eslint.config.mjs'].filter((config) =>
      generatedFile(tree, config).includes('allowDefaultProject'),
    ),
    [],
  );
});
