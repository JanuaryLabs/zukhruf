import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type RuleUnderTest,
  reportedLines,
} from '../testing/reported-lines.ts';

const RULE: RuleUnderTest = {
  id: 'zukhruf/no-nock',
  configs: ['zukhruf/base'],
  message: /^Stub HTTP with msw; .*@zukhruf\/testing\/msw\./,
};

// Each test starts processes of its own over a workspace of its own, so the
// tests run at the same time.
describe('no-nock', () => {
  test('an import of nock is reported in every form: default, type-only, a subpath, a re-export and a dynamic import', async () => {
    // Act
    const lines = await reportedLines(RULE, 'src/api.test.ts', [
      `import nock from 'nock';`,
      `import type { Scope } from 'nock';`,
      `import { back } from 'nock/lib/back.js';`,
      `export { default as httpStub } from 'nock';`,
      `export const lazy = await import('nock');`,
      `export type { Scope };`,
      `nock('https://api.example.com').get('/').reply(200); back.setMode('dryrun');`,
    ]);

    // Assert
    assert.deepEqual(lines, [1, 2, 3, 4, 5]);
  });
});
