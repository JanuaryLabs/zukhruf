import { test } from 'node:test';

import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { typescriptRuleTester } from '../testing/rule-tester.ts';
import plugin from './plugin.ts';

test('island/no-console is silent in the shutdown of @zukhruf/shutdown, which replaces the crash report of Node.js, and reports its other files and other packages', async () => {
  // Arrange: two islands, the owner and another package.
  await using workspace = await fixtureWorkspace({
    'nx.json': '{}',
    'packages/shutdown/package.json': JSON.stringify({
      name: '@zukhruf/shutdown',
    }),
    'packages/shutdown/project.json': JSON.stringify({
      tags: ['layer:island'],
    }),
    'packages/other/package.json': JSON.stringify({ name: '@acme/other' }),
    'packages/other/project.json': JSON.stringify({ tags: ['layer:island'] }),
  });
  const code = `export const report = (error: unknown) => console.error(error);`;

  // Act and Assert
  typescriptRuleTester().run('no-console', plugin.rules['no-console'], {
    valid: [
      { code, filename: workspace.path('packages/shutdown/src/shutdown.ts') },
    ],
    invalid: [
      {
        code,
        filename: workspace.path('packages/shutdown/src/index.ts'),
        errors: [{ messageId: 'console' }],
      },
      {
        code,
        filename: workspace.path('packages/other/src/shutdown.ts'),
        errors: [{ messageId: 'console' }],
      },
    ],
  });
});
