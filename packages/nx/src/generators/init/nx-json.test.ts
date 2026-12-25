import assert from 'node:assert/strict';

import { type NxJsonConfiguration, readJson, writeJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { generatorTree } from '../../testing/generator-tree.ts';
import { mergeNxJson, placePlugin, pluginName } from './nx-json.ts';

const order = [
  '@nx/js/typescript',
  '@nx/eslint/plugin',
  '@zukhruf/nx/lint',
  '@zukhruf/nx/format',
  '@zukhruf/nx/opentofu',
  '@zukhruf/nx/test',
  '@zukhruf/nx/api-report',
  '@zukhruf/nx/dataset',
  '@nx/js/node',
  '@nx/vite/plugin',
  '@nx/vitest',
  '@zukhruf/nx/prisma',
] as const;

void test.each(
  order.filter((plugin) => plugin !== '@zukhruf/nx/test'),
  (plugin) =>
    test(`${plugin} joins the other plugins at its place in the order`, () => {
      const others = order.filter((name) => name !== plugin);

      assert.deepEqual(placePlugin(others, plugin), order);
    }),
);

test('@zukhruf/nx/test, a plugin of init, joins right after the last plugin of init before it, so before an opentofu that is there', () => {
  const others = order.filter((name) => name !== '@zukhruf/nx/test');

  assert.deepEqual(placePlugin(others, '@zukhruf/nx/test'), [
    '@nx/js/typescript',
    '@nx/eslint/plugin',
    '@zukhruf/nx/lint',
    '@zukhruf/nx/format',
    '@zukhruf/nx/test',
    '@zukhruf/nx/opentofu',
    '@zukhruf/nx/api-report',
    '@zukhruf/nx/dataset',
    '@nx/js/node',
    '@nx/vite/plugin',
    '@nx/vitest',
    '@zukhruf/nx/prisma',
  ]);
});

void test.each(order, (plugin) =>
  test(`${plugin} joins plugins in the reverse order right after the last one that comes before it, and they keep their places`, () => {
    const reversed = order.filter((name) => name !== plugin).toReversed();

    const placed = placePlugin(reversed, plugin);

    const [first] = order;
    assert.equal(
      placed.indexOf(plugin),
      plugin === first ? 0 : placed.indexOf(first) + 1,
    );
    assert.deepEqual(
      placed.filter((name) => name !== plugin),
      reversed,
    );
  }),
);

test('a plugin goes after the options entry of the plugin before it, and before a plugin that the order does not list', () => {
  const format = { plugin: '@zukhruf/nx/format', options: {} };

  assert.deepEqual(
    placePlugin([format, '@nx/react/router-plugin'], '@zukhruf/nx/opentofu'),
    [format, '@zukhruf/nx/opentofu', '@nx/react/router-plugin'],
  );
});

void test.each(
  [
    {
      before: [
        '@nx/js/typescript',
        '@nx/eslint/plugin',
        '@nx/vite/plugin',
        '@nx/vitest',
        '@zukhruf/nx/opentofu',
      ],
      others: ['@nx/vite/plugin', '@nx/vitest', '@zukhruf/nx/opentofu'],
    },
    {
      before: ['@zukhruf/nx/format', '@zukhruf/nx/opentofu'],
      others: ['@zukhruf/nx/opentofu'],
    },
  ],
  ({ before, others }) =>
    test(`init after a dokploy that left ${before.join(', ')} puts its plugins together, before the others`, () => {
      const tree = generatorTree();
      writeJson(tree, 'nx.json', { plugins: before });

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
        ...others,
      ]);
    }),
);

test('a plugin that has an entry gets no second one, and stays where it is', () => {
  const entries = [
    { plugin: '@zukhruf/nx/opentofu', options: {} },
    '@zukhruf/nx/format',
  ];

  assert.deepEqual(placePlugin(entries, '@zukhruf/nx/opentofu'), entries);
});
