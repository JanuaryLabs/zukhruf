import assert from 'node:assert/strict';
import { test } from 'node:test';

import { updateJson } from '@nx/devkit';

import { readKeys } from '../../testing/generated-json.ts';
import { initializedTree } from '../../testing/generator-tree.ts';
import keepSideEffectImportsInPlace from './keep-side-effect-imports-in-place.ts';

test('a value that is there stays', async () => {
  const tree = await initializedTree();
  updateJson(tree, '.prettierrc', (config: object) => ({
    ...config,
    importOrderSideEffects: true,
  }));

  await keepSideEffectImportsInPlace(tree);

  assert.equal(readKeys(tree, '.prettierrc').importOrderSideEffects, true);
});

test('a .prettierrc that is YAML stays as it is, and one next step gives the option to set by hand', async () => {
  const text = 'singleQuote: true\nimportOrder: []\n';
  const tree = await initializedTree();
  tree.write('.prettierrc', text);

  const { nextSteps } = await keepSideEffectImportsInPlace(tree);

  assert.equal(tree.read('.prettierrc', 'utf8'), text);
  assert.deepEqual(nextSteps, [
    'keep-side-effect-imports-in-place: .prettierrc is not the JSON object that init writes, so set "importOrderSideEffects": false in the Prettier options by hand (#7213).',
  ]);
});
