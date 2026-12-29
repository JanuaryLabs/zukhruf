import assert from 'node:assert/strict';

import {
  type NxJsonConfiguration,
  type PluginConfiguration,
  readJson,
  writeJson,
} from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { generatorTree } from '../../testing/generator-tree.ts';
import { pluginName } from '../init/nx-json.ts';
import prismaGenerator from '../prisma/generator.ts';
import reactAppGenerator from './generator.ts';

const initPlugins = [
  '@nx/js/typescript',
  '@nx/eslint/plugin',
  '@zukhruf/nx/lint',
  '@zukhruf/nx/format',
  '@zukhruf/nx/test',
  '@zukhruf/nx/api-report',
  '@zukhruf/nx/dataset',
];

/** The entries that @nx/vite and @nx/vitest write, the second with `testMode`. */
const webPlugins: PluginConfiguration[] = [
  {
    plugin: '@nx/vite/plugin',
    options: {
      buildTargetName: 'build',
      serveTargetName: 'serve',
      devTargetName: 'dev',
      previewTargetName: 'preview',
      serveStaticTargetName: 'serve-static',
      typecheckTargetName: 'typecheck',
      buildDepsTargetName: 'build-deps',
      watchDepsTargetName: 'watch-deps',
    },
  },
  {
    plugin: '@nx/vitest',
    options: {
      testTargetName: 'test',
      ciTargetName: 'test-ci',
      testMode: 'run',
    },
  },
];

test('react-app and prisma give the same plugins in either order (#10171)', async () => {
  const webFirst = generatorTree();
  const dbFirst = generatorTree();

  await reactAppGenerator(webFirst, { directory: 'apps/web' });
  await prismaGenerator(webFirst, { directory: 'packages/db' });
  await prismaGenerator(dbFirst, { directory: 'packages/db' });
  await reactAppGenerator(dbFirst, { directory: 'apps/web' });

  const { plugins } = readJson<NxJsonConfiguration>(dbFirst, 'nx.json');
  assert.deepEqual(plugins?.map(pluginName), [
    ...initPlugins,
    '@nx/vite/plugin',
    '@nx/vitest',
    '@zukhruf/nx/prisma',
  ]);
  assert.deepEqual(
    plugins,
    readJson<NxJsonConfiguration>(webFirst, 'nx.json').plugins,
  );
});

test('a web plugin that was there keeps its place and its options', async () => {
  const tree = generatorTree();
  const vite = { plugin: '@nx/vite/plugin', options: { devTargetName: 'dev' } };
  writeJson(tree, 'nx.json', { plugins: ['@zukhruf/nx/prisma', vite] });

  await reactAppGenerator(tree, { directory: 'apps/web' });

  const plugins = readJson<NxJsonConfiguration>(tree, 'nx.json').plugins ?? [];
  assert.deepEqual(
    plugins.filter((entry) => !initPlugins.includes(pluginName(entry))),
    ['@zukhruf/nx/prisma', vite, webPlugins[1]],
  );
});
