import assert from 'node:assert/strict';

import { describe, test } from '@zukhruf/parameterized-test';

import {
  type RuleUnderTest,
  reportedLines,
} from '../testing/reported-lines.ts';

const RULE: RuleUnderTest = {
  id: 'tests/no-app-code-import',
  configs: ['zukhruf/base', 'zukhruf/tests'],
  workspace: { 'apps/server/package.json': '{ "name": "server" }' },
  message: /takes the app's own code\. Use the harness/,
};

// Each test starts processes of its own over a workspace of its own, so the
// tests run at the same time.
describe('no-app-code-import', () => {
  test('an import of app code is reported in every form: static, type-only, for its side effect, a re-export and a dynamic import', async () => {
    // Act
    const lines = await reportedLines(
      RULE,
      'apps/server/src/orders/orders.test.ts',
      [
        `import { env } from '../env.ts';`,
        `import type { Server } from './server.ts';`,
        `import './startup.ts';`,
        `export { route } from './route.ts';`,
        `export * from '../schema.ts';`,
        `export const lazy = await import('../../main.ts');`,
        `export type { Server };`,
        `export { env };`,
      ],
    );

    // Assert
    assert.deepEqual(lines, [1, 2, 3, 4, 5, 6]);
  });

  void test.each(
    [
      '../warehouse/testing-notes.ts',
      './load-testing/run.ts',
      './testing.ts',
      '../testing/../env.ts',
      '../testing/fakes/../../env.ts',
      '..',
    ],
    (path) =>
      test(`${path} does not lead into a testing folder and is reported`, async () => {
        // Act
        const lines = await reportedLines(
          RULE,
          'apps/server/src/orders/orders.test.ts',
          [`import { value } from '${path}';`, `export { value };`],
        );

        // Assert
        assert.deepEqual(lines, [1]);
      }),
  );

  test('a test in the test folder of the app imports the files of that folder and of a testing folder, and no other file', async () => {
    // Act
    const lines = await reportedLines(
      RULE,
      'apps/server/test/orders/orders.test.ts',
      [
        `import { stack } from '../stack.ts';`,
        `import { order } from './order.ts';`,
        `import { deep } from '../fakes/deep/billing.ts';`,
        `import { env } from '../../src/env.ts';`,
        `import { main } from '../../main.ts';`,
        `import { notes } from '../../test-notes/notes.ts';`,
        `import { server } from '../../src/testing/server.ts';`,
        `export { deep, env, main, notes, order, server, stack };`,
      ],
    );

    // Assert
    assert.deepEqual(lines, [4, 5, 6]);
  });

  test('a test beside its source gets a finding for an import from the test folder', async () => {
    // Act
    const lines = await reportedLines(RULE, 'apps/server/src/orders.test.ts', [
      `export * from '../test/stack.ts';`,
      `export * from './test/stack.ts';`,
    ]);

    // Assert
    assert.deepEqual(lines, [1, 2]);
  });

  test('the harness, a package and a Node module are not reported', async () => {
    // Act
    const lines = await reportedLines(
      RULE,
      'apps/server/src/orders/orders.test.ts',
      [
        `import { stack } from './testing/stack.ts';`,
        `import type { Billing } from '../testing/billing.ts';`,
        `import { x } from '../../testing/x.ts';`,
        `import { deep } from '../testing/fakes/deep.ts';`,
        `import { TestClock } from '@zukhruf/testing/clock';`,
        `import assert from 'node:assert/strict';`,
        `export const lazy = await import('./testing/lazy.ts');`,
        `export { assert, deep, stack, TestClock, x };`,
        `export type { Billing };`,
      ],
    );

    // Assert
    assert.deepEqual(lines, []);
  });
});
