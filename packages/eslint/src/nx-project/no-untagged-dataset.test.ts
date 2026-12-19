import { test } from '@zukhruf/parameterized-test';

import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { jsonRuleTester } from '../testing/rule-tester.ts';
import rule from './no-untagged-dataset.ts';

const ruleTester = jsonRuleTester();

const RULE = 'no-untagged-dataset';

void test.each(
  [
    {
      by: 'its package name',
      file: 'packages/eval/package.json',
      manifest: { name: '@acme/eval-dataset' },
      data: { project: '@acme/eval-dataset', name: 'eval-dataset' },
    },
    {
      by: 'its project name',
      file: 'packages/pages/project.json',
      manifest: { name: 'dataset', tags: [] },
      data: { project: 'dataset', name: 'dataset' },
    },
    {
      by: 'its folder',
      file: 'packages/ipay-dataset/project.json',
      manifest: { name: 'ipay', tags: ['scope:x'] },
      data: { project: 'ipay', name: 'ipay-dataset' },
    },
  ],
  ({ by, file, manifest, data }) =>
    test(`a project named as a dataset by ${by} without the type:dataset tag is reported`, async () => {
      // Arrange
      const code = JSON.stringify(manifest);
      await using workspace = await fixtureWorkspace({
        'nx.json': '{}',
        [file]: code,
      });

      // Act + Assert
      ruleTester.run(RULE, rule, {
        valid: [],
        invalid: [
          {
            code,
            filename: workspace.path(file),
            errors: [{ messageId: 'untagged', data }],
          },
        ],
      });
    }),
);

void test.each(
  [
    {
      as: 'a dataset tagged in its project.json',
      file: 'packages/pages-dataset/project.json',
      manifest: { name: 'pages-dataset', tags: ['type:dataset'] },
    },
    {
      as: 'a dataset tagged in the nx key of its package.json',
      file: 'packages/dataset/package.json',
      manifest: { name: '@acme/dataset', nx: { tags: ['type:dataset'] } },
    },
    {
      as: 'a …datasets library',
      file: 'packages/datasets/package.json',
      manifest: { name: '@acme/datasets' },
    },
    {
      as: 'an unrelated project',
      file: 'packages/search/project.json',
      manifest: { name: 'search', tags: ['scope:x'] },
    },
  ],
  ({ as, file, manifest }) =>
    test(`${as} passes`, async () => {
      // Arrange
      const code = JSON.stringify(manifest);
      await using workspace = await fixtureWorkspace({
        'nx.json': '{}',
        [file]: code,
      });

      // Act + Assert
      ruleTester.run(RULE, rule, {
        valid: [{ code, filename: workspace.path(file) }],
        invalid: [],
      });
    }),
);
