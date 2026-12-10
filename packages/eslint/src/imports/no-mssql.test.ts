import assert from 'node:assert/strict';

import { describe, test } from '@zukhruf/parameterized-test';

import {
  type RuleUnderTest,
  reportedLines,
} from '../testing/reported-lines.ts';

const RULE: RuleUnderTest = {
  id: 'zukhruf/no-mssql',
  configs: ['zukhruf/base'],
  message:
    /^Reach SQL Server through `SqlServerDataSource` of @zukhruf\/sql\/sqlserver\. /,
};

// Each test starts processes of its own over a workspace of its own, so the
// tests run at the same time.
describe('no-mssql', () => {
  void test.each(
    [
      {
        label: 'a static import of mssql',
        lines: [`import sql from 'mssql';`, `export { sql };`],
        reported: [1],
      },
      {
        label: 'a type-only import of mssql',
        lines: [
          `import type { ConnectionPool } from 'mssql';`,
          `export type { ConnectionPool };`,
        ],
        reported: [1],
      },
      {
        label: 'an import of a subpath of mssql',
        lines: [`import sql from 'mssql/msnodesqlv8.js';`, `export { sql };`],
        reported: [1],
      },
      {
        label: 'a re-export of mssql',
        lines: [`export { ConnectionPool } from 'mssql';`],
        reported: [1],
      },
      {
        label: 'a literal dynamic import of mssql',
        lines: [`export const sql = await import('mssql');`],
        reported: [1],
      },
      {
        label: 'an import of a package whose name only starts with mssql',
        lines: [`import extra from 'mssql-extra';`, `export { extra };`],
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
