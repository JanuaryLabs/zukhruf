import assert from 'node:assert/strict';
import { test } from 'node:test';

import { writeJson } from '@nx/devkit';

import { changes, generatorTree } from '../../testing/generator-tree.ts';
import useEslintTailwindExport from './use-eslint-tailwind-export.ts';

const path = 'apps/web/eslint.config.mjs';

test("'zukhruf/tailwind' in an extends array becomes the import, and the plugin import stays", async () => {
  const tree = generatorTree();
  tree.write(
    path,
    `import zukhruf from '@zukhruf/eslint';\nexport default [{ plugins: { zukhruf }, extends: ['zukhruf/shadcn', "zukhruf/tailwind"] }];\n`,
  );

  await useEslintTailwindExport(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import zukhruf from '@zukhruf/eslint';\nimport tailwind from '@zukhruf/eslint/tailwind';\nexport default [{ plugins: { zukhruf }, extends: ['zukhruf/shadcn', tailwind] }];\n`,
  );
});

test('a second run changes nothing', async () => {
  const tree = generatorTree();
  writeJson(tree, 'package.json', {
    name: 'repo',
    devDependencies: { '@zukhruf/eslint': '0.8.381' },
  });
  tree.write(
    path,
    `import zukhruf from '@zukhruf/eslint';\nexport default [...zukhruf.configs.tailwind, { plugins: { zukhruf }, extends: ['zukhruf/tailwind'] }];\n`,
  );
  await useEslintTailwindExport(tree);
  const once = changes(tree);

  const { nextSteps } = await useEslintTailwindExport(tree);

  assert.deepEqual(changes(tree), once);
  assert.deepEqual(nextSteps, []);
});
