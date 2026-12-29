import assert from 'node:assert/strict';
import { test } from 'node:test';

import { generatorTree } from '../../testing/generator-tree.ts';
import renameEslintReactConfig from './rename-eslint-react-config.ts';

const path = 'apps/web/eslint.config.mjs';

test('a second run changes nothing', async () => {
  const tree = generatorTree();
  tree.write(
    path,
    `import zukhruf from '@zukhruf/eslint';\nexport default [...zukhruf.configs.react, { extends: ['zukhruf/react'] }];\n`,
  );
  const { nextSteps: first } = await renameEslintReactConfig(tree);
  const once = tree.read(path, 'utf8');

  const { nextSteps: second } = await renameEslintReactConfig(tree);

  assert.equal(tree.read(path, 'utf8'), once);
  assert.equal(first.length + second.length, 2);
});
