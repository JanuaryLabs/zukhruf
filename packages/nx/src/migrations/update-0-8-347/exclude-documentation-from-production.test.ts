import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type NxJsonConfiguration, updateJson } from '@nx/devkit';

import { readNxJson } from '../../testing/generated-json.ts';
import { initializedTree } from '../../testing/generator-tree.ts';
import excludeDocumentationFromProduction from './exclude-documentation-from-production.ts';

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

  assert.deepEqual(readNxJson(tree).namedInputs.production, [
    'default',
    '!{projectRoot}/sdk-it.config.ts',
    '!{projectRoot}/CONTEXT.md',
    '!{projectRoot}/README.md',
    '!{projectRoot}/CHANGELOG.md',
    '!{projectRoot}/docs/**',
  ]);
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
  const before = readNxJson(tree);

  await excludeDocumentationFromProduction(tree);

  assert.deepEqual(readNxJson(tree), before);
});
