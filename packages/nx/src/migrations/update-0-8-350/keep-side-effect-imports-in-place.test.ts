import assert from 'node:assert/strict';
import { join } from 'node:path';

import { readJsonFile, updateJson, writeJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { readKeys } from '../../testing/generated-json.ts';
import {
  changes,
  generatorTree,
  initializedTree,
} from '../../testing/generator-tree.ts';
import keepSideEffectImportsInPlace from './keep-side-effect-imports-in-place.ts';

test('a repo that ran init before the option gets the .prettierrc that init writes now', async () => {
  const today = await initializedTree();
  const tree = await initializedTree();
  updateJson(tree, '.prettierrc', (config: Record<string, unknown>) => {
    delete config['importOrderSideEffects'];
    return config;
  });

  await keepSideEffectImportsInPlace(tree);

  assert.deepEqual(
    readKeys(tree, '.prettierrc'),
    readKeys(today, '.prettierrc'),
  );
});

test('an override on one line keeps its layout', async () => {
  const tree = await initializedTree();
  const options = `  "singleQuote": true,
  "overrides": [{ "files": "*.css", "options": { "singleQuote": false } }]
}
`;
  tree.write('.prettierrc', `{\n${options}`);

  await keepSideEffectImportsInPlace(tree);

  assert.equal(
    tree.read('.prettierrc', 'utf8'),
    `{\n  "importOrderSideEffects": false,\n${options}`,
  );
});

test('a value that is there stays', async () => {
  const tree = await initializedTree();
  updateJson(tree, '.prettierrc', (config: object) => ({
    ...config,
    importOrderSideEffects: true,
  }));

  await keepSideEffectImportsInPlace(tree);

  assert.equal(readKeys(tree, '.prettierrc').importOrderSideEffects, true);
});

test('a second run writes nothing', async () => {
  const tree = await initializedTree();
  writeJson(tree, '.prettierrc', { singleQuote: true });
  await keepSideEffectImportsInPlace(tree);
  const once = tree.read('.prettierrc', 'utf8');

  await keepSideEffectImportsInPlace(tree);

  assert.equal(tree.read('.prettierrc', 'utf8'), once);
  assert.deepEqual(JSON.parse(once ?? ''), {
    singleQuote: true,
    importOrderSideEffects: false,
  });
});

test('a repo whose nx.json init did not write gets no change', async () => {
  const tree = generatorTree();
  writeJson(tree, '.prettierrc', { singleQuote: true });
  const before = changes(tree);

  await keepSideEffectImportsInPlace(tree);

  assert.deepEqual(changes(tree), before);
});

test('a repo that ran init and has no .prettierrc gets none', async () => {
  const tree = await initializedTree();
  tree.delete('.prettierrc');

  await keepSideEffectImportsInPlace(tree);

  assert.equal(tree.exists('.prettierrc'), false);
});

void test.each(
  [
    { shape: 'YAML', text: 'singleQuote: true\nimportOrder: []\n' },
    {
      shape: 'a JSON string that names a shared config',
      text: '"@acme/prettier-config"\n',
    },
    { shape: 'the JSON value null', text: 'null\n' },
    { shape: 'a JSON array', text: '[]\n' },
  ],
  ({ shape, text }) =>
    test(`a .prettierrc that is ${shape} stays as it is, and one next step gives the option to set by hand`, async () => {
      const tree = await initializedTree();
      tree.write('.prettierrc', text);

      const { nextSteps } = await keepSideEffectImportsInPlace(tree);

      assert.equal(tree.read('.prettierrc', 'utf8'), text);
      assert.deepEqual(nextSteps, [
        'keep-side-effect-imports-in-place: .prettierrc is not the JSON object that init writes, so set "importOrderSideEffects": false in the Prettier options by hand (#7213).',
      ]);
    }),
);

test('migrations.json names the module of the migration, so nx migrate runs it', () => {
  const { generators } = readJsonFile<{
    generators: Record<string, { implementation: string }>;
  }>(join(import.meta.dirname, '../../../migrations.json'));

  assert.equal(
    generators['keep-side-effect-imports-in-place']?.implementation,
    './dist/migrations/update-0-8-350/keep-side-effect-imports-in-place.js',
  );
});
