import assert from 'node:assert/strict';

import { describe, test } from '@zukhruf/parameterized-test';

import {
  type RuleUnderTest,
  reportedLines,
} from '../testing/reported-lines.ts';

const RULE: RuleUnderTest = {
  id: 'tests/no-app-code-import',
  configs: ['zukhruf/base', 'zukhruf/tests', 'zukhruf/black-box-tests'],
  message: /takes the app's own code\. Use the harness in testing\//,
};

// Each test starts processes of its own over a workspace of its own, so the
// tests run at the same time.
describe('no-app-code-import', () => {
  test('an import of app code is reported in every form: static, type-only, for its side effect, a re-export and a dynamic import', async () => {
    // Act
    const lines = await reportedLines(RULE, 'src/orders/orders.test.ts', [
      `import { env } from '../env.ts';`,
      `import type { Server } from './server.ts';`,
      `import './startup.ts';`,
      `export { route } from './route.ts';`,
      `export * from '../schema.ts';`,
      `export const lazy = await import('../../main.ts');`,
      `export type { Server };`,
      `export { env };`,
    ]);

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
        const lines = await reportedLines(RULE, 'src/orders/orders.test.ts', [
          `import { value } from '${path}';`,
          `export { value };`,
        ]);

        // Assert
        assert.deepEqual(lines, [1]);
      }),
  );

  test('the harness, a package and a Node module are not reported', async () => {
    // Act
    const lines = await reportedLines(RULE, 'src/orders/orders.test.ts', [
      `import { stack } from './testing/stack.ts';`,
      `import type { Billing } from '../testing/billing.ts';`,
      `import { x } from '../../testing/x.ts';`,
      `import { deep } from '../testing/fakes/deep.ts';`,
      `import { TestClock } from '@zukhruf/testing/clock';`,
      `import assert from 'node:assert/strict';`,
      `export const lazy = await import('./testing/lazy.ts');`,
      `export { assert, deep, stack, TestClock, x };`,
      `export type { Billing };`,
    ]);

    // Assert
    assert.deepEqual(lines, []);
  });
});
