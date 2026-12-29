import assert from 'node:assert/strict';
import { test } from 'node:test';

import { writeJson } from '@nx/devkit';

import { changes, generatorTree } from '../../testing/generator-tree.ts';
import usePackageJsonRepositoryRules from './use-package-json-repository-rules.ts';

const path = 'eslint.config.mjs';

test('a second run changes nothing', async () => {
  const tree = generatorTree();
  writeJson(tree, 'package.json', {
    name: 'repo',
    repository: 'https://github.com/acme/repo',
    devDependencies: { '@zukhruf/eslint': '0.8.382' },
  });
  tree.write(
    path,
    `import { manifest } from '@zukhruf/eslint/nx';\nexport default [...manifest.configs.recommended, { rules: { 'manifest/provenance-repository': 'warn' } }];\n`,
  );
  await usePackageJsonRepositoryRules(tree);
  const once = changes(tree);

  const { nextSteps } = await usePackageJsonRepositoryRules(tree);

  assert.deepEqual(changes(tree), once);
  assert.deepEqual(nextSteps, []);
});
