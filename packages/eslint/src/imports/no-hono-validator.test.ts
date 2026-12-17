import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type RuleUnderTest,
  reportedLines,
} from '../testing/reported-lines.ts';

const RULE: RuleUnderTest = {
  id: 'zukhruf/no-hono-validator',
  configs: ['zukhruf/base'],
  message: /`validate\(\(payload\) => \(\{ … \}\)\)` of @sdk-it\/hono\/runtime/,
};

// Each test starts processes of its own over a workspace of its own, so the
// tests run at the same time.
describe('no-hono-validator', () => {
  test('an import of hono/validator or @hono/zod-validator is reported in every form: static, type-only, a re-export and a dynamic import', async () => {
    // Act
    const lines = await reportedLines(RULE, 'src/routes/users.route.ts', [
      `import { validator } from 'hono/validator';`,
      `import { zValidator } from '@hono/zod-validator';`,
      `import type { ValidationTargets } from 'hono/validator';`,
      `export { zValidator as zod } from '@hono/zod-validator';`,
      `export const lazy = await import('hono/validator');`,
      `export type { ValidationTargets, validator, zValidator };`,
    ]);

    // Assert
    assert.deepEqual(lines, [1, 2, 3, 4, 5]);
  });

  test('validate of @sdk-it/hono/runtime, hono itself and its other subpaths are not reported', async () => {
    // Act
    const lines = await reportedLines(RULE, 'src/routes/users.route.ts', [
      `import { validate } from '@sdk-it/hono/runtime';`,
      `import { Hono } from 'hono';`,
      `import { HTTPException } from 'hono/http-exception';`,
      `export { HTTPException, Hono, validate };`,
    ]);

    // Assert
    assert.deepEqual(lines, []);
  });
});
