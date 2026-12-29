import assert from 'node:assert/strict';
import { test } from 'node:test';

import { readTsconfig } from '../../../testing/generated-json.ts';
import { generatorTree } from '../../../testing/generator-tree.ts';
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
    [{ path: './tsconfig.app.json' }, { path: './tsconfig.test.json' }],
  );
});
