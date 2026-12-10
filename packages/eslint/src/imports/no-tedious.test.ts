import assert from 'node:assert/strict';

import { describe, test } from '@zukhruf/parameterized-test';

import {
  type RuleUnderTest,
  reportedLines,
} from '../testing/reported-lines.ts';

const RULE: RuleUnderTest = {
  id: 'zukhruf/no-tedious',
  configs: ['zukhruf/base'],
  message:
    /^Reach SQL Server through `SqlServerDataSource` of @zukhruf\/sql\/sqlserver\. /,
};

// Each test starts processes of its own over a workspace of its own, so the
// tests run at the same time.
describe('no-tedious', () => {
  void test.each(
    [
      {
        label: 'a static import of tedious',
        lines: [`import tds from 'tedious';`, `export { tds };`],
        reported: [1],
      },
      {
        label: 'a type-only import of tedious',
        lines: [
          `import type { Connection } from 'tedious';`,
          `export type { Connection };`,
        ],
        reported: [1],
      },
      {
        label: 'an import of a subpath of tedious',
        lines: [`import tds from 'tedious/lib/tedious.js';`, `export { tds };`],
        reported: [1],
      },
      {
        label: 'a re-export of tedious',
        lines: [`export { Connection } from 'tedious';`],
        reported: [1],
      },
      {
        label: 'a literal dynamic import of tedious',
        lines: [`export const sql = await import('tedious');`],
        reported: [1],
      },
      {
        label: 'an import of a package whose name only starts with tedious',
        lines: [`import extra from 'tedious-extra';`, `export { extra };`],
        reported: [],
      },
      {
        label: 'an import of @zukhruf/sql/sqlserver',
        lines: [
          `import { SqlServerDataSource } from '@zukhruf/sql/sqlserver';`,
          `export { SqlServerDataSource };`,
        ],
        reported: [],
      },
    ],
    ({ label, lines, reported }) =>
      test(`${label} is ${reported.length === 0 ? 'not ' : ''}reported`, async () => {
        // Act
        const found = await reportedLines(RULE, 'src/orders.ts', lines);

        // Assert
        assert.deepEqual(found, reported);
      }),
  );
});
