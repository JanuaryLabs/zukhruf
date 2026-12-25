import assert from 'node:assert/strict';

import {
  type NxJsonConfiguration,
  type Tree,
  readJson,
  writeJson,
} from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { readManifest, readNxJson } from '../../../testing/generated-json.ts';
import {
  generatorTree,
  rootPackageNames,
} from '../../../testing/generator-tree.ts';
import { pluginName } from '../../init/nx-json.ts';
import prismaGenerator from '../../prisma/generator.ts';
import reactAppGenerator from '../../react-app/generator.ts';
import nodeAppGenerator from '../generator.ts';

const addWebApp = (tree: Tree) =>
  reactAppGenerator(tree, { directory: 'apps/web' });
const addDbPackage = (tree: Tree) =>
  prismaGenerator(tree, { directory: 'packages/db' });

void test.each(
  [
    {
      earlier: 'a web app',
      generators: [addWebApp],
      plugins: ['@nx/vite/plugin', '@nx/vitest'],
    },
    {
      earlier: 'a db package',
      generators: [addDbPackage],
      plugins: ['@zukhruf/nx/prisma'],
    },
    {
      earlier: 'a web app and a db package',
      generators: [addWebApp, addDbPackage],
      plugins: ['@nx/vite/plugin', '@nx/vitest', '@zukhruf/nx/prisma'],
    },
  ],
  ({ earlier, generators, plugins }) =>
    test(`node-app after ${earlier} puts @nx/js/node before their plugins (#10171)`, async () => {
      const tree = generatorTree();
      for (const generate of generators) await generate(tree);

      await nodeAppGenerator(tree, { directory: 'apps/backend' });

      const nxJson = readJson<NxJsonConfiguration>(tree, 'nx.json');
      assert.deepEqual(nxJson.plugins?.map(pluginName), [
        '@nx/js/typescript',
        '@nx/eslint/plugin',
        '@zukhruf/nx/lint',
        '@zukhruf/nx/format',
        '@zukhruf/nx/test',
        '@zukhruf/nx/api-report',
        '@zukhruf/nx/dataset',
        '@nx/js/node',
        ...plugins,
      ]);
    }),
);

test('the portless target starts the proxy unprivileged on HTTPS, with no TLD', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.deepEqual(readNxJson(tree).targetDefaults.portless, {
    options: { env: { PORTLESS_UNPRIVILEGED: '1', PORTLESS_HTTPS: '1' } },
  });
});

test('a portless proxy env that is there keeps its values', async () => {
  const tree = generatorTree();
  writeJson(tree, 'nx.json', {
    targetDefaults: {
      portless: {
        options: {
          env: {
            PORTLESS_TLD: 'dev.example.com,localhost',
            PORTLESS_HTTPS: '0',
          },
        },
      },
    },
  });

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.deepEqual(readNxJson(tree).targetDefaults.portless.options.env, {
    PORTLESS_TLD: 'dev.example.com,localhost',
    PORTLESS_HTTPS: '0',
    PORTLESS_UNPRIVILEGED: '1',
  });
});

test('a generator default that is there keeps its value and its place', async () => {
  const tree = generatorTree();
  writeJson(tree, 'nx.json', {
    generators: {
      '@nx/node': { application: { docker: true, linter: 'none' } },
    },
  });

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const options = Object.entries(
    readNxJson(tree).generators['@nx/node'].application,
  );
  assert.deepEqual(options.slice(0, 2), [
    ['docker', true],
    ['linter', 'none'],
  ]);
});

test('serve runs on Node: nx.json registers @nx/js/node in place of @nx/js/tsx, and the root installs no tsx (#9834)', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const plugins = readJson<NxJsonConfiguration>(tree, 'nx.json').plugins ?? [];
  const names = plugins.map((entry) =>
    typeof entry === 'string' ? entry : entry.plugin,
  );
  assert.ok(names.includes('@nx/js/node'), names.join(', '));
  assert.ok(!names.includes('@nx/js/tsx'), names.join(', '));
  assert.ok(!rootPackageNames(tree).includes('tsx'));
});

test('a @nx/js/tsx entry and a tsx that were there stay, and @nx/js/node joins them', async () => {
  const tree = generatorTree();
  writeJson(tree, 'nx.json', {
    ...readJson<NxJsonConfiguration>(tree, 'nx.json'),
    plugins: ['@nx/js/tsx'],
  });
  writeJson(tree, 'package.json', {
    ...readManifest(tree, 'package.json'),
    devDependencies: { tsx: '4.23.16' },
  });

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const plugins = readJson<NxJsonConfiguration>(tree, 'nx.json').plugins ?? [];
  assert.ok(plugins.includes('@nx/js/tsx'));
  assert.ok(plugins.includes('@nx/js/node'));
  assert.equal(
    readManifest(tree, 'package.json').devDependencies.tsx,
    '4.23.16',
  );
});
