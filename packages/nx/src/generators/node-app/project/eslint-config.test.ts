import assert from 'node:assert/strict';
import { test } from 'node:test';

import { readManifest, readTsconfig } from '../../../testing/generated-json.ts';
import { generatorTree } from '../../../testing/generator-tree.ts';
import nodeAppGenerator from '../generator.ts';

test('a nested directory gets its paths right', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/team/backend' });

  const eslintConfig =
    tree.read('apps/team/backend/eslint.config.mjs', 'utf-8') ?? '';
  assert.match(eslintConfig, /from '\.\.\/\.\.\/\.\.\/eslint\.config\.mjs'/);
  assert.match(eslintConfig, /\.\.\.zukhruf\.configs\['hono'\]/);
  assert.match(eslintConfig, /\.\.\.modernNodeRecommended/);
  assert.match(eslintConfig, /startupFile: 'src\/env\.ts'/);
  assert.doesNotMatch(eslintConfig, /allowDefaultProject/);
  assert.equal(
    readTsconfig(tree, 'apps/team/backend/tsconfig.app.json').extends,
    '../../../tsconfig.base.json',
  );
  assert.equal(
    readManifest(tree, 'apps/team/backend/package.json').nx.targets.build
      .options.main,
    'apps/team/backend/src/server.ts',
  );
});
