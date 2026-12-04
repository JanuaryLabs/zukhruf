import '../../testing/temporary-workspace-root.ts';

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  type NxJsonConfiguration,
  type Tree,
  readJson,
  readJsonFile,
  updateJson,
} from '@nx/devkit';

import {
  changes,
  generatorTree,
  initializedTree,
} from '../../testing/generator-tree.ts';
import excludeDocumentationFromProduction from './exclude-documentation-from-production.ts';

const documentation = [
  '!{projectRoot}/README.md',
  '!{projectRoot}/CONTEXT.md',
  '!{projectRoot}/CHANGELOG.md',
  '!{projectRoot}/docs/**',
];

test('a repo that ran init before the documentation left production gets the nx.json that init writes now', async () => {
  const today = await initializedTree();
  const tree = await initializedTree();
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => {
    nxJson.namedInputs = {
      ...nxJson.namedInputs,
      production: (nxJson.namedInputs?.['production'] ?? []).filter(
        (input) => typeof input !== 'string' || !documentation.includes(input),
      ),
    };
    return nxJson;
  });

  await excludeDocumentationFromProduction(tree);

  assert.deepEqual(readJson(tree, 'nx.json'), readJson(today, 'nx.json'));
});

test('a production of its own keeps its entries and gets only the documentation paths it lacks', async () => {
  const tree = await initializedTree();
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => {
    nxJson.namedInputs = {
      ...nxJson.namedInputs,
      production: [
        'default',
        '!{projectRoot}/sdk-it.config.ts',
        '!{projectRoot}/CONTEXT.md',
      ],
    };
    return nxJson;
  });

  await excludeDocumentationFromProduction(tree);

  assert.deepEqual(readJson(tree, 'nx.json').namedInputs.production, [
    'default',
    '!{projectRoot}/sdk-it.config.ts',
    '!{projectRoot}/CONTEXT.md',
    '!{projectRoot}/README.md',
    '!{projectRoot}/CHANGELOG.md',
    '!{projectRoot}/docs/**',
  ]);
});

test('a repo with no production gets the production that init writes', async () => {
  const today = await initializedTree();
  const tree = await initializedTree();
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => {
    delete nxJson.namedInputs?.['production'];
    return nxJson;
  });

  await excludeDocumentationFromProduction(tree);

  assert.deepEqual(
    readJson(tree, 'nx.json').namedInputs.production,
    readJson(today, 'nx.json').namedInputs.production,
  );
});

test('a second run changes nothing', async () => {
  const tree = await initializedTree();
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => {
    delete nxJson.namedInputs?.['production'];
    return nxJson;
  });
  await excludeDocumentationFromProduction(tree);
  const once = tree.read('nx.json', 'utf8');

  await excludeDocumentationFromProduction(tree);

  assert.equal(tree.read('nx.json', 'utf8'), once);
});

test('a repo whose nx.json init did not write gets no change', async () => {
  const tree = generatorTree();
  const before = changes(tree);

  await excludeDocumentationFromProduction(tree);

  assert.deepEqual(changes(tree), before);
});

test('a repo with only some of the plugins that init writes gets no change', async () => {
  const tree = await initializedTree();
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => {
    delete nxJson.namedInputs?.['production'];
    assert.ok(nxJson.plugins, 'init writes plugins');
    nxJson.plugins = nxJson.plugins.filter(
      (plugin) =>
        (typeof plugin === 'string' ? plugin : plugin.plugin) !==
        '@zukhruf/nx/test',
    );
    return nxJson;
  });
  const before = readJson(tree, 'nx.json');

  await excludeDocumentationFromProduction(tree);

  assert.deepEqual(readJson(tree, 'nx.json'), before);
});

test('migrations.json names the module of the migration, so nx migrate runs it', () => {
  const { generators } = readJsonFile<{
    generators: Record<string, { implementation: string }>;
  }>(join(import.meta.dirname, '../../../migrations.json'));

  assert.equal(
    generators['exclude-documentation-from-production']?.implementation,
    './dist/migrations/update-0-8-347/exclude-documentation-from-production.js',
  );
});
