import { test } from 'node:test';

import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { typescriptRuleTester } from '../testing/rule-tester.ts';
import plugin from './plugin.ts';

test('island/no-process-env is silent in the launch of @zukhruf/process, which builds a child process environment, and reports its other files and other packages', async () => {
  // Arrange: two islands, the owner and another package.
  await using workspace = await fixtureWorkspace({
    'nx.json': '{}',
    'packages/process/package.json': JSON.stringify({
      name: '@zukhruf/process',
    }),
    'packages/process/project.json': JSON.stringify({ tags: ['layer:island'] }),
    'packages/other/package.json': JSON.stringify({ name: '@acme/other' }),
    'packages/other/project.json': JSON.stringify({ tags: ['layer:island'] }),
  });
  const code = `export const path = process.env.PATH;`;

  // Act and Assert
  typescriptRuleTester().run('no-process-env', plugin.rules['no-process-env'], {
    valid: [
      { code, filename: workspace.path('packages/process/src/launch.ts') },
    ],
    invalid: [
      {
        code,
        filename: workspace.path('packages/process/src/keeper.ts'),
        errors: [{ messageId: 'matched' }],
      },
      {
        code,
        filename: workspace.path('packages/other/src/launch.ts'),
        errors: [{ messageId: 'matched' }],
      },
    ],
  });
});
