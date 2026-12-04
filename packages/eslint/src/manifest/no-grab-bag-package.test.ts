import { test } from 'node:test';

import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { jsonRuleTester } from '../testing/rule-tester.ts';
import rule from './no-grab-bag-package.ts';

const ruleTester = jsonRuleTester();

test('a workspace package whose last name segment is a grab-bag is reported, scoped or not', async () => {
  // Arrange
  await using workspace = await fixtureWorkspace({ 'nx.json': '{}' });
  const filename = workspace.path('packages/any/package.json');

  // Act + Assert
  ruleTester.run('no-grab-bag-package', rule, {
    valid: [],
    invalid: [
      {
        code: JSON.stringify({ name: '@x/core' }),
        filename,
        errors: [
          { messageId: 'grabBag', data: { name: '@x/core', segment: 'core' } },
        ],
      },
      {
        code: JSON.stringify({ name: '@x/shared' }),
        filename,
        errors: [
          {
            messageId: 'grabBag',
            data: { name: '@x/shared', segment: 'shared' },
          },
        ],
      },
      {
        code: JSON.stringify({ name: 'utils' }),
        filename,
        errors: [
          { messageId: 'grabBag', data: { name: 'utils', segment: 'utils' } },
        ],
      },
    ],
  });
});

test('a name that only contains a grab-bag word, or names a concept, passes', async () => {
  // Arrange
  await using workspace = await fixtureWorkspace({ 'nx.json': '{}' });
  const filename = workspace.path('packages/any/package.json');

  // Act + Assert
  ruleTester.run('no-grab-bag-package', rule, {
    valid: [
      { code: JSON.stringify({ name: '@x/backlog-store' }), filename },
      { code: JSON.stringify({ name: '@x/core-web' }), filename },
      { code: JSON.stringify({ name: '@core/backlog' }), filename },
      { code: JSON.stringify({ version: '1.0.0' }), filename },
    ],
    invalid: [],
  });
});

test('the workspace root package.json is not checked', async () => {
  // Arrange
  const code = JSON.stringify({
    name: '@x/shared',
    workspaces: ['packages/*'],
  });
  await using workspace = await fixtureWorkspace({ 'package.json': code });

  // Act + Assert
  ruleTester.run('no-grab-bag-package', rule, {
    valid: [
      { code, filename: workspace.path('package.json') },
      {
        code: JSON.stringify({ name: '@x/source', workspaces: ['packages/*'] }),
        filename: workspace.path('package.json'),
      },
    ],
    invalid: [],
  });
});
