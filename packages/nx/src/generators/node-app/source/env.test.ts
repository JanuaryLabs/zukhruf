import assert from 'node:assert/strict';
import { test } from 'node:test';

import { generatorTree } from '../../../testing/generator-tree.ts';
import nodeAppGenerator from '../generator.ts';

test('env.ts declares no NODE_ENV, and a backend alone serves no UI', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const env = tree.read('apps/backend/src/env.ts', 'utf-8') ?? '';
  assert.doesNotMatch(env, /NODE_ENV|UI_ROOT/);
  assert.doesNotMatch(
    tree.read('apps/backend/src/app.ts', 'utf-8') ?? '',
    /UI_ROOT|ui\.route/,
  );
  assert.doesNotMatch(
    tree.read('apps/backend/Dockerfile', 'utf-8') ?? '',
    /UI_ROOT/,
  );
});
