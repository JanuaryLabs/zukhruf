import assert from 'node:assert/strict';

import { type NxJsonConfiguration, readJson, writeJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { generatorTree } from '../../testing/generator-tree.ts';
import nodeAppGenerator from '../node-app/generator.ts';
import dokployGenerator from './generator.ts';

void test.each(
  [
    {
      state: 'no format plugin',
      before: ['@nx/js/typescript', '@nx/eslint/plugin', '@nx/vite/plugin'],
      after: [
        '@nx/js/typescript',
        '@nx/eslint/plugin',
        '@zukhruf/nx/opentofu',
        '@nx/vite/plugin',
      ],
    },
    {
      state: 'the format plugin',
      before: [
        '@nx/js/typescript',
        '@nx/eslint/plugin',
        '@zukhruf/nx/lint',
        '@zukhruf/nx/format',
        '@zukhruf/nx/test',
        '@nx/vite/plugin',
      ],
      after: [
        '@nx/js/typescript',
        '@nx/eslint/plugin',
        '@zukhruf/nx/lint',
        '@zukhruf/nx/format',
        '@zukhruf/nx/opentofu',
        '@zukhruf/nx/test',
        '@nx/vite/plugin',
      ],
    },
    {
      state: 'an eslint plugin after the format plugin',
      before: ['@nx/js/typescript', '@zukhruf/nx/format', '@nx/eslint/plugin'],
      after: [
        '@nx/js/typescript',
        '@zukhruf/nx/format',
        '@nx/eslint/plugin',
        '@zukhruf/nx/opentofu',
      ],
    },
  ],
  ({ state, before, after }) =>
    test(`an nx.json with ${state} gets the opentofu plugin at its place in the order`, async () => {
      const tree = generatorTree();
      await nodeAppGenerator(tree, { directory: 'apps/backend' });
      writeJson(tree, 'nx.json', { plugins: before });

      await dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' });

      assert.deepEqual(
        readJson<NxJsonConfiguration>(tree, 'nx.json').plugins,
        after,
      );
    }),
);
