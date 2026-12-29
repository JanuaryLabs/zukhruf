import assert from 'node:assert/strict';

import { type NxJsonConfiguration, readJson, writeJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { generatorTree } from '../../testing/generator-tree.ts';
import { mergeNxJson, placePlugin, pluginName } from './nx-json.ts';

test('a plugin goes after the options entry of the plugin before it, and before a plugin that the order does not list', () => {
  const format = { plugin: '@zukhruf/nx/format', options: {} };

  assert.deepEqual(
    placePlugin([format, '@nx/react/router-plugin'], '@zukhruf/nx/opentofu'),
    [format, '@zukhruf/nx/opentofu', '@nx/react/router-plugin'],
  );
});

test('init after a dokploy that left @zukhruf/nx/format, @zukhruf/nx/opentofu puts its plugins together, before the others', () => {
  const tree = generatorTree();
  writeJson(tree, 'nx.json', {
    plugins: ['@zukhruf/nx/format', '@zukhruf/nx/opentofu'],
  });

  mergeNxJson(tree);

  const { plugins = [] } = readJson<NxJsonConfiguration>(tree, 'nx.json');
  assert.deepEqual(plugins.map(pluginName), [
    '@nx/js/typescript',
    '@nx/eslint/plugin',
    '@zukhruf/nx/lint',
    '@zukhruf/nx/format',
    '@zukhruf/nx/test',
    '@zukhruf/nx/api-report',
    '@zukhruf/nx/dataset',
    '@zukhruf/nx/opentofu',
  ]);
});

test('a plugin that has an entry gets no second one, and stays where it is', () => {
  const entries = [
    { plugin: '@zukhruf/nx/opentofu', options: {} },
    '@zukhruf/nx/format',
  ];

  assert.deepEqual(placePlugin(entries, '@zukhruf/nx/opentofu'), entries);
});
